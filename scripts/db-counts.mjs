#!/usr/bin/env node
/**
 * 数据库行数 / 完整性速查（v2.20.0：切换流水线用）
 * =========================================================================
 * 为什么单独一个脚本：
 *   「线上切换」把源侧快照装到目标侧后，必须核对「装过去的库」与「源侧库」的
 *   关键表行数一致（users / sessions / 自选 / 持仓 / 策略等）。这个脚本输出单行
 *   JSON，既能被 switchover.js 通过 ssh 直接解析，也能手工排查。
 *
 * 用法：
 *   node scripts/db-counts.mjs [--db=<path>]
 *   默认库：<仓库根>/data/gp.sqlite（线上即 ~/gp/data/gp.sqlite 或 /data/gp/data/gp.sqlite）
 *
 * 输出（单行 JSON）：
 *   {"ok":true,"db":"...","user_version":7,"integrity":"ok",
 *    "tables":{"users":3,...},"stable":{"users":3,"sessions":5,...}}
 *
 *   tables  库里的全部业务表（sqlite_ 内部表不算）逐表行数；
 *   stable  只收「切换时用于对比」的稳定表，库里没有的表不出现
 *           （统计类 stats_daily / login_events 会随时间增长，不能拿来对比）。
 *
 * 约定：
 *   - 只读打开（readOnly:true），绝不迁移 / 写入；
 *   - 失败输出 {"ok":false,"error":"..."} 并 exit 1（stdout 只有这一行，别混日志）。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 与 src/lib/switchover.js 的 STABLE_TABLES 保持一致（切换后逐表对比行数） */
const STABLE_TABLES = [
  'users', 'sessions', 'portfolio_funds', 'portfolio_holdings', 'watchlist',
  'user_extras', 'push_config', 'strategy_records', 'strategy_meta', 'paper_state',
];

function parseDbArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const tok = String(argv[i]);
    if (tok.startsWith('--db=')) return tok.slice('--db='.length);
    if (tok === '--db' && argv[i + 1] && !String(argv[i + 1]).startsWith('--')) return String(argv[i + 1]);
  }
  return '';
}

const DB_FILE = parseDbArg(process.argv.slice(2))
  || process.env.GP_DB_FILE
  || path.join(ROOT, 'data', 'gp.sqlite');

function emit(obj, code) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exit(code);
}

/** SQLite 标识符转义：表名来自 sqlite_master，理论上安全，仍然做一次引号转义 */
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function main() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch (err) {
    emit({ ok: false, error: `当前 node 不支持 node:sqlite（需要 Node >= 22）：${(err && err.message) || err}` }, 1);
  }
  let db;
  try {
    // readOnly：库不存在会直接抛错，不会顺手创建一个空库
    db = new DatabaseSync(DB_FILE, { readOnly: true });

    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('外键校验失败');
    const versionRow = db.prepare('PRAGMA user_version').get() || {};
    const userVersion = Number(versionRow.user_version) || 0;

    const integrityRow = db.prepare('PRAGMA integrity_check').get() || {};
    const integrity = String(integrityRow.integrity_check || 'unknown');

    if (integrity !== 'ok') throw new Error('数据库完整性检查失败');
    const tableRows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all();

    const tables = {};
    for (const row of tableRows) {
      const name = String(row.name);
      try {
        const countRow = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(name)}`).get() || {};
        tables[name] = Number(countRow.c) || 0;
      } catch {
        tables[name] = -1; // 视图 / 特殊表的行数取不到，保留占位，不中断整体统计
      }
    }

    const stable = {};
    for (const name of STABLE_TABLES) {
      if (Object.prototype.hasOwnProperty.call(tables, name)) stable[name] = tables[name];
    }

    emit({ ok: true, db: DB_FILE, user_version: userVersion, integrity, tables, stable }, 0);
  } catch (err) {
    emit({ ok: false, db: DB_FILE, error: String((err && err.message) || err) }, 1);
  } finally {
    try { if (db) db.close(); } catch { /* 已关闭 */ }
  }
}

main();
