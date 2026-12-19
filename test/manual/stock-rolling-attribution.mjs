// 从逐日账本核对行情反转、持仓估值、实际权益入账及跨名单方向检验。只读本地副本。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';
import {digest} from './stock-comparison-data.mjs';
import {inputFor, panel, pooled, describe, compare, validate, rollingStats} from './verify-stock-rolling.mjs';
import {timeline,source} from './verify-stock-extra.mjs';

const path = new URL('../../docs/verification/stock-rolling-attribution-20261219.json',import.meta.url);
const read = (tag='') => JSON.parse(readFileSync(new URL('stock-rolling'+tag+'-20261219.json',path)));
const plan=read('-plan'), challenge=read('-challenge'), main=read(), extra=read('-extra');
const settings={control:plan.control,multi:{...plan.rules,engine:'multi'},enhanced:plan.rules};
const keys = Object.keys(settings);
const pack = f=>Object.fromEntries(keys.map(k=>[k,f(k)]));
const mean = a=> L.round4(a.reduce((s,x)=>s+x,0)/a.length);
const byYear=[
  ['2024-09-24','2024-10-08'],
  ['2025-06-03','2025-08-29'],
  ['2026-01-05','2026-12-18'],
];

// 独立按登记日收盘股数检验实收金额，与账本按股数、最小价位取整的逐笔结果核对。
function audit(d,key,ref,terminal,dates) {
  const values=[];
  const trace={record(bar,open,close){values.push(close);}};
  const r=BT.simulate(d,settings[key],0,d.dates.length,{details:true,trace});
  for(const field of ['pct','mdd','fees','costs','averageExposurePct','missingDays']) assert.deepEqual(r[field],ref[field]);
  const shares=new Map(),entitled=new Map(),marks=new Map(),exposures=[];
  let cash=0,bonus=0,distributions=0;
  for(const [i,day] of d.dates.entries()){
    for(const event of d.events.filter(e=>e.exDate===day)){
      const n=entitled.get(event.id) || 0;
      if(!n)continue;
      const owned=shares.get(event.secid)||0;
      const add=Math.floor(Math.min(owned,n)*(event.shareRatio/10));
      shares.set(event.secid,owned+add);
      cash+=L.round2(n*event.cashPerShare);
      bonus+=add;
      distributions++;
    }
    for(const f of r.fills.filter(f=>f.day===day)){
      const n=(shares.get(f.secid)||0)+(f.side==='buy'?1:-1)*f.shares;
      assert.ok(n>=0);
      shares.set(f.secid,n);
    }
    for(const event of d.events.filter(e=>e.recordDate===day)) entitled.set(event.id,shares.get(event.secid)||0);
    for(const stock of d.series)if(stock.samples[i].bar)marks.set(stock.secid,stock.samples[i].bar.c);
    let value=0;
    for(const [id,n]of shares)if(n)value+=n*marks.get(id);
    assert.ok(Math.abs(value-values[i])<.011,'收盘市值 '+day+' '+value+' '+values[i]);
    exposures.push(100*value/r.curve[i].equity);
  }
  assert.equal(mean(exposures),r.averageExposurePct);
  assert.equal(bonus,r.costs.bonusShares);
  assert.equal(L.round2(cash),r.costs.cashDividend, key+' 分红 '+d.dates[0]);
  assert.equal(distributions,r.costs.distributions);
  const out={distributions,bonus,cash:L.round2(cash),fills:r.fills.length};
  if (dates) {
    const [start,end]=dates.map(day=>d.dates.indexOf(day));
    assert.ok(start>0&&end>=start);
    const before=r.curve[start-1];
    out.episode={from:dates[0],to:dates[1],prior:before.day,atStart:L.round4(exposures[start-1]),
      exposure:mean(exposures.slice(start,end+1)),days:end-start+1,estimated:r.curve.slice(start,end+1).filter(c=>c.estimated).length,
      contribution:L.round4((r.curve[end].equity-before.equity)*100/d.principal),total:r.pct};
  }
  if (terminal) {
    const matching=r.fills.filter(f=>f.secid===terminal.secid);
    out.terminal={...terminal,trades:matching.length,lastFill:matching.at(-1)?.day||null,
      shares:shares.get(terminal.secid)||0,mark:marks.get(terminal.secid)||null};
    out.terminal.writeOff=L.round4(out.terminal.shares*out.terminal.mark*100/d.principal);
  }
  return out;
}

export function correct(input) {
  // 2026-03-31 起实施风险警示。单独检验 12 组当下名称的偏差，不改动主检验。
  const snapshots=['2022-01-01','2026-03-31'].filter(date=>date<=input.end).map(date=>({
    date,at:Date.parse(date+'T09:00:00+08:00'),items:input.stocks.map(({name,secid,ratio})=>
      secid!=='0.002538' ? {name,secid,ratio} : date<'2026-03-31' ? {secid,name:'司尔特',ratio:.1} : {secid,name:'ST司尔特',ratio:.05}),
  }));
  return {...input,snapshots};
}

const studies = {early:[10,11], diagnostic:[3,4,5], fresh:[6,7,8,12,13,14], development:[1,2]};
const alt=r=>r.annual||r;
const summaryFor=rows=>({annual:describe(rows.map(alt)),...Object.fromEntries(['multi','enhanced'].map(k=>[k,rollingStats(rows.map(r=>r.validation[k]))]))});

function analyze(label) {
  const days=new Map(), rows=[], recorded=[], continuous=[], adjusted=[], shifted=[];
  const early=label==='early';
  for (const g of studies[label]) {
    const data=source(g);
    const archive=g>=12?extra.second:early?extra.early:g>=6?main.additional:g>=3?main.diagnostic:main.development;
    const ordered=archive.inputDigest?data:{ids:data.ids,data:data.data,events:data.events};
    assert.equal(digest(ordered),(archive.inputDigest||archive.inputs)[g],'输入指纹 G'+g);
    const terminal=early?data.data.stocks.filter(s=>data.ids.includes(s.secid)&&s.bars.at(-1)?.d<challenge.earlyEnd)
      .map(s=>({secid:s.secid,lastBar:s.bars.at(-1).d})):null;
    if(early)assert.equal(terminal.length,1);
    for(let w=0;w<4;w++){
      const full=w===3;
      const record=full?archive.continuous.find(r=>r.g===g):archive.rows.find(r=>r.g===g&&r.w===w);
      if(full)continuous.push(record);
      else {
        recorded.push(record);
        if (archive===extra.second) shifted.push(record);
      }
      let input=inputFor(data,full?0:500-w*250,full?750:250);
      if(early)input={...timeline(input,true),cfg:{...input.cfg,fees:challenge.earlyFees}};
      const d=BT.prepare(input);
      const dates=full||early?null:byYear[w];
      if(!full)assert.deepEqual(panel(d,days),record.paired || record.panel);
      rows.push({g,w,...pack(k=>audit(d,k,alt(record)[k],terminal?.[0],dates))});
      if(g===12 && !full) {
        const other=BT.prepare(correct(input));
        adjusted.push({g,w,...compare(other,undefined,true),
          validation:{enhanced:validate(other,'enhanced'),multi:validate(other,'multi')}});
      }
      console.log(g,w,'已对账');
    }
  }
  const summary={...summaryFor(recorded),continuous:describe(continuous),...pooled(days)};
  if (label==='fresh'){
    const shiftedRows=[...adjusted,...shifted.filter(r=>r.g!==12)];
    summary.correction={rows:adjusted,...summaryFor(shiftedRows)};
  }
  if (label==='diagnostic')summary.correction=summaryFor(extra.historicalNames.rows.filter(r=>r.g>=3));
  return {summary,rows};
}

if(!isMainThread && workerData?.scope) {
  parentPort.postMessage(analyze(workerData.scope));
} else if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const results = {};
  for(const batch of [['early','diagnostic'],['fresh','development']]) {
    await Promise.all(batch.map(scope=>new Promise((done,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{scope}});
      worker.once('error',reject);
      worker.once('message',data=>{results[scope]=data;done();});
      worker.once('exit',code=>reject(new Error('未返回结果 '+scope+' '+code)));
    })));
  }
  const report=Object.fromEntries(Object.keys(studies).map(k=>[k,results[k]]));
  const json=JSON.stringify(report);
  if(process.argv[2]==='--record')writeFileSync(path,json+'\n',{flag:'wx'});
  else assert.equal(digest(JSON.parse(json)),digest(JSON.parse(readFileSync(path))));
  console.log('成交与持仓核对',digest(report));
}
