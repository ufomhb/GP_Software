// 离线复核同一交易日的行情、预警、浏览器和补充计时。只读，不访问任何接口。
// node --no-warnings test/manual/audit-session.mjs 20261218    # --partial 只核对已有报告
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {timings} from '../../scripts/session-profile.mjs';
import {tradingSessionInfo} from '../../src/services/paper-automation.js';

const [day,mode]=process.argv.slice(2);
assert.match(day,/^20\d{6}$/);
assert.ok(!mode||mode==='--partial');
const folder=new URL('../../docs/verification/',import.meta.url);
const sample=JSON.parse(fs.readFileSync(new URL('../../scripts/fixtures/session-universe.json',import.meta.url)));
const hash=createHash('sha256').update(JSON.stringify(sample)).digest('hex');
assert.equal(new Set(sample).size,200);
const total=obj=>Object.values(obj).reduce((a,b)=>a+b,0);
const date=day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6);
const files=[],summary={quoteRounds:0,alertSweeps:0,browserRounds:0,mobileRounds:0,diagnostics:0,paperChecks:0,quantScans:0,experimentScans:0};

function verifyTime(v){
  const ms=new Date(v).getTime();
  const local=new Date(ms+28800000).toISOString();
  assert.ok(local.startsWith(date+'T') && tradingSessionInfo(ms,[]).open &&
    local.slice(11,16)<'14:57','超出连续交易时段 '+local);
  return ms;
}
function pair(r){
  const start=verifyTime(r.startedAt||r.at);
  assert.ok(start<=verifyTime(r.finishedAt));
}
function scores(r){
  pair(r);
  assert.ok(r.session && r.quoteStatus===200 && !r.errors.length);
  assert.equal(r.size,r.received+r.missing);
  assert.equal(r.received,r.ageMs.n+r.undated+r.future);
  assert.ok(r.executable<=r.live && r.live<=r.received);
  for(const group of [r.sources,r.dates]) assert.equal(total(group),r.received);
  for(const group of [r.scoreSources,r.scoreModes,r.scoreDates]) assert.equal(total(group),r.scored);
  assert.equal(r.scoreDates[date]||0,r.scored);
  assert.equal(r.scoreMissing,total(r.missingReasons)+r.missing);
  assert.equal(r.scored+r.scoreMissing,r.size);
  assert.equal(r.retried,Math.min(r.deferred,24));
  assert.equal(r.scoreBatchesMs.length,Math.ceil(r.received/12)+Math.ceil(r.retried/12));
  assert.deepEqual(r.batchMs,timings(r.scoreBatchesMs));
  assert.ok(r.quoteMs>=0 && (r.scored?r.firstScoresMs>=r.quoteMs && r.firstScoresMs<=r.totalMs:r.firstScoresMs===null));
}
function ui(rows){
  assert.deepEqual(rows.map(r=>r.serverCache),['cold','warm']);
  for(const r of rows){
    assert.ok(r.visible && r.rows===200 && r.size===r.rows && r.scored<=r.rows);
    assert.ok(r.quotesMs<=r.firstScoresMs && r.firstScoresMs<=r.completeMs);
    assert.equal(r.pageErrors,0);
    assert.equal(r.viewportOverflowPx,0);
    if(r.longTasksSupported)assert.ok(r.blockingMs>=0 && r.longTasks>=0);
    else assert.ok(r.longTasks===null && r.blockingMs===null);
  }
}
const names=['open-quotes','morning-quotes','afternoon-quotes','late-quotes','nas-quotes','imac-quotes','pm-paper','late-paper','pm-quant','pm-quant-experiment',
  ...['open','afternoon'].flatMap(t=>[t+'-alerts',t+'-browser']),
  ...['am','pm'].flatMap(t=>[t+'-timing',t+'-mobile'])];
for(const name of names){
  const uri=new URL('session-'+day+'-'+name+'.json',folder);
  if(mode==='--partial'&&!fs.existsSync(uri))continue;
  const raw=fs.readFileSync(uri,'utf8');
  assert.doesNotMatch(raw,/gp_sid|localhost|https?:|authorization|password|cookie|private.key|token_hash|email|phoneNumber|userId|192\.168\./i);
  const obj=JSON.parse(raw);
  if(!name.endsWith('-paper'))assert.equal(obj.sampleSha256,hash);
  assert.equal(obj.isolated,true);
  if(!name.endsWith('-mobile'))pair(obj);
  if(name.endsWith('-paper')){
    assert.ok(obj.upstream==='live' && !obj.fixedClock && obj.syntheticAccounts && obj.exit===0);
    const sqlite=name==='late-paper';
    assert.equal(obj.localStore,sqlite?'temporary SQLite':'temporary JSON');
    assert.equal(obj.launcher,'GP_TEST_LIVE_QUOTES=1'+(sqlite?' GP_TEST_ORDER_STORE=sqlite':''));
    assert.equal(obj.skipped+obj.productionOrders+obj.brokerOrders,0);
    assert.ok(obj.tests.length===7 && obj.passed===7 && obj.tests.every(t=>t.passed && t.durationMs>0));
    summary.paperChecks+=obj.tests.length;
  }else if(name==='pm-quant' || name==='pm-quant-experiment'){
    assert.ok(obj.observeOnly && !obj.autoTune && !obj.manualTick && obj.temporaryAppRemoved);
    assert.ok(obj.cashUnchanged && obj.paused && obj.adminGateVerified && obj.orders+obj.fills===0);
    const enabled=verifyTime(obj.enabledAt);
    const experiment=name==='pm-quant-experiment';
    assert.equal(obj.rounds.length,experiment?3:11);
    if(experiment){
      const e=obj.experiment;
      assert.ok(e.oneTestAccount && !e.productionChange && e.requested<=200 && e.peak<=4 && e.delayPerWorkerMs===500);
      assert.ok(e.baseHash!==e.copyHash && e.ms>0);
    }else assert.ok(!obj.experiment);
    for(const [index,r] of obj.rounds.entries()){
      assert.equal(verifyTime(r.at)-enabled,r.elapsedMs);
      assert.ok(r.watch===200 && r.ageMs.n===r.scored && r.scored===total(r.providers));
      assert.equal(r.scored+total(r.unscored),r.watch);
      assert.ok(r.ageMs.max<=90000 && r.eligible<=200 && r.scored<=r.eligible);
      if(index)assert.equal(r.at-obj.rounds[index-1].at,r.gapMs);
      if(experiment)summary.experimentScans++;
      else summary.quantScans++;
    }
  }else if (name.endsWith('-quotes')){
    assert.deepEqual(obj.rounds.map(r=>[r.size,r.cache]),[20,60,200].flatMap(n=>[[n,'cold'],[n,'warm']]));
    obj.rounds.forEach(scores);
    summary.quoteRounds+=obj.rounds.length;
    if(name==='nas-quotes' || name==='imac-quotes'){
      const c=obj.container;
      assert.ok(c.loopbackOnly && c.memoryLimitMiB===384 && c.cpus===0.75);
      if(name==='imac-quotes')assert.ok(c.standbyUntouched);
      assert.ok(c.readOnly && c.nonRoot && c.tmpfs && c.live && c.publishedPorts===0 &&
        c.smoke.smoke && !c.smoke.live && c.smoke.version===obj.version && c.stagingAndContainerRemoved);
    }
  }else if (name.endsWith('-alerts')){
    const [a,b]=obj.alerts.rounds;
    assert.ok(obj.alerts.complete&&obj.alerts.rounds.length===2&&b.resumedRules===a.deferred);
    for(const r of [a,b]){
      verifyTime(r.at);
      assert.ok(r.session && r.owners===12 && r.checked===12 && r.rules===288 && r.received===r.requested);
      assert.equal(r.failed+r.sourceErrors+r.errors+r.triggered,0);
      summary.alertSweeps++;
    }
  }else if(name.endsWith('-browser')){
    ui(obj.browser.rounds);
    assert.deepEqual(obj.browser.rounds.map(r=>r.width).sort((a,b)=>a-b),[390,1440]);
    summary.browserRounds+=obj.browser.rounds.length;
  }else if(name.endsWith('-mobile')){
    assert.equal(obj.hardware,false);
    ui(obj.rounds);
    assert.deepEqual(obj.rounds.map(r=>r.engine).sort(),['chromium','webkit']);
    for(const r of obj.rounds){
      pair(r);
      assert.deepEqual(r.searchThenClear,[1,200]);
      assert.deepEqual(r.pctSort,['desc','asc','reset']);
      assert.ok(r.nextStock && r.menuItems===6 && r.returnedRows===200);
      assert.equal(r.landscapeOverflow+r.returnedOverflow+r.tableOverflowPx,0);
      summary.mobileRounds++;
    }
  }else{
    scores(obj.round);
    assert.deepEqual(obj.batches.map(b=>b.ms),obj.round.scoreBatchesMs);
    assert.equal(obj.stats.deferredPositions,obj.round.deferred);
    const rows=Object.values(obj.stats.bySource);
    assert.equal(rows.reduce((sum,s)=>sum+s.durationMs.n,0),obj.stats.finishedNetworkRequests);
    for(const row of rows)assert.equal(row.durationMs.n,total(row.outcomes));
    summary.diagnostics++;
  }
  files.push(name);
}
assert.ok(files.length);
console.log(JSON.stringify({date,complete:files.length===names.length,files:files.length,...summary}));
