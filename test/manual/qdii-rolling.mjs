// 用固定公开样本逐日重放后台留存。没有历史实际披露时刻，所有披露时间均是假设。
// 仅作验证，不在留出组上选择阈值、拟合方案或交易规则。不能作为真实留存样本。
// node --no-warnings test/manual/qdii-rolling.mjs [--cached 已保存的公开输入.json]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { cohorts,dataset } from '../../scripts/qdii-benchmark.mjs';
import { analyze,calendarOf,clock,dayKey,VERSION } from '../../lib/quant/qdii.js';
import { metrics,bucket } from '../../lib/quant/qdii-fit.js';

const sha=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const kinds=['pendingNav','nextNav'];
const key=e=>[e.code,e.date,e.kind].join('/');
const signal=({code,date,kind,at,through,trainedThrough,base,bands,version,n,probs,prior,qualified,expected,proxy,errorBand})=>
  sha([code,date,kind,at,through,trainedThrough,base,bands,version,n,probs,prior,qualified,expected,proxy,errorBand]);
const count=(o,label)=>{o[label]=(o[label]||0)+1;};
const round=n=>Math.round(n*1e6)/1e6;
const accuracy=(v,y)=>Number(v.indexOf(Math.max(...v))===y);
const loss=(v,y)=>v.reduce((s,p,k)=>s+(p-Number(k===y))**2,0);

// 固定 240 个决策日，跨基金按共同交易日成块重抽。未发信号的日期照样进入日历。
export function paired(rows,dates,pending) {
  if (!rows.length) return {};
  const byDay=new Map(dates.map(d=>[d,[0,0,0]]));
  for (const r of rows) {
    const totals=byDay.get(r.date);
    const base=pending?Number(bucket(r.proxy,r.bands)===r.label):accuracy(r.prior,r.label);
    totals[0]++;
    totals[1]+=accuracy(r.probs,r.label)-base;
    totals[2]+=pending?Math.abs(r.y-r.proxy)-Math.abs(r.y-r.expected):loss(r.prior,r.label)-loss(r.probs,r.label);
  }
  const days=Array.from(byDay.values()), trials=[];
  let seed=292171;
  for(let k=0;k<1000;k++){
    let n=0,hit=0,error=0;
    for(let i=0;i<dates.length;i+=5){
      seed=(1664525*seed+1013904223)>>>0;
      const start=Math.floor(seed/2**32*dates.length);
      for(let j=0;j<5&&i+j<dates.length;j++) {
        const v=days[(start+j)%dates.length];
        n+=v[0]; hit+=v[1]; error+=v[2];
      }
    }
    if(n) trials.push([hit/n,error/n]);
  }
  const ci=k=>{
    const v=trials.map(r=>r[k]).sort((a,b)=>a-b);
    return [0.025,0.975].map(p=>round(v[Math.ceil(p*v.length)-1]));
  };
  return {activeDays:days.filter(d=>d[0]>0).length,nonemptyTrials:trials.length,
    reference:pending?'currency-adjusted proxy':'training frequency',
    hitDifference95:ci(0),...(pending?{maeReduction95:ci(1)}:{brierReduction95:ci(1)})};
}

// 只向模型提供 D−1 或更早的收盘价。当日仅提供已开市这一位信息，不暴露真实收盘值。
export function asOf(source,profile,sessions,i,lag,closing=false) {
  const date=sessions[i], at=clock(date,closing?'20:31':'10:16');
  const permitted=sessions[i-lag];
  assert.ok(permitted && permitted<date && [1,2].includes(lag));
  const fund=source.funds.find(f=>f.profile.code===profile.code);
  const points=fund.points.filter(v=>v.d<=permitted).slice(-320);
  const quotes={};
  for(const k of ['cn',...profile.keys]){
    const candles=source.quotes[k].candles.filter(v=>v.d<date).slice(-320);
    if(k==='cn') candles.push({d:date,c:candles.at(-1).c,availableAt:at-1000});
    quotes[k]={candles,updatedAt:at-1000};
  }
  assert.equal(dayKey(at),date);
  return {profile,points,quotes,at};
}

export function replay(source,settings,lag,decisions=240,progress=()=>{}){
  assert.ok([1,2].includes(lag)&&Number.isSafeInteger(decisions)&&decisions>=1&&decisions<=240);
  const sessions=calendarOf(source.quotes.cn,source.at);
  const start=sessions.length-decisions-3;
  assert.ok(start>=320);
  const dates=sessions.slice(start,-3);
  const byKind=Object.fromEntries(kinds.map(k=>[k,{rows:[],skips:{},display:0}]));
  const byCode={};
  let snapshots=0,rechecked=0;
  for(const {profile,points:full} of source.funds) {
    const actual=new Map(full.map(v=>[v.d,v]));
    let previous={};
    const saved=new Map();
    for(let i=start;i<sessions.length;i++){
      const terminal=i>=sessions.length-3, date=sessions[i];
      const input=asOf(source,profile,sessions,i,lag,terminal);
      const out=analyze({...input,bands:settings,previous});
      assert.equal(out.summary.session,date);
      assert.equal(new Set(out.ledger.map(key)).size,out.ledger.length);
      for(const kind of kinds){
        const run=out.summary[kind], current=out.ledger.find(e=>e.kind===kind&&e.date===date);
        if(terminal){assert.ok(!current);continue;}
        const book=byKind[kind];
        if(!current){count(book.skips,run.note);assert.equal(run.current,null);continue;}
        assert.ok(current.status==='open' && current.at===input.at && current.through===sessions[i-1]
          && current.trainedThrough<=sessions[i-lag] && current.version===VERSION);
        assert.equal(current.qualified,run.history.passed);
        assert.equal(Boolean(run.current),current.qualified);
        if(run.current){book.display++;assert.equal(signal(run.current),signal(current));}
        assert.equal(current.base,sessions[i-(kind==='pendingNav'?2:0)]);
        if(kind==='pendingNav'){
          assert.equal(input.points.at(-1).d,sessions[i-2]);
          assert.equal(current.target,sessions[i-1]);
        }else assert.ok(!current.target);
        assert.ok(!saved.has(key(current)));
        saved.set(key(current),{signature:signal(current),target:sessions[i+(kind==='pendingNav'?-1:1)]});
      }
      assert.equal(out.ledger.length,saved.size,'存在遗漏或重复的留存');
      // 逐日验证修订、首次观测与冻结值。目标日期可在下一交易日确认，原预测不可改。
      for(const e of out.ledger){
        const record=saved.get(key(e));
        assert.equal(signal(e),record.signature);
        if(e.target) assert.equal(e.target,record.target);
        if(record.closed) assert.equal(sha(e),record.closed);
        if(e.status==='settled'){
          assert.ok(e.at<e.firstSeen && e.firstSeen<=e.closedAt && e.closedAt<=input.at);
          assert.equal(e.y,Number(actual.get(e.target).pct));
          assert.equal(e.label,bucket(e.y,settings));
          assert.equal(e.firstSeen,clock(sessions[sessions.indexOf(e.target)+lag],
            sessions.indexOf(e.target)+lag>=sessions.length-3?'20:31':'10:16'));
        }
        if(e.status!=='open') record.closed=sha(e);
        if(e.date!==date) rechecked++;
      }
      // 序列化后才进入次日，相当于每次都从保存的策略状态重新加载。
      previous=JSON.parse(JSON.stringify({ledger:out.ledger,observations:out.observations}));
      snapshots++;
    }
    byCode[profile.code]={};
    for (const kind of kinds){
      const group=previous.ledger.filter(q=>q.kind===kind);
      const visible=group.filter(q=>q.qualified&&q.status==='settled');
      byCode[profile.code][kind]={retained:group.length,displayed:group.filter(q=>q.qualified).length,
        settled:group.filter(q=>q.status==='settled').length,displayedSettled:metrics(visible,kind)};
      byKind[kind].rows.push(...group);
    }
    progress({lag,fundsDone:Object.keys(byCode).length});
  }
  const out={lag,days:dates.length,from:dates[0],through:dates.at(-1),verifyThrough:sessions.at(-1),
    snapshots,rechecked,attempts:dates.length*source.funds.length,byCode};
  for (const kind of kinds){
    const {rows,skips,display}=byKind[kind];
    assert.equal(display,rows.filter(r=>r.qualified).length);
    assert.equal(rows.length+Object.values(skips).reduce((a,b)=>a+b,0),out.attempts);
    const settled=rows.filter(r=>r.status==='settled').sort((a,b)=>a.date.localeCompare(b.date));
    const excluded={};
    for(const r of rows)if(r.status==='excluded')count(excluded,r.reason);
    const summary=v=>({...metrics(v,kind),...paired(v,dates,kind==='pendingNav')});
    const visible=settled.filter(v=>v.qualified);
    out[kind]={retained:rows.length,displayed:display,skips,excluded,open:rows.filter(r=>r.status==='open').length,
      allSettled:summary(settled),displayedSettled:summary(visible),windows:Array.from({length:3},(_,i)=>{
        const ds=dates.slice(Math.floor(dates.length*i/3),Math.floor(dates.length*(i+1)/3));
        return {from:ds[0],through:ds.at(-1),displayedSettled:metrics(visible.filter(e=>ds.includes(e.date)),kind)};
      })};
  }
  return out;
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const {holdout}=JSON.parse(fs.readFileSync(new URL('../../docs/verification/qdii-v2.41.0.json',import.meta.url)));
  const args=process.argv.slice(2);
  assert.ok(!args.length||(args.length===2&&args[0]==='--cached'));
  const input=args.length?JSON.parse(fs.readFileSync(args[1])):await dataset('holdout',holdout.through);
  assert.equal(input.cohort,'holdout');
  assert.deepEqual(input.funds.map(f=>f.profile.code),cohorts.holdout);
  const hash=sha([input.funds,input.quotes]);
  assert.equal(hash,holdout.sourceHash,'上游数据或基金资料变化，不能与封存样本混用');
  assert.equal(input.through,holdout.through);
  assert.equal(input.at,clock(holdout.through)+86400000);
  const report={version:VERSION,sourceHash:hash,through:input.through,simulatedDisclosure:true,
    fixedBands:holdout.bands,window:320,blockDays:5,blockTrials:1000,scenarios:[]};
  for(const lag of [2,1]) report.scenarios.push(replay(input,holdout.bands,lag,240,
    p=>console.error('lag='+p.lag+' completed='+p.fundsDone)));
  console.log(JSON.stringify(report,null,2));
}
