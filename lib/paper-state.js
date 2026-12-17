'use strict';
// SQLite 里的模拟盘规则、批次目标及完成状态与账户一同备份。只有第一次启动会读取旧文件。
const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');

const table = 'CREATE TABLE IF NOT EXISTS paper_state (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL)';
const hash = value => createHash('sha256').update(String(value)).digest('hex');
const batchKey = batchId => 'batch:' + hash(batchId);
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

function validate(key, value) {
  if (!isObject(value)) throw new Error('模拟盘规则或批次不是有效的对象');
  if (key === 'config') {
    if (value.capitalBatches != null && !Array.isArray(value.capitalBatches)) throw new Error('加资批次目录异常');
    return value;
  }
  if (!value.batchId || key !== batchKey(value.batchId) || !Array.isArray(value.targets)
    || !Array.isArray(value.done) || !Number.isFinite(value.amount) || value.amount <= 0) {
    throw new Error('加资批次标识、目标或金额异常');
  }
  const ids = new Set(value.targets.map(u => u?.id));
  if (ids.size !== value.targets.length || [...ids].some(id => typeof id !== 'string' || !id)
    || new Set(value.done).size !== value.done.length || value.done.some(id => !ids.has(id))
    || (value.result && (value.result.batchId !== value.batchId || value.result.users !== value.done.length))) {
    throw new Error('加资批次完成名单异常');
  }
  return value;
}

function readLegacy(file, key, fallback) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (err) {
    if (err.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw err;
  }
  if (!stat.isFile()) throw new Error('模拟盘配置或批次文件类型异常');
  return validate(key, JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
}

function write(db, items) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const stmt = db.prepare('INSERT INTO paper_state(key,value_json,updated_at) VALUES(?,?,?) '
      + 'ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at');
    const now = Date.now();
    for (const [key, value] of items) stmt.run(key, JSON.stringify(validate(key, value)), now);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function init(db, dir) {
  // 已接管或重启时，即使备机残留旧文件，也绝不把它们混入主库。
  const first = db.prepare("SELECT 1 FROM paper_state WHERE key='config'").get();
  if (first) return;
  if (db.prepare('SELECT 1 FROM paper_state LIMIT 1').get()) throw new Error('模拟盘配置缺失，请核对数据库备份');
  const folder = path.join(dir, 'paper-capital');
  const items = new Map([['config', readLegacy(path.join(dir, 'paper-config.json'), 'config', {})]]);
  if (fs.existsSync(folder)) {
    if (!fs.lstatSync(folder).isDirectory()) throw new Error('加资目录异常');
    for (const file of fs.readdirSync(folder)) {
      if (!file.endsWith('.json')) continue;
      if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error('加资文件名异常');
      const key = 'batch:' + file.slice(0, -5);
      items.set(key, readLegacy(path.join(folder, file), key));
    }
  }
  // 更早版本的已完成批次只保存摘要。可重试的批次必须能还原原始目标。
  for (const batch of items.get('config').capitalBatches || []) {
    if ((batch?.pending || batch?.failed) && !items.has(batchKey(batch.batchId))) {
      throw new Error('未完成的加资批次缺少目标清单，请核对备份');
    }
  }
  write(db, items);
}

function create({ sqlite, openDb, dir, writeJsonFile }) {
  const configPath = path.join(dir, 'paper-config.json');
  const batchPath = id => path.join(dir, 'paper-capital', hash(id) + '.json');
  function load(key, fallback) {
    const row = openDb().prepare('SELECT value_json FROM paper_state WHERE key=?').get(key);
    if (!row && fallback !== undefined) return fallback;
    if (!row) throw new Error('模拟盘配置缺失，请核对数据库备份');
    return validate(key, JSON.parse(row.value_json));
  }
  return {
    init() { if (sqlite) init(openDb(), dir); },
    config() { return sqlite ? load('config') : readLegacy(configPath, 'config', {}); },
    job(id) { return sqlite ? load(batchKey(id), null) : readLegacy(batchPath(id), batchKey(id), null); },
    save(config, job) {
      const items = [['config', validate('config', config)]];
      if (job) items.push([batchKey(job.batchId), validate(batchKey(job.batchId), job)]);
      if (sqlite) return write(openDb(), items);
      if (job) writeJsonFile(batchPath(job.batchId), job);
      writeJsonFile(configPath, config);
    },
  };
}

module.exports = { table, create, init, batchKey, validate };
