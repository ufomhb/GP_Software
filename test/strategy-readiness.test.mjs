import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readiness, eveningCheckDue } from '../src/services/strategy-readiness.js';
import { createStrategyLog } from '../src/services/strategy-log.js';
import { createPushService } from '../src/services/push.js';
import { dateAddDays, prevTradingDay } from '../src/services/paper-automation.js';
import Paper from '../src/services/fund-paper-review.js';
import Signal from '../src/services/fund-add-signal.js';

const require = createRequire(import.meta.url);
const Q = require('../src/services/strategy-quant');
const at = (day,time) => Date.parse(day + 'T' + time + ':00+08:00');
const day = '2026-12-21';
const bands = {addBand:0.30,cutBand:0.30};
const codes = ['000001','000002'];
const push = createPushService({});
const report = d => ({
  source:'push', date:prevTradingDay(d), items:[],
  eval:{evaluatedAt:at(d,'20:25'),items:[{code:codes[0],evalDate:d,evalPct:0}]},
});

test('就绪检查只数正式特征及次日标签，逐项执行总量、三类和日期门槛',()=>{
  const dates=Array.from({length:32},(_,i)=>dateAddDays(day,i));
  const h={quantOnly:true,dates,
    factorsByDate:new Map(dates.map(d=>[d,new Map(codes.map(c=>[c,{ready:true,values:{}}]))])),
    navByCode:new Map(codes.map(c=>[c,new Map(dates.map((d,i)=>[dateAddDays(d,1),{pct:[-.3,0,.3][i%3]}]))])),
  };
  const check = extra => readiness({...h,...extra},bands);
  assert.deepEqual(check(),{rows:64,days:32,counts:{up:20,flat:22,down:22},minDays:32,ready:true});
  assert.equal(check({excludedDates:new Set([dates[3]])}).ready,false);
  assert.throws(()=>check({quantOnly:false}),/正式/);
  assert.throws(()=>check({quality:{reconstructed:1}}),/正式/);
  assert.equal(readiness(h,{addBand:.6,cutBand:.3}).ready,false);
  for(const d of dates.slice(0,4)) h.factorsByDate.get(d).delete(codes[1]);
  assert.equal(check().rows,60);
  assert.equal(check().ready,true);
  h.navByCode.get(codes[1]).delete(dateAddDays(dates.at(-1),1));
  assert.equal(check().rows,59);
  assert.equal(check().ready,false);
});

test('晚间检查等候正式结果，超时兜底，错过时下一交易日盘前补查',()=>{
  const records=[report(day)];
  const due=(time,extra={})=>eveningCheckDue({today:day,clock:time,records,...extra});
  assert.equal(due(20*60+29),false);
  assert.equal(due(20*60+30),true);
  assert.equal(due(20*60+31,{checkedAt:at(day,'15:40')}),true);
  assert.equal(due(20*60+31,{checkedAt:at(day,'20:30')}),false);
  assert.equal(due(21*60,{records:[{...report(day),source:'backfill'}]}),false);
  assert.equal(due(21*60,{records:[report('2026-12-18')]}),false);
  assert.equal(due(22*60+30,{records:[]}),true);
  assert.equal(due(22*60+30,{holidays:[day]}),false);
  assert.equal(due(22*60+30,{today:'2026-12-20'}),false);
  assert.equal(due(7*60,{checkedAt:at('2026-12-18','15:40')}),true);
  assert.equal(due(7*60,{checkedAt:at('2026-12-18','20:35')}),false);
  assert.equal(due(14*60+45,{checkedAt:at('2026-12-18','15:40')}),false);
});

function setup(t, start=day, time='20:31') {
  t.mock.timers.enable({apis:['Date'],now:at(start,time)});
  const dates=[day];
  for(let i=0;i<200;i++) dates.unshift(prevTradingDay(dates[0]));
  const gap=31;
  const holdings=codes.map(code=>({code,name:'示例',held:true,type:'open',shares:100,cost:1}));
  const nav=dates.map((d,i)=>({d,pct:[-.75,0,.75][i%3],c:1+i/1000}));
  const state={today:start,n:gap,fail:false,writable:true,loads:0,trainCount:0,
    meta:{rules:push.DEFAULT_STRATEGY_RULES,bands,autoTune:{enabled:false},
      quant:{enabled:true,autoTrain:true,trainedAt:at('2026-12-18','15:35'),days:120,usable:false,
        sample:{quality:{separateQdii:0}},readiness:{checkedAt:at('2026-12-18','21:00'),ready:false}}}};
  t.mock.method(Q,'trainInWorker',async({history,bands})=>{
    state.trainCount++;
    const ds=Q.buildDataset(history,{bands});
    return {usable:false,reason:'样本外未通过',trainedAt:Date.now(),sample:{rows:ds.samples.length,counts:ds.counts}};
  });
  const service=()=>createStrategyLog({
    strategyStore:{
      loadMeta:()=>structuredClone(state.meta),saveMeta:meta=>{state.meta=structuredClone(meta)},
      loadRecords:()=>[...structuredClone(state.extra || []),report(state.today),{source:'push',date:state.today,items:[]}],
      saveRecord:()=>assert.fail('定时检查不得重写实盘记录'),
    },
    canWrite:()=>state.writable,
    todayKey:()=>state.today,
    currentHoldings:()=>holdings,
    strategySlot:()=>state.slot || '14:30',
    classifyPortfolio:push.classifyPortfolio,
    normalizeStrategyRules:push.normalizeStrategyRules,
    defaultRules:push.DEFAULT_STRATEGY_RULES,
    getFrozenEstimate:(_code,d)=>{
      const i=dates.indexOf(d);
      if(i<dates.length-1-state.n || i<1)return null;
      return {pct:nav[i].pct,kind:'holdings',navDate:dates[i-1]};
    },
    getFundPnlSeries:async (list,_days,opts)=>{
      assert.equal(opts.strategy,true);
      state.loads++;
      if(state.fail)throw Error('test offline');
      return {items:list.map(code=>({code,type:'open',points:nav}))};
    },
    getKline:async()=>({candles:nav.map(({d,c})=>({d,c,o:c,h:c,l:c,v:1}))}),
  });
  const setTime=(d,hm)=>{state.today=d;t.mock.timers.setTime(at(d,hm))};
  return {state,service,setTime};
}

test('晚间重训单独使用准点推送的当日回调特征，保留正式模型的时钟和验证资格',async t=>{
  const {state,service,setTime}=setup(t);
  state.slot='14:45';
  const before=structuredClone(state.meta.quant);
  const {rules,bands:thresholds}=service().snapshot({limit:1});
  const rows=codes.map(code=>({code,held:true}));
  const key=Paper.contextKey(rows,{rules,bands:thresholds,quant:before},state.slot);
  state.extra=[];
  let d=prevTradingDay(day);
  for (let i=0;i<42;i++) {
    const date=prevTradingDay(d);
    const basket={version:Signal.VERSION,total:60,weight:50,count:8,x:[-rules.addDip-.5,.7,.5,-1,.3,null,null,null,0]};
    const p={version:'fund-stock-1',timely:true,key,eligible:2,at:at(date,state.slot),next:d,
      trial:{version:Signal.VERSION,source:'research'},candidates:[],
      funds:codes.map(code=>({code,basket,side:0,engines:{}}))};
    const forecasts=codes.map((code,j)=>({code,paper:true,evalDate:d,evalPct:[-1,0,1][(i+j)%3],verifiedAt:at(d,'20:00')}));
    state.extra.push({date,slotTime:state.slot,sentAt:p.at+1500,source:'push',bands:thresholds,paperReview:p,items:[],
      eval:{items:[],forecasts,evaluatedAt:at(d,'20:00')}});
    d=date;
  }
  const result=await service().tick();
  assert.equal(result.quantTrain.trained,false);
  const q=state.meta.quant;
  assert.equal(q.trainedAt,before.trainedAt);
  assert.equal(q.usable,false);
  assert.equal(q.readiness.days,31);
  assert.equal(q.basket?.origin,'push');
  assert.equal(q.basket?.key,key);
  assert.equal(q.basket.model.full.samples,84);
  assert.equal(q.basket.asOf,dateAddDays(day,1));
  setTime(q.basket.asOf,'14:45');
  const snap=service().snapshot({limit:1});
  assert.equal(snap.paperReview.trial.source,'live');
  assert.equal(snap.paperReview.trial.training.rows,84);
  assert.equal(snap.paperReview.trial.calibration.rows,0);
  assert.equal(snap.paperReview.trial.passed,false);
  assert.equal(snap.paperReview.add.base.decided,0);
  assert.equal(snap.quant.basket,undefined);
  state.slot='14:30';
  assert.equal(service().snapshot({limit:1}).paperReview.trial.source,'collect');
});

test('晚间只在首次样本就绪时提前验证，未通过不会逐日择时或重复训练',async t=>{
  const {state,service,setTime}=setup(t);
  const initial=structuredClone(state.meta.quant);
  const log=service();
  const first=log.tick();
  assert.equal((await log.tick()).skipped,'in-flight');
  await first;
  const q=()=>state.meta.quant;
  assert.equal(q().readiness.days,31);
  assert.equal(q().readiness.ready,false);
  assert.equal(q().trainedAt,initial.trainedAt);
  assert.equal(state.trainCount,0);
  const requests=state.loads;
  await service().tick();
  assert.equal(state.loads,requests,'重启不重复检查当天的同一批记录');
  state.n=32;
  setTime('2026-12-22','20:31');
  await log.tick();
  assert.equal(q().readiness.ready,true);
  assert.equal(q().readiness.attempted,true);
  assert.equal(state.trainCount,1);
  assert.equal(q().usable,false);
  assert.equal(q().model,null);
  setTime('2026-12-23','20:31');
  state.n=33;
  await service().tick();
  assert.equal(q().readiness.days,33);
  assert.equal(state.trainCount,1);
  setTime('2026-12-30','15:35');
  await log.tick();
  assert.equal(state.trainCount,2,'仍按现有七天周期重新评估');
});

test('周末升级首次核对，写入权限和开关优先；取数失败延迟重试，完成后重启不重复',async t=>{
  const weekend='2026-12-20';
  const {state,service,setTime}=setup(t,weekend,'11:00');
  delete state.meta.quant.readiness;
  const log=service();
  state.writable=false;
  await log.tick();
  state.writable=true;
  state.meta.quant.enabled=false;
  await log.tick();
  state.meta.quant.enabled=true;
  state.meta.quant.autoTrain=false;
  await log.tick();
  assert.equal(state.loads,0);
  state.meta.quant.autoTrain=true;
  state.fail=true;
  await log.tick();
  assert.equal(state.loads,1);
  assert.equal(state.meta.quant.readiness,undefined);
  state.fail=false;
  setTime(weekend,'11:14');
  await log.tick();
  assert.equal(state.loads,1);
  setTime(weekend,'11:15');
  await log.tick();
  assert.equal(state.meta.quant.readiness.checkedDay,weekend);
  assert.equal((await service().tick()).skipped,'weekend');
  assert.equal(state.trainCount,0);
});

test('升级的预训练和检查不挪动原周训日期，盘中及推送时段不执行',async t=>{
  const {state,service,setTime}=setup(t,'2026-12-20','11:00');
  delete state.meta.quant.readiness;
  const initialAt=at('2026-12-14','15:30');
  state.meta.quant.trainedAt=initialAt;
  const log=service();
  await log.tick();
  assert.equal(state.meta.quant.trainedAt,initialAt);
  assert.equal(state.trainCount,0);
  const requests=state.loads;
  for(const time of ['08:31','14:45','15:29']){
    setTime(day,time);
    await log.tick();
  }
  assert.equal(state.loads,requests);
  setTime(day,'15:31');
  await log.tick();
  assert.equal(state.trainCount,1);
  assert.equal(state.meta.quant.trainedAt,at(day,'15:31'));
  setTime(day,'20:31');
  await log.tick();
  assert.equal(state.meta.quant.readiness.checkedAt,at(day,'20:31'));
  assert.equal(state.trainCount,1);
});

test('在检查期间切换写入主机或关闭自动训练，旧任务不能写回',async t=>{
  const {state,service}=setup(t);
  const baseline=structuredClone(state.meta.quant);
  const check=service().tick();
  state.writable=false;
  await check;
  assert.deepEqual(state.meta.quant,baseline);
  state.writable=true;
  const second=service().tick();
  state.meta.quant.autoTrain=false;
  await second;
  assert.deepEqual(state.meta.quant,{...baseline,autoTrain:false});
});
