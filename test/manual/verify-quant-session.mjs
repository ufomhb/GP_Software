// 盘中单次隔离验证。只看临时账户原有的一分钟轮询，不手动触发 tick、不提交委托。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash,randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { startApp, bootstrapAdmin } from '../helpers/app.mjs';
import { timings } from '../../scripts/session-profile.mjs';
import Q from '../../src/services/paper-quant.js';

import { warmupFixture } from './quant-warmup-fixture.mjs';

assert.ok(process.argv.length===2 || (process.argv.length===3 && ['--adaptive','--paced-experiment'].includes(process.argv[2])));
const adaptive=process.argv[2]==='--adaptive';
const fixture=process.argv[2]==='--paced-experiment'?warmupFixture():null;
const rounds=fixture?3:11;
const initial=Date.now();
assert.ok([initial,initial+12*60000].every(at=>Q.session(at,[]).open),'至少需要连续 12 分钟盘中时间');
const sample=JSON.parse(fs.readFileSync(new URL('../../scripts/fixtures/session-universe.json',import.meta.url)));
assert.equal(new Set(sample).size,200);
const app=await startApp({mode:'sqlite',beforeStart:fixture?.beforeStart,env:{ALLOW_REGISTER:'1',GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',
  GP_NAS_DISABLE:'1',GP_WRITER_DIR:'',GP_WRITER_HOME:'',GP_REQUIRE_WRITER:'',GP_REQUIRE_WITNESS:'',
  GP_ROLE_FILE:'',GP_DATA_DIR:'',GP_INSTANCE:'',GP_PAPER_CLOCK:'',GP_PAPER_HOURS_DISABLE:'0',GP_PAPER_INDUSTRY_DISABLE:'0'}});
const result={version:JSON.parse(fs.readFileSync(new URL('../../package.json',import.meta.url))).version,isolated:true,
  sampleSha256:createHash('sha256').update(JSON.stringify(sample)).digest('hex'),startedAt:new Date(initial).toISOString(),
  upstream:'live',store:'temporary SQLite',observeOnly:true,autoTune:false,manualTick:false,rounds:[]};
try {
  assert.match(app.base,/^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(fs.realpathSync(path.dirname(app.work)),fs.realpathSync(os.tmpdir()));
  const route='/api/admin/paper/quant';
  const admin=await bootstrapAdmin(app,'quantverify',randomBytes(20).toString('hex'));
  const other=app.client();
  assert.equal((await other.get(route)).status,401);
  assert.equal((await other.post('/api/auth/register',{username:'quantsample',password:randomBytes(20).toString('hex')})).status,200);
  assert.equal((await other.get(route)).status,403);
  const rules=adaptive?Q.settings({...Q.DEFAULTS,engine:'adaptive'}):Q.DEFAULTS;
  const enabled={enabled:true,version:'',confirm:true,rules,observeOnly:true,autoTune:false};
  assert.equal((await other.post(route,enabled)).status,403);
  const watchlist=sample.map(secid=>({secid,code:secid.slice(2),name:'公开样本'}));
  const saved=await admin.post('/api/portfolio',{watchlist});
  assert.ok(saved.status===200 && !saved.body?.conflict);
  const before=(await admin.get('/api/paper')).body;
  assert.ok(before.tradingSession.open && !before.trades.length && !before.positions.length && !before.orders.length);
  const current=(await admin.get(route)).body;
  assert.ok(!current.enabled && current.writable && current.items.length===sample.length);
  const setup=await admin.post(route,enabled);
  assert.ok(setup.status===200 && setup.body.enabled && setup.body.observeOnly && !setup.body.autoTune);
  const began=setup.body.changedAt;
  result.enabledAt=new Date(began).toISOString();
  result.adminGateVerified=true;
  const count=(obj,k)=>{obj[k]=(obj[k]||0)+1;};
  const deadline=initial+12*60000;
  while(result.rounds.length<rounds && Date.now()<deadline){
    const prev=result.rounds.at(-1)?.at;
    await pause(Math.min(55000,Math.max(1500,(prev||began)+54000-Date.now())));
    const state=await admin.get(route);
    assert.ok(state.status===200 && state.body.observeOnly && state.body.enabled && state.body.session.open);
    const v=state.body;
    if(!v.lastAt || v.lastAt===prev)continue;
    assert.equal(v.scans.length,result.rounds.length+1);
    const s=v.scans.at(-1);
    assert.ok(s.observation && !v.error && s.at===v.lastAt && s.count===sample.length && s.scored===v.scored);
    assert.ok(v.count===0 && !v.trades.length && !v.held && v.available===before.availableCash && !v.risk);
    const unscored={},ages=[],providers={};
    for(const item of v.items){
      assert.ok(!['buy','sell'].includes(item.action));
      if(Number.isFinite(item.score)){
        const age=s.at-item.quoteAt;
        assert.ok(age>=0 && age<=90000 && Q.session(item.quoteAt,[]).open);
        ages.push(age);
        count(providers,['eastmoney','tencent','sina'].includes(item.provider)?item.provider:'other');
      }else{
        // 报告只写类别和计数，不抄录标的、账户或动态提示。
        const why=String(item.reason||'');
        const label=['行情缺报','非实时成交价','报价时间缺失或过期','行情字段缺失或异常','跳过新股、风险警示及退市股'].includes(why)
          ?why:/日线|评分|历史/.test(why)?'等待日线或评分':'其他';
        count(unscored,label);
      }
    }
    assert.equal(ages.length,s.scored);
    const row={at:s.at,elapsedMs:s.at-began,gapMs:prev?s.at-prev:null,watch:s.count,eligible:v.eligible,
      scored:s.scored,skipped:s.skipped,signals:s.signals,unscored,ageMs:timings(ages),providers,incomplete:s.incomplete};
    if(adaptive){
      const predicted=v.items.filter(i=>i.prediction?.ready);
      assert.equal(v.venue,'paper');
      assert.equal(v.rules.engine,'adaptive');
      assert.equal(predicted.length,v.model.ready);
      for(const {prediction:p} of predicted) {
        assert.ok(p.through<p.day && p.calibration.through<p.day && (!p.quality.through || p.quality.through<p.day));
        assert.ok(p.marketAt<=s.at && s.at-p.marketAt<=90000);
        assert.ok(p.up>=0 && p.up<=1 && Number.isFinite(p.expected));
      }
      Object.assign(row,{model:v.model.version,ready:v.model.ready,passed:v.model.passed,pending:v.model.evidence.pending});
    }
    result.rounds.push(row);
    console.error('observed '+result.rounds.length+' | scored '+s.scored+'/'+s.count+' | mock signals '+s.signals);
  }
  assert.equal(result.rounds.length,rounds);
  if(adaptive)assert.ok(result.rounds.some(r=>r.ready>0 && r.pending>=r.ready),'本次未核实有效的盘中预测与留存');
  if(fixture)result.experiment=fixture.report(app.logs());
  const paused=await admin.post(route,{enabled:false});
  assert.ok(paused.status===200&&!paused.body.enabled);
  const after=(await admin.get('/api/paper')).body;
  assert.ok(after.cash===before.cash && after.availableCash===before.availableCash && after.profit===before.profit);
  assert.ok(!after.trades.length && !after.positions.length && !after.orders.length);
  Object.assign(result,{paused:true,orders:0,fills:0,cashUnchanged:true,finishedAt:new Date().toISOString()});
} finally {await app.stop();}
assert.ok(!fs.existsSync(app.work));
console.log(JSON.stringify({...result,temporaryAppRemoved:true}));
