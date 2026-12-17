#!/usr/bin/env node
// 公开基金研究样本。与管理员接口共用分类、净值、特征、时间验证及评估，
// 从东财获取较长的不复权历史。完全不加载应用数据库、持仓或账户。
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { profileOf, MARKET, dayKey, clock, analyze, VERSION } from '../lib/quant/qdii.js';
import { qdiiNav } from '../src/services/qdii-nav.js';
import { metrics, bucket } from '../lib/quant/qdii-fit.js';

export const cohorts = {
  development:['050025','270042','000071','001668','000041','000043'],
  holdout:['000834','001092','000934','006327','000369','270023','000614','000988','486001','519696'],
};
const bands = { addBand:0.3, cutBand:0.3 };
const sha = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');

async function read(url) {
  const r = await fetch(url,{signal:AbortSignal.timeout(18000),headers:{
    'User-Agent':'Mozilla/5.0', Referer:url.includes('fundmobapi') ? 'https://fund.eastmoney.com/' : 'https://quote.eastmoney.com/',
  }});
  if (!r.ok) throw new Error('公开数据 HTTP ' + r.status);
  return r.json();
}

export async function dataset(cohort, through) {
  if (!Object.hasOwn(cohorts,cohort) || !/^20\d\d-\d\d-\d\d$/.test(through)
    || !Number.isFinite(clock(through)) || dayKey(clock(through)) !== through
    || clock(through) + 86400000 > Date.now()) throw new Error('请使用有效分组与已完成的行情日期');
  const at = clock(through) + 86400000;
  const funds = [],quotes = {};
  for (const code of cohorts[cohort]) {
    const raw = await read('https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation' +
      '?version=6.2.4&plat=Android&appType=ttjj&FCODE=' + code + '&onFundCache=3&product=EFund&deviceid=globalpulse');
    const profile = profileOf({code},raw.Datas);
    if (!profile?.keys?.length) throw new Error('没有可靠的基金资料 ' + code);
    const points = (await qdiiNav(code,1200,read)).filter(r => r.d <= through).slice(-960);
    if(points.length !== 960) throw new Error('净值历史不足 ' + code);
    funds.push({profile,points});
  }
  for (const key of new Set(['cn', ...funds.flatMap(p => p.profile.keys)])) {
    const secid = MARKET[key][0];
    const json = await read('https://push2his.eastmoney.com/api/qt/stock/kline/get' +
      '?secid=' + secid + '&klt=101&fqt=0&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61' +
      '&lmt=1000&end=' + through.replaceAll('-',''));
    const candles = (json?.data?.klines || []).map(row => {
      const f=row.split(',');
      return {d:f[0],c:Number(f[2])};
    });
    if (candles.length!==1000 || candles.some((v,i) => !(v.c>0) || v.d>through || (i>0 && v.d<=candles[i-1].d)))
      throw new Error('代理日线不足或错位 ' + key);
    quotes[key]={candles,updatedAt:at};
  }
  return { funds, quotes, at, through, cohort };
}

// 对同一天的全部基金一起采样，保留共同市场冲击。五个交易日为一块，
// 对命中率差和三类 Brier 误差下降做成对的百分位区间。只描述该历史样本。
function paired(rows) {
  const groups = new Map();
  for (const row of rows) {
    const v = groups.get(row.date) || [0,0,0];
    v[0]++;
    const hit = p => Number(p.indexOf(Math.max(...p)) === row.label);
    const loss = p => p.reduce((s, x, i) => s + (x - Number(i===row.label))**2,0);
    v[1] += hit(row.probs)-hit(row.prior);
    v[2] += loss(row.prior)-loss(row.probs);
    groups.set(row.date,v);
  }
  const days=[...groups.keys()].sort().map(d=>groups.get(d));
  const trials = [];
  let seed=292171;
  for (let t=0;t<1000;t++) {
    let n=0,hit=0,brier=0;
    for (let i=0;i<days.length;i+=5) {
      seed=(1664525*seed+1013904223)>>>0;
      const k=Math.floor(seed/2**32*days.length);
      for (let j=0;j<5 && i+j<days.length;j++) {
        const sample=days[(k+j)%days.length];
        n+=sample[0]; hit+=sample[1]; brier+=sample[2];
      }
    }
    trials.push([hit/n,brier/n]);
  }
  const ci = i => {
    const a=trials.map(r=>r[i]).sort((x,y)=>x-y);
    return [a[24],a[974]].map(v=>Math.round(v*1e6)/1e6);
  };
  return { days:days.length, difference95:ci(0), brierReduction95:ci(1) };
}

export function run({funds,quotes,at,through,cohort}, analyzer=analyze) {
  const summary = {}, book = {};
  const ordered = list => list.sort((a,b)=>a.date.localeCompare(b.date));
  for (const {profile,points} of funds) {
    const out=analyzer({ profile,points,quotes,at,bands,includeRows:true }).summary;
    const row={name:profile.name,group:profile.group,keys:profile.keys,from:points[0].d,to:points.at(-1).d};
    for(const kind of ['pendingNav','nextNav']) {
      const r=out[kind];
      if (!r.scored.length || r.scored.some(s => s.target>through || s.trainedThrough>=s.date || bucket(s.y,bands)!==s.label))
        throw new Error('验证日期异常 ' + profile.code);
      (book[kind] ||= []).push(...r.scored);
      row[kind]=r.history;
    }
    summary[profile.code]=row;
  }
  const aggregate={};
  for(const [k,list] of Object.entries(book)) {
    const sorted=ordered(list);
    const years=[...new Set(sorted.map(r=>r.date.slice(0,4)))];
    aggregate[k]={...metrics(sorted,k), ...paired(sorted),
      passed:Object.values(summary).filter(r=>r[k].passed).length,
      years:Object.fromEntries(years.map(y=>[y,metrics(sorted.filter(r=>r.date.startsWith(y)),k)]))};
  }
  return {version:VERSION,cohort,through,sourceHash:sha([funds,quotes]),bands,aggregate,summary};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const report=run(await dataset(process.argv[2],process.argv[3]));
  console.log(JSON.stringify(report,null,2));
}
