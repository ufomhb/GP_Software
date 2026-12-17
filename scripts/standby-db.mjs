// 备机接管的数据库部分。调用方先预检，再停写、复查角色、安装，最后才能启动应用。
// 所有 schema 迁移仅在同目录的独立副本执行。线上库和候选快照都不会被预检修改。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { inspect, sha256 } from './recovery-check.mjs';

const require = createRequire(import.meta.url);
const store = require('../lib/store.js');
const decision = require('../src/lib/switch-decision.js');
// 单独升级守卫时，旧业务包可能暂未包含 snapshotTime。两种受信任的快照名都表达 UTC。
function snapshotTime(name, mtime) {
  if (decision.snapshotTime) return decision.snapshotTime(name,mtime);
  const compact = name.slice(3,-7).replace(/[TZ]/g,'');
  const at = Date.parse(compact.replace(/^(....)(..)(..)(..)(..)(..)$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!Number.isFinite(at) || at > mtime+60000) return 0;
  return Math.min(at,mtime);
}

function syncFile(file) {
  const fd = fs.openSync(file, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function ensureClosed(file) {
  if (['-wal','-shm','-journal'].some(s => fs.existsSync(file+s))) {
    throw new Error('数据库仍有日志或连接，已停止换库');
  }
}

function saveStopped(file, backup) {
  if (!fs.existsSync(file)) {
    ensureClosed(file);
    return false;
  }
  if (!fs.lstatSync(file).isFile()) throw new Error('目标数据库文件类型异常');
  // 非正常退出也要保留已提交的 WAL。先 checkpoint，再备份完整主库，不能直接删日志。
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF');
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (result?.busy !== 0) throw new Error('数据库仍在使用');
  } finally { db.close(); }
  ensureClosed(file);
  fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
  fs.chmodSync(backup,0o600);
  syncFile(backup);
  if (sha256(file) !== sha256(backup)) throw new Error('原库备份校验失败');
  return true;
}

function migrateCopy(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON');
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('快照损坏');
    const result = store.runMigrations(db);
    if (result.to !== store.SCHEMA_VERSION || result.warnings.length) throw new Error('快照版本与备机不兼容');
    const drift = store.schemaDrift(db);
    if (drift.missingTables.length || drift.missingColumns.length) throw new Error('快照结构不完整');
    if (store.SCHEMA_VERSION >= 8) {
      const state = require('../lib/paper-state.js');
      for (const row of db.prepare('SELECT key,value_json FROM paper_state').iterate()) {
        state.validate(row.key, JSON.parse(row.value_json));
      }
    }
    db.exec('PRAGMA journal_mode=DELETE');
  } finally { db.close(); }
  ensureClosed(file);
  const summary = inspect(file);
  if (summary.tables.users < 1) throw new Error('快照没有可用账号');
  if (store.SCHEMA_VERSION >= 8 && !summary.paper.embedded) {
    throw new Error('缺少随库备份的模拟盘配置，请先在源端完成升级并重新拍快照');
  }
  return summary;
}

export function prepareStandbyDatabase({ snapshot, dbFile, instance, failover, now = Date.now }) {
  const expected = { imac:'from-nas', nas:'bridge' }[instance];
  if (!expected || snapshot?.kind !== expected) throw new Error('候选快照来源与角色不符');
  const file = path.resolve(snapshot.file);
  const dest = path.resolve(dbFile);
  const incoming = expected === 'bridge' ? path.join(path.dirname(dest),'bridge-backup')
    : path.resolve(path.dirname(dest),'../backup/from-nas');
  if (file !== path.join(incoming,path.basename(file)) || path.basename(file) !== snapshot.name
      || !/^gp-(?:\d{8}T\d{6}Z|\d{14})\.sqlite$/.test(snapshot.name)
      || fs.realpathSync(file) !== path.join(fs.realpathSync(incoming),snapshot.name)) {
    throw new Error('快照路径或命名异常');
  }
  function fresh() {
    const stat = fs.lstatSync(file);
    const at = snapshotTime(snapshot.name, stat.mtimeMs);
    if (!stat.isFile() || !at || !stat.size || stat.size !== snapshot.size || stat.mtimeMs > now()+60000) {
      throw new Error('快照有变化或时间异常');
    }
    if (failover?.requireFreshData !== false && now()-at > (failover?.maxDataAgeSec || 1800)*1000) {
      throw new Error('候选快照已超时');
    }
    if (fs.existsSync(file+'-wal') || fs.existsSync(file+'-journal')) throw new Error('来源不是独立快照');
  }
  fresh();
  const scratch = fs.mkdtempSync(path.join(path.dirname(dest),'.standby-'));
  const tmp = path.join(scratch,'candidate.sqlite');
  const id = now()+'-'+path.basename(scratch).slice(-6);
  const backup = dest+'.bak-failover-'+id;
  const quarantine = dest+'.bak-unconfirmed-'+id;
  let installed = false;
  let previous = '';
  const close = () => fs.rmSync(scratch,{recursive:true,force:true});
  try {
    const digest = sha256(file);
    fs.copyFileSync(file,tmp,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tmp,0o600);
    if (sha256(tmp) !== digest) throw new Error('快照复制校验失败');
    const summary = migrateCopy(tmp);
    const ready = sha256(tmp);
    const staged = fs.lstatSync(tmp);
    syncFile(tmp);
    return {
      summary, close, digest, ready,
      verifyFrozen(expected) {
        this.confirmBeforeActivation();
        ensureClosed(dest);
        if (expected!==digest || sha256(dest)!==ready) throw new Error('已安装的备机库与核验结果不符');
        return true;
      },
      install() {
        if (installed) throw new Error('本次接管已经换库');
        fresh();
        if (sha256(file)!==digest || sha256(tmp)!==ready) throw new Error('预检后快照发生变化');
        if (saveStopped(dest,backup)) previous = sha256(backup);
        fresh();
        fs.renameSync(tmp,dest);
        installed = true;
        return previous ? backup : '';
      },
      confirmBeforeActivation() {
        if (!installed) throw new Error('尚未安装候选快照');
        // 应用启动、健康检查和对端再探测都可能耗时。确认身份与源文件，而非比较
        // 目标数据库内容摘要，因为启动流程本身可能已写入合法的状态记录。
        const current = fs.lstatSync(dest);
        if (!current.isFile() || current.dev !== staged.dev || current.ino !== staged.ino) {
          throw new Error('启动期间目标数据库被替换');
        }
        if (sha256(file) !== digest) throw new Error('启动期间快照发生变化');
        fresh();
        return true;
      },
      rollback() {
        if (!installed) return;
        const current = fs.lstatSync(dest);
        if (!current.isFile() || current.dev !== staged.dev || current.ino !== staged.ino) {
          throw new Error('目标数据库已被替换，禁止覆盖');
        }
        if (previous && sha256(backup)!==previous) throw new Error('原库备份校验值发生变化');
        saveStopped(dest,quarantine);
        if (previous) {
          fs.copyFileSync(backup,tmp,fs.constants.COPYFILE_EXCL);
          fs.chmodSync(tmp,0o600);
          syncFile(tmp);
          if (sha256(tmp)!==previous) throw new Error('回滚副本校验失败');
          fs.renameSync(tmp,dest);
        } else {
          // 此前没有本侧库，失败副本已完整保存在 quarantine。
          fs.unlinkSync(dest);
        }
        installed = false;
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}

// 手动切换从冻结的源侧独立快照恢复，先验证接收摘要，再校验和原子换库。
// 只接受切换流水线固定的临时名，不从命令行接收任意数据库路径。
export function replaceStoppedCopy({source, expected, dbFile, backup, rollback=false}) {
  if (!fs.lstatSync(source).isFile() || source===dbFile || !/^[a-f0-9]{64}$/.test(expected)
      || sha256(source)!==expected) throw new Error('切换来源文件或摘要不匹配');
  const stage=fs.mkdtempSync(path.join(path.dirname(dbFile),'.manual-'));
  const tmp=path.join(stage,'db.sqlite');
  try {
    fs.copyFileSync(source,tmp,fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tmp,0o600);
    if (sha256(tmp)!==expected) throw new Error('切换副本摘要不匹配');
    if (!rollback) migrateCopy(tmp);
    syncFile(tmp);
    if (!saveStopped(dbFile,backup)) throw new Error('目标原库缺失');
    const before=sha256(backup);
    fs.renameSync(tmp,dbFile);
    return before;
  } finally { fs.rmSync(stage,{recursive:true,force:true}); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [verb,job,stamp,expected] = process.argv.slice(2);
  if (!['install','rollback'].includes(verb) || !/^sw-[a-z0-9]+$/.test(job) || !/^\d{14}$/.test(stamp)) {
    throw new Error('需由切换流水线指定任务参数');
  }
  const dbFile=store.DB_FILE;
  const role=JSON.parse(fs.readFileSync(path.join(path.dirname(dbFile),'switch','role.json'),'utf8'));
  if (role.role!=='standby') throw new Error('只允许在已停写的备机上换库');
  const rollback=verb==='rollback';
  const original=dbFile+'.bak-switch-'+stamp;
  const source=rollback?original:'/tmp/gp-switch-'+job+'-install.sqlite';
  const backup=rollback?dbFile+'.bak-unconfirmed-'+stamp:original;
  const before=replaceStoppedCopy({source,expected,dbFile,backup,rollback});
  console.log('DB_VERIFIED '+before);
  console.log('DB_INSTALLED '+sha256(dbFile));
}
