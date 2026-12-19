// 二次逐笔核账，与主检验独立。按每天的登记日、成交和收盘重建持仓、现金与净值，
// 再核对补证前后是否出现任何数值或严格结论变化。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {plan,arms,pack,input,tradingHistory,history} from './stock-trend-input.mjs';
import {readExchange,confirmSupplement} from './stock-trend-exchange.mjs';
import {readCalendar,confirmCalendar} from './stock-trend-calendar.mjs';
import {digest} from './stock-comparison-data.mjs';
import {groups,cached} from './stock-trend-replay.mjs';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';

const correction=readExchange(),calendar=readCalendar();
const key=digest([plan,digest(correction),digest(calendar.meta),...['./stock-trend-audit.mjs','./stock-trend-input.mjs',
  './stock-trend-exchange.mjs','./stock-trend-calendar.mjs',
  '../../src/services/stock-halt-sources.js','../../src/services/stock-halt-calendar.js']
  .map(p=>readFileSync(new URL(p,import.meta.url),'utf8').replace(/\r\n/g,'\n'))]);
const file=g=>new URL('../../.probe/stock-trend-checks/'+key+'-'+g+'.json.gz',import.meta.url);
export const checked=g=>JSON.parse(gunzipSync(readFileSync(file(g)),{maxOutputLength:8*1024*1024}));

function ledger(d,k,original,terminals,start=0,end=d.dates.length){
  const dates=d.dates.slice(start,end);
  const report=BT.simulate(d,plan.arms[k],start,end,{details:true});
  for(const f of ['equity','pct','mdd','costs','fees','averageExposurePct','missingDays','haltedAt']){
    if(f in original)assert.deepEqual(report[f],original[f]);
  }
  const {fills,curve,review}=report;
  const fillHash=digest(fills.map(f=>[f.day,f.signalDay,f.secid,f.side,f.price,f.shares,f.fee,f.slippage,f.impact]));
  if(original.fillHash)assert.equal(fillHash,original.fillHash);
  const shares=new Map(),prices=new Map(),register=new Map(),exposure=[];
  let cash=d.principal,dividends=0,bonus=0,events=0;
  const moves={};
  for(const [i,day] of dates.entries()){
    for(const event of d.events)if(event.exDate===day){
      const entitled=register.get(event.id);
      if(!entitled)continue;
      const id=event.secid,qty=shares.get(id)||0;
      const add=Math.floor(Math.min(entitled,qty)*(event.shareRatio/10));
      const paid=L.round2(event.cashPerShare*entitled);
      shares.set(id,qty+add);
      dividends+=paid;bonus+=add;events++;cash=L.round2(cash+paid);
    }
    for(const f of fills)if(f.day===day){
      const id=f.secid,buy=f.side==='buy',qty=shares.get(id)||0;
      assert.ok(buy?!qty:qty===f.shares);
      shares.set(id,buy?f.shares:0);
      // 成交单的费用仅显示到分。现金按未舍入的总支出或总收入结算后再舍入。
      const {rate,min,taxRate,transferRate}=d.cfg.fees,amount=f.price*f.shares;
      const commission=Math.max(min,amount*rate),tax=buy?0:amount*taxRate,transfer=amount*transferRate;
      assert.equal(f.fee,L.round2(commission+tax+transfer));
      const delta=buy?-(amount+commission+transfer):amount-commission-tax-transfer;
      cash=Math.max(0,L.round2(cash+delta));
      if(buy&&k==='trend'){
        const mode=f.reason.includes('回调')?'rebound':f.reason.includes('尚未转正')?'damp':f.prediction.trend.rising?'rising':'other';
        moves[mode]=(moves[mode]||0)+1;
      }
    }
    for(const event of d.events)if(event.recordDate===day)register.set(event.id,shares.get(event.secid)||0);
    for(const s of d.series)if(s.samples[start+i].bar)prices.set(s.secid,s.samples[start+i].bar.c);
    let value=0;
    for(const [id,n]of shares)if(n)value+=n*prices.get(id);
    assert.equal(L.round2(value+cash),curve[i].equity,day+' '+k+' 现金与收盘持仓不平 '+(value+cash-curve[i].equity));
    exposure.push(100*value/curve[i].equity);
  }
  assert.equal(L.round4(exposure.reduce((s,x)=>s+x,0)/exposure.length),report.averageExposurePct);
  assert.equal(L.round2(dividends),report.costs.cashDividend);
  assert.equal(bonus,report.costs.bonusShares);
  assert.equal(events,report.costs.distributions);
  // 期末缺失不强平。将仍持有的缺价证券全部记零作为额外极端情景。
  const stale=terminals.filter(([id,last])=>shares.get(id)>0&&last<report.to).map(([secid,last])=>({
    secid,last,shares:shares.get(secid),close:prices.get(secid),
    writeOff:L.round4(100*shares.get(secid)*prices.get(secid)/d.principal)}));
  const episode=(start,end)=>{
    const i=dates.indexOf(start),j=dates.indexOf(end);
    if(i<=0||j<i)return null;
    return {before:dates[i-1],from:start,to:end,days:j-i+1,
      initial:L.round4(exposure[i-1]),mean:L.round4(exposure.slice(i,j+1).reduce((s,n)=>s+n,0)/(j-i+1)),
      contribution:L.round4(100*(curve[j].equity-curve[i-1].equity)/d.principal)};
  };
  const audit={review,stale,moves,fillHash,averageExposurePct:report.averageExposurePct,
    episodes:[episode('2024-09-24','2024-10-08'),episode('2025-06-03','2025-08-29')].filter(Boolean)};
  if(original.fillHash)return audit;
  const {costs,fees,buys,blockedBy,winPct}=report;
  return {...audit,costs,fees,buys,winPct,blockedBy:blockedBy.slice(0,3)};
}

function recheck(d,row,terminals){
  const prior={},windows=row.windows.map(()=>({}));
  for(const k of arms.slice(1)){
    const check=BT.rolling(d,plan.arms[k],false);
    for(const field of ['passed','completed','wins','meanExcess'])assert.equal(check[field],row.validation[k][field]);
    prior[k]=check.review;
    for(const [i,w]of check.windows.entries()){
      for(const [name,r]of [['control',w.baseline],[k,w.candidate]]){
        for(const f of ['pct','mdd','sells','haltedAt','missingDays'])assert.equal(r[f],row.windows[i][name][f]);
        if(windows[i][name])assert.deepEqual(windows[i][name].review,r.review);
        windows[i][name]={review:r.review,...(name!=='control'?{audit:w.review}:{})};
      }
      assert.equal(w.passed,row.windows[i][k].passed);
    }
  }
  for(const [j,[start,end]]of plan.rolling.entries()){
    for(const k of arms){
      const detail=ledger(d,k,row.windows[j][k],terminals,start,end);
      assert.deepEqual(windows[j][k].review,detail.review);
      Object.assign(windows[j][k],detail);
    }
  }
  return {prior,windows};
}

function scale(d,money){
  const z={...d,principal:money};
  return pack(k=>{
    const r=BT.simulate(z,plan.arms[k],0,z.dates.length);
    return {pct:r.pct,mdd:r.mdd,halt:!!r.haltedAt,cost:r.costs.impact,sells:r.sells,complete:r.review.complete};
  });
}

function verifyGroup(g){
  const raw=tradingHistory(g),original=cached(g);
  const sse=g>=20?raw.sse:confirmSupplement(correction,g,raw);
  const sz=g>=20?[]:confirmCalendar(calendar,g,raw);
  const extended={...raw,records:[...raw.records,...sse,...sz]};
  const runs=original.periods.map(({row})=>{
    const w=row.w,d=BT.prepare(input(extended,g,w));
    const annual=pack(k=>ledger(d,k,row.annual[k],original.meta.terminals));
    if(w===3)return {annual};
    const validation=recheck(d,row,original.meta.terminals);
    const capital=history(g)?null:Object.fromEntries([100000,5000000,10000000].map(n=>[n,scale(d,n)]));
    return {annual,...validation,capital};
  });
  const result={base:digest(original),sse,sz,runs};
  mkdirSync(new URL('.',file(g)),{recursive:true});
  if(existsSync(file(g)))assert.equal(digest(checked(g)),digest(result));
  else writeFileSync(file(g),gzipSync(JSON.stringify(result)),{flag:'wx'});
  console.log('复核 G'+g,'补证',sse.length+sz.length,'段','趋势版通过',runs.filter(x=>x.prior?.trend.passed).length);
}

export async function auditAll(requested=groups,resume=false){
  const queue=requested.filter(g=>!(resume&&existsSync(file(g))));
  async function next(){
    while(queue.length){
      const g=queue.shift();assert.ok(groups.includes(g));
      await new Promise((done,fail)=>{
        const worker=new Worker(new URL(import.meta.url),{workerData:{trendAudit:g}});
        let ok=false;
        worker.once('message',()=>{ok=true;});worker.once('error',fail);
        worker.once('exit',n=>ok&&!n?done():fail(Error('核对失败 G'+g)));
      });
    }
  }
  await Promise.all([next(),next(),next()]);
}
if(!isMainThread&&workerData?.trendAudit!=null){
  verifyGroup(workerData.trendAudit);
  parentPort.postMessage(true);
}else if(isMainThread&&process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const req=process.argv.slice(2).filter(v=>/^\d+$/.test(v)).map(Number);
  await auditAll(req.length?req:groups,process.argv.includes('--resume'));
}
