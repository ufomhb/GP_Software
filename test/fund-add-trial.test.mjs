import test from 'node:test';
import assert from 'node:assert/strict';
import P from '../src/services/fund-paper-review.js';
import S from '../src/services/fund-add-signal.js';
import { createStrategyLog } from '../src/services/strategy-log.js';
import { createPushService } from '../src/services/push.js';
import { dateAddDays, nextWorkday } from '../src/services/paper-automation.js';
import { snapshotOf } from '../src/services/strategy-quant.js';

const {judge}=createStrategyLog({});
const push=createPushService({});
const rules=push.normalizeStrategyRules({addDip:1.2,quantVeto:'soft',quantWeight:.35});
const bands={addBand:.3,cutBand:.3};
const codes=['010001','010002','010003'];
const asOf='2026-12-18',slotTime='14:45';
const at=(date,time=slotTime)=>Date.parse(date+'T'+time+':00+08:00');
const next=d=>nextWorkday(dateAddDays(d,1));
const version=S.VERSION,modelVersion=snapshotOf({}).modelVersion;
const basket={version,weight:40,total:50,count:6,x:[-1.6,.6,1,-.8,.6,-.7,null,-.5,-1]};
const rows=codes.map(code=>({code,held:true,pctDate:asOf,decisionPct:-1.6,decisionKind:'holdings',
  shares:100,price:1,quant:{model:modelVersion,pUp:.6,pDown:.2}}));
const signal=(code,side)=>({code,side,engines:{rules:{side},multi:{side}},basket:{...basket,x:[...basket.x.slice(0,8),side]}});
const port={today:asOf,rows,heldRows:rows};
const data={at:at(asOf),funds:[signal(codes[0],-1),signal(codes[1],-1),signal(codes[2],0)]};
const item={...rows[0],name:'示例',action:'add',rule:'score-strong-dip',targetShares:110,delta:10,ratioPct:10,
  pct:-1.6,pctKind:'holdings',reason:'回调'};
const classified={add:[item],cut:[],hold:[],observe:[],pending:[]};
const uniform=[1/3,1/3,1/3];
const weights=n=>({k:3,samples:120,mean:Array(n).fill(0),std:Array(n).fill(1),
  W:Array.from({length:3},()=>Array(n).fill(0)),b:[1,-1,-1]});
const model={version,full:weights(9),base:weights(5),prior:uniform,days:45,through:'2026-12-10',known:'2026-12-14'};
const quant={enabled:true,autoTrain:true,days:120,usable:true,model:{version:modelVersion}};
const key=P.contextKey(rows,{rules,bands,quant},slotTime);
const real={model,key,asOf,days:120,origin:'push'};
const make=records=>({rules,bands,quant:{...quant,basket:real},records,paperMode:'auto'});
const review=(store,opts={})=>P.review({store,port,classified,data,slotTime,judge,now:at(asOf),...opts});
const evidence=store=>P.evidence({store,rows,slotTime,key,asOf,judge});
const inputs=store=>P.trainingRows({store,key,asOf,judge});
const seed={model,scope:S.scope(rows,slotTime,rules,bands)};

// 构造明确合格的正例，再逐项破坏。每个交易日两项可判定加仓，另一只基金只参加概率核对。
function paired(n=60) {
  const records=[];
  let date='2026-08-03';
  for(let i=0;i<n;i++) {
    const conflict=i%5<3;
    const returns=[i%5<2?-1:(i%5===2 || i%5===3 || i%20===4)?1:-1,i%5===2?-1:1,.1];
    const forecast=y=>({version,known:dateAddDays(date,-2),through:dateAddDays(date,-4),
      full:[0,1,2].map(k=>k===y?.98:.01),base:uniform,prior:uniform,individual:uniform,risk:y===2});
    const funds=codes.map((code,j)=>{
      const f=signal(code,!j&&conflict?-1:1);
      // 第 2 只基金没有达到当日回落门槛，不应从分母消失。
      if (j===1) {delete f.basket;return f;}
      return {...f,forecast:forecast(returns[j]<0?2:returns[j]>=.3?0:1)};
    });
    const after=next(date);
    const candidates=codes.slice(0,2).map((code,j)=>({code,action:'add',rule:'score-strong-dip',conflict:!j&&conflict}));
    const p={version:'fund-stock-1',key,at:at(date),next:after,eligible:3,timely:true,mismatch:false,
      trial:{version,source:'live'},candidates,funds};
    const forecasts=codes.map((code,j)=>({code,paper:true,evalPct:returns[j],evalDate:after,verifiedAt:at(after,'20:00')}));
    records.push({source:'push',date,bands,slotTime,sentAt:at(date)+5000,paperReview:p,eval:{forecasts}});
    date=after;
  }
  return records;
}

test('只学习同一基线下成功准点发送、具有当时特征和已核实次日净值的记录',()=>{
  const records=paired(20),store=make(records);
  assert.equal(inputs(store).length,40);
  const dirty=structuredClone(records);
  dirty[0].source='auto';
  dirty[1].backfill=true;
  dirty[2].paperReview.key='other';
  dirty[3].paperReview.mismatch=true;
  dirty[4].paperReview.at+=90000;
  dirty[5].sentAt+=300000;
  dirty[6].late=true;
  dirty[7].eval.forecasts[0].verifiedAt=at(asOf,'10:00');
  dirty[8].eval.forecasts[0].evalDate=next(dirty[8].paperReview.next);
  dirty[9].eval.forecasts[0].evalPct=null;
  dirty[10].eval.forecasts[0].verifiedAt=at(dirty[10].paperReview.next);
  dirty[11].paperReview.funds[0].basket.version='old';
  dirty[12].paperReview.funds[0].basket.x[0]=-1.19;
  dirty[13].eval.forecasts.push({...dirty[13].eval.forecasts[0]});
  dirty[14].paperReview.funds.push({...dirty[14].paperReview.funds[0]});
  dirty[15].paperReview.trial.version='old';
  dirty[16].paperReview.at=null;
  dirty.push(dirty.at(-1));
  assert.equal(inputs(make(dirty)).length,13);
  const first=records[0];
  assert.equal(P.trainingRows({store,key,asOf,judge,cutoff:first.eval.forecasts[0].verifiedAt}).length,0);
  assert.equal(P.trainingRows({store,key,asOf,judge,holidays:[first.paperReview.next]}).length,36);
  const stats=evidence(store);
  assert.equal(stats.add.base.decided,40);
  assert.equal(stats.trial.predicted,20);
  assert.equal(stats.trial.training.counts.flat,20);
  assert.equal(stats.trial.risk.base.decided,40);
  assert.equal(stats.trial.engines[0].negative,12);
  assert.equal(stats.trial.engines[0].avoided,8);
  assert.equal(stats.trial.engines[0].missed,4);
  assert.equal(stats.trial.passed,false);
  assert.doesNotMatch(JSON.stringify(stats),/010001|verifiedAt|through.*"full":|eligibilityKey/);
});

test('双重核对只保护原本会被误拦的加仓，所有原关卡和跨期增益必须同时通过',()=>{
  const store=make(paired());
  const result=review(store), stats=result.paperReview.stats;
  assert.ok(stats.passed && stats.add.passed);
  assert.equal(stats.trial.calibration.passed,true);
  assert.equal(stats.trial.baseline.filtered.right,63);
  assert.equal(stats.trial.selective.filtered.right,75);
  assert.equal(stats.trial.risk.base.decided,120);
  assert.equal(stats.trial.passed,true,stats.trial.reason);
  assert.equal(result.add.length,1);
  assert.equal(result.add[0].delta,item.delta);
  assert.equal(result.paperReview.trial.protectedAdds,1);
  assert.equal(result.paperReview.candidates[0].conflict,true);
  const down=structuredClone(store);
  down.quant.basket.model.full.b=[-1,-1,1];
  assert.equal(review(down).observe[0].rule,'paper-conflict');
  down.quant.basket.model.full.b=[0,0,0];
  assert.equal(review(down).observe[0].rule,'paper-conflict');
  const missing=structuredClone(data);
  delete missing.funds[0].basket;
  assert.equal(review(store,{data:missing}).observe[0].rule,'paper-conflict');
  const shadow=review({...store,paperMode:'shadow'});
  assert.equal(shadow.paperReview.used,0);
  assert.equal(shadow.paperReview.trial.protectedAdds,0);
  const cut={...item,action:'cut',rule:'score-weak',delta:-10,targetShares:90};
  const cutResult=review(store,{classified:{...classified,add:[],cut:[cut]},data:{...data,funds:[signal(item.code,1)]}});
  assert.equal(cutResult.observe[0].rule,'paper-conflict');
  assert.equal(cutResult.paperReview.trial.protectedAdds,0);
  assert.deepEqual(review({...store,paperMode:'off'}),classified);
});

test('缩短拟合窗口不裁掉同批 90 日加仓验证，扩大窗口也不借用更早成绩',()=>{
  for (const span of [60,120]) {
    const history=paired(96), store=make(history);
    store.quant.days=span;
    store.quant.basket={...real,days:span};
    const k=P.contextKey(rows,store,slotTime);
    store.quant.basket.key=k;
    for (const r of history) r.paperReview.key=k;
    const stats=P.evidence({store,rows,key:k,asOf,slotTime,judge});
    assert.equal(stats.add.days,90);
    assert.equal(stats.trial.training.days,Math.min(span,96));
    assert.equal(stats.trial.calibration.days,90);
    assert.equal(stats.trial.risk.days,90);
    assert.equal(stats.trial.risk.base.decided,180);
  }
});

test('历史分时或尚未通过校准的概率不具有保护权限，缺报日期不能从加仓分母消失',()=>{
  const store=make(paired());
  const prior=review({...store,quant},{seed});
  assert.equal(prior.paperReview.trial.source,'research');
  assert.ok(prior.paperReview.funds[0].forecast);
  assert.equal(prior.paperReview.stats.trial.passed,false);
  assert.equal(prior.add.length,0);
  for (const reason of ['historical','future','bad','noDay','sameBase','missing']) {
    const s=structuredClone(store);
    for(const [i,r] of s.records.entries()){
      if (reason==='historical') r.paperReview.trial.source='research';
      if (reason==='noDay' && i%2===1) r.paperReview.at=null;
      for(const f of r.paperReview.funds) if (f.forecast) {
        if (reason==='future') f.forecast.known=r.date;
        if (reason==='bad') f.forecast.risk=!f.forecast.risk;
        if (reason==='sameBase') f.forecast.base=f.forecast.full;
        if (reason==='missing') delete f.forecast;
      }
    }
    const x=review(s);
    assert.equal(x.paperReview.stats.trial.passed,false,reason);
    assert.equal(x.add.length,0,reason);
    if (reason==='noDay') assert.equal(x.paperReview.stats.trial.risk.base.decided,120);
  }
});

test('学习用回调与原方向共用一次次日标签，发送失败不归档，模型权重不随记录和快照返回',()=>{
  let record;
  const store=make([]);
  const log=createStrategyLog({strategyStore:{loadMeta:()=>store,loadRecords:()=>[],saveRecord:r=>{record=r;}},
    currentHoldings:()=>rows,normalizeStrategyRules:push.normalizeStrategyRules,defaultRules:rules,
    todayKey:()=>asOf,strategySlot:()=>slotTime,paperClock:()=>at(asOf)});
  const result=log.reviewPush({port,classified,data,slotTime,rules});
  assert.equal(result.paperReview.funds.length,3);
  const commit=log.preparePushRecord(port,{slotTime,classified:result,rules});
  assert.equal(record,undefined);
  commit();
  assert.deepEqual(record.forecasts.filter(f=>f.paper).map(f=>f.code),codes);
  assert.equal(record.paperReview.candidates.length,1);
  assert.doesNotMatch(JSON.stringify(record),/"W":|"individual":\{/);
  assert.doesNotMatch(JSON.stringify(log.quantState()),/"basket":|"full":/);
});
