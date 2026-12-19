// 仅在项目本地运行。读固定的公开行情副本，不能触及用户、模拟盘或券商。
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import BT from '../../src/services/paper-backtest.js';
import Evidence from '../../src/services/stock-evidence.js';
import Actions from '../../src/services/stock-actions.js';
import M from '../../lib/quant/stock-model.js';
import {readCache} from './verify-stock-comparison.mjs';
import {members,digest} from './stock-comparison-data.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {readPool, list} from './stock-rolling-pool.mjs';
import {verifyPlan} from './stock-rolling-plan.mjs';

const archive = new URL('../../docs/verification/stock-rolling-20261219.json',import.meta.url);
const read = name => JSON.parse(readFileSync(new URL('stock-'+name+'-20261219.json',archive)));
const fixed = verifyPlan(), old = read('multi'), vintage = read('vintage');
const settings = { enhanced:fixed.rules, multi:old.rules, control:fixed.control };
const engines = Object.keys(settings);
const round = n=>Math.round(n*1e6)/1e6;
const mean = a=>a.length ? round(a.reduce((s,x)=>s+x,0)/a.length) : null;
const select = (x,keys)=>Object.fromEntries(keys.map(k=>[k,x[k]]));
const net = r=>select(r,['pct','mdd','sells','missingDays','haltedAt']);
const n = fixed.days;
const family = {development:[0,1,2], diagnostic:[3,4,5], additional:[6,7,8], large:[9]};
const source = (g, prior, actions, fresh) => {
  if (g===9) {
    const {data,rows} = JSON.parse(gunzipSync(readFileSync(new URL('../../.probe/stock-vintage-20261219.json.gz',import.meta.url))));
    return {ids:vintage.novel, data, events:Actions.convert(rows,vintage.ids,data.market.bars[0].d,fixed.last)};
  }
  if (g>=6) return {ids:list(g), ...fresh};
  const data = g===0 ? prior.past : g<3 ? prior.development : prior.holdout;
  return {ids:members(g || 1), data, events:actions};
};

function inputFor({ids,data,events}, offset, days=n) {
  const eligible = new Set(ids);
  const end = data.market.bars.at(-1-offset).d;
  const cut = rows=>rows.filter(b=>b.d<=end).slice(-days-M.HISTORY);
  const index = cut(data.market.bars);
  const stocks = data.stocks.filter(s=>eligible.has(s.secid)).map(s=>({...s,bars:cut(s.bars)}));
  assert.deepEqual(stocks.map(s=>s.secid),ids);
  assert.equal(index.length,days+M.HISTORY);
  return { stocks, index, end, days, principal:fixed.capital, rules:fixed.rules, cfg:fixed.costs, optimize:false,
    events:events.filter(e=>eligible.has(e.secid) && e.exDate>=index[0].d && e.exDate<=end) };
}

function simulate(d, key, frame=[0,d.dates.length], detail=false) {
  const result = BT.simulate(d, settings[key], ...frame,{ details:detail });
  if (!detail) return net(result);
  const {curve, fills, blockedBy, ...summary} = result;
  assert.equal(curve.at(-1).equity, summary.equity);
  assert.equal(summary.missingDays,curve.filter(x=>x.estimated).length);
  assert.equal(summary.sells+summary.buys,fills.length);
  const amount = key=>Math.round(fills.reduce((t,f)=>t+f[key],0)*100);
  assert.equal(amount('fee'),Math.round(summary.fees*100));
  assert.equal(amount('slippage'), Math.round(summary.costs.slippage*100));
  assert.equal(amount('impact'), Math.round(summary.costs.impact*100));
  for (const f of fills) {
    assert.ok(f.signalDay < f.day || (d.interval && f.signalTime < f.fillTime));
    assert.ok(f.bps >= d.cfg.fees.slippageBps);
    assert.ok(Math.abs((f.price-f.mid)*f.shares*(f.side==='buy'?1:-1)-f.impact-f.slippage)<.011);
    if (f.side==='buy' && key==='enhanced') {
      assert.equal(f.prediction.version,fixed.version);
      assert.ok(f.prediction.through < f.prediction.day && f.prediction.quality.through < f.prediction.day);
    }
  }
  return {...summary, ...(d.interval ? {} : {entry:BT.entryCheck(d,fills)})};
}
const compare = (d, frame, detail=false)=>Object.fromEntries(engines.map(k=>[k,simulate(d,k,frame,detail)]));
const reprice = (d,slippageBps,impact=true)=>({...d,cfg:{
  fees:{...fixed.costs.fees,slippageBps}, trading:impact ? fixed.costs.trading : old.cfg.trading,
}});

function validate(d,key) {
  const v=BT.rolling(d,settings[key],false);
  assert.deepEqual(v.windows.map(w=>[d.dates.indexOf(w.from),d.dates.indexOf(w.to)+1]),fixed.rolling);
  const windows=v.windows.map(w=>{
    assert.equal(w.passed, !w.issues.length);
    return {from:w.from,to:w.to,days:w.days,excess:w.excess,adequate:w.adequate,passed:w.passed,
      issues:w.issues, ...Object.fromEntries(['candidate','baseline'].map(k=>[k,{...net(w[k]),gaps:w[k].missingQuotes}]))};
  });
  return {passed:v.passed,wins:v.wins,completed:v.completed,meanExcess:v.meanExcess,issues:v.issues,windows};
}

function panel(d,dayMap) {
  const a=[];
  for (const {samples} of d.series) for (const s of samples) {
    const p=s.prediction, prev=s.previousPrediction;
    if (!s.active || !p?.ready || !prev?.ready || !s.outcome) continue;
    const row={up:p.up,previousUp:prev.up,referenceUp:s.referenceUp,ret:s.outcome.ret};
    a.push(row);
    if (!dayMap.has(s.signalDay)) dayMap.set(s.signalDay,[]);
    dayMap.get(s.signalDay).push(row);
  }
  return Evidence.rates(Evidence.panel(a));
}

function pooled(dayMap) {
  const byDay=[...dayMap.keys()].sort().map(day=>dayMap.get(day));
  const panels=byDay.map(rows=>Evidence.panel(rows));
  const intervals=Evidence.panelIntervals(panels);
  const allDown=byDay.map(rows=>({comparison:Evidence.compare(rows.filter(r=>typeof r.referenceUp==='boolean')
    .map(r=>({...r,referenceUp:false})))}));
  intervals.noRise=Evidence.uncertainty(allDown).all;
  return {days:byDay.length,panel:Evidence.rates(Evidence.panel(byDay.flat())),intervals};
}

function describe(rows) {
  const totals={};
  for (const k of engines) {
    const items=rows.map(r=>r[k]);
    const sorted=items.map(r=>r.pct).sort((a,b)=>a-b);
    totals[k]={mean:mean(sorted),median:mean(sorted.slice(Math.floor((sorted.length-1)/2),Math.floor(sorted.length/2)+1)),
      worst:sorted[0],positive:sorted.filter(x=>x>0).length,drawdown:mean(items.map(v=>v.mdd)),
      worstDrawdown:Math.max(...items.map(v=>v.mdd)),halted:items.filter(v=>v.haltedAt).length,
      estimated:items.filter(v=>v.missingDays).length,
      beats:rows.filter(r=>r.enhanced.pct>r[k].pct).length,lower:rows.filter(r=>r.enhanced.mdd<r[k].mdd).length};
    if (!items[0].costs) continue;
    Object.assign(totals[k],{win:mean(items.map(r=>r.winPct).filter(Number.isFinite)),
      trades:mean(items.map(r=>r.sells)),exposure:mean(items.map(r=>r.averageExposurePct)),
      fees:mean(items.map(r=>r.fees)),cash:mean(items.map(r=>r.costs.cashDividend)),
      slippage:mean(items.map(r=>r.costs.slippage)),impact:mean(items.map(r=>r.costs.impact))});
    if (items[0].entry) totals[k].entry=[0,1].map(i=>{
      let n=0,up=0,pending=0,missing=0,sum=0;
      for (const v of items) {
        const m=v.entry[i];
        n+=m.n;up+=m.up;pending+=m.pending;missing+=m.missing;sum+=m.n*m.avgPct;
      }
      return {n,up,pending,missing,hit:n?round(up/n):null,avgPct:n?round(sum/n):null};
    });
  }
  return {n:rows.length,...totals};
}

function rollingStats(checks) {
  const windows=checks.flatMap(v=>v.windows);
  const count=f=>windows.filter(f).length;
  const tallies=windows.map(w=>({candidate:w.candidate,base:w.baseline,
    r:w.excess<=0,d:w.candidate.mdd>w.baseline.mdd}));
  return {groups:checks.length,passed:checks.filter(v=>v.passed).length,complete:checks.filter(v=>v.completed===3).length,
    jointlyComplete:checks.filter(v=>v.windows.every(w=>!w.baseline.missingDays)).length,
    windows:windows.length,won:count(w=>w.passed),adequate:count(w=>w.adequate),avg:mean(windows.map(w=>w.excess)),
    lowerReturn:tallies.filter(x=>x.r).length,largerDrawdown:tallies.filter(x=>x.d).length,
    insufficient:count(w=>w.candidate.sells<2 || w.baseline.sells<2),
    halted:count(w=>w.candidate.haltedAt),candidateMissing:count(w=>w.candidate.missingDays),
    controlMissing:count(w=>w.baseline.missingDays),missing:count(w=>w.candidate.missingDays||w.baseline.missingDays),
    negativeMean:checks.filter(v=>v.meanExcess<=0).length};
}

function one(input,g,w,dayMap,diagnose,stability) {
  const data=BT.prepare(input);
  const annual=compare(data,undefined,true);
  const validation={enhanced:validate(data,'enhanced'),multi:validate(data,'multi')};
  const paired=panel(data,dayMap);
  const variants={};
  for(const bps of fixed.stressBps) variants['stress'+bps]=compare(reprice(data,bps));
  variants.distributions=compare(reprice(data,0,false));
  variants.slippage=compare(reprice(data,5,false));
  let original;
  if (diagnose) {
    const raw=BT.prepare({...input,cfg:old.cfg,events:[]});
    const rawMetrics=compare(raw);
    const originalMulti=validate(raw,'multi'), originalEnhanced=validate(raw,'enhanced');
    original={...rawMetrics,validation:{multi:originalMulti,enhanced:originalEnhanced}};
    const prior=Object.values(old.groups).flatMap(g=>g.rows).find(x=>x.group===g&&x.to===input.end);
    assert.equal(prior.strategy.pct,rawMetrics.multi.pct);
    assert.equal(prior.control.pct,rawMetrics.control.pct);
    assert.equal(prior.validation.passed,originalMulti.passed);
    assert.equal(prior.validation.wins,originalMulti.wins);
    const costs=read('sensitivity').rows.find(x=>x.group===g&&x.to===input.end).costs;
    for(const [k,ref] of [['multi','strategy'],['control','control']]) for(const field of ['pct','mdd']) {
      assert.equal(annual[k][field],costs[ref][field]);
    }
  }
  const steps=fixed.stability;
  for (let i=0;i<steps.starts;i++) {
    const start=i*steps.step, end=start+steps.days;
    stability.push({g,w,from:data.dates[start],to:data.dates[end-1],...compare(data,[start,end])});
  }
  const reportEvents=input.events.filter(e=>e.exDate>=data.dates[0]);
  return {g,w,from:data.dates[0],to:input.end,count:data.series.length,
    omitted:data.omitted.map(s=>s.secid),gaps:data.gaps,events:reportEvents.length,
    bonus:reportEvents.filter(e=>e.shareRatio>0).length,annual,validation,paired,variants,original};
}

function analyze(label) {
  const prior=readCache(), actions=readActions().events;
  const pool=label==='additional'?readPool():null;
  const rows=[], continuous=[], observations=new Map(), stability=[], inputs={};
  for(const g of family[label]) {
    const selected=source(g,prior,actions,pool);
    inputs[g]=digest(selected);
    if(g>=6&&g<=8) assert.deepEqual(selected.ids,fixed.ids[g]);
    for (let w=0;w<fixed.periods;w++) {
      const input=inputFor(selected,(fixed.periods-1-w)*n);
      const row=one(input,g,w,observations,label==='diagnostic'||(g===1&&w===1),stability);
      rows.push(row);
      console.log(g,w,engines.map(k=>row.annual[k].pct.toFixed(2)+'/'+row.annual[k].mdd.toFixed(2)).join(' '),
        row.validation.enhanced.wins,row.validation.enhanced.passed?'通过':'未过');
    }
    const full=inputFor(selected,0,750), data=BT.prepare(full);
    continuous.push({g,from:data.dates[0],to:data.dates.at(-1),...compare(data,undefined,true)});
  }
  const summary={annual:describe(rows.map(r=>r.annual)),continuous:describe(continuous),stability:describe(stability),
    enhanced:rollingStats(rows.map(r=>r.validation.enhanced)),multi:rollingStats(rows.map(r=>r.validation.multi)),
    variants:Object.fromEntries(Object.keys(rows[0].variants).map(k=>[k,describe(rows.map(r=>r.variants[k]))])),
    ...pooled(observations)};
  if (label==='diagnostic') {
    summary.legacy=rollingStats(rows.map(r=>r.original.validation.multi));
    summary.replayed=rollingStats(rows.map(r=>r.original.validation.enhanced));
    assert.equal(summary.legacy.passed,1);
    assert.equal(summary.legacy.won,16);
    assert.equal(summary.legacy.controlMissing,6);
  }
  return {inputs,rows,summary,continuous,stability};
}

export { inputFor, simulate, compare, panel, pooled, validate, describe, rollingStats };

async function results() {
  // 同时最多两个研究线程。分组后按固定顺序组装，输出与线程调度无关。
  const batches=[['diagnostic','additional'],['development','large']];
  const report={plan:digest(fixed)};
  for (const batch of batches) {
    const records=await Promise.all(batch.map(label=>new Promise((resolve,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{label}});
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',code=>reject(new Error(label+' 未返回研究结果，退出码 '+code)));
    })));
    for(const [i,key] of batch.entries()) report[key]=records[i];
  }
  return report;
}

if (!isMainThread && workerData?.label) {
  parentPort.postMessage(analyze(workerData.label));
} else if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const report=await results();
  const json=JSON.stringify(report);
  if(process.argv[2]==='--record') writeFileSync(archive,json+'\n',{flag:'wx'});
  else assert.equal(digest(JSON.parse(json)),digest(JSON.parse(readFileSync(archive,'utf8'))));
  console.log('滚动复核',digest(report));
}
