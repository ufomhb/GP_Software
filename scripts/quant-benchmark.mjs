#!/usr/bin/env node
// 离线比较模型。只使用公开 ETF 代码和同源日线，不引用用户组合或线上服务。
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { startApp,bootstrapAdmin } from '../test/helpers/app.mjs';
import F from '../lib/quant/factors.js';
import Q from '../src/services/strategy-quant.js';
import ensemble from '../lib/quant/ensemble.js';
import { walkForward,accuracy,auc } from '../lib/quant/model.js';

const groups=[["510300","510500","159915","512100"],
  ["510050","512880","512480","515790","588000","512690"],
  ["510880","512800","159928","512170","512660","515050"]];
const cutDay=()=>new Date(Date.now()-(24-8)*3600000).toISOString().slice(0,10);

async function fetchData(through) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(through) || through>cutDay()) throw new Error('请指定已结束的日期');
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
        const candles=body.candles.filter(c=>c.d<=through).slice(-950);
        rows[code]={candles,source:body.source};
      }
    }
    await Promise.all([load(),load()]);
    return rows;
  } finally { await app.stop(); }
}

function getHistory(rows,codes,from,count) {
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

function score(ds,pooled) {
  const {predictions:p,folds,purged}=walkForward(ds.samples,{
    k:3,folds:5,fitFold:rows=>ensemble.train(rows,{pooled}),predictFold:ensemble.predict,
  });
  if (folds!==4 || p.some(r=>r.knownBy>=r.date)) throw new Error('时间切分不完整或存在标签越界');
  const m=ensemble.diagnostics(p);
  return {
    predictions:p.length,days:new Set(p.map(r=>r.date)).size,folds,purged,
    accuracy:accuracy(p.map(r=>r.p),p.map(r=>r.y)),brier:m.multiBrier,baseline:m.baseline.multiBrier,
    reference:m.reference.multiBrier,referenceAccuracy:m.reference.accuracy,
    auc:auc(p.map(r=>r.p[0]),p.map(r=>Number(r.y===0))),
    downAuc:auc(p.map(r=>r.p[2]),p.map(r=>Number(r.y===2))),
  };
}

export function compare(rows) {
  const calendar=F.normalizeBars(rows['000001']?.candles).map(b=>b.d);
  if (calendar.length<800) throw new Error('大盘交易日不足 800 日');
  const panels=[];
  const end=calendar.length-1;
  for (const [i,codes] of groups.entries()) {
    for (const offset of [540,360,180,0]) {
      const history=getHistory(rows,codes,end-offset-180,180);
      const ds=Q.buildDataset(history);
      if (ds.dates.length!==180 || ds.samples.length!==180*codes.length) throw new Error('样本不完整，不能直接比较');
      panels.push({group:i+1,from:history.dates[0],to:history.dates.at(-1),through:calendar[end-offset],
        global:score(ds,false),pooled:score(ds,true)});
    }
  }
  const mean=type=>Object.fromEntries(['brier','accuracy','auc','downAuc','reference','referenceAccuracy','baseline'].map(k=>
    [k,Number((panels.reduce((sum,p)=>sum+p[type][k],0)/panels.length).toFixed(6))]));
  const codes=['000001',...groups.flat()];
  const digest=createHash('sha256').update(JSON.stringify(codes.map(code=>rows[code].candles
    .map(({d,c,o,l,h,v})=>[d,c,o,l,h,v])))).digest('hex');
  return {through:calendar.at(-1),version:F.QUANT_MODEL_VERSION,groups,calendar:calendar.length,
    sources:Object.fromEntries(codes.map(id=>[id,rows[id].source])),digest,meanGlobal:mean('global'),meanPooled:mean('pooled'),
    wins:panels.filter(p=>p.pooled.brier<p.global.brier).length,panels};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const data=await fetchData(process.argv[2]||cutDay());
  console.log(JSON.stringify(compare(data)));
}
