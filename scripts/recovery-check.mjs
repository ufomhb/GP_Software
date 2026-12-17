#!/usr/bin/env node
// 仅用候选快照的私有临时副本演练。不会调用切换、隧道、推送或任何在线服务。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const stable = ['users','sessions','portfolio_funds','portfolio_holdings','watchlist',
  'user_extras','push_config','strategy_records','strategy_meta'];
export function sha256(file) {
  const hash=createHash('sha256');
  const fd=fs.openSync(file,'r');
  const buf=Buffer.alloc(256*1024);
  try {
    for (let n;(n=fs.readSync(fd,buf))>0;) hash.update(buf.subarray(0,n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

export function inspect(file, validateState) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok') throw new Error('快照完整性检查未通过');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('快照存在无效关联');
    const tables={};
    for(const table of stable) tables[table]=db.prepare('SELECT count(*) n FROM '+table).get().n;
    const paper={accounts:0,positions:0,pending:0,automatic:0,alerts:0,histories:0,embedded:false,batches:0,pendingBatches:0};
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_state'").get()) {
      tables.paper_state=db.prepare('SELECT count(*) n FROM paper_state').get().n;
      const ids=new Set();
      let config;
      for (const { key, value_json } of db.prepare('SELECT key,value_json FROM paper_state').iterate()) {
        const item=JSON.parse(value_json);
        validateState?.(key,item);
        if (!item || typeof item!=='object' || Array.isArray(item)) throw new Error('模拟盘规则或批次不可用');
        if (key==='config') { config=item; continue; }
        if (typeof item.batchId!=='string' || key!=='batch:'+createHash('sha256').update(item.batchId).digest('hex')
          || !Array.isArray(item.targets) || !Array.isArray(item.done)) throw new Error('加资批次标识与清单不匹配');
        ids.add(item.batchId);
      }
      paper.embedded=!!config;
      paper.batches=ids.size;
      for (const batch of config?.capitalBatches || []) {
        if (!batch.pending && !batch.failed) continue;
        if (!ids.has(batch.batchId)) throw new Error('未完成的加资批次没有恢复清单');
        paper.pendingBatches++;
      }
    }
    for(const row of db.prepare("SELECT key,value_json FROM user_extras WHERE key IN ('paper','alerts','paper_watch_history_v1')").iterate()) {
      let item;
      try { item=JSON.parse(row.value_json); } catch { throw new Error('账户扩展数据无法解析'); }
      if(row.key==='paper') {
        if (!Number.isFinite(item?.cash)) throw new Error('模拟账户金额异常');
        paper.accounts++;
        paper.positions+=Object.keys(item.positions || {}).length;
        paper.pending+=(item.orders||[]).filter(o=>o.status==='pending').length;
        if(item.adminAuto?.enabled) paper.automatic++;
      } else if(row.key==='alerts' && item?.enabled) paper.alerts++;
      else if(row.key==='paper_watch_history_v1' && Array.isArray(item)) paper.histories++;
    }
    return {version:db.prepare('PRAGMA user_version').get().user_version,tables,paper};
  } finally { db.close(); }
}

export function recoveryCheck(source,expected='') {
  const started=performance.now();
  if (!source || !fs.lstatSync(source).isFile()) throw new Error('需指定独立数据库快照');
  if (fs.existsSync(source+'-wal') || fs.existsSync(source+'-journal')) throw new Error('请先生成独立快照，不直接使用运行中的数据库');
  const sha=sha256(source);
  if (expected && sha!==expected.toLowerCase()) throw new Error('快照与源端校验值不一致');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'gp-recovery-'));
  try {
    const target=path.join(root,'recovered.sqlite');
    fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(target,0o600);
    if(sha256(target)!==sha) throw new Error('恢复副本与快照校验值不一致');
    const before=inspect(target);
    const db=new DatabaseSync(target);
    try {
      db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE; CREATE TABLE __recovery_probe (n INTEGER); INSERT INTO __recovery_probe VALUES(1); ROLLBACK;');
      if(db.prepare("SELECT name FROM sqlite_master WHERE name='__recovery_probe'").get()) throw new Error('事务回滚失败');
    } finally { db.close(); }
    const after=inspect(target);
    if (JSON.stringify(before)!==JSON.stringify(after) || sha256(source)!==sha) throw new Error('恢复核验不一致');
    return {ok:true,at:new Date().toISOString(),ms:Math.round(performance.now()-started),
      sourceDigestVerified:!!expected,bytes:fs.statSync(source).size,integrity:'ok',rollback:true,...after};
  } finally {
    if (path.dirname(root)===path.resolve(os.tmpdir()) && path.basename(root).startsWith('gp-recovery-')) {
      fs.rmSync(root,{recursive:true,force:true});
    }
  }
}

if((process.argv[1]==='-' && import.meta.url.endsWith('/[eval1]')) || (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url)) {
  try { console.log(JSON.stringify(recoveryCheck(process.argv[2],process.argv[3]))); }
  catch(err) { console.error(JSON.stringify({ok:false,error:err.message})); process.exitCode=1; }
}
