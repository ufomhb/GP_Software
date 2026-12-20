import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCandidate, reviewPredictions, validateAdds } from '../src/services/fund-pretraining-review.js';
import { matchedModel, snapshotOf } from '../src/services/strategy-quant.js';
import { createPushService } from '../src/services/push.js';
import { contextKey } from '../src/services/fund-paper-review.js';

const push = createPushService({});
const rules = push.normalizeStrategyRules({addDip:1.2,quantWeight:.3,quantVeto:'soft',maxActionsPerDay:1});
const bands = {addBand:.3,cutBand:.3};
const code = '010001';

test('预训练使用独立长窗口，封口、复用、故障降级和可见净值日期均受约束',async()=>{
  const dates=[];
  for (let i=0; dates.length<182; i++) {
    const d=new Date(Date.UTC(2025,0,1+i));
    if (![0,6].includes(d.getUTCDay())) dates.push(d.toISOString().slice(0,10));
  }
  const before=dates[165], date=dates[175];
  const candles=dates.map((d,i)=>({d,c:2000+i+Math.sin(i/4)}));
  const points=dates.map((d,i)=>({d,c:1+i/1000,pct:[-1.6,1.7,.1,0,1.2,-2][i%6]}));
  const history={dates:[before],codes:[code,'510000'],etfSet:['510000']};
  let calls=0;
  const opts={history,key:'same',rules,bands,refresh:true,
    strategySeries:async(codes,days)=>{
      assert.deepEqual(codes,[code]);
      assert.equal(days,360);
      calls++;
      return {items:[{code,points}]};
    },
    getKline:async()=>({candles})};
  const failed=await prepareCandidate({...opts,getKline:async()=>({stale:true})});
  assert.equal(failed.summary.ready,false);
  const a=await prepareCandidate({...opts,refresh:false,previous:failed});
  assert.equal(a.summary.ready,true);
  assert.ok(a.model.knownBy < before);
  assert.equal(await prepareCandidate({...opts,previous:a}),a);
  assert.equal(calls,2);
  const legacy=structuredClone(a);
  delete legacy.summary.dip.risk;
  const upgraded=await prepareCandidate({...opts,previous:legacy,refresh:false});
  assert.deepEqual(upgraded.model,a.model);
  assert.deepEqual(upgraded.summary.dip.risk,a.summary.dip.risk);
  assert.equal(calls,3);
  legacy.validation={passed:true};
  assert.equal(await prepareCandidate({...opts,previous:legacy,refresh:false}),legacy);
  assert.equal(calls,3);
  for(const p of points) if(p.d>=before) p.pct=8;
  const b=await prepareCandidate(opts);
  assert.deepEqual(a.model,b.model);
  const preds=new Map([[date,new Map([[code,{pUp:.65,pDown:.25}]])]]);
  const check=through=>reviewPredictions({dates:[date],reviewBars:new Map([[code,points]]),
    rowsByDate:new Map([[date,[{code,navDate:through}]]]),reviewMarket:candles},preds,a.model).get(date).get(code);
  assert.equal(typeof check(dates[173]).addRisk,'boolean');
  assert.equal(check(dates[172]).addRisk,undefined);
  assert.equal(preds.get(date).get(code).addRisk,undefined);
});

test('正式基金模型、历史留出和真实加仓对照均通过才可额外拦截，收益必须跨时间段',()=>{
  const original=[], filtered=[], preds=new Map();
  for(let i=0;i<20;i++){
    const date=String(i).padStart(2,'0'), risk=i%5===0;
    const items=[{code,action:'add',verdict:risk?'wrong':'right'}];
    const rec=list=>({date,eligible:5,items:list,eval:{items:list}});
    original.push(rec(items));
    filtered.push(rec(risk?[]:items));
    preds.set(date,new Map([[code,{addRisk:risk}]]));
  }
  const summary={holdout:{brier:.5,baselineBrier:.6},dip:{filteredDecided:30,filteredRight:18,hitRate:.5}};
  const comparison={add:{passed:true},objectiveDelta:.01};
  const result=opts=>validateAdds({original,filtered,preds,summary,comparison,formalPassed:true,...opts});
  assert.equal(result().passed,true);
  assert.equal(result().avoided,4);
  assert.equal(result().missed,0);
  for(const opts of [{formalPassed:false},{summary:{...summary,holdout:{brier:.7,baselineBrier:.6}}},
    {summary:{...summary,dip:{...summary.dip,hitRate:.65}}},{comparison:{...comparison,objectiveDelta:-.01}},
    {comparison:{...comparison,add:{passed:false}}},{filtered:original},
    {filtered:[...filtered.slice(0,10),...original.slice(10)]}]) assert.equal(result(opts).passed,false);
});

test('未验证的预训练参数不可进入实际预测，正式基线变化会隔离模拟盘证据',()=>{
  const pretrain={key:'key',trainedAt:42,model:{weights:'private'},summary:{ready:true,version:'v1'},validation:{passed:true}};
  const model={version:snapshotOf({}).modelVersion,addReview:{version:'v1'}};
  const q={enabled:true,usable:true,model,pretrain,readiness:{checkedAt:42,attempted:true,eligibilityKey:'key'}};
  assert.ok(matchedModel(q,[]).addReview);
  assert.equal(snapshotOf(q).pretrain.active,true);
  assert.doesNotMatch(JSON.stringify(snapshotOf(q)),/private|eligibilityKey/);
  const key=quant=>contextKey([],{rules,bands,quant},'14:45');
  for(const changed of [{...q,pretrain:{...pretrain,validation:null}}, {...q,readiness:null},
    {...q,pretrain:{...pretrain,key:'stale'}}]){
    assert.equal(matchedModel(changed,[]).addReview,undefined);
    assert.notEqual(key(changed),key(q));
  }
});

test('预训练风险在每日名额确定后才转观察，不递补、不增加份额、不干扰集中度',()=>{
  const row=(code,pct)=>({code,name:code,held:true,shares:100,price:1,weight:20,pct,marketValue:100,
    decisionPct:pct,decisionKind:'holdings',advice:{score:88},quant:{pUp:.68,pDown:.2,score:74,addRisk:true}});
  const port={rows:[row(code,-3),row('010002',-2)],totals:{marketValue:500}};
  const check=opts=>push.classifyPortfolio(port,{...rules,...opts});
  const r=check();
  assert.equal(r.add.length,0);
  assert.deepEqual(r.observe.map(i=>i.rule),['daily-cap','pretrain-risk']);
  assert.equal(r.observe.at(-1).delta,0);
  assert.equal(r.observe.at(-1).targetShares,100);
  assert.equal(check({quantWeight:0}).add.length,1);
  assert.equal(check({quantVeto:'off'}).add.length,1);
  port.rows[0].weight=60;
  assert.equal(check().cut[0].rule,'concentration');
});
