// 追加的盲测和偏差核对。在持仓停牌日沿用账本估值，并保留严格的缺价标记。
// 日期范围、选股及替换条件见同日封存的 challenge 档案。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import BT from '../../src/services/paper-backtest.js';
import {members,digest} from './stock-comparison-data.mjs';
import {readCache} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {list as firstList,readPool} from './stock-rolling-pool.mjs';
import {verifyPlan} from './stock-rolling-plan.mjs';
import {compareHalf,verifyChallenge} from './stock-rolling-half.mjs';
import {readEarly,names} from './stock-rolling-early.mjs';
import {readSecond} from './stock-rolling-second.mjs';
import {inputFor,compare,panel,pooled,validate,describe,rollingStats} from './verify-stock-rolling.mjs';

const archive=new URL('../../docs/verification/stock-rolling-extra-20261219.json',import.meta.url);
const fixed=verifyPlan(), proposal=verifyChallenge();
const average=a=>Math.round(a.reduce((s,v)=>s+v,0)/a.length*1e6)/1e6;
const view = v=>({pct:v.pct,mdd:v.mdd,halt:!!v.haltedAt,missing:v.missingDays,sells:v.sells});
const trial = (d,full=false)=>compareHalf(()=>{
  const r=BT.simulate(d,fixed.rules,0,d.dates.length);
  return { ...view(r), ...(!full ? {pass:BT.rolling(d,fixed.rules,false).passed} : {}) };
});

const changeLog=[
  ['1.600396','2023-04-24','*ST金山'],['1.600396','2024-06-05','华电辽能'],
  ['0.000809','2024-04-29','*ST和展'],['0.000809','2025-04-25','和展能源'],
  ['0.000820','2025-04-30','*ST节能'],['0.000877','2026-12-04','ST天山'],
];
const pastLog=[
  ['0.002450','2019-01-23','ST康得新'], ['1.600518','2019-05-21','ST康美'],
  ['0.300156','2020-07-14','神雾退'],
];
export function timeline(input,early) {
  const log=early ? pastLog : changeLog;
  const initial=early ? '2017-08-28' : '2022-01-01';
  const dates=[initial,...new Set(log.map(r=>r[1])),...(early?['2020-08-24']:[])].sort();
  const before={'0.000820':'神雾节能','0.000877':'天山股份','1.600396':'金山股份','0.000809':'铁岭新城'};
  const snapshots=dates.filter(d=>d<=input.end).map(date=>({
    date, at:Date.parse(date+'T09:00:00+08:00'),
    items:input.stocks.map(s=>{
      const secid=s.secid;
      const name=log.findLast(([id,d])=>id===secid&&d<=date)?.[2] ?? before[secid] ?? s.name;
      const growth=secid.startsWith('0.30') && date>='2020-08-24' && secid!=='0.300156';
      const ratio=/ST/i.test(name) ? .05 : growth ? .2 : .1;
      return {secid,name,ratio};
    }),
  }));
  assert.ok(snapshots[0].date<=input.index.at(-input.days-1).d);
  // 原系统特征有效性检查的板块上限固定。早期创业板从严按 10% 过滤，撮合按上方日期切换。
  const stocks=input.stocks.map(s=>({...s,boardLimit:early ? .1 : s.ratio}));
  return {...input,snapshots,stocks};
}

export function source(g) {
  if(g>=12)return {...readSecond(),ids:proposal.groups[g]};
  if(g>=10){
    const {market,stocks,events}=readEarly(), ids=proposal.groups[g];
    assert.deepEqual(ids,names(g).map(s=>s.secid));
    return {data:{market:{bars:market},stocks},events,ids};
  }
  if(g>=6)return {...readPool(),ids:firstList(g)};
  const old=readCache();
  return {data:g>=3?old.holdout:old.development,events:readActions().events,ids:members(g)};
}

function run(label,groups) {
  const early=label==='early', changes=label==='historicalNames';
  const rows=[],continuous=[],dayMap=new Map(),inputDigest={};
  for(const g of groups) {
    const data=source(g);
    inputDigest[g]=digest(data);
    for (let w=0;w<=3;w++) {
      const full=w===3;
      let input=inputFor(data,full?0:(2-w)*250,full?750:250);
      if (early || changes) input=timeline(input,early);
      if(early) input.cfg={...input.cfg,fees:proposal.earlyFees};
      const d=BT.prepare(input);
      const annual=compare(d,undefined,true);
      const half=trial(d,full);
      const r={g,w,from:d.dates[0],to:input.end,included:d.series.length,missing:d.gaps,
        omitted:d.omitted.map(s=>s.secid),events:input.events.filter(e=>e.exDate>=d.dates[0]).length,
        ...annual,half};
      if (full) {continuous.push(r);continue;}
      r.panel=panel(d,dayMap);
      r.validation={enhanced:validate(d,'enhanced'),multi:validate(d,'multi')};
      const fees={...input.cfg.fees,slippageBps:15};
      r.stress=compare({...d,cfg:{...input.cfg,fees}});
      if(early) r.fixedCosts=compare({...d,cfg:fixed.costs});
      else r.transfer=compare({...d,cfg:{...input.cfg,fees:{...input.cfg.fees,transferRate:.00001}}});
      rows.push(r);
      console.log(g,w,r.enhanced.pct,r.multi.pct,r.control.pct,r.half.pct,r.validation.enhanced.passed);
    }
  }
  const summary = {annual:describe(rows),continuous:describe(continuous),
    stress:describe(rows.map(r=>r.stress)),
    fees:describe(rows.map(r=>r.fixedCosts || r.transfer)),
    enhanced:rollingStats(rows.map(r=>r.validation.enhanced)),multi:rollingStats(rows.map(r=>r.validation.multi)),
    ...pooled(dayMap)};
  const test = {mean:average(rows.map(r=>r.half.pct)),drawdown:average(rows.map(r=>r.half.mdd)),
    worstDrawdown:Math.max(...rows.map(r=>r.half.mdd)),halted:rows.filter(r=>r.half.halt).length,
    passed:rows.filter(r=>r.half.pass).length, continuousMean:average(continuous.map(r=>r.half.pct))};
  const ref=summary.annual.enhanced;
  const accepted=test.mean>ref.mean && test.continuousMean>summary.continuous.enhanced.mean
    && test.drawdown<=ref.drawdown+.25 && test.worstDrawdown<=ref.worstDrawdown
    && test.halted<=ref.halted && test.passed>=summary.enhanced.passed;
  return {inputDigest,rows,continuous,summary,trial:{...test,accepted}};
}

if (!isMainThread && workerData?.study) {
  parentPort.postMessage(run(workerData.study,workerData.groups));
} else if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const families={early:[10,11],second:[12,13,14],historicalNames:[1,2,3,4,5],first:[6,7,8]};
  const data={plan:digest(proposal)};
  for(const names of [['early','second'],['historicalNames','first']]) {
    const rows=await Promise.all(names.map(study=>new Promise((resolve,reject)=>{
      const worker=new Worker(new URL(import.meta.url),{workerData:{study,groups:families[study]}});
      worker.once('message',resolve);
      worker.once('error',reject);
      worker.once('exit',code=>reject(new Error(study+' 未返回结果，退出码 '+code)));
    })));
    names.forEach((label,i)=>data[label]=rows[i]);
  }
  data.replace=data.early.trial.accepted && data.second.trial.accepted;
  const json=JSON.stringify(data);
  if(process.argv[2]==='--record') writeFileSync(archive,json+'\n',{flag:'wx'});
  else assert.equal(digest(JSON.parse(json)),digest(JSON.parse(readFileSync(archive,'utf8'))));
  console.log('追加检验',digest(data),'是否替换',data.replace);
}
