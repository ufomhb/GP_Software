import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import os from 'node:os';
import {DatabaseSync} from 'node:sqlite';

const require=createRequire(import.meta.url);
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gp-qdii-migrate-'));
  for(const sub of ['data','lib']) fs.mkdirSync(path.join(dir,sub));
  for(const name of ['store.js','paper-state.js'])
    fs.copyFileSync(new URL('../lib/'+name,import.meta.url),path.join(dir,'lib',name));
  const store=require(path.join(dir,'lib/store.js'));
  const file=path.join(dir,'data/strategy-log.json');
  const data={
    rules:{quantWeight:0.1},bands:{addBand:0.3,cutBand:0.3},quant:{enabled:true,autoTrain:true},
    autoTune:{enabled:false},tunes:[],
    records:[{date:'2026-12-15',late:false,source:'test'},{date:'2026-12-16',late:true}],
    qdii:{version:'qdii-1',key:'demo',at:123,items:[],funds:{
      '000041':{observations:{from:'2026-12-15',seen:{'2026-12-16':{pct:0.1,at:120}}},
        ledger:[{status:'settled',date:'2026-12-16',y:0.1},{status:'open',date:'2026-12-17'}]},
    }},
  };
  const put=raw=>fs.writeFileSync(file,typeof raw==='string'?raw:JSON.stringify(raw));
  put(data);
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  return {store,file,data,put};
}

test('策略显式迁移覆盖两类账本，空库预演不落盘，重复导入无重复计数，原 JSON 保持不变',t=>{
  const {store,file,data}=fixture(t);
  const preview=store.migrateFromJson({dryRun:true});
  assert.equal(preview.strategyRecords,2);
  assert.equal(preview.qdiiPredictions,2);
  assert.equal(fs.existsSync(store.DB_FILE),false);
  for (let round=0;round<2;round++) {
    const r=store.migrateFromJson({verify:true});
    assert.deepEqual(r.verify,{ok:true,problems:[]});
    store.close();
    const db=new DatabaseSync(store.DB_FILE,{readOnly:true});
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
      const entry=db.prepare('SELECT payload FROM strategy_meta').get();
      const {records,...meta}=data;
      assert.deepEqual(JSON.parse(entry.payload),meta);
      assert.deepEqual(db.prepare('SELECT payload FROM strategy_records ORDER BY date').all().map(v=>JSON.parse(v.payload)),records);
    } finally {db.close();}
  }
  assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify(data));
});

test('已更新的 SQLite 留存优先，遇到不同来源停止，不改目标库和源文件',t=>{
  const {store,file,data}=fixture(t);
  store.migrateFromJson({verify:true});
  store.close();
  const db=new DatabaseSync(store.DB_FILE);
  try {
    const newer=structuredClone(data);
    newer.qdii.at++;
    db.prepare('UPDATE strategy_meta SET payload=?').run(JSON.stringify(newer));
    db.exec("INSERT INTO users(id,username,username_lc,salt,hash) VALUES('later','later','later','fake','fake')");
    assert.throws(()=>store.migrateFromJson({verify:true}),/目标库已有不同/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE id='later'").get().n,1);
    assert.deepEqual(JSON.parse(db.prepare('SELECT payload FROM strategy_meta').get().payload),newer);
    assert.ok(store.verifyAgainstJson().problems.some(s=>s.includes('QDII')));
    assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify(data));
  } finally {db.close();}
});

test('策略文件损坏、重复日期、损坏的留存结构在建库前阻断',t=>{
  const {store,put,data}=fixture(t);
  for(const source of ['{',null,{records:[data.records[0],data.records[0]]},{qdii:{funds:{x:{ledger:null}},items:[]}}]) {
    put(source);
    assert.throws(()=>store.migrateFromJson({verify:true}),/策略文件结构异常/);
    assert.equal(fs.existsSync(store.DB_FILE),false);
  }
});


test('策略导入途中写入失败时回滚策略事务，修复后可以完整重试',t=>{
  const {store}=fixture(t);
  const db=new DatabaseSync(store.DB_FILE);
  try {
    db.exec(store.SCHEMA);
    db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON strategy_records WHEN NEW.date='2026-12-16' BEGIN SELECT RAISE(ABORT,'migration interrupted'); END");
    assert.throws(()=>store.migrateFromJson(),/migration interrupted/);
    for (const table of ['strategy_records','strategy_meta']) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
    db.exec('DROP TRIGGER reject_second');
    assert.equal(store.migrateFromJson({verify:true}).verify.ok,true);
  } finally { db.close(); }
});
