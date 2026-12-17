import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import decision from '../src/lib/switch-decision.js';
import store from '../lib/store.js';
import { prepareStandbyDatabase, replaceStoppedCopy } from '../scripts/standby-db.mjs';
import { sha256, recoveryCheck } from '../scripts/recovery-check.mjs';
import { drill } from '../scripts/recovery-drill.mjs';

const dbOpen = (file, fn) => {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
};
function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gp-stage-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,'data/bridge-backup');
  fs.mkdirSync(dir,{recursive:true});
  const now=Date.now();
  const name='gp-'+new Date(now-60000).toISOString().replace(/[-:TZ.]/g,'').slice(0,14)+'.sqlite';
  const file=path.join(dir,name);
  const dbFile=path.join(root,'data/gp.sqlite');
  dbOpen(file,db=>{
    db.exec(store.SCHEMA);
    store.runMigrations(db);
    db.exec("INSERT INTO paper_state(key,value_json,updated_at) VALUES('config','{}',1)");
    db.exec("INSERT INTO users(id,username,username_lc,salt,hash) VALUES('u','demo','demo','test','test')");
  });
  fs.copyFileSync(file,dbFile);
  dbOpen(dbFile,db=>db.exec("UPDATE users SET username='previous'"));
  const snapshot={name,file,size:fs.statSync(file).size,kind:'bridge'};
  return {dbFile,snapshot,instance:'nas',failover:{requireFreshData:true,maxDataAgeSec:1800},now:()=>now};
}
const login=file=>dbOpen(file,db=>db.prepare('SELECT username FROM users').get().username);

test('隔离主机进程中断后双向恢复，旧机保持停写，保留原库已提交的 WAL', {timeout:60000},async()=>{
  const report=await drill();
  assert.equal(report.productionTraffic,false);
  assert.equal(report.ok,true);
  assert.equal(report.afterSnapshotWriteOnlyInBackup,true);
  assert.deepEqual(report.roles.map(r=>r.instance),['imac','nas']);
  assert.ok(report.roles.every(r=>r.session && r.pendingUnchanged && r.capitalOnce && r.rulesVerified && r.hashVerified && r.freshBeforeActive && r.oldSideFenced));
});

test('备机接管预检和安装均校验时效，修改文件时间不能掩盖旧内容',t=>{
  const input=setup(t);
  const before=sha256(input.dbFile);
  const file=input.snapshot.file;
  let now=input.now();
  input.now=()=>now;
  const stage=prepareStandbyDatabase(input);
  now+=1900000;
  assert.throws(()=>stage.install(),/超时/);
  fs.utimesSync(file,new Date(),new Date());
  const stale=prepareStandbyDatabase.bind(null,input);
  assert.throws(stale,/超时/);
  const picked=decision.pickSnapshot({now:input.now(),candidates:[{...input.snapshot,mtime:Date.now()}]});
  assert.ok(picked.best.ageSec>1800);
  const other=decision.pickSnapshot({now:Date.now(),candidates:[{...input.snapshot,mtime:Date.now(),name:'gp-20001220T111420Z.sqlite'}]});
  assert.ok(other.best.ageSec>1800);
  stage.close();
  assert.equal(sha256(input.dbFile),before);
});

test('预检后候选发生变化时中止换库，遇到损坏、来源错误、无效关联、版本超前均停在预检',t=>{
  const input=setup(t);
  const original=sha256(input.dbFile);
  const file=input.snapshot.file;
  const stage=prepareStandbyDatabase(input);
  dbOpen(file,db=>db.exec("UPDATE users SET username='changed'"));
  assert.throws(()=>stage.install(),/变化/);
  stage.close();
  assert.throws(()=>prepareStandbyDatabase({...input,instance:'imac'}),/来源/);
  assert.throws(()=>recoveryCheck(file,'a'.repeat(64)),/校验值/);
  dbOpen(file,db=>db.exec('PRAGMA user_version=9999'));
  assert.throws(()=>prepareStandbyDatabase(input),/不兼容/);
  dbOpen(file,db=>db.exec("PRAGMA user_version="+store.SCHEMA_VERSION+"; PRAGMA foreign_keys=OFF; INSERT INTO sessions(token_hash,user_id) VALUES('example','no_such_user')"));
  input.snapshot.size=fs.statSync(file).size;
  assert.throws(()=>prepareStandbyDatabase(input),/无效关联/);
  fs.writeFileSync(file,'damaged');
  input.snapshot.size=fs.statSync(file).size;
  assert.throws(()=>prepareStandbyDatabase(input));
  assert.equal(sha256(input.dbFile),original);
});

test('本机启动检查未通过可撤销换库，旧库与未确认的新写入分别保留',t=>{
  const input=setup(t);
  const stage=prepareStandbyDatabase(input);
  const backup=stage.install();
  try {
    assert.equal(login(backup),'previous');
    assert.equal(login(input.dbFile),'demo');
    dbOpen(input.dbFile,db=>db.exec("UPDATE users SET username='after-restore'"));
    stage.rollback();
    assert.equal(login(input.dbFile),'previous');
    const dir=path.dirname(input.dbFile);
    const left=fs.readdirSync(dir).find(n=>n.startsWith('gp.sqlite.bak-unconfirmed-'));
    assert.equal(login(path.join(dir,left)),'after-restore');
  } finally { stage.close(); }
});

test('手动切换用校验过的独立副本，目标备份冲突时不得覆盖旧库，回滚仍保留未确认写入',t=>{
  const {snapshot,dbFile}=setup(t);
  const backup=dbFile+'.bak-switch-test';
  const options={source:snapshot.file,dbFile,backup,expected:sha256(snapshot.file)};
  fs.writeFileSync(backup,'already exists');
  assert.throws(()=>replaceStoppedCopy(options),/EEXIST/);
  assert.equal(login(dbFile),'previous');
  fs.unlinkSync(backup);
  const expected=replaceStoppedCopy(options);
  assert.equal(login(dbFile),'demo');
  assert.equal(login(backup),'previous');
  const restored=dbFile+'.unconfirmed';
  replaceStoppedCopy({source:backup,dbFile,expected,backup:restored,rollback:true});
  assert.equal(login(dbFile),'previous');
  assert.equal(login(restored),'demo');
});

test('只有旧库或模拟盘配置缺失时可以离线检查，不能用备机本地规则冒充源机配置',t=>{
  const input=setup(t);
  dbOpen(input.snapshot.file,db=>db.exec("DROP TABLE paper_state; PRAGMA user_version=7"));
  input.snapshot.size=fs.statSync(input.snapshot.file).size;
  const report=recoveryCheck(input.snapshot.file);
  assert.equal(report.paper.embedded,false);
  assert.throws(()=>prepareStandbyDatabase(input),/模拟盘配置/);
  assert.equal(login(input.dbFile),'previous');
  assert.equal(recoveryCheck(input.snapshot.file).version,7);
});

test('旧快照升级演练必须比对主机摘要，完成后原库、原规则均保持原样',async t=>{
  const {rehearseUpgrade}=await import('../scripts/recovery-upgrade.mjs');
  const {dbFile,snapshot}=setup(t);
  dbOpen(snapshot.file,db=>db.exec('DROP TABLE paper_state; PRAGMA user_version=7'));
  const dir=path.dirname(dbFile);
  const file=path.join(dir,'paper-config.json');
  fs.writeFileSync(file,JSON.stringify({fees:{min:3},capitalBatches:[{batchId:'old',users:3}]}));
  const before=sha256(snapshot.file),hash=sha256(file);
  assert.throws(()=>rehearseUpgrade(snapshot.file,before,dir,'a'.repeat(64)),/配置/);
  const report=rehearseUpgrade(snapshot.file,before,dir,hash);
  assert.equal(report.to,store.SCHEMA_VERSION);
  assert.equal(report.summaries,1);
  assert.equal(report.journals,0);
  assert.equal(report.configVerified,true);
  assert.equal(sha256(file),hash);
  assert.equal(sha256(snapshot.file),before);
});

test('启动时快照恰好过期或文件变化，不允许升为主机，原业务库仍可还原', t => {
  for (const change of ['time', 'source', 'destination']) {
    const input=setup(t);
    let now = input.now();
    const stage=prepareStandbyDatabase({...input, now:()=>now});
    try {
      assert.throws(()=>stage.confirmBeforeActivation(), /尚未安装/);
      stage.install();
      dbOpen(input.dbFile,db=>db.exec("UPDATE users SET username='local-started'"));
      assert.equal(stage.confirmBeforeActivation(), true);
      if (change==='time') {
        now += 1741000;
        assert.throws(()=>stage.confirmBeforeActivation(), /超时/);
      } else if (change==='source') {
        dbOpen(input.snapshot.file,db=>db.exec("UPDATE users SET username='different'"));
        assert.throws(()=>stage.confirmBeforeActivation(), /快照发生变化/);
      } else {
        fs.renameSync(input.dbFile,input.dbFile+'.temporary');
        fs.copyFileSync(input.snapshot.file,input.dbFile);
        assert.throws(()=>stage.confirmBeforeActivation(), /被替换/);
        assert.throws(()=>stage.rollback(), /禁止覆盖/);
        assert.equal(login(input.dbFile),'demo');
        continue;
      }
      stage.rollback();
      assert.equal(login(input.dbFile),'previous');
    } finally { stage.close(); }
  }
});

test('手动切换提前区分旧源库、缺失的随库规则、缺少明细的未完成批次及可用 v8 快照',async t=>{
  const {createSwitchover}=await import('../src/lib/switchover.js');
  const {inspectSwitchSource}=createSwitchover({env:{GP_SWITCH_DISABLE:'1'}})._internals;
  const {snapshot:{file}}=setup(t);
  assert.equal(await inspectSwitchSource(file),'');
  dbOpen(file,db=>db.prepare("UPDATE paper_state SET value_json=? WHERE key='config'")
    .run(JSON.stringify({capitalBatches:[{batchId:'again',pending:true}]})));
  await assert.rejects(inspectSwitchSource(file),/没有恢复清单/);
  dbOpen(file,db=>db.exec('DELETE FROM paper_state'));
  await assert.rejects(inspectSwitchSource(file),/缺少随库/);
  dbOpen(file,db=>db.exec('DROP TABLE paper_state; PRAGMA user_version=7'));
  assert.match(await inspectSwitchSource(file),/v7.*备份.*v8/);
  dbOpen(file,db=>db.exec('DELETE FROM users'));
  await assert.rejects(inspectSwitchSource(file),/没有账号/);
});
