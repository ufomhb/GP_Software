import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import store from '../lib/store.js';
import state from '../lib/paper-state.js';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gp-paper-state-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  db.exec(store.SCHEMA);
  db.exec('DROP TABLE paper_state; PRAGMA user_version=7');
  const migrated=store.runMigrations(db);
  assert.ok(migrated.applied.some(m=>m.version===8));
  const api=state.create({sqlite:true,openDb:()=>db,dir});
  const job={batchId:'a',amount:1200,targets:[{id:'first'},{id:'last'}],done:['first']};
  const config={fees:{slippageBps:3},capitalBatches:[{batchId:'a',pending:true},{batchId:'legacy',users:2}]};
  const configFile=path.join(dir,'paper-config.json');
  const folder=path.join(dir,'paper-capital');
  fs.mkdirSync(folder);
  const file=path.join(folder,state.batchKey('a').slice(6)+'.json');
  store.writeJsonFile(configFile,config);
  return {db,api,config,job,configFile,file};
}

test('v7 升级后仅初次导入模拟盘规则与批次，旧摘要可保留，备用机残留文件不覆盖随库数据',t=>{
  const {api,config,job,file,configFile}=fixture(t);
  store.writeJsonFile(file,job);
  api.init();
  assert.deepEqual(api.job('a'),job);
  assert.deepEqual(api.config(),config);
  assert.equal(api.job('legacy'),null);
  const done={...job,done:['first','last'],result:{batchId:'a',users:2}};
  const updated={...config,capitalBatches:[done.result]};
  api.save(updated,done);
  fs.writeFileSync(configFile,'{}');
  fs.writeFileSync(file,'malformed');
  api.init();
  assert.deepEqual(api.config(),updated);
  assert.deepEqual(api.job('a'),done);
});

test('可恢复批次缺失、文件错配或名单损坏时禁止静默混用数据，修复后可以重新导入',t=>{
  const {api,job,file,db}=fixture(t);
  assert.throws(()=>api.init(),/缺少目标清单/);
  store.writeJsonFile(file,{...job,batchId:'another'});
  assert.throws(()=>api.init(),/批次标识/);
  store.writeJsonFile(file,{...job,done:['wrong']});
  assert.throws(()=>api.init(),/完成名单/);
  assert.equal(db.prepare('SELECT count(*) n FROM paper_state').get().n,0);
  store.writeJsonFile(file,job);
  api.init();
  assert.deepEqual(api.job(job.batchId),job);
});

test('批次完成状态写入中断时，目录和清单一起回滚',t=>{
  const {api,config,job,file,db}=fixture(t);
  store.writeJsonFile(file,job);
  api.init();
  db.exec("CREATE TRIGGER stop_update BEFORE UPDATE ON paper_state WHEN NEW.key LIKE 'batch:%' BEGIN SELECT RAISE(ABORT,'interrupted'); END;");
  assert.throws(()=>api.save({capitalBatches:[]},{...job,done:['first','last']}),/interrupted/);
  assert.deepEqual(api.config(),config);
  assert.deepEqual(api.job('a'),job);
});
