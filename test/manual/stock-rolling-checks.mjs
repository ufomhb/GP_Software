// 固定策略后的归因。沿用相同的行情、公司行动、计算顺序与回撤门槛，不能改动发布策略。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {digest} from './stock-comparison-data.mjs';
import {inputFor as originalInput,readCache} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {inputFor,compare,describe} from './verify-stock-rolling.mjs';
import {source,timeline} from './verify-stock-extra.mjs';
import L from '../../src/services/paper-ledger.js';
import BT from '../../src/services/paper-backtest.js';
import Research from '../../src/services/paper-research.js';

const dest=new URL('../../docs/verification/stock-rolling-checks-20261219.json',import.meta.url);
const read=(tag='')=>JSON.parse(readFileSync(new URL('stock-rolling'+tag+'-20261219.json',dest)));
const main=read(), extra=read('-extra'), fixed=read('-plan'), challenge=read('-challenge');
const rules=fixed.rules, multi={...rules,engine:'multi'}, control=fixed.control;
const reduced={...multi,riskBps:8,budgetPct:4,exposurePct:80};
const engines={control,multi,enhanced:rules};
const summaries={diagnostic:main.diagnostic,first:main.additional,second:extra.second,early:extra.early};
const keys=Object.keys(engines);
const pack=(ids,f)=>Object.fromEntries(ids.map(k=>[k,f(k)]));
const avg=a=>a.reduce((s,x)=>s+x,0)/a.length;
const statistics = arr=>({mean:L.round4(avg(arr.map(v=>v.pct))),drawdown:L.round4(avg(arr.map(v=>v.mdd))),
  exposure:L.round4(avg(arr.map(v=>v.exposure))),positive:arr.filter(v=>v.pct>0).length,
  estimated:arr.filter(v=>v.missing>0).length,halted:arr.filter(v=>v.halted).length});
const view=r=>({pct:r.pct,mdd:r.mdd,exposure:r.averageExposurePct,missing:r.missingDays,halted:!!r.haltedAt,
  buys:r.buys,sells:r.sells,costs:r.costs,fees:r.fees});
const stats=rows=>pack(['control','multi','reduced','priorDirection','enhanced','equal'],k=>statistics(rows.map(r=>r[k])));

// 只替换增强版的短期概率、最近检验与相应的排序修正。保留广度、预算、择时及退出。
// 缺失近期核对记录时不能通过替换旧数据增加可交易样本。
function priorDirection(data){
  const stock=s=>({...s,samples:s.samples.map(row=>{
    const p=row.prediction,q=row.previousPrediction;
    if(!p?.ready || !q?.ready)return row;
    assert.equal(p.day,q.day);
    const quality={...q.quality,n:Math.min(q.quality.n,p.quality.n)};
    const prediction={...p,up:q.up,quality,cycle:{...p.cycle,tilt:q.cycle.tilt}};
    return {...row,prediction};
  })});
  return {...data,series:data.series.map(stock)};
}

// 每个日期先平均股票组合的净损益贡献，同时抽取同一日期的各组，对年度重启结果给出描述性区间。
// 这些是已实现路径的重采样，不等价于在人工拼接的行情上重新执行交易。
function contributionInterval(rows,block) {
  const series=new Map();
  for(const r of rows)for(const {day,delta} of r.diffs) {
    if(!series.has(day))series.set(day,[]);
    series.get(day).push(delta);
  }
  const data=[...series.keys()].sort().map(day=>avg(series.get(day)));
  assert.equal(data.length,750);
  const delta=avg(data)*250;
  assert.ok(Math.abs(delta-avg(rows.map(r=>r.enhanced.pct-r.multi.pct)))<.00011);
  const draws=[];
  let seed=20261219;
  for(let i=0;i<2000;i++){
    let sum=0;
    for(let j=0;j<data.length;j+=block) {
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const start=Math.floor(seed/4294967296*data.length);
      for(let t=0;t<block && t+j<data.length;t++)sum+=data[(start+t)%data.length];
    }
    draws.push(sum/3);
  }
  draws.sort((a,b)=>a-b);
  return {block,n:data.length,delta:L.round4(delta),low:L.round4(draws[50]),high:L.round4(draws[1949])};
}

function analyze(label) {
  const rows=[],stability=[],early=label==='early';
  const prior=summaries[label];
  for(const g of new Set(prior.rows.map(r=>r.g))) {
    const prices=source(g);
    for(const r of prior.rows.filter(r=>r.g===g)){
      let input=inputFor(prices,500-250*r.w);
      if(early)input={...timeline(input,true),cfg:{...input.cfg,fees:challenge.earlyFees}};
      const d=BT.prepare(input);
      const run=(rule,data=d,hold=false)=>BT.simulate(data,rule,0,250,{details:true,hold});
      const raw=pack(keys,k=>run(engines[k]));
      for(const k of keys){
        assert.deepEqual(view(raw[k]),view((r.annual||r)[k]));
        for(const f of raw[k].fills)assert.ok(f.day>f.signalDay);
      }
      let previous=0;
      const diffs=raw.enhanced.curve.map((a,i)=>{
        const b=raw.multi.curve[i];
        const value=a.equity-b.equity;
        const delta=(value-previous)*100/d.principal;
        previous=value;
        return {day:a.day,delta};
      });
      const oldDirection=run(rules,priorDirection(d));
      const limited=run(reduced);
      const equal=run(rules,d,true);
      const index=L.round4(100*(d.indexMap.get(r.to).c/d.indexMap.get(r.from).o-1));
      const conditions={full:0,cautious:0,tilted:0};
      for(const f of raw.enhanced.fills)if(f.side==='buy'){
        if(f.reason.includes('四分之一'))conditions.cautious++;
        else conditions.full++;
        if(f.prediction.quality.passed&&f.prediction.cycle.tilt)conditions.tilted++;
      }
      const row={g,w:r.w,...pack(keys,k=>view(raw[k])),priorDirection:view(oldDirection),reduced:view(limited),
        equal:view(equal),index,conditions,diffs};
      rows.push(row);
      if(!prior.stability)for(let i=0;i<fixed.stability.starts;i++) {
        const start=i*fixed.stability.step,end=start+fixed.stability.days;
        stability.push({g,w:r.w,from:d.dates[start],to:d.dates[end-1],...compare(d,[start,end])});
      }
      console.log(label,g,r.w);
    }
  }
  return {rows,stability:prior.stability||stability};
}

async function minutes() {
  const x=originalInput(readCache().minutes,1,2);
  const ids=new Set(x.stocks.map(s=>s.secid));
  const events=readActions().events.filter(e=>ids.has(e.secid)&&e.exDate>=x.index[0].d&&e.exDate<=x.end);
  const input={...x,events,rules,cfg:fixed.costs};
  const current=await Research.compute(input);
  const previous=await Research.compute({...input,rules:multi});
  assert.deepEqual(view(previous.strategy),view(current.previous));
  assert.deepEqual(view(previous.control),view(current.control));
  assert.equal(current.model.version,fixed.version);
  for(const f of current.fills)assert.ok(f.signalTime<f.fillTime);
  const {model,interval,strategy,control,previous:old}=current;
  return {from:strategy.from,to:strategy.to,interval,panel:model.panel,ci:model.panelIntervals,
    events:events.filter(e=>e.exDate>=strategy.from).length,
    enhanced:view(strategy),multi:view(old),control:view(control)};
}

function summary({rows,stability}) {
  const counts=rows.map(r=>r.conditions);
  return {annual:stats(rows),stability:describe(stability),intervals:[5,20,60].map(b=>contributionInterval(rows,b)),
    index:L.round4(avg(rows.map(r=>r.index))),
    conditions:pack(Object.keys(counts[0]),k=>counts.reduce((s,c)=>s+c[k],0))};
}

if(!isMainThread) {
  parentPort.postMessage(analyze(workerData.set));
} else {
  const results={};
  for(const names of [['early','diagnostic'],['first','second']]) {
    await Promise.all(names.map(set=>new Promise((resolve,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{set}});
      worker.once('error',reject);
      worker.once('message',data=>{results[set]=data;resolve();});
      worker.once('exit',code=>reject(new Error('未返回结果 '+set+' '+code)));
    })));
  }
  const fresh=pack(['rows','stability'],k=>[...results.first[k],...results.second[k]]);
  const report={fresh:summary(fresh),minutes:await minutes()};
  for(const label of Object.keys(summaries)){
    const data=results[label];
    report[label]={...summary(data),rows:data.rows.map(({diffs,...row})=>row)};
    if(!summaries[label].stability)report[label].samples=data.stability;
  }
  const json=JSON.stringify(report);
  if(process.argv[2]==='--record')writeFileSync(dest,json+'\n',{flag:'wx'});
  else assert.equal(digest(JSON.parse(json)),digest(JSON.parse(readFileSync(dest))));
  console.log('短周期、缩仓和方向归因',digest(report));
}
