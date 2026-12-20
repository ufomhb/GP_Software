import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushService } from '../src/services/push.js';
import { createStrategyLog } from '../src/services/strategy-log.js';
import { contextKey, evidence, review } from '../src/services/fund-paper-review.js';
import { holdingKey } from '../src/services/strategy-quant.js';
import { nextWorkday, dateAddDays } from '../src/services/paper-automation.js';
import { compareQuantAdds, historyOfAdds } from '../src/services/fund-add-history.js';

const day = '2026-12-18';
const at = (date, time='14:30') => Date.parse(date + 'T' + time + ':00+08:00');
const push = createPushService({});
const { judge } = createStrategyLog({});
const raw = (code, score, pct) => ({
  code, name:'测试' + code, held:true, shares:100, price:1, marketValue:100, weight:20,
  pct, pctKind:'holdings', pctDate:day, decisionPct:pct, decisionKind:'holdings',
  estimateKind:'holdings', estimatePct:pct, advice:{score},
});
const rows = [raw('010001',85,-2), raw('010002',30,1.5), raw('010003',50,0),
  raw('010004',50,0), raw('010005',50,0)];
const signal = (code, side) => ({code, side, engines:{rules:{side}, multi:{side}}});
const data = { at:at(day), funds:[signal('010001',-1),signal('010002',-1),signal('010003',1)] };
const port = { today:day, rows, totals:{marketValue:500} };
const rules = push.normalizeStrategyRules({});
const bands = {addBand:.3,cutBand:.3};
const store = {rules,bands,records:[],paperMode:'auto'};
const slotTime = '14:30';
const key = contextKey(rows,store,slotTime);
const classified = push.classifyPortfolio(port,rules);
const input = {port, classified, data, store, slotTime, judge, now:at(day)};

function dip(date, next, pct, time = '14:35', extras = {}) {
  const item = {code:'010001',action:'add',rule:'score-strong-dip'};
  return {date,source:'auto',createdAt:at(date,time),items:[item],bands,
    eval:{evaluatedAt:at(next,'20:00'),items:[{...item,evalPct:pct,evalDate:next}]},...extras};
}

test('历史加仓只用当前持仓、真实记录和已披露的次日结果。连续加仓无需等待当晚回评',()=>{
  const records=[
    dip('2026-12-09','2026-12-10',1,'20:30',{source:'manual',late:true}),
    dip('2026-12-10','2026-12-11',1,'14:35',{source:'backfill'}),
    dip('2026-12-11','2026-12-14',-2),
    dip('2026-12-14','2026-12-15',-1),
    dip('2026-12-15','2026-12-17',1),
    dip('2026-12-16','2026-12-17',1,'14:40',{revisedFrom:'unfrozen'}),
    dip('2026-12-17',day,1),
  ];
  const codes = new Set(['010001']);
  const result = historyOfAdds({records,codes,asOf:day,judge});
  assert.deepEqual(result.history.all,{days:4,decided:4,right:2,hitRate:.5});
  assert.deepEqual(result.history.afternoon,{days:2,decided:2,right:0,hitRate:0});
  assert.equal(result.history.repeat.decided,1);
  assert.equal(historyOfAdds({records,codes:new Set(['010002']),asOf:day,judge}).history.all.decided,0);
  const checked = review({...input,store:{...store,records}});
  assert.equal(checked.paperReview.candidates[0].repeat,true);
  assert.equal(checked.paperReview.stats.add.base.decided,0);
  assert.match(checked.add[0].reason,/连续两个交易日.*0\/2/);
  assert.equal(checked.add[0].delta,classified.add[0].delta);
  records.at(-1).eval = null;
  assert.deepEqual(historyOfAdds({records,codes,asOf:day,judge}),result);
  assert.equal(historyOfAdds({records,codes,asOf:day,judge,holidays:['2026-12-17']}).previous.size,0);
});

test('量化回放拒绝清空加仓和减少命中，保留未改变的建议及有改进的对照',()=>{
  const group = (code,n) => Array.from({length:12},(_,i)=>({date:'d'+i,eval:{items:[
    {action:'add',code,verdict:i<n?'right':'wrong'},
    {action:'cut',code:'010002',verdict:'right'}]}}));
  const original=group('010001',7);
  assert.equal(compareQuantAdds(original,original).changed,false);
  assert.equal(compareQuantAdds(original,[]).passed,false);
  assert.equal(compareQuantAdds(original,group('010003',6)).passed,false);
  assert.equal(compareQuantAdds(original,group('010003',9)).passed,true);
});

// 20 个实推日，每天两条原方向，其中每周两次分歧。仅用于验算，不是实测成绩。
function paired() {
  const records = [];
  let date = '2026-11-02';
  for (let i=0; i<20; i++) {
    const next = nextWorkday(dateAddDays(date,1));
    const conflict = i%5 < 2;
    const paperReview = { ...review(input).paperReview, next, at:at(date),
      candidates:[{code:'010001',action:'add',conflict},{code:'010002',action:'cut',conflict:false}] };
    const forecasts = paperReview.candidates.map(({code},j) => ({code,paper:true,evalDate:next,
      evalPct:j === 1 || conflict ? -1 : 1, verifiedAt:at(next,'20:00')}));
    records.push({date,source:'push',slotTime,sentAt:at(date),paperReview,bands,eval:{forecasts}});
    date = next;
  }
  return { ...store,records };
}

test('只计真推送和决策前已披露的结果，覆盖分母含持有，方向命中只看对错', () => {
  const run = (s,asOf=day) => evidence({store:s,key,asOf,judge});
  const s = paired();
  const stats = run(s);
  assert.equal(stats.passed,true);
  assert.equal(stats.days,20);
  assert.equal(stats.conflicts,8);
  assert.deepEqual(stats.base,{right:32, decided:40, hitRate:.8, coverageRate:.4, total:100});
  assert.deepEqual(stats.filtered,{right:32, decided:32, hitRate:1, coverageRate:.32, total:100});
  assert.equal(run(s,s.records[15].date).days,14);
  const bad = s.records;
  bad[0].backfill=true;
  bad[1].source='manual';
  bad[2].source='auto';
  bad[3].late=true;
  bad[4].sentAt=at(bad[4].date,'14:35');
  bad[5].paperReview.key='other';
  bad[6].paperReview.version='old';
  bad[7].sentAt=0;
  bad[8].paperReview.timely=false;
  bad[9].eval.forecasts.forEach(f=>{f.evalPct=null;});
  bad[10].eval.forecasts.forEach(f=>{f.evalPct=.2;});
  bad[11].eval.forecasts.forEach(f=>{f.verifiedAt=at(day,'08:00');});
  bad[12].eval.forecasts.forEach(f=>{f.evalDate=bad[14].date;});
  bad[13].eval.forecasts.forEach(f=>{f.verifiedAt=at(f.evalDate,'13:00');});
  bad[14].excludedFromValidation=true;
  bad.push(bad.at(-1));
  assert.equal(run(s).days,5);
  assert.equal(run(s).passed,false);
});

test('覆盖损失过大、分歧集中于前段或最近失效时，自动停止过滤', () => {
  for (const variant of ['concentrated','lowCoverage','reversed']) {
    const s = paired();
    for (const [i,r] of s.records.entries()) {
      if (variant === 'concentrated') r.paperReview.candidates[0].conflict = i<8;
      if (variant === 'lowCoverage') r.paperReview.candidates[0].conflict = true;
      if (variant === 'reversed' && i>=10) r.eval.forecasts[0].evalPct = 1;
    }
    const result = review({...input,store:s});
    assert.equal(result.paperReview.stats.passed,false);
    assert.equal(result.add.length,1);
  }
});

test('无覆盖的推送不能凑够共识日，基金量化失效时不借用旧成绩', () => {
  const s = paired();
  for (const r of s.records) {
    if (!r.paperReview.candidates[0].conflict) r.paperReview.funds=[];
  }
  const stats = evidence({store:s,key,asOf:day,judge});
  assert.equal(stats.days,20);
  assert.equal(stats.coveredDays,8);
  assert.equal(stats.passed,false);
  const quant = {enabled:true,usable:true,model:{version:'unit',holdingKey:holdingKey(rows)}};
  const trained = {...s,quant};
  assert.notEqual(contextKey(rows,trained,slotTime),key);
  assert.equal(review({...input,store:trained}).paperReview.mismatch,true);
  const changed=rows.map(r=>({...r,shares:r.shares+1}));
  assert.equal(contextKey(changed,trained,slotTime),key);
  assert.equal(contextKey(rows,{...s,quant:{...quant,model:{version:'unit',universe:[]}}},slotTime),key);
});

// 8 个分歧中，6 个是加仓、2 个是减仓。过滤后仍保留 14/20 条加仓。
function addQualified() {
  const s = paired();
  for (const i of [1,11]) {
    const r = s.records[i];
    const p = r.paperReview;
    p.candidates[0].conflict = false;
    p.candidates[1].conflict = true;
    p.funds = [signal('010001',1),signal('010002',1)];
    r.eval.forecasts[0].evalPct = 1;
    r.eval.forecasts[1].evalPct = 1;
  }
  return s;
}

test('总体达标不能掩盖加仓过度过滤、错拦或分段失效', () => {
  const run = store => review({...input,store});
  const failed = run(paired());
  assert.equal(failed.paperReview.stats.passed,true);
  assert.equal(failed.paperReview.stats.add.passed,false);
  assert.equal(failed.add.length,1);
  assert.match(failed.paperReview.stats.add.reason,/七成/);
  const qualified=addQualified();
  const add = run(qualified).paperReview.stats.add;
  assert.equal(add.passed,true);
  assert.equal(add.avoided,6);
  assert.equal(add.missed,0);
  assert.equal(add.dayGain > 0,true);
  for (const r of qualified.records.slice(10)) r.eval.forecasts[0].evalPct=1;
  const weaker = run(qualified);
  assert.equal(weaker.paperReview.stats.add.missed,3);
  assert.equal(weaker.paperReview.stats.add.passed,false);
  assert.equal(weaker.add.length,1);
});

test('仅达标且准时才转观察，集中度强制减仓与每日上限优先，不能增加仓位或反向', () => {
  const s = addQualified();
  const run = opts => review({...input,store:s,...opts});
  const filtered = run();
  assert.equal(filtered.add.length,0);
  assert.equal(filtered.cut.length,1);
  assert.equal(filtered.hold.length,3);
  assert.equal(filtered.observe[0].rule,'paper-conflict');
  assert.equal(filtered.observe[0].targetShares,100);
  assert.equal(filtered.observe[0].delta,0);
  assert.equal(filtered.paperReview.used,1);
  assert.deepEqual(classified,push.classifyPortfolio(port,rules));
  const opposite = { ...data, funds:[signal('010002',1)] };
  assert.equal(run({data:opposite}).cut.length,0);
  const riskRows = rows.map((r,i)=>i===1 ? {...r,weight:55} : r);
  const risk = push.classifyPortfolio({...port, rows:riskRows},{...rules,maxActionsPerDay:1});
  const result = run({classified:risk,data:opposite});
  assert.equal(result.cut[0].rule,'concentration');
  assert.equal(result.observe[0].rule,'daily-cap');
  assert.deepEqual(result.paperReview.candidates,[]);
  assert.equal(result.paperReview.eligible,4);
  assert.equal(run({store:{...s,paperMode:'off'}}),classified);
  for (const opts of [{store}, {store:{...s,paperMode:'shadow'}}, {data:null},
    {slotTime:'14:29'}, {now:at(day,'15:00')}, {holidays:[day]}, {data:{...data,at:at(day)+1}},
    {data:{...data,at:at(day)-90000}}, {store:{...s,rules:{...rules,addDip:1.4}}},
    {store:{...s,bands:{...bands,cutBand:.8}}}, {port:{...port, rows:rows.slice(0,4)}},
    ...[{pctStale:true},{pctDate:'2026-12-17'},{estimateFrozen:true},{decisionKind:'nav'}]
      .map(change=>({port:{...port,rows:rows.map(r=>({...r,...change}))}}))]) {
    assert.equal(run(opts).add.length,1);
    assert.equal(run(opts).paperReview.used,0);
  }
});

function setup(t, initial = store) {
  t.mock.timers.enable({apis:['Date'],now:at(day,'14:20')});
  const state = { day, meta:{...initial,autoTune:{enabled:false}}, records:new Map(initial.records.map(r=>[r.date,r])),
    cfg:{enabled:true,channel:'pushplus',token:'fixture'}, warms:0, scans:0, sent:[], series:[] };
  const strategyStore = {
    loadMeta:()=>state.meta, saveMeta:m=>{state.meta=m;},
    loadRecords:()=>structuredClone([...state.records.values()]),
    saveRecord:r=>state.records.set(r.date,structuredClone(r)),
  };
  let log;
  const service = createPushService({
    store:{loadPushConfig:()=>state.cfg,savePushConfig:c=>{state.cfg=c;}},
    loadUsers:()=>({users:[{primary:true}]}),
    loadPortfolio:()=>({funds:rows,holdings:Object.fromEntries(rows.map(r=>[r.code,{shares:r.shares}]))}),
    market:{shanghaiToday:()=>state.day,getFundWatch:async()=>({items:rows})},
    getStrategyRules:()=>log.getRules(),warmPaper:()=>state.warms++,
    collectPaper:()=>{state.scans++; if (state.fail) throw new Error('unavailable'); return data;},
    reviewPush:args=>log.reviewPush(args),preparePushRecord:(...args)=>log.preparePushRecord(...args),
  });
  log = createStrategyLog({strategyStore,currentHoldings:()=>rows, todayKey:()=>state.day,
    collectPortfolio:async()=>({rows:[]}),getFundPnlSeries:async()=>({items:state.series}),
    classifyPortfolio:service.classifyPortfolio,normalizeStrategyRules:service.normalizeStrategyRules,defaultRules:rules});
  t.mock.method(globalThis,'fetch', async (_url,options)=>{
    state.sent.push(JSON.parse(options.body));
    return {text:async()=>JSON.stringify({code:state.error ? 500 : 200})};
  });
  return { service,log,state };
}

test('预热与预览不落账，发送失败重试，成功只存一次，晚间净值推送不调用复核',async t=>{
  const {service,log,state} = setup(t);
  await service.runPushTick();
  assert.equal(state.warms,1);
  assert.equal(state.scans,0);
  t.mock.timers.setTime(at(day));
  const preview = await service.buildReportForSlot('strategy');
  assert.match(preview.content,/模拟盘复核 3\/5.*保留原建议/);
  assert.match(preview.content,/与原建议相反，仅记录/);
  assert.equal(state.records.size,0);
  state.error=true;
  await service.runPushTick();
  assert.equal(state.records.size,0);
  state.error=false;
  await service.runPushTick();
  await service.runPushTick();
  assert.equal(state.sent.length,2);
  assert.equal(state.sent[1].content,preview.content);
  const rec=log.snapshot().todayRecord;
  assert.equal(rec.paperReview.used,0);
  assert.equal(rec.paperReview.candidates[0].conflict,true);
  assert.equal(rec.paperReview.next,'2026-12-21');
  assert.equal(rec.snapshot.counts.add,1);
  assert.equal((await log.recordNow({force:true})).recorded,false);
  const scans=state.scans;
  const pm=await service.buildReportForSlot('valuation');
  assert.doesNotMatch(pm.content,/模拟盘复核/);
  assert.equal(state.scans,scans);
  state.fail=true;
  const fallback=await service.buildReportForSlot('strategy');
  assert.match(fallback.content,/复核数据暂不可用/);
  assert.deepEqual(fallback.groups,preview.groups);
});

test('转观察的基金清仓后仍独立验证，只看正式次日涨跌，排除后续日期、分红推算和未来数据',async t=>{
  const {service,log,state}=setup(t,addQualified());
  t.mock.timers.setTime(at(day));
  await service.runPushTick();
  const rec=state.records.get(day);
  assert.equal(rec.paperReview.used,1);
  assert.equal(rec.observe[0].rule,'paper-conflict');
  assert.equal(rec.items.some(i=>i.code==='010001'),false);
  assert.equal(rec.forecasts.filter(f=>f.paper).length,2);
  assert.match(state.sent[0].content,/1 条转观察/);
  assert.doesNotMatch(state.sent[0].content,/建议加 2 成/);
  const next=rec.paperReview.next;
  state.day='2026-12-22';
  t.mock.timers.setTime(at(state.day,'10:00'));
  state.series=rows.map(({code},i)=>({code,type:'open',points:[{d:day,c:1},
    {d:next,c:.92,pct:i===0?null:-1},{d:state.day,c:1.05,pct:2}]}));
  await log.evaluateNow();
  let e=state.records.get(day).eval;
  assert.equal(e.forecasts.find(f=>f.code==='010001').evalPct,null);
  assert.equal(e.items.length,4);
  assert.equal(log.snapshot().paperReview.base.decided,40);
  t.mock.timers.tick(610000);
  state.series[0].points[1].pct=-1;
  await log.evaluateNow();
  e=state.records.get(day).eval;
  assert.equal(e.forecasts.find(f=>f.code==='010001').evalPct,-1);
  state.day='2026-12-23';
  const snap=log.snapshot();
  assert.equal(snap.paperReview.base.decided,42);
  assert.equal(snap.paperReview.filtered.decided,33);
  assert.equal(snap.paperReview.conflicts,9);
  assert.deepEqual(log.performance().paperReview,snap.paperReview);
  assert.doesNotMatch(JSON.stringify(log.performance().paperReview),/010001|candidates|shares|funds/);
});
