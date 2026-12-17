#!/usr/bin/env node
// 离线比较模型。只使用公开 ETF 代码和同源日线，不引用用户组合或线上服务。
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startApp,bootstrapAdmin } from '../test/helpers/app.mjs';
import F from '../lib/quant/factors.js';
import Q from '../src/services/strategy-quant.js';
import ensemble from '../lib/quant/ensemble.js';
import { walkForward,accuracy,auc } from '../lib/quant/model.js';

const development=[["510300","510500","159915","512100"],
  ["510050","512880","512480","515790","588000","512690"],
  ["510880","512800","159928","512170","512660","515050"]];
// 独立复核名单固定于运行前，和开发组没有重复代码。保持相同时间段、阈值和训练过程。
const holdout=[['510180','510310','159901','159949'],
  ['512000','512010','512400','515000'],
  ['512580','515030','515220','516160']];
// 最后留出组用于验证允许完全回退频率的版本。复核时间再向前延伸 180 日，保留首段单独结果。
const audit=[['510330','510510','510580','159902'],
  ['512070','512760','512980','515700'],
  ['515180','515880','159995','512200']];
// q5 确认组在取数和查看分数前固定。与前三组代码不重叠，向前再延伸独立 180 日。
const confirmation=[['159919','159922','510210','510230'],
  ['512290','512900','512710','512720'],
  ['512890','515170','515120','515060']];
export const pick = cohort => cohort==='confirmation' ? confirmation : cohort === 'audit' ? audit : cohort === 'holdout' ? holdout : development;
// 与回测截止时间一致，上海时间收盘半小时后才允许纳入当日日线。
export const cutDay=(at=Date.now())=>new Date(at-(15.5-8)*3600000).toISOString().slice(0,10);

export async function fetchData(through, cohort='development') {
  const groups=pick(cohort);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || through>cutDay()) throw new Error('请指定已结束的日期');
  // 普通行情接口会将新浪备用源截到 1000 根。确认组统一直接读取同口径未复权日线。
  if (cohort==='confirmation') {
    const out={};
    for(const code of ['000001',...groups.flat()]) {
      const symbol=(code.startsWith('15')?'sz':'sh')+code;
      const url='https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol='+symbol+'&scale=240&ma=no&datalen=1250';
      const res=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0',Referer:'https://finance.sina.com.cn/'},signal:AbortSignal.timeout(20000)});
      if (!res.ok) throw new Error('确认组日线暂不可用 '+code+' '+res.status);
      const raw=await res.json();
      const candles=raw.filter(r=>r.day<=through).slice(-1180).map(r=>({d:r.day,o:+r.open,c:+r.close,h:+r.high,l:+r.low,v:+r.volume}));
      if (candles.length<1160 || candles.some((b,i)=>!(b.c>0 && b.o>0 && b.h>=b.l && b.l>0 && b.v>=0)
          || (i>0 && b.d<=candles[i-1].d))) throw new Error('确认组日线不完整 '+code);
      out[code]={candles,source:'sina'};
    }
    return out;
  }
  const app=await startApp({mode:'sqlite',env:{GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_PAPER_HOURS_DISABLE:'0'}});
  const rows={};
  try {
    const client=await bootstrapAdmin(app,'samplequant');
    const queue=['000001',...groups.flat()];
    async function load() {
      while (queue.length) {
        const code=queue.shift();
        const id=(code.startsWith('15')?'0':'1')+'.'+code;
        const {status,body}=await client.get('/api/kline?secid='+id+'&klt=101&limit=1200&fqt=0');
        if (status!==200 || !body?.candles?.length || body.stale) throw new Error('历史日线获取失败 '+code);
        const candles=body.candles.filter(c=>c.d<=through).slice(cohort==='audit'?-995:-950);
        rows[code]={candles,source:body.source};
      }
    }
    await Promise.all([load(),load()]);
    return rows;
  } finally { await app.stop(); }
}

export function getHistory(rows,codes,from,count) {
  const until=from+count;
  const calendar=F.normalizeBars(rows['000001'].candles).map(b=>b.d);
  const dates=calendar.slice(from,until);
  const seed=calendar[from-79],last=calendar[until];
  const toBars=code=>F.fillPct(F.normalizeBars(rows[code].candles.filter(r=>seed<=r.d && r.d<=last)
    .map(({d,c,o,h,l,v})=>({d,c,o,h,l,v}))));
  const market=toBars('000001');
  const factorsByDate=new Map(dates.map(d=>[d,new Map()]));
  const navByCode=new Map();
  for(const code of codes) {
    const bars=toBars(code);
    navByCode.set(code,new Map(bars.map(b=>[b.d,{pct:b.pct}])));
    for(const date of dates) {
      const index=bars.findIndex(b=>b.d===date);
      if(index<0)continue;
      const factors=F.buildFactors({bars:bars.slice(0,index+1),marketBars:market});
      factorsByDate.get(date).set(code,factors);
    }
  }
  return {dates,codes,days:dates.length,factorsByDate,navByCode};
}

function score(ds,pooled,out,previous=false) {
  const {predictions:p,folds,purged}=walkForward(ds.samples,{
    k:3,folds:5,fitFold:rows=>ensemble.train(rows,{pooled,adaptive:pooled&&!previous}),predictFold:ensemble.predict,
  });
  if (folds!==4 || p.some(r=>r.knownBy>=r.date)) throw new Error('时间切分不完整或存在标签越界');
  if (out) out.push(...p.map(({date,code,y,p,prior,reference,fundPrior,q4,adjusted})=>({date,code,y,p,prior,reference,fundPrior,q4,adjusted})));
  const m=ensemble.diagnostics(p);
  return {
    ...(previous?{}:{q4:m.q4.multiBrier,q4Accuracy:m.q4.accuracy,adjusted:m.adjusted}),
    predictions:p.length,days:new Set(p.map(r=>r.date)).size,folds,purged,
    accuracy:accuracy(p.map(r=>r.p),p.map(r=>r.y)),brier:m.multiBrier,baseline:m.baseline.multiBrier,
    reference:m.reference.multiBrier,referenceAccuracy:m.reference.accuracy,
    fundPrior:m.fundPrior.multiBrier,fundAccuracy:m.fundPrior.accuracy,
    auc:auc(p.map(r=>r.p[0]),p.map(r=>Number(r.y===0))),
    downAuc:auc(p.map(r=>r.p[2]),p.map(r=>Number(r.y===2))),
  };
}

export function compare(rows, cohort='development', {previous=false}={}) {
  const groups=pick(cohort);
  const combined=[];
  const earlier=[];
  const offsets=cohort==='confirmation'?[900,720,540,360,180,0]:cohort==='audit'?[720,540,360,180,0]:[540,360,180,0];
  const calendar=F.normalizeBars(rows['000001']?.candles).map(b=>b.d);
  if (calendar.length<offsets[0]+260) throw new Error('大盘交易日不足 '+(offsets[0]+260)+' 日');
  const panels=[];
  const end=calendar.length-1;
  for (const [i,codes] of groups.entries()) {
    for (const offset of offsets) {
      const history=getHistory(rows,codes,end-offset-180,180);
      const ds=Q.buildDataset(history);
      if (ds.dates.length!==180 || ds.samples.length!==180*codes.length) throw new Error('第 '+(i+1)+' 组 '+history.dates[0]+' 至 '+history.dates.at(-1)+' 样本不完整，不能直接比较');
      panels.push({group:i+1,from:history.dates[0],to:history.dates.at(-1),through:calendar[end-offset],
        global:score(ds,false,null,previous),pooled:score(ds,true,offset>=720?earlier:combined,previous)});
    }
  }
  const mean=type=>Object.fromEntries(['brier','accuracy','auc','downAuc','reference','referenceAccuracy','baseline','fundPrior','fundAccuracy'].map(k=>
    [k,Number((panels.reduce((sum,p)=>sum+p[type][k],0)/panels.length).toFixed(6))]));
  const codes=['000001',...groups.flat()];
  const digest=createHash('sha256').update(JSON.stringify(codes.map(code=>rows[code].candles
    .map(({d,c,o,l,h,v})=>[d,c,o,l,h,v])))).digest('hex');
  // 合并样本先按同日配对，不能把同日多只相关 ETF 当成独立重复试验。
  function summarize(samples) {
    const summary={predictions:samples.length,days:new Set(samples.map(r=>r.date)).size,
      model:ensemble.describe(samples,'p')};
    for (const key of ['prior','fundPrior','reference']) {
      summary[key]={...ensemble.describe(samples,key),interval:ensemble.pairedInterval(samples,key)};
    }
    if (!previous) {
      summary.adjusted=samples.filter(r=>r.adjusted).length;
      summary.q4={...ensemble.describe(samples,'q4'),interval:ensemble.pairedInterval(samples,'q4'),
        accuracyInterval:ensemble.pairedInterval(samples,'q4','accuracy')};
    }
    return summary;
  }
  const aggregate=summarize([...earlier,...combined]);
  const historical=cohort==='confirmation'?panels.filter(p=>p.through===calendar[end-900]):[];
  return {through:calendar.at(-1),cohort,aggregate,
    ...(!previous?{brierWins:panels.filter(p=>p.pooled.brier<p.pooled.q4).length,
      accuracyWins:panels.filter(p=>p.pooled.accuracy>p.pooled.q4Accuracy).length,
      ...(historical.length?{newPeriod:summarize(earlier.filter(r=>r.date<=historical[0].through))}:{})}:{}),
    ...(earlier.length?{earlier:summarize(earlier),recent:summarize(combined)}:{}),version:previous?'q4':F.QUANT_MODEL_VERSION,groups,calendar:calendar.length,
    sources:Object.fromEntries(codes.map(id=>[id,rows[id].source])),digest,meanGlobal:mean('global'),meanPooled:mean('pooled'),
    wins:panels.filter(p=>p.pooled.brier<p.global.brier).length,panels};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const cohort=process.argv.includes('--confirmation')?'confirmation':process.argv.includes('--audit')?'audit':process.argv.includes('--holdout')?'holdout':'development';
  const through=process.argv.slice(2).find(x=>!x.startsWith('--'))||cutDay();
  const data=await fetchData(through,cohort);
  console.log(JSON.stringify(compare(data,cohort,{previous:process.argv.includes('--previous')})));
}
