// 把原始行情、同一批证券的信号和交易路径留在本地。归档只存汇总、对照和可核验的指纹。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {plan,pack,arms,input,tradingHistory,history} from './stock-trend-input.mjs';
import {digest} from './stock-comparison-data.mjs';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';
import S from '../../src/services/stock-strategy.js';

const old=key=>JSON.parse(readFileSync(new URL('../../docs/verification/stock-rolling'+key+'-20261219.json',import.meta.url)));
const prior=old(''),extra=old('-extra');
const labels={breadth:'enhanced',multi:'multi',control:'control'};
const round=n=>Math.round(n*1e6)/1e6;
const pick=(x,keys)=>Object.fromEntries(keys.map(k=>[k,x[k]]));
const net=x=>({pct:x.pct,mdd:x.mdd,sells:x.sells,missing:x.missingDays,halt:!!x.haltedAt});
const thin=x=>({...net(x),complete:x.review.complete,stress:x.review.stressMdd,verified:x.review.verified});
const index=(d,a,b)=>L.round4(100*(d.indexMap.get(d.dates[b-1]).c/d.indexMap.get(d.dates[a]).o-1));
const run=(d,k,a=0,b=d.dates.length)=>BT.simulate(d,plan.arms[k],a,b);

function verifyPrior(g,w,v){
  if(g===0||g>=15)return;
  const source=g>=12?extra.second:g>=10?extra.early:g===9?prior.large:g>=6?prior.additional:g>=3?prior.diagnostic:prior.development;
  const r=w===3?source.continuous.find(r=>r.g===g):source.rows.find(r=>r.g===g&&r.w===w);
  const annual=r.annual||r;
  for(const [k,label] of Object.entries(labels)){
    const actual=v.annual[k],ref=annual[label];
    const keys=['pct','mdd','fees','costs','buys','sells','missingDays','haltedAt','averageExposurePct'].filter(t=>t in ref);
    assert.ok(keys.length>=2);
    assert.deepEqual(pick(actual,keys),pick(ref,keys),'整段对照 G'+g+' w'+w+' '+label);
    if(w===3||k==='control')continue;
    const check=r.validation[label];
    assert.equal(v.validation[k].passed,check.passed);
    assert.equal(v.validation[k].wins,check.wins);
    for(const [j,x] of check.windows.entries()){
      const q=v.windows[j];
      assert.equal(q[k].passed,x.passed);
      assert.equal(q[k].excess,x.excess);
      assert.deepEqual(net(q[k]),net(x.candidate));
      assert.deepEqual(net(q.control),net(x.baseline));
    }
  }
}

const auditFields=['pct','mdd','missingDays','sells','haltedAt','review'];
function validation(d){
  const windows=[],summary={};
  for(const k of arms.slice(1)){
    const check=BT.rolling(d,plan.arms[k],false);
    assert.deepEqual(check.windows.map(w=>[d.dates.indexOf(w.from),d.dates.indexOf(w.to)+1]),plan.rolling);
    for(const [j,w]of check.windows.entries()){
      if(!windows[j]) windows.push({...pick(w,['from','to','days','index']),control:pick(w.baseline,auditFields)});
      assert.deepEqual(windows[j].control,pick(w.baseline,auditFields));
      assert.equal(w.passed,!w.issues.length);
      assert.equal(w.review.passed,!w.review.issues.length);
      windows[j][k]={...pick(w.candidate,auditFields),...pick(w,['excess','issues','passed','adequate']),audit:w.review};
    }
    summary[k]={...pick(check,['wins','completed','meanExcess','passed','issues','review']),all:check.passed&&check.wins===3};
  }
  return {validation:summary,windows};
}

function execution(d,k){
  const details=BT.simulate(d,plan.arms[k],0,d.dates.length,{details:true});
  const {curve,fills,blockedBy,missingQuotes,...result}=details;
  assert.equal(curve.at(-1).equity,result.equity);
  assert.equal(result.sells+result.buys,fills.length);
  assert.equal(result.missingDays,curve.filter(x=>x.estimated).length);
  for(const f of fills){
    assert.ok(f.signalDay<f.day&&f.bps>=d.cfg.fees.slippageBps);
    assert.ok(Math.abs((f.price-f.mid)*f.shares*(f.side==='buy'?1:-1)-f.impact-f.slippage)<.011);
    if(k!=='control'&&f.side==='buy'){
      assert.equal(f.prediction.version,S.version(plan.arms[k]));
      assert.ok(f.prediction.quality.through<f.signalDay&&f.prediction.through<f.signalDay);
      assert.ok(f.shares*f.price+f.fee<=d.principal*plan.arms[k].budgetPct/100+.01);
    }
  }
  for(const [field,total]of Object.entries({fee:result.fees,slippage:result.costs.slippage,impact:result.costs.impact})){
    assert.equal(L.round2(fills.reduce((s,t)=>s+t[field],0)),total);
  }
  const executions=fills.map(f=>[f.day,f.signalDay,f.secid,f.side,f.price,f.shares,f.fee,f.slippage,f.impact]);
  const entry=BT.entryCheck(d,fills);
  const resultDays=curve.map((p,i)=>round(100*(p.equity-(i?curve[i-1].equity:d.principal))/d.principal));
  assert.ok(Math.abs(resultDays.reduce((a,b)=>a+b,0)-result.pct)<.0006);
  const summary={...result,entry,fillHash:digest(executions)};
  return {summary,resultDays};
}

// 同一信号日只贡献一个截面。评分观望时各模型仍相互核对。
function signals(d){
  const x=BT.assessment(d),rows=new Map();
  const empty=()=>({n:0,up:0,hits:[0,0,0,0],bulls:[0,0,0,0],trueUp:[0,0,0,0],error:[0,0,0,0]});
  for(const s of d.series)for(const q of s.samples){
    const {prediction:p,previousPrediction:b,originalPrediction:m,referenceUp:r,outcome:t,signalDay:day}=q;
    if(!p?.ready||!q.active||!b?.ready||!m?.ready||!t)continue;
    if(!rows.has(day))rows.set(day,{day,rising:p.trend.rising,all:empty(),common:empty()});
    const z=rows.get(day);
    assert.equal(z.rising,p.trend.rising);
    assert.equal(p.day,day);
    assert.ok(p.through<day);
    if(p.quality.n)assert.ok(p.quality.through<day);
    else {assert.equal(p.quality.through,null);assert.equal(p.quality.passed,false);}
    const probs=[typeof r==='boolean'?Number(r):null,m.up,b.up,p.up];
    const y=Number(t.ret>0);
    for(const cell of [z.all,...(probs[0]==null?[]:[z.common])]){
      cell.n++;cell.up+=y;
      for(const [j,v] of probs.entries()){
        if(j===0&&cell===z.all)continue;
        const yes=Number(v>.5);
        cell.hits[j]+=Number(yes===y);
        cell.bulls[j]+=yes;
        cell.trueUp[j]+=yes*y;
        cell.error[j]+=(v-y)**2;
      }
    }
  }
  const byDay=[...rows.values()].sort((a,b)=>a.day.localeCompare(b.day));
  const at=b=>byDay.filter(z=>z.rising===b).reduce((n,z)=>n+z.common.n,0);
  assert.equal(at(true),x.regimes.rising.commonModel.n);
  assert.equal(at(false),x.regimes.other.commonModel.n);
  assert.equal(byDay.reduce((n,z)=>n+z.all.n,0),x.regimes.all.model.n);
  return {metrics:pick(x,['ready','pending','excluded','qualified','unavailable','regimes']),byDay};
}

function prices(d,fees){
  return {...d,cfg:{...d.cfg,fees:{...d.cfg.fees,...fees}}};
}
function period(g,w,raw) {
  const full=w===3, x=input(raw,g,w),d=BT.prepare(x);
  assert.equal(d.dates.length,x.days);
  assert.equal(d.dates.at(-1),x.end);
  assert.ok(d.useIndex&&d.trend);
  const results=pack(k=>execution(d,k));
  const annual=pack(k=>results[k].summary);
  const row={g,w,from:d.dates[0],to:x.end,index:index(d,0,d.dates.length),universe:raw.ids.length,
    count:d.series.length,omitted:d.omitted.map(z=>z.secid),gaps:d.gaps,
    events:x.events.filter(e=>e.exDate>=d.dates[0]).length,annual};
  if(!full) Object.assign(row,validation(d));
  verifyPrior(g,w,row);
  if(full)return {row};
  const {metrics,byDay}=signals(d);
  const paths=d.dates.map((day,i)=>[day,...arms.map(k=>results[k].resultDays[i])]);
  const stress={};
  for(const bps of plan.stressBps) stress[bps]=pack(k=>thin(run(prices(d,{slippageBps:bps}),k)));
  if(!history(g))stress.transfer=pack(k=>thin(run(prices(d,{transferRate:.00001}),k)));
  const stability=[];
  for(let i=0;i<plan.stability.starts;i++){
    const a=i*plan.stability.step,b=a+plan.stability.days;
    stability.push({from:d.dates[a],to:d.dates[b-1],index:index(d,a,b),...pack(k=>thin(run(d,k,a,b)))});
  }
  const alt=[3,4,5,12].includes(g)?BT.prepare(input(raw,g,w,true)):null;
  const adjusted=alt?pack(k=>thin(run(alt,k))):stress.transfer;
  return {row:{...row,metrics,stress,...(adjusted?{adjusted}:{})},stability,byDay,paths};
}

export function computeGroup(g,progress=()=>{}){
  const raw=tradingHistory(g);
  const end=raw.data.market.bars.at(-1).d;
  const terminals=raw.data.stocks.filter(s=>raw.ids.includes(s.secid)&&(!s.bars.length||s.bars.at(-1).d<end))
    .map(s=>[s.secid,s.bars.at(-1)?.d||null]);
  const meta={g,ids:raw.ids,records:raw.records,terminals,hash:digest(raw)};
  const periods=[];
  for(let w=0;w<4;w++){
    const z=period(g,w,raw);
    periods.push(z);progress(z.row);
  }
  return {meta,periods};
}
