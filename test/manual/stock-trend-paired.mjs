// 相同交易日和同一市场冲击不能当作多次独立观察。先合并所有同日股票池，
// 再以交易日为单位做循环移动区块抽样。所有差值使用同一组抽样下标。
import assert from 'node:assert/strict';

export const round=(v,d=4)=>v==null?null:Math.round(v*10**d)/10**d;
export const sum=(rows,get=x=>x)=>rows.reduce((s,x)=>s+get(x),0);
export const mean=(rows,get=x=>x)=>rows.length?round(sum(rows,get)/rows.length):null;
const ratio=(a,n)=>n?round(100*a/n):null;
const seed=20261219;
export function blocks(n,length,draws,fn) {
  assert.ok(n>0&&length>0);
  let state=seed;
  const indices=new Uint32Array(n);
  for(let draw=0;draw<draws;draw++){
    for(let i=0;i<n;){
      state=(Math.imul(1664525,state)+1013904223)>>>0;
      const start=Math.floor(state*n/4294967296);
      for(let j=0;j<length&&i<n;j++)indices[i++]=(start+j)%n;
    }
    fn(indices);
  }
}
function bounds(xs){
  const sample=xs.filter(Number.isFinite).sort((a,b)=>a-b);
  if(!sample.length)return null;
  const at=p=>round(sample[Math.floor(p*(sample.length-1))]);
  return {lo:at(.025),hi:at(.975),n:sample.length};
}
const empty=()=>({n:0,up:0,hits:[0,0,0,0],bulls:[0,0,0,0],trueUp:[0,0,0,0],error:[0,0,0,0]});
function add(s,x){
  s.n+=x.n;s.up+=x.up;
  for(let i=0;i<4;i++){
    s.hits[i]+=x.hits[i];s.bulls[i]+=x.bulls[i];s.trueUp[i]+=x.trueUp[i];s.error[i]+=x.error[i];
  }
  return s;
}
function performance(s,i){
  const n=s.n,up=s.up,hit=s.hits[i],predictedUp=s.bulls[i],trueUp=s.trueUp[i],trueDown=hit-trueUp;
  assert.equal(hit,n-up-predictedUp+2*trueUp);
  return {n,up,predictedUp,trueUp,trueDown,positive:ratio(up,n),accuracy:ratio(hit,n),precision:ratio(trueUp,predictedUp),
    recall:ratio(trueUp,up),balanced:up&&n>up?round(50*(trueUp/up+trueDown/(n-up))):null,
    brier:n&&i?round(s.error[i]/n,6):null};
}
export function signalProfile(rows,arms) {
  const sample=field=>Object.fromEntries(['all','rising','other'].map(key=>{
    const selected=key==='all'?rows:rows.filter(r=>r.rising===(key==='rising'));
    const result=selected.reduce((s,x)=>add(s,x[field]),empty());
    return [key,Object.fromEntries(arms.flatMap((k,i)=>i||field==='common'?[[k,performance(result,i)]]:[]))];
  }));
  return {common:sample('common'),models:sample('all')};
}

export function paired(periods,arms,plan){
  const paths=new Map(),signals=new Map();
  for(const period of periods){
    for(const [date,...increment]of period.paths){
      if(!paths.has(date))paths.set(date,{n:0,values:[0,0,0,0]});
      const x=paths.get(date);
      x.n++;
      increment.forEach((v,j)=>x.values[j]+=v);
    }
    for(const {day,rising,common}of period.byDay){
      if(!signals.has(day))signals.set(day,{day,rising,common:empty()});
      const v=signals.get(day);
      assert.equal(v.rising,rising);
      add(v.common,common);
    }
  }
  const ordered=m=>[...m.keys()].sort().map(d=>m.get(d));
  const samples=ordered(signals),pnl=ordered(paths);
  assert.equal(pnl.length,plan.periods*plan.days);
  assert.ok(pnl.every(x=>x.n*plan.periods===periods.length));
  assert.equal(samples.length,plan.periods*(plan.days-1));
  const {signalBlockDays,profitBlockDays,repeats}=plan.uncertainty;
  const runs=arms.slice(0,3).map(()=>({pct:[],accuracy:[],precision:[],recall:[],balanced:[]}));
  const field=samples.map(x=>x.rising?x.common:null);
  // 保留非上升日的位置和间隔，不在抽样前拼接分散的上升段。
  blocks(samples.length,signalBlockDays,repeats,indices=>{
    const sample=empty();
    for(const i of indices)if(field[i])add(sample,field[i]);
    const t=performance(sample,3);
    runs.forEach((out,j)=>{
      const other=performance(sample,j);
      for(const k of ['accuracy','precision','recall','balanced'])
        out[k].push(t[k]==null||other[k]==null?null:t[k]-other[k]);
    });
  });
  // 净值增量除以初始本金，按 250 日折算。没有把重排后的序列当作重新执行的交易。
  const profits=pnl.map(x=>x.values.slice(0,3).map(v=>(x.values[3]-v)/x.n/plan.periods));
  blocks(profits.length,profitBlockDays,repeats,indices=>{
    const v=[0,0,0];
    for(const i of indices)for(let j=0;j<3;j++)v[j]+=profits[i][j];
    runs.forEach((out,j)=>out.pct.push(v[j]));
  });
  const estimate=signalProfile(samples.map(x=>({...x,all:x.common})),arms).common.rising;
  return {seed,days:pnl.length,signals:samples.length,rising:samples.filter(x=>x.rising).length,
    ...Object.fromEntries(runs.map((out,i)=>{
      const delta=sum(profits,p=>p[i]);
      assert.ok(Math.abs(delta-mean(periods,p=>p.row.annual.trend.pct-p.row.annual[arms[i]].pct))<.001);
      const x=estimate.trend,y=estimate[arms[i]];
      return [arms[i],Object.fromEntries(Object.keys(out).map(k=>[k,{
        delta:k==='pct'?round(delta):x[k]==null||y[k]==null?null:round(x[k]-y[k]),...bounds(out[k]),
      }]))];
    }))};
}
