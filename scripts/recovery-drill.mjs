#!/usr/bin/env node
// 本地全程使用新建的临时实例、虚构账号和回环地址。只调用角色文件和快照命令，绝不运行 --tick。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import decision from '../src/lib/switch-decision.js';
import { startApp, bootstrapAdmin } from '../test/helpers/app.mjs';
import { prepareStandbyDatabase } from './standby-db.mjs';
import { recoveryCheck, sha256, inspect } from './recovery-check.mjs';

const env = { GP_SWITCH_DISABLE:'1', GP_IMAC_DISABLE:'1', GP_ROLE_FILE:'', GP_PAPER_HOURS_DISABLE:'0' };
const config = decision.normalizeConfig({failover:{enabled:true,mode:'auto',requireFreshData:true,maxDataAgeSec:1800}});
const list = [{secid:'1.600000',name:'样本甲'},{secid:'0.000001',name:'样本乙'}];
const batch = {batchId:'drill-once',amount:1000,note:'恢复演练'};
const dbPath = app => path.join(app.dataDir,'gp.sqlite');
function command(app, ...args) {
  assert.equal(fs.realpathSync(path.dirname(app.work)),fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(app.work).startsWith('gp-test-'));
  assert.ok(['--role','--snapshot'].includes(args[0]));
  return execFileSync(process.execPath, ['--no-warnings',path.join(app.work,'scripts/role-agent.mjs'),
    ...args,'--data-dir='+app.dataDir,'--gp-dir='+app.work],{cwd:app.work,encoding:'utf8',timeout:15000});
}
function setRole(app,instance,role) {
  assert.match(command(app,'--role','--instance='+instance,'--role='+role,'--by=manual'),/ROLE_OK/);
}
async function health(app,instance,role) {
  const end=Date.now()+9000;
  for (;;) {
    const { body }=await app.client().get('/api/health');
    if (body?.ok && body.instance===instance && body.role===role) return body;
    if (Date.now()>end) throw new Error('隔离实例健康状态未更新');
    await pause(150);
  }
}

function snapshotOf(app,instance) {
  const result=JSON.parse(command(app,'--snapshot','--if-active','--instance='+instance));
  assert.equal(result.ok,true);
  const sha=sha256(result.file);
  const report=recoveryCheck(result.file,sha);
  assert.equal(report.tables.users,1);
  assert.equal(report.paper.pending,1);
  assert.equal(report.paper.positions,1);
  assert.equal(report.paper.histories,1);
  assert.equal(report.paper.batches,1);
  assert.equal(report.paper.embedded,true);
  return {file:result.file,sha,report};
}

function exerciseRole(instance, snapshot) {
  const role={instance,role:'standby'};
  const decide=(opts={})=>decision.decideFailover({role,publicHealth:{ok:false},peerLocalHealthy:false,
    config,snapshot,failures:config.failover.failureThreshold,...opts});
  assert.equal(decide({failures:config.failover.failureThreshold-1}).action,'idle');
  assert.equal(decide({peerLocalHealthy:true}).reason,'peer-alive-lan');
  assert.equal(decide({snapshot:null}).reason,'no-snapshot');
  assert.equal(decide({snapshot:{...snapshot,ageSec:1801}}).reason,'stale-data-refused');
  assert.equal(decide().action,'promote');
  assert.equal(decision.decideWatchdog({role}).allow,false);
}

function install(app, instance, source, previous) {
  setRole(app,instance,'standby');
  // 留一份内容冲突的旧配置，证明接管后不会沿用备机的费率。
  fs.writeFileSync(path.join(app.dataDir,'paper-config.json'),JSON.stringify({fees:{slippageBps:1}}));
  const kind = instance==='imac'?'from-nas':'bridge';
  const dir = instance==='imac'?path.join(app.work,'backup/from-nas'):path.join(app.dataDir,'bridge-backup');
  fs.mkdirSync(dir,{recursive:true});
  const name = path.basename(source.file);
  const file = path.join(dir,name);
  fs.copyFileSync(source.file,file,fs.constants.COPYFILE_EXCL);
  assert.equal(sha256(file),source.sha);
  const stat=fs.statSync(file);
  const picked=decision.pickSnapshot({candidates:[{kind,name,size:stat.size,mtime:stat.mtimeMs}],incoming:kind});
  exerciseRole(instance,picked.best);

  // 回切时复制已中断的旧节点本地库，包括当时尚未 checkpoint 的 WAL。
  if (previous) for (const suffix of ['','-wal','-shm']) {
    if (fs.existsSync(dbPath(previous)+suffix)) fs.copyFileSync(dbPath(previous)+suffix,dbPath(app)+suffix);
  }
  const prepared=prepareStandbyDatabase({snapshot:{...picked.best,file},dbFile:dbPath(app),instance,failover:config.failover});
  try {
    const backup=prepared.install();
    assert.ok(backup && fs.existsSync(backup));
    if (previous) {
      const old=new DatabaseSync(backup,{readOnly:true});
      try { assert.equal(old.prepare("SELECT count(*) n FROM user_extras WHERE key='post_snapshot_marker'").get().n,1); }
      finally { old.close(); }
    }
    const after=inspect(dbPath(app));
    assert.deepEqual(after.tables,source.report.tables);
    assert.deepEqual(after.paper,source.report.paper);
    return prepared.confirmBeforeActivation;
  } finally { prepared.close(); }
}

async function takeover({source,instance,old,previous,cookie,count}) {
  const started=performance.now();
  await old.interrupt();
  const reachable=await fetch(old.base+'/api/health',{signal:AbortSignal.timeout(1500)}).then(()=>true,()=>false);
  assert.equal(reachable,false);
  setRole(old,instance==='imac'?'nas':'imac','standby');
  let confirm;
  const app=await startApp({mode:'sqlite',env,beforeStart:ctx=>{confirm=install(ctx,instance,source,previous);}});
  try {
    await health(app,instance,'standby');
    const localMs=Math.round(performance.now()-started);
    assert.equal(confirm(),true);
    setRole(app,instance,'active');
    const status=await health(app,instance,'active');
    const client=app.client(cookie);
    const portfolio=await client.get('/api/portfolio');
    assert.equal(portfolio.status,200);
    assert.equal(portfolio.body.watchlist.length,count);
    const details=await client.get('/api/admin/paper/capital-details?batchId='+batch.batchId);
    assert.equal(details.body.done.length,1);
    const retry=await client.post('/api/admin/paper/inject',batch);
    assert.equal(retry.body.duplicate,true);
    const db=new DatabaseSync(dbPath(app),{readOnly:true});
    try {
      const config=JSON.parse(db.prepare("SELECT value_json FROM paper_state WHERE key='config'").get().value_json);
      assert.equal(config.fees.slippageBps,9);
      assert.equal(config.trading.limitQueue,true);
      const account=JSON.parse(db.prepare("SELECT value_json FROM user_extras WHERE key='paper'").get().value_json);
      assert.equal(account.cash,101000);
      assert.equal(account.capital.events.filter(e=>e.batchId===batch.batchId).length,1);
    } finally { db.close(); }
    const value=inspect(dbPath(app));
    assert.equal(value.paper.pending,1);
    assert.equal(value.paper.automatic,0);
    assert.equal(value.tables.sessions,1);
    const former={instance:instance==='imac'?'nas':'imac',role:'standby'};
    assert.equal(decision.decideTunnel({role:former,publicHealth:status}).allow,false);
    assert.equal(decision.decideWatchdog({role:former}).allow,false);
    return {app,client,detail:{instance,localMs,verifiedMs:Math.round(performance.now()-started),
      restoredWatch:count,session:true,pendingUnchanged:true,capitalOnce:true,rulesVerified:true,hashVerified:true,freshBeforeActive:true,oldSideFenced:true}};
  } catch (err) {
    await app.stop();
    throw err;
  }
}

function writeFixture(app,key,value) {
  const db=new DatabaseSync(dbPath(app));
  try {
    const uid=db.prepare('SELECT id FROM users LIMIT 1').get().id;
    db.prepare('INSERT INTO user_extras(user_id,key,value_json,updated_at) VALUES (?,?,?,?)')
      .run(uid,key,JSON.stringify(value),Date.now());
  } finally { db.close(); }
}

export async function drill() {
  const primary=await startApp({mode:'sqlite',env,beforeStart:ctx=>setRole(ctx,'nas','active')});
  const apps=[primary];
  try {
    await health(primary,'nas','active');
    const client=await bootstrapAdmin(primary,'drilladmin');
    assert.equal((await client.post('/api/portfolio',{watchlist:list.slice(0,1)})).status,200);
    writeFixture(primary,'paper',{cash:100000,positions:{'1.600000':{shares:100,cost:10}},
      orders:[{id:'exercise',status:'pending',side:'buy',secid:'1.600000',shares:100,price:1}],
      adminAuto:{enabled:false}});
    assert.equal((await client.post('/api/admin/paper/config',{fees:{slippageBps:9},trading:{limitQueue:true}})).status,200);
    const injected=await client.post('/api/admin/paper/inject',batch);
    assert.equal(injected.body.users,1);
    const first=snapshotOf(primary,'nas');
    // 明确验证快照之后的写入仅在原侧备份中，不能宣称恢复点覆盖了尚未复制的数据。
    writeFixture(primary,'post_snapshot_marker',{pending:true});
    const failover=await takeover({source:first,instance:'imac',old:primary,cookie:client.cookie,count:1});
    apps.push(failover.app);
    assert.equal((await failover.client.post('/api/portfolio',{watchlist:list})).status,200);
    const reverse=snapshotOf(failover.app,'imac');
    assert.equal(reverse.report.tables.watchlist,2);
    const back=await takeover({source:reverse,instance:'nas',old:failover.app,previous:primary,cookie:client.cookie,count:2});
    apps.push(back.app);
    return {ok:true,at:new Date().toISOString(),isolated:true,productionTraffic:false,roles:[failover.detail,back.detail],
      failuresRequired:config.failover.failureThreshold,afterSnapshotWriteOnlyInBackup:true};
  } finally {
    await Promise.allSettled(apps.map(app=>app.stop()));
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(await drill()));
}
