#!/usr/bin/env node
// 旧库和同一来源的旧规则一起做升级预演。只读输入，临时目录中的库在结束时清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import store from '../lib/store.js';
import state from '../lib/paper-state.js';
import { inspect, recoveryCheck, sha256 } from './recovery-check.mjs';

// 除了行数，还比较每张旧表的每一列内容。只返回一致性结果，不输出任何用户数据。
function tableHashes(db,names) {
  const out={};
  for(const name of names) {
    if(!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new Error('异常表名');
    const columns=db.prepare('PRAGMA table_info('+name+')').all();
    const order=columns.map((_,i)=>i+1).join(',');
    const stmt=db.prepare('SELECT * FROM '+name+' ORDER BY '+order);
    stmt.setReadBigInts(true);
    const hash=createHash('sha256');
    for(const row of stmt.iterate()) {
      hash.update(JSON.stringify(row,(_,v)=>typeof v==='bigint'?{integer:String(v)}:v)+'\n');
    }
    out[name]=hash.digest('hex');
  }
  return out;
}

// 如需保留升级副本只能输出到新文件，绝不原地覆盖运行中的数据库。
export function rehearseUpgrade(source, expected, stateDir, configHash, output='') {
  const started=performance.now();
  const configFile=path.join(stateDir,'paper-config.json');
  if (![expected,configHash].every(d=>/^[a-f0-9]{64}$/.test(d))) throw new Error('请提供主机快照和规则的 SHA-256');
  const base=recoveryCheck(source,expected);
  if (base.version>=8) throw new Error('仅为旧版快照预演升级，新版请直接检查随库备份');
  if (!fs.lstatSync(configFile).isFile() || sha256(configFile)!==configHash) throw new Error('配置与主机摘要不符');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gp-upgrade-'));
  try {
    const copy=path.join(root,'trial.sqlite');
    fs.copyFileSync(source,copy,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(copy,0o600);
    if (sha256(copy)!==expected) throw new Error('复制时快照有变化');
    const db=new DatabaseSync(copy);
    let summaries=0, contentVerified=false, comparedTables=0;
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
      const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r=>r.name);
      const before=tableHashes(db,names);
      comparedTables=names.length;
      const result=store.runMigrations(db);
      if (result.to!==store.SCHEMA_VERSION || result.warnings.length) throw new Error('结构升级预演失败');
      const drift=store.schemaDrift(db);
      if (drift.missingTables.length || drift.missingColumns.length) throw new Error('升级后结构不完整');
      state.init(db,stateDir);
      const raw=JSON.parse(fs.readFileSync(configFile,'utf8').replace(/^\uFEFF/,''));
      const config=JSON.parse(db.prepare("SELECT value_json FROM paper_state WHERE key='config'").get().value_json);
      if (!isDeepStrictEqual(config,raw)) throw new Error('升级前后规则不一致');
      summaries=config.capitalBatches?.length || 0;
      contentVerified=isDeepStrictEqual(before,tableHashes(db,names));
      if (!contentVerified) throw new Error('升级前后业务表内容不一致');
      db.exec('PRAGMA journal_mode=DELETE');
    } finally { db.close(); }
    const next=inspect(copy);
    for (const [key,n] of Object.entries(base.tables)) {
      if (next.tables[key]!==n) throw new Error('升级前后业务表数量不一致');
    }
    for (const key of ['accounts','positions','pending','automatic','alerts','histories']) {
      if (next.paper[key]!==base.paper[key]) throw new Error('模拟账户或预警数量不一致');
    }
    if (sha256(configFile)!==configHash || sha256(source)!==expected) throw new Error('预演期间输入发生变化');
    if (output) {
      if (base.version!==7 || !next.paper.embedded) throw new Error('仅允许导出规则完整的 v7 升级副本');
      fs.copyFileSync(copy,output,fs.constants.COPYFILE_EXCL);
      fs.chmodSync(output,0o600);
      const fd=fs.openSync(output,'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      if (sha256(output)!==sha256(copy)) throw new Error('导出副本摘要不一致');
    }
    return {ok:true,isolated:true,from:base.version,to:next.version,integrity:true,configVerified:true,contentVerified,comparedTables,
      ...(output ? {outputSha256:sha256(output)} : {}),
      summaries,journals:next.paper.batches,stableTables:Object.keys(base.tables).length,
      paperUnchanged:true,ms:Math.round(performance.now()-started)};
  } finally {
    if (path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith('gp-upgrade-')) {
      fs.rmSync(root,{recursive:true,force:true});
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(rehearseUpgrade(...process.argv.slice(2))));
}
