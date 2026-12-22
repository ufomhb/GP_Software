// 每日开仓次数的额外试验。只读历史副本，不推荐、写回或自动选择任何档位。
// 同档四个引擎使用相同的单股预算和每日上限。明确区分原三笔与五笔档的技术评分。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {digest} from './stock-comparison-data.mjs';
import {input,tradingHistory,plan,sealedPlan,pack} from './stock-trend-input.mjs';
import {groups,cached} from './stock-trend-replay.mjs';
import {checked} from './stock-trend-audit.mjs';
import {mean,round,sum} from './stock-trend-paired.mjs';
import Q from '../../src/services/paper-quant.js';
import Trial from '../../src/services/stock-budget-trials.js';
import BT from '../../src/services/paper-backtest.js';

const settings={
  split:{maxBuys:5,budgetPct:3,riskBps:6,exposurePct:100},
  capped:{maxBuys:5,budgetPct:4,riskBps:8,exposurePct:80},
  fast:{maxBuys:5,budgetPct:5,riskBps:10,exposurePct:100},
};
assert.deepEqual(settings,Trial.settings);
const keys=Object.keys(settings);
const map=fn=>Object.fromEntries(keys.map(k=>[k,fn(k)]));
const rules=map(key=>pack(k=>{
  const v={...plan.arms[k],...settings[key]};
  if(k==='control')delete v.riskBps;
  assert.deepEqual(Q.settings(v),v);
  return v;
}));
const root=new URL('../../',import.meta.url);
const proposal={plan:digest(sealedPlan),settings,keys,groups,
  purpose:'检验每日买入 3 笔上限对急涨捕捉的影响。五笔等日预算、五笔较小单笔和五笔原单笔。优先比较原三笔与同档增强版。仅作额外研究，不按结果换默认参数。',
  caution:'已查看部分每日五笔原预算结果。三档均属于追加研究。补测 G20–22 尚未查看。'};
const spec=new URL('docs/verification/stock-trend-budget-plan-20261219.json',root);
if(isMainThread&&process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]==='--record')
  writeFileSync(spec,JSON.stringify({recordedAt:new Date().toISOString(),...proposal},null,2)+'\n',{flag:'wx'});
export const schedule=JSON.parse(readFileSync(spec));
const {recordedAt,...fixed}=schedule;assert.deepEqual(fixed,proposal);
const seed=digest([schedule,readFileSync(new URL('src/services/stock-budget-trials.js',root),'utf8').replace(/\r\n/g,'\n'),readFileSync(new URL(import.meta.url),'utf8').replace(/\r\n/g,'\n')]);
const path=g=>new URL('.probe/stock-trend-budgets/'+seed+'-'+g+'.json',root);
export function budgetData(g,base,ledger){
  const v=JSON.parse(readFileSync(path(g)));
  assert.equal(v.base,base);assert.equal(v.ledger,ledger);
  return v.rows;
}
function thin(x){
  return {pct:x.pct,mdd:x.mdd,halt:!!x.haltedAt,buys:x.buys,sells:x.sells,missing:x.missingDays,
    verified:x.review.complete,stress:x.review.stressMdd};
}
function period(d,z,k,refs){
  const selected=rules[k];
  const all=pack(a=>thin(BT.simulate(d,selected[a],0,d.dates.length)));
  if(z.w===3)return {all};
  const validation=Object.fromEntries(['trend','breadth'].map(a=>{
    const v=BT.rolling(d,selected[a],false);
    return [a,{wins:v.wins,passed:v.passed,all:v.passed&&v.wins===3,review:v.review,
      summary:v.windows.map(x=>[x.candidate.pct,x.candidate.mdd,x.baseline.pct,x.baseline.mdd,x.passed,x.review.passed])}];
  }));
  const fees={...d.cfg.fees,slippageBps:15};
  const stressed=thin(BT.simulate({...d,cfg:{...d.cfg,fees}},selected.trend,0,d.dates.length));
  const rolling=Array.from({length:plan.stability.starts},(_,i)=>{
    const start=plan.stability.step*i;
    return thin(BT.simulate(d,selected.trend,start,start+plan.stability.days));
  });
  const check=Trial.compare(d,refs,plan.arms.trend,settings[k]);
  for(const [arm,x]of Object.entries(check.results)){
    assert.equal(x.pct,all[arm].pct);
    assert.equal(x.mdd,all[arm].mdd);
  }
  assert.equal(check.matched.wins,validation.trend.wins);
  assert.equal(check.matched.passed,validation.trend.passed);
  assert.deepEqual(check.matched.review,validation.trend.review);
  return {all,validation,stressed,rolling,fixed:check.fixed};
}
function compute(g){
  const raw=tradingHistory(g),main=cached(g),proof=checked(g);
  assert.equal(digest(main),proof.base);
  const combined={...raw,records:[...raw.records,...proof.sse,...proof.sz]};
  const rows=main.periods.map(({row})=>{
    const d=BT.prepare(input(combined,g,row.w));
    const control=BT.simulate(d,plan.arms.trend,0,d.dates.length);
    assert.equal(control.pct,row.annual.trend.pct);
    assert.equal(control.mdd,row.annual.trend.mdd);
    const refs=row.windows?.map((w,i)=>({from:w.from,to:w.to,
      baseline:{...w.control,...proof.runs[row.w].windows[i].control}}));
    return {g,w:row.w,index:row.index,default:thin(control),...map(k=>period(d,row,k,refs))};
  });
  const result={base:proof.base,ledger:digest(proof),rows};
  mkdirSync(new URL('.',path(g)),{recursive:true});
  // JSON 将舍入后的 -0 保存成 0。与原始输出使用同一序列化口径，其余字段逐项严格比对。
  if(existsSync(path(g)))assert.deepEqual(budgetData(g,result.base,result.ledger),JSON.parse(JSON.stringify(rows)));
  else writeFileSync(path(g),JSON.stringify(result),{flag:'wx'});
  console.log('预算 G'+g,keys.map(k=>mean(rows.slice(0,3),v=>v[k].all.trend.pct)));
}
function score(data){
  return {n:data.length,pct:mean(data,x=>x.pct),mdd:mean(data,x=>x.mdd),
    positive:data.filter(x=>x.pct>0).length,buys:mean(data,x=>x.buys),halt:data.filter(x=>x.halt).length,
    max:Math.max(...data.map(x=>x.mdd)),worst:Math.min(...data.map(x=>x.pct)),complete:data.filter(x=>x.verified).length};
}
export function budgetSummary(pools){
  const all=pools.flatMap(p=>budgetData(p.meta.g,p.meta.replay,p.meta.ledger));
  const annual=all.filter(x=>x.w!==3),cont=all.filter(x=>x.w===3),rising=annual.filter(x=>x.index>0);
  return map(k=>{
    const validation=Object.fromEntries(['trend','breadth'].map(a=>{
      const v=annual.map(x=>x[k].validation[a]);
      return [a,{strict:sum(v,x=>+x.passed),review:sum(v,x=>+x.review.passed),wins:sum(v,x=>x.wins),
        verifiedWins:sum(v,x=>x.review.wins),all:sum(v,x=>+x.all),verifiedAll:sum(v,x=>+x.review.all)}];
    }));
    const ref=annual.map(x=>x[k].fixed);
    validation.fixed={strict:sum(ref,x=>+x.passed),review:sum(ref,x=>+x.review.passed),wins:sum(ref,x=>x.wins),
      verifiedWins:sum(ref,x=>x.review.wins),all:sum(ref,x=>+x.all),verifiedAll:sum(ref,x=>+x.review.all)};
    const compare=fn=>({
      delta:mean(annual,x=>x[k].all.trend.pct-fn(x).pct),
      drawdown:mean(annual,x=>x[k].all.trend.mdd-fn(x).mdd),
      better:sum(annual,x=>+(x[k].all.trend.pct>fn(x).pct)),
      both:sum(annual,x=>+(x[k].all.trend.pct>fn(x).pct&&x[k].all.trend.mdd<=fn(x).mdd)),
    });
    return {annual:pack(a=>score(annual.map(x=>x[k].all[a]))),validation,
      rising:rising.length?pack(a=>score(rising.map(x=>x[k].all[a]))):null,
      continuous:pack(a=>score(cont.map(x=>x[k].all[a]))),stress:score(annual.map(x=>x[k].stressed)),
      stability:score(annual.flatMap(x=>x[k].rolling)),old:compare(x=>x.default),matched:compare(x=>x[k].all.breadth),
      worstDelta:round(Math.min(...annual.map(x=>x[k].all.trend.pct-x.default.pct)))};
  });
}

export async function budgetAll(requested=groups,resume=false){
  const queue=requested.filter(g=>!(resume&&existsSync(path(g))));
  async function next(){
    while(queue.length){
      const g=queue.shift();assert.ok(groups.includes(g));
      await new Promise((done,fail)=>{
        const w=new Worker(new URL(import.meta.url),{workerData:{budget:g}});
        let ok=false;
        w.once('error',fail);w.once('message',()=>{ok=true;});
        w.once('exit',n=>!n&&ok?done():fail(Error('预算复核中断 G'+g)));
      });
    }
  }
  await Promise.all([next(),next(),next()]);
}
if(!isMainThread&&workerData?.budget!=null){
  compute(workerData.budget);parentPort.postMessage(true);
}else if(isMainThread&&process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)&&process.argv[2]!=='--record'){
  const req=process.argv.slice(2).filter(s=>/^\d+$/.test(s)).map(Number);
  await budgetAll(req.length?req:groups,process.argv.includes('--resume'));
}
