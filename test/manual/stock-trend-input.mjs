import assert from 'node:assert/strict';
import {inputFor} from './verify-stock-rolling.mjs';
import {timeline} from './verify-stock-extra.mjs';
import {correct} from './stock-rolling-attribution.mjs';
import {verify} from './stock-trend-plan.mjs';
import {tradingHistory} from './stock-trend-data.mjs';

export const plan=verify();
export const arms=Object.keys(plan.arms);
export const pack=fn=>Object.fromEntries(arms.map(k=>[k,fn(k)]));
export const studies={
  nine:plan.priorNine, prior:[6,7,8,12,13,14], fresh:plan.novelStocks, past:plan.earlierDates,
  early:[10,11], large:[9], development:[1,2], gap:[0],
};
export const history=g=>g===0||[10,11,18,19].includes(g);
export {tradingHistory};

const notices=[
  ['1.600675','2016-03-22','*ST中企'],['1.600675','2017-03-02','中华企业'],
  ['1.603517','2025-09-23','ST绝味'],['1.603517','2026-10-20','绝味食品'],
  ['1.601010','2026-04-30','ST文峰'],['1.600363','2026-09-30','ST联光'],
];
function asPublished(x,g) {
  const initial=g>=18?'2014-03-28':'2023-09-01';
  const relevant=notices.filter(([id,day])=>day<=x.end&&x.stocks.some(s=>s.secid===id))
    .sort((a,b)=>a[1].localeCompare(b[1]));
  const snapshots=[initial,...new Set(relevant.map(r=>r[1]))].map(date=>({
    date,at:Date.parse(date+'T09:00:00+08:00'),
    items:x.stocks.map(s=>{
      const name=relevant.findLast(([id,d])=>s.secid===id&&d<=date)?.[2]??s.name;
      return {secid:s.secid,name,ratio:/ST/i.test(name)?.05:s.ratio};
    })
  }));
  assert.ok(initial<=x.index.at(-x.days-1).d);
  return {...x,snapshots};
}
export function input(raw,g,w,adjust=false){
  let x=inputFor(raw,w===3?0:(2-w)*plan.days,w===3?plan.continuous:plan.days);
  if(g===10||g===11)x=timeline(x,true);
  if(g>=15)x=asPublished(x,g);
  if(adjust&&[3,4,5].includes(g))x=timeline(x,false);
  if(adjust&&g===12)x=correct(x);
  const fees={...plan.costs.fees,...(history(g)?plan.earlierFees:adjust?{transferRate:.00001}:{})};
  const from=x.index.at(-x.days).d;
  return {...x,cfg:{fees,trading:plan.costs.trading},rules:plan.arms.trend,
    suspensions:{source:'eastmoney',from,to:x.end,
      records:raw.records.filter(r=>r.start>=from&&r.resume<=x.end)}};
}
