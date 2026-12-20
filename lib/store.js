'use strict';
/**
 * 数据存储层（P1，2026-11-15）
 *
 * 同一组接口，两套实现，由环境变量选择：
 *   STORE=json    → data/*.json（现状，默认；回滚用）
 *   STORE=sqlite  → data/gp.sqlite（事务 + 原子提交，防并发丢写与崩溃损坏）
 *
 * 设计要点：
 * - 对外函数名/入参/返回结构与改造前完全一致，调用方一行不用改。
 * - node:sqlite 的 DatabaseSync 是同步 API，正好对上现有同步数据函数。
 * - json 模式保留「主账号持仓镜像到 push-config」的旧行为，
 *   这样切回 STORE=json 时文件仍然是完整的；sqlite 模式只有 portfolio_* 一张真源。
 * - 统计（stats）在 sqlite 模式下做增量同步：只写变化过的「天 + 账号」。
 */
const fs = require('node:fs');
const path = require('node:path');
const paperState = require('./paper-state.js');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'gp.sqlite');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const PUSH_FILE = path.join(DATA_DIR, 'push-config.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const USERDATA_DIR = path.join(DATA_DIR, 'userdata');
const STORE_ERROR_LOG = path.join(DATA_DIR, 'store-errors.log');

const MODE = String(process.env.STORE || 'json').trim().toLowerCase() === 'sqlite' ? 'sqlite' : 'json';

/* =========================================================
   通用 JSON 文件读写（server.js 的行情缓存也复用这两个）
   ========================================================= */
function noteStoreError(file, err) {
  const line = `[${new Date().toISOString()}] ${path.basename(file)}: ${(err && err.message) || err}\n`;
  console.error(`[STORE] ${line.trim()}`);
  try {
    fs.mkdirSync(path.dirname(STORE_ERROR_LOG), { recursive: true });
    fs.appendFileSync(STORE_ERROR_LOG, line, 'utf8');
  } catch { /* 日志写不进去也不能影响主流程 */ }
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') noteStoreError(file, err);
    return fallback;
  }
}

function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows 上目标文件被杀毒 / 编辑器占用时 rename 可能失败：退回直接覆盖并留痕。
    noteStoreError(file, err);
    fs.writeFileSync(file, text, 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* 临时文件清不掉也不影响主流程 */ }
  }
}

/* =========================================================
   SQLite 句柄与建表
   ========================================================= */
const paper = paperState.create({ sqlite: MODE === 'sqlite', openDb, dir: DATA_DIR, writeJsonFile });

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL,
  username_lc   TEXT NOT NULL UNIQUE,
  salt          TEXT NOT NULL,
  hash          TEXT NOT NULL,
  is_primary    INTEGER NOT NULL DEFAULT 0,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin','super')),
  created_at    TEXT,
  updated_at    TEXT,
  last_login_at TEXT,
  last_login_ip TEXT,
  login_count   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER,
  expires_at INTEGER,
  remember   INTEGER NOT NULL DEFAULT 0,
  ip         TEXT,
  ua         TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS portfolio_funds (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  type       TEXT NOT NULL DEFAULT 'open',
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, code)
);

CREATE TABLE IF NOT EXISTS portfolio_holdings (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code       TEXT NOT NULL,
  shares     REAL NOT NULL DEFAULT 0,
  cost       REAL NOT NULL DEFAULT 0,
  updated_at INTEGER,
  removed_at INTEGER,
  added_at   INTEGER,
  ops_json   TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (user_id, code)
);

CREATE TABLE IF NOT EXISTS watchlist (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  secid      TEXT NOT NULL,
  code       TEXT NOT NULL DEFAULT '',
  name       TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  added_at   INTEGER,
  PRIMARY KEY (user_id, secid)
);

CREATE TABLE IF NOT EXISTS push_config (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  enabled        INTEGER NOT NULL DEFAULT 0,
  channel        TEXT NOT NULL DEFAULT 'serverchan',
  token          TEXT NOT NULL DEFAULT '',
  webhook        TEXT NOT NULL DEFAULT '',
  time           TEXT NOT NULL DEFAULT '14:30',
  weekdays_only  INTEGER NOT NULL DEFAULT 1,
  slots_json     TEXT NOT NULL DEFAULT '[]',
  last_sent_json TEXT NOT NULL DEFAULT '{}',
  last_result_json TEXT NOT NULL DEFAULT 'null',
  follow_up_json TEXT NOT NULL DEFAULT '{}',
  updated_at     INTEGER
);

CREATE TABLE IF NOT EXISTS stats_daily (
  day        TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  username   TEXT NOT NULL DEFAULT '',
  requests   INTEGER NOT NULL DEFAULT 0,
  api        INTEGER NOT NULL DEFAULT 0,
  assets     INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  active_ms  INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER,
  last_seen  INTEGER,
  logins     INTEGER NOT NULL DEFAULT 0,
  ua         TEXT,
  PRIMARY KEY (day, user_id)
);

CREATE TABLE IF NOT EXISTS stats_views (
  day     TEXT NOT NULL,
  user_id TEXT NOT NULL,
  view    TEXT NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id, view)
);

CREATE TABLE IF NOT EXISTS stats_ips (
  day     TEXT NOT NULL,
  user_id TEXT NOT NULL,
  ip      TEXT NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, user_id, ip)
);

CREATE TABLE IF NOT EXISTS login_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  user_id  TEXT,
  username TEXT,
  ok       INTEGER NOT NULL DEFAULT 0,
  action   TEXT,
  reason   TEXT,
  ip       TEXT,
  ua       TEXT
);
CREATE INDEX IF NOT EXISTS idx_login_at ON login_events(at);

CREATE TABLE IF NOT EXISTS strategy_records (
  date       TEXT PRIMARY KEY,
  slot_time  TEXT,
  source     TEXT,
  late       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER,
  payload    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_strategy_created ON strategy_records(created_at);

CREATE TABLE IF NOT EXISTS strategy_meta (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER
);

${paperState.table};

-- 用户级扩展存储（schema v3，2026-11-19）
-- 服务端预警、模拟交易都以「一份 JSON」为单位读写：结构演进时不用改表，
-- 但代价是不能按字段查询——这两块数据量都在几十条量级，够用。
CREATE TABLE IF NOT EXISTS user_extras (
  user_id    TEXT NOT NULL,
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER,
  PRIMARY KEY (user_id, key)
);
`;

/* =========================================================
   Schema 版本与增量迁移（2026-11-17，方案 A）
   ---------------------------------------------------------
   约定：
   - SCHEMA_VERSION =「当前代码期望的库版本」；
   - SCHEMA 字符串永远只描述**最终结构**：新库直接一次性建全，不走迁移；
   - 老库靠 MIGRATIONS 一条条升上来，每条带版本号，在独立事务里执行，
     提交成功才写 PRAGMA user_version；失败整条回滚并抛错（不会留下半截结构）；
   - 改结构时的标准动作：改 SCHEMA（让新库正确）+ 往 MIGRATIONS 追加一条（让老库跟上），
     两个改动必须同一次提交，否则新旧库结构会分叉。
   ========================================================= */
const SCHEMA_VERSION = 8;

const MIGRATIONS = [
  {
    version: 8,
    name: '模拟盘规则和加资批次随业务库备份',
    sql: paperState.table,
  },
  {
    version: 7,
    name: '持仓加减仓流水（portfolio_holdings.ops_json：加仓/减仓只影响之后，不改历史收益）',
    // 用户 2026-11-30 要求：自选基金除「改仓」外要能加仓 / 减仓，且不能改写之前的收益统计。
    // 流水存在每一条持仓里（JSON 数组），与 shares/cost 一起走多端合并。
    run(dbc) {
      const cols = dbc.prepare('PRAGMA table_info(portfolio_holdings)').all().map((row) => String(row.name));
      if (!cols.includes('ops_json')) {
        dbc.exec("ALTER TABLE portfolio_holdings ADD COLUMN ops_json TEXT NOT NULL DEFAULT '[]'");
      }
    },
  },
  {
    version: 6,
    name: '会话记住登录（sessions.remember：7 天免登录跨日仍有效）',
    // 用户反馈「勾了 7 天免登录还是每天要输密码」：SQLite 模式此前只存
    // token_hash/user_id/created_at/expires_at，remember 标记在每次读会话时丢失，
    // 于是勾选过的会话第二天仍按「自然日失效」处理。这里把标记落进库。
    run(dbc) {
      const cols = dbc.prepare('PRAGMA table_info(sessions)').all().map((row) => String(row.name));
      if (!cols.includes('remember')) {
        dbc.exec('ALTER TABLE sessions ADD COLUMN remember INTEGER NOT NULL DEFAULT 0');
      }
    },
  },
  {
    version: 5,
    name: '持仓建仓日（portfolio_holdings.added_at：盈亏统计从建仓日起算）',
    run(dbc) {
      const cols = dbc.prepare('PRAGMA table_info(portfolio_holdings)').all().map((row) => String(row.name));
      if (!cols.includes('added_at')) {
        dbc.exec('ALTER TABLE portfolio_holdings ADD COLUMN added_at INTEGER');
      }
    },
  },
  {
    version: 4,
    name: '持仓多端合并（portfolio_holdings.removed_at：删除墓碑）',
    // 用 run 而不是固定 SQL：新库/测试夹具可能已经有这一列，
    // ALTER TABLE ADD COLUMN 不支持 IF NOT EXISTS，重复执行会报 duplicate column。
    run(dbc) {
      const cols = dbc.prepare('PRAGMA table_info(portfolio_holdings)').all().map((row) => String(row.name));
      if (!cols.includes('removed_at')) {
        dbc.exec('ALTER TABLE portfolio_holdings ADD COLUMN removed_at INTEGER');
      }
    },
  },
  {
    version: 3,
    name: '用户级扩展存储（user_extras：服务端预警 / 模拟交易）',
    sql: [
      `CREATE TABLE IF NOT EXISTS user_extras (
        user_id    TEXT NOT NULL,
        key        TEXT NOT NULL,
        value_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER,
        PRIMARY KEY (user_id, key)
      )`,
    ],
  },
  {
    version: 2,
    name: '持仓策略入库（strategy_records / strategy_meta）',
    // 用 CREATE TABLE IF NOT EXISTS：对已手工建过的库也安全，重复执行不会报错
    sql: [
      `CREATE TABLE IF NOT EXISTS strategy_records (
        date       TEXT PRIMARY KEY,
        slot_time  TEXT,
        source     TEXT,
        late       INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER,
        payload    TEXT NOT NULL
      )`,
      'CREATE INDEX IF NOT EXISTS idx_strategy_created ON strategy_records(created_at)',
      `CREATE TABLE IF NOT EXISTS strategy_meta (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        payload    TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER
      )`,
    ],
  },
];

/* ---------------- 结构对照与版本工具 ---------------- */

function tableNames(dbc) {
  return dbc
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

function columnNames(dbc, table) {
  return dbc.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
}

/**
 * 把 SCHEMA 在 :memory: 库里建一遍，与目标库逐表逐列对比。
 * 返回 { missingTables, missingColumns, extraColumns }：
 * - missing* 是「代码要但库里没有」→ 必须迁移；
 * - extraColumns 是库里多出来的历史列 → 无害，只提示。
 */
function schemaDrift(dbc) {
  const { DatabaseSync } = require('node:sqlite');
  const expected = new DatabaseSync(':memory:');
  try {
    expected.exec(SCHEMA);
    const expTables = tableNames(expected);
    const liveTables = tableNames(dbc);
    const missingTables = expTables.filter((t) => !liveTables.includes(t));
    const missingColumns = [];
    const extraColumns = [];
    for (const table of expTables) {
      if (!liveTables.includes(table)) continue;
      const expCols = columnNames(expected, table);
      const liveCols = columnNames(dbc, table);
      const meta = new Map();
      for (const row of expected.prepare(`PRAGMA table_info(${table})`).all()) {
        meta.set(String(row.name), {
          notNull: Boolean(row.notnull),
          hasDefault: row.dflt_value !== null && row.dflt_value !== undefined,
        });
      }
      for (const column of expCols) {
        if (liveCols.includes(column)) continue;
        const info = meta.get(column) || { notNull: false, hasDefault: true };
        missingColumns.push({ table, column, notNull: info.notNull, hasDefault: info.hasDefault });
      }
      for (const column of liveCols) {
        if (!expCols.includes(column)) extraColumns.push({ table, column });
      }
    }
    return { missingTables, missingColumns, extraColumns };
  } finally {
    expected.close();
  }
}

function readUserVersion(dbc) {
  try {
    const row = dbc.prepare('PRAGMA user_version').get();
    return Number(row && row.user_version) || 0;
  } catch {
    return 0;
  }
}

function setUserVersion(dbc, version) {
  const v = Math.max(0, Math.trunc(Number(version) || 0));
  dbc.exec(`PRAGMA user_version = ${v}`);
}

/** 当前库还差哪些迁移（当前版本之后、目标版本之前的） */
function pendingMigrations(current, { migrations = MIGRATIONS, targetVersion = SCHEMA_VERSION } = {}) {
  return migrations
    .filter((m) => m.version > current && m.version <= targetVersion)
    .sort((a, b) => a.version - b.version);
}

/**
 * 把库升到 targetVersion。
 * - 版本 0 视为「还没纳入版本管理」：结构已经和 SCHEMA 一致就认领为当前版本，
 *   结构有缺则保留 0 并给出告警（让部署核对继续报错，不被版本号掩盖）。
 * - 每条迁移单独事务；失败回滚并抛错，不写版本号，下次启动会重试。
 */
function runMigrations(dbc, { migrations = MIGRATIONS, targetVersion = SCHEMA_VERSION, log } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  const from = readUserVersion(dbc);
  const report = { from, to: from, applied: [], adopted: false, warnings: [] };

  if (from > targetVersion) {
    report.warnings.push(`数据库版本 v${from} 高于代码期望 v${targetVersion}，可能回滚过代码，保持不动`);
    return report;
  }

  if (from === 0) {
    const drift = schemaDrift(dbc);
    if (drift.missingTables.length || drift.missingColumns.length) {
      report.warnings.push(
        `结构漂移（缺 ${drift.missingTables.length} 表 / ${drift.missingColumns.length} 列），暂不写版本号，请先迁移`,
      );
      return report;
    }
    setUserVersion(dbc, targetVersion);
    report.adopted = true;
    report.to = targetVersion;
    say(`[store] 已把现有库认领为 schema v${targetVersion}`);
    return report;
  }

  for (const migration of pendingMigrations(from, { migrations, targetVersion })) {
    dbc.exec('BEGIN');
    try {
      const statements = Array.isArray(migration.sql) ? migration.sql : migration.sql ? [migration.sql] : [];
      for (const sql of statements) dbc.exec(sql);
      if (typeof migration.run === 'function') migration.run(dbc);
      setUserVersion(dbc, migration.version);
      dbc.exec('COMMIT');
      report.applied.push({ version: migration.version, name: migration.name || '' });
      say(`[store] 迁移 v${migration.version} ${migration.name || ''} 完成`);
    } catch (err) {
      try { dbc.exec('ROLLBACK'); } catch { /* 回滚失败也要抛原始错误 */ }
      throw new Error(
        `迁移 v${migration.version}「${migration.name || ''}」失败，已回滚，库仍是 v${readUserVersion(dbc)}：${err && err.message ? err.message : err}`,
      );
    }
  }

  report.to = readUserVersion(dbc);
  return report;
}

/** 打开库之后调用：自动把库升到 SCHEMA_VERSION；失败直接抛出，避免带旧结构静默跑 */
function migrateOnOpen(dbc) {
  try {
    const report = runMigrations(dbc, { log: (msg) => console.log(msg) });
    for (const warning of report.warnings) console.warn(`[store] ${warning}`);
    return report;
  } catch (err) {
    console.error('[store] 自动迁移失败，服务不启动，以免带旧结构产生 500。');
    console.error(`[store] ${err && err.message ? err.message : err}`);
    console.error('[store] 处理办法：恢复数据库快照（/data/backup/gp-data/gp-before-*.sqlite）或回滚代码。');
    throw err;
  }
}

/**
 * 供后台/CLI 查询：当前版本、目标版本、待执行迁移、结构漂移。
 *
 * 注意：判定依据是「库文件是否存在」，**不看 MODE**。
 * 原因：MODE 由进程启动时的 STORE 环境变量决定；在 SSH 会话里跑迁移脚本时
 * 没有 STORE=sqlite，MODE 会是 json，但 NAS 上确实有一个 SQLite 库，
 * 若按 MODE 短路就会把真实的迁移需求误报成「没有库、无需迁移」。
 */
function schemaStatus(dbFile = DB_FILE) {
  if (!fs.existsSync(dbFile)) {
    return {
      mode: MODE,
      dbFile,
      hasDb: false,
      currentVersion: 0,
      targetVersion: SCHEMA_VERSION,
      pending: [],
      drift: { missingTables: [], missingColumns: [], extraColumns: [] },
    };
  }
  const { DatabaseSync } = require('node:sqlite');
  const probe = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const currentVersion = readUserVersion(probe);
    return {
      mode: MODE,
      dbFile,
      hasDb: true,
      currentVersion,
      targetVersion: SCHEMA_VERSION,
      pending: pendingMigrations(currentVersion),
      drift: schemaDrift(probe),
    };
  } finally {
    probe.close();
  }
}

/* =========================================================
   持仓策略存储（2026-11-17 入库，schema v2）
   ---------------------------------------------------------
   - SQLite 模式：strategy_records（一天一条，payload 存整条 JSON，便于记录结构演进）
     + strategy_meta（规则参数 / 评价口径 / 自动调参历史，固定 id=1）；
   - JSON 模式：仍然写 data/strategy-log.json（结构与以前完全兼容，升级不丢数据）；
   - SQLite 首次读到空表而磁盘上还有旧的 strategy-log.json 时，自动导入一次，避免数据消失。
   ========================================================= */
const STRATEGY_FILE = path.join(DATA_DIR, 'strategy-log.json');
const STRATEGY_KEEP_DAYS = 300;

function strategyFileState() {
  const raw = readJsonFile(STRATEGY_FILE, null);
  const data = raw && typeof raw === 'object' ? raw : {};
  return {
    rules: data.rules && typeof data.rules === 'object' ? data.rules : {},
    bands: data.bands && typeof data.bands === 'object' ? data.bands : {},
    records: Array.isArray(data.records) ? data.records : [],
    tunes: Array.isArray(data.tunes) ? data.tunes : [],
    autoTune: data.autoTune && typeof data.autoTune === 'object' ? data.autoTune : {},
    // v2.9.0：最近一次历史回测的元信息（区间 / 条数 / 跳过）
    backfill: data.backfill && typeof data.backfill === 'object' ? data.backfill : null,
    // v2.23.0：量化增强状态
    quant: data.quant && typeof data.quant === 'object' ? data.quant : null,
    ...(data.paperMode ? { paperMode:data.paperMode } : {}),
    qdii: data.qdii && typeof data.qdii === 'object' ? data.qdii : null,
  };
}

function loadStrategyRecords() {
  if (MODE === 'json') return strategyFileState().records;
  const db = openDb();
  const rows = db.prepare('SELECT payload FROM strategy_records ORDER BY date ASC').all();
  const out = [];
  for (const row of rows) {
    try {
      const rec = JSON.parse(String(row.payload));
      if (rec && rec.date) out.push(rec);
    } catch { /* 坏行跳过，不影响其它记录 */ }
  }
  if (out.length === 0) {
    // 一次性导入：从旧的 JSON 文件搬到库里（例如刚从 json 模式切到 sqlite）
    const legacy = strategyFileState().records;
    for (const rec of legacy) {
      try { saveStrategyRecord(rec); } catch { /* 单条失败不阻断 */ }
    }
    return legacy.slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }
  return out;
}

function saveStrategyRecord(record) {
  if (!record || !record.date) return;
  if (MODE === 'json') {
    const file = strategyFileState();
    const idx = file.records.findIndex((r) => String(r.date) === String(record.date));
    if (idx >= 0) file.records[idx] = record;
    else file.records.push(record);
    file.records.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    if (file.records.length > STRATEGY_KEEP_DAYS) file.records = file.records.slice(-STRATEGY_KEEP_DAYS);
    writeJsonFile(STRATEGY_FILE, {
      ...file, updatedAt: Date.now(),
    });
    return;
  }
  const db = openDb();
  db.prepare(
    `INSERT INTO strategy_records (date, slot_time, source, late, created_at, payload)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(date) DO UPDATE SET
       slot_time = excluded.slot_time, source = excluded.source, late = excluded.late,
       created_at = excluded.created_at, payload = excluded.payload`,
  ).run(
    String(record.date),
    String(record.slotTime || ''),
    String(record.source || ''),
    record.late ? 1 : 0,
    Number(record.createdAt) || 0,
    JSON.stringify(record),
  );
  // 只保留最近 STRATEGY_KEEP_DAYS 天，防止库无限长
  try {
    db.prepare(
      `DELETE FROM strategy_records WHERE date NOT IN
        (SELECT date FROM strategy_records ORDER BY date DESC LIMIT ${STRATEGY_KEEP_DAYS})`,
    ).run();
  } catch { /* 清理失败不影响写入 */ }
}

function loadStrategyMeta() {
  if (MODE === 'json') {
    const file = strategyFileState();
    return {
      rules: file.rules,
      bands: file.bands,
      tunes: file.tunes,
      autoTune: file.autoTune || {},
      ...(file.backfill && typeof file.backfill === 'object' ? { backfill: file.backfill } : {}),
      // v2.23.0：量化增强状态（模型 / 因子 / 样本外指标 / 训练记录）
      ...(file.quant && typeof file.quant === 'object' ? { quant: file.quant } : {}),
      ...(file.paperMode ? { paperMode:file.paperMode } : {}),
      ...(file.qdii && typeof file.qdii === 'object' ? { qdii: file.qdii } : {}),
    };
  }
  const db = openDb();
  const row = db.prepare('SELECT payload FROM strategy_meta WHERE id = 1').get();
  if (!row) return { rules: {}, bands: {}, tunes: [], autoTune: {} };
  try {
    const parsed = JSON.parse(String(row.payload));
    return {
      rules: parsed && parsed.rules && typeof parsed.rules === 'object' ? parsed.rules : {},
      bands: parsed && parsed.bands && typeof parsed.bands === 'object' ? parsed.bands : {},
      tunes: parsed && Array.isArray(parsed.tunes) ? parsed.tunes : [],
      autoTune: parsed && parsed.autoTune && typeof parsed.autoTune === 'object' ? parsed.autoTune : {},
      ...(parsed && parsed.backfill && typeof parsed.backfill === 'object' ? { backfill: parsed.backfill } : {}),
      ...(parsed && parsed.quant && typeof parsed.quant === 'object' ? { quant: parsed.quant } : {}),
      ...(parsed?.paperMode ? { paperMode:parsed.paperMode } : {}),
      ...(parsed && parsed.qdii && typeof parsed.qdii === 'object' ? { qdii: parsed.qdii } : {}),
    };
  } catch {
    return { rules: {}, bands: {}, tunes: [], autoTune: {} };
  }
}

function strategyPayload(meta = {}) {
  return {
    rules: meta.rules && typeof meta.rules === 'object' ? meta.rules : {},
    bands: meta.bands && typeof meta.bands === 'object' ? meta.bands : {},
    tunes: Array.isArray(meta.tunes) ? meta.tunes.slice(-30) : [],
    autoTune: meta.autoTune && typeof meta.autoTune === 'object' ? meta.autoTune : {},
    // v2.9.0：最近一次历史回测的元信息（区间 / 条数 / 跳过），页面展示用
    ...(meta.backfill && typeof meta.backfill === 'object' ? { backfill: meta.backfill } : {}),
    // v2.23.0：量化增强状态（整块 payload，新增字段无需改表结构）
    ...(meta.quant && typeof meta.quant === 'object' ? { quant: meta.quant } : {}),
    ...(meta.paperMode ? { paperMode:meta.paperMode } : {}),
    ...(meta.qdii && typeof meta.qdii === 'object' ? { qdii: meta.qdii } : {}),
  };
}

function saveStrategyMeta(meta = {}) {
  const payload = strategyPayload(meta);
  if (MODE === 'json') {
    const file = strategyFileState();
    writeJsonFile(STRATEGY_FILE, {
      rules: payload.rules,
      bands: payload.bands,
      records: file.records,
      tunes: payload.tunes,
      autoTune: payload.autoTune,
      ...(payload.backfill ? { backfill: payload.backfill } : {}),
      ...(payload.quant ? { quant: payload.quant } : {}),
      ...(payload.paperMode ? { paperMode:payload.paperMode } : {}),
      ...(payload.qdii ? { qdii: payload.qdii } : {}),
      updatedAt: Date.now(),
    });
    return;
  }
  const db = openDb();
  db.prepare(
    `INSERT INTO strategy_meta (id, payload, updated_at) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
  ).run(JSON.stringify(payload), Date.now());
}

let db = null;

function openDb(targetFile = DB_FILE) {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // 只有 sqlite 模式（或迁移脚本显式调用）才会走到这里，因此 json 模式零依赖不变。
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(targetFile);
  db.exec(SCHEMA);
  // 建表之后立刻把版本升到代码期望的版本：改结构后重启即生效（老库自动迁移）。
  migrateOnOpen(db);
  return db;
}

function closeDb() {
  if (!db) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 忽略 */ }
  try { db.close(); } catch { /* 忽略 */ }
  db = null;
  statsBaseline = null;
  loginsBaseline = null;
}

/* =========================================================
   一、账号
   ========================================================= */
function normalizeUserRoles(users) {
  let changed = false;
  for (const user of users) {
    if (user.role !== 'super' && user.role !== 'admin' && user.role !== 'user') {
      user.role = user.primary ? 'admin' : 'user';
      changed = true;
    }
  }
  return changed;
}

function userRowToObject(row) {
  return {
    id: row.id,
    username: row.username,
    salt: row.salt,
    hash: row.hash,
    primary: Boolean(row.is_primary),
    role: row.role,
    createdAt: row.created_at || undefined,
    updatedAt: row.updated_at || undefined,
    lastLoginAt: row.last_login_at || undefined,
    lastLoginIp: row.last_login_ip || undefined,
    loginCount: Number(row.login_count) || 0,
  };
}

function loadUsers() {
  if (MODE === 'json') {
    const store = readJsonFile(USERS_FILE, { users: [] });
    if (!store || !Array.isArray(store.users)) return { users: [] };
    if (normalizeUserRoles(store.users)) saveUsers(store);
    return store;
  }
  const rows = openDb().prepare('SELECT * FROM users ORDER BY created_at ASC, id ASC').all();
  const users = rows.map(userRowToObject);
  if (normalizeUserRoles(users)) saveUsers({ users });
  return { users };
}

function saveUsers(store) {
  const users = Array.isArray(store && store.users) ? store.users : [];
  if (MODE === 'json') {
    writeJsonFile(USERS_FILE, { ...(store || {}), users });
    return;
  }
  const conn = openDb();
  const upsert = conn.prepare(`
    INSERT INTO users (id, username, username_lc, salt, hash, is_primary, role,
      created_at, updated_at, last_login_at, last_login_ip, login_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      username=excluded.username, username_lc=excluded.username_lc, salt=excluded.salt,
      hash=excluded.hash, is_primary=excluded.is_primary, role=excluded.role,
      created_at=excluded.created_at, updated_at=excluded.updated_at,
      last_login_at=excluded.last_login_at, last_login_ip=excluded.last_login_ip,
      login_count=excluded.login_count
  `);
  const ids = [];
  conn.exec('BEGIN');
  try {
    for (const u of users) {
      if (!u || !u.id || !u.username) continue;
      ids.push(String(u.id));
      upsert.run(
        String(u.id),
        String(u.username),
        String(u.username).toLowerCase(),
        String(u.salt || ''),
        String(u.hash || ''),
        u.primary ? 1 : 0,
        ['super', 'admin', 'user'].includes(u.role) ? u.role : 'user',
        u.createdAt || null,
        u.updatedAt || null,
        u.lastLoginAt || null,
        u.lastLoginIp || null,
        Number(u.loginCount) || 0,
      );
    }
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      conn.prepare(`DELETE FROM users WHERE id NOT IN (${marks})`).run(...ids);
    } else {
      conn.exec('DELETE FROM users');
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

/* =========================================================
   二、会话（键 = sha256(token)）
   ========================================================= */
function loadSessions() {
  if (MODE === 'json') {
    const store = readJsonFile(SESSIONS_FILE, {});
    if (!store || typeof store !== 'object' || Array.isArray(store)) return {};
    // 只保留格式合法的键（sha256 = 64 位十六进制）。
    // 注意：旧版本存的明文 token 也是 64 位十六进制、无法从格式上区分，升级后它们已经对不上
    //（查表用的是 sha256(token)），要让它们彻底消失直接删 data/sessions.json 即可。
    const out = {};
    for (const [key, value] of Object.entries(store)) {
      if (/^[0-9a-f]{64}$/.test(key) && value && value.userId) out[key] = value;
    }
    return out;
  }
  const rows = openDb().prepare('SELECT token_hash, user_id, created_at, expires_at, remember FROM sessions').all();
  const out = {};
  for (const row of rows) {
    const remember = Number(row.remember) === 1;
    // 兼容 v5 及更早落库的会话：当时没有 remember 列，只能用有效期反推——
    // 普通会话最多到当天 0 点（≤ 1 天），勾了「7 天免登录」的会话 TTL 约 7 天。
    const ttl = (Number(row.expires_at) || 0) - (Number(row.created_at) || 0);
    out[row.token_hash] = {
      userId: row.user_id,
      expiresAt: Number(row.expires_at) || 0,
      createdAt: Number(row.created_at) || 0,
      ...(remember || ttl > 2 * 24 * 3600 * 1000 ? { remember: true } : {}),
    };
  }
  return out;
}

function saveSessions(store) {
  const entries = Object.entries(store || {}).filter(([key, v]) => /^[0-9a-f]{64}$/.test(key) && v && v.userId);
  if (MODE === 'json') {
    writeJsonFile(SESSIONS_FILE, Object.fromEntries(entries));
    return;
  }
  const conn = openDb();
  const insert = conn.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, remember) VALUES (?,?,?,?,?)',
  );
  conn.exec('BEGIN');
  try {
    conn.exec('DELETE FROM sessions');
    for (const [key, value] of entries) {
      insert.run(
        key,
        String(value.userId),
        Number(value.createdAt) || 0,
        Number(value.expiresAt) || 0,
        value.remember ? 1 : 0,
      );
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

/* =========================================================
   三、自选 / 持仓 / 自选股
   ========================================================= */
function userDataFile(userId) {
  return path.join(USERDATA_DIR, `${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

/* ---------------- 用户级扩展存储（schema v3） ----------------
 * 服务端预警 / 模拟交易这类「结构会变、量不大」的数据放这里。
 * JSON 模式写独立的 `<id>.extras.json`，**不塞进 <id>.json**——那份文件由
 * savePortfolio 整份覆盖写，混在一起会被自选/持仓的保存冲掉。
 */
function userExtrasFile(userId) {
  return path.join(USERDATA_DIR, `${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}.extras.json`);
}

/** 读一个 key（不存在返回 fallback） */
function loadUserExtra(userId, key, fallback = null) {
  if (!userId || !key) return fallback;
  if (MODE === 'json') {
    const all = readJsonFile(userExtrasFile(userId), {});
    return all && Object.prototype.hasOwnProperty.call(all, key) ? all[key] : fallback;
  }
  const row = openDb()
    .prepare('SELECT value_json FROM user_extras WHERE user_id = ? AND key = ?')
    .get(String(userId), String(key));
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return fallback;
  }
}

/** 写一个 key（整份覆盖该 key 的值） */
function saveUserExtra(userId, key, value) {
  if (!userId || !key) return;
  if (MODE === 'json') {
    const file = userExtrasFile(userId);
    const all = readJsonFile(file, {}) || {};
    all[key] = value;
    all.updatedAt = Date.now();
    writeJsonFile(file, all);
    return;
  }
  openDb()
    .prepare(`INSERT INTO user_extras (user_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(user_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .run(String(userId), String(key), JSON.stringify(value), Date.now());
}

/** 列出某个 key 在多少用户里存在（服务端预警 tick 用） */
function listUserExtraOwners(key) {
  if (MODE === 'json') {
    try {
      return fs.readdirSync(USERDATA_DIR)
        .filter((n) => n.endsWith('.extras.json'))
        .map((n) => n.replace(/\.extras\.json$/, ''))
        .filter(id => loadUserExtra(id, key, null) != null);
    } catch {
      return [];
    }
  }
  return openDb()
    .prepare('SELECT user_id FROM user_extras WHERE key = ?')
    .all(String(key))
    .map((r) => String(r.user_id));
}

/*
 * 持仓条目归一（v2.9.2）
 * ---------------------------------------------------------------
 * 多端同时改持仓时，必须知道「哪一份更新」，否则旧副本会把新值盖回去。
 * 每个条目带 updatedAt；shares<=0 视为删除墓碑（带 removedAt），
 * 墓碑只在合并时起作用，对外的 GET / 推送都按「未持有」处理。
 */
const HOLDING_TOMBSTONE_TTL = 90 * 86400000;
// v2.16.0：加仓 / 减仓流水（最多保留 100 条 / 每只），字段全部做白名单清洗后再落盘。
const HOLDING_OPS_MAX = 100;

function normalizeHoldingOps(raw, { now = Date.now() } = {}) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const o of list) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const at = Number(o.at);
    const MIN_AT = Date.UTC(2000, 0, 1);
    if (!Number.isFinite(at) || at < MIN_AT || at > now + 5 * 60 * 1000) continue;
    const type = o.type === 'add' ? 'add' : o.type === 'reduce' ? 'reduce' : '';
    const shares = Number(o.shares);
    if (!type || !Number.isFinite(shares) || shares <= 0) continue;
    const id = String(o.id || '').slice(0, 40) || `op-${at}-${out.length}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = {
      id,
      at,
      type,
      shares: Math.round(shares * 10000) / 10000,
    };
    const nav = Number(o.nav);
    if (Number.isFinite(nav) && nav > 0) entry.nav = Math.round(nav * 10000) / 10000;
    const before = Number(o.beforeShares);
    if (Number.isFinite(before) && before >= 0) entry.beforeShares = Math.round(before * 10000) / 10000;
    const after = Number(o.afterShares);
    if (Number.isFinite(after) && after >= 0) entry.afterShares = Math.round(after * 10000) / 10000;
    const note = String(o.note || '').slice(0, 60);
    if (note) entry.note = note;
    out.push(entry);
  }
  out.sort((a, b) => a.at - b.at);
  return out.slice(-HOLDING_OPS_MAX);
}

function normalizeHoldingEntry(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const shares = Number(raw.shares);
  if (!Number.isFinite(shares)) return null;
  const entry = { shares: shares > 0 ? shares : 0, cost: Number(raw.cost) || 0 };
  const stamp = Number(raw.updatedAt) || Number(raw.removedAt) || 0;
  if (stamp > 0) entry.updatedAt = stamp;
  // v2.10.0：建仓日（毫秒）。没有记录时留空，由前端按「未记录」处理，不伪造历史。
  const added = Number(raw.addedAt !== undefined ? raw.addedAt : raw.added_at);
  if (Number.isFinite(added) && added > 0) entry.addedAt = added;
  // v2.16.0：加减仓流水。SQLite 行里是 ops_json 字符串，JSON 模式里直接是 ops 数组。
  const opsRaw = Array.isArray(raw.ops) ? raw.ops : safeParse(raw.ops_json, []);
  const ops = normalizeHoldingOps(opsRaw, { now });
  if (ops.length) entry.ops = ops;
  if (entry.shares <= 0) entry.removedAt = Number(raw.removedAt) || entry.updatedAt || now;
  return entry;
}

function normalizeHoldingsMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [code, v] of Object.entries(raw)) {
    const key = String(code || '').trim();
    if (!key) continue;
    const entry = normalizeHoldingEntry(v);
    if (entry) out[key] = entry;
  }
  return out;
}

/* v2.10.7：v2.10.0 之前的版本不记建仓日，这些老持仓统一按 2026-11-01 作为建仓日
 * （用户 2026-11-22 要求）。没有建仓日就无法裁剪「建仓之前」，盈亏日历也算不出来。
 * 只在读取时补齐：读到即生效，下次保存自然落盘；新录入的持仓仍然用它真实的建仓日。 */
const LEGACY_ADDED_AT = Date.parse('2026-11-01T00:00:00+08:00');

function fillLegacyAddedAt(holdings) {
  for (const entry of Object.values(holdings || {})) {
    if (!entry || !(Number(entry.shares) > 0)) continue;
    if (!(Number(entry.addedAt) > 0)) entry.addedAt = LEGACY_ADDED_AT;
  }
  return holdings;
}

/** 对外形态（GET / 推送 / 迁移校验）：只给还持有的条目，去掉墓碑与内部时间戳 */
function publicHoldings(raw) {
  const out = {};
  for (const [code, v] of Object.entries(normalizeHoldingsMap(raw))) {
    if (!(v.shares > 0)) continue;
    out[code] = { shares: v.shares, cost: v.cost };
  }
  return out;
}

/**
 * 组合视角的对外形态（v2.10.0）：多带一个 addedAt（建仓日）。
 * 单独一个函数是为了不让旧的 `holdings` 形状变化——v2.9.2 的合并/墓碑测试都按 {shares,cost} 断言。
 */
function publicPortfolioHoldings(raw) {
  const out = {};
  for (const [code, v] of Object.entries(normalizeHoldingsMap(raw))) {
    if (!(v.shares > 0)) continue;
    out[code] = { shares: v.shares, cost: v.cost };
    if (Number(v.addedAt) > 0) out[code].addedAt = Number(v.addedAt);
    if (Array.isArray(v.ops) && v.ops.length) out[code].ops = v.ops.map((o) => ({ ...o }));
  }
  return out;
}

/**
 * 多端合并：逐只按 updatedAt 取新，墓碑（删除）可以覆盖更旧的条目。
 * stampMissing=true 用于「客户端明确基于最新 rev 提交」的场景：没带时间戳的条目按当前时间算。
 */
function mergePortfolioHoldings(current, incoming, { now = Date.now(), stampMissing = false } = {}) {
  const out = normalizeHoldingsMap(current);
  for (const [code, entry] of Object.entries(normalizeHoldingsMap(incoming))) {
    const next = { ...entry };
    if (!next.updatedAt) next.updatedAt = stampMissing ? now : 0;
    if (next.shares <= 0 && !next.removedAt) next.removedAt = next.updatedAt || now;
    const prev = out[code];
    // v2.10.0：建仓日一旦记下就不再被后续保存冲掉（更新份额/成本不该重置统计起点）
    if (!next.addedAt && prev && Number(prev.addedAt) > 0) next.addedAt = Number(prev.addedAt);
    if (next.shares > 0 && !next.addedAt) next.addedAt = next.updatedAt || now;
    // v2.16.0：旧客户端只改成本 / 备注时不会带 ops，份额没变就保留既有加减仓流水；
    // 份额被改过则视为「改仓」校正，旧流水不再可信，按新的当前份额重新当基准。
    if (!Array.isArray(next.ops) && prev && Array.isArray(prev.ops) && Number(next.shares) === Number(prev.shares)) {
      next.ops = prev.ops.map((o) => ({ ...o }));
    }
    const prevAt = prev ? (Number(prev.updatedAt) || 0) : -1;
    const nextAt = Number(next.updatedAt) || 0;
    if (!prev || nextAt >= prevAt) out[code] = next;
  }
  for (const [code, entry] of Object.entries(out)) {
    if (entry.shares > 0) continue;
    const at = Number(entry.removedAt) || Number(entry.updatedAt) || 0;
    if (at && now - at > HOLDING_TOMBSTONE_TTL) delete out[code];
  }
  return out;
}

/* ---------------- 多份持仓组合（v2.10.0） ----------------
 * 主持仓仍然留在 portfolio_holdings（v2.9.2 的合并/墓碑/审计链路完全不动）；
 * 额外组合是「结构会变、量不大」的 JSON，放 user_extras['fund_portfolios']。
 * 对外统一成 portfolios: [{ id, name, isDefault, createdAt, updatedAt, holdings }]。
 */
const PORTFOLIO_GROUPS_KEY = 'fund_portfolios';
const PORTFOLIO_GROUPS_MAX = 12;
const PORTFOLIO_GROUP_NAME_MAX = 20;

function normalizePortfolioGroup(raw, { now = Date.now() } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(id) || id === 'default') return null;
  const name = String(raw.name || '').trim().slice(0, PORTFOLIO_GROUP_NAME_MAX) || '未命名组合';
  return {
    id,
    name,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
    holdings: normalizeHoldingsMap(raw.holdings),
  };
}

function loadPortfolioGroups(userId) {
  if (!userId) return [];
  const raw = loadUserExtra(userId, PORTFOLIO_GROUPS_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.map((g) => normalizePortfolioGroup(g)).filter(Boolean).slice(0, PORTFOLIO_GROUPS_MAX);
}

function savePortfolioGroups(userId, groups) {
  if (!userId) return [];
  const list = (Array.isArray(groups) ? groups : [])
    .map((g) => normalizePortfolioGroup(g))
    .filter(Boolean)
    .slice(0, PORTFOLIO_GROUPS_MAX);
  saveUserExtra(userId, PORTFOLIO_GROUPS_KEY, list);
  return list;
}

/** 主持仓 + 额外组合，统一成前端使用的 portfolios 列表 */
function buildPortfolioGroups(user, holdings, extras = []) {
  const now = Date.now();
  const defaultHoldings = normalizeHoldingsMap(holdings);
  const stamps = Object.values(defaultHoldings)
    .map((h) => Number(h.addedAt) || Number(h.updatedAt) || 0)
    .filter((n) => n > 0);
  const createdAt = stamps.length ? Math.min(...stamps) : now;
  const updatedAt = stamps.length ? Math.max(...stamps) : now;
  const list = [{
    id: 'default',
    name: '主持仓',
    isDefault: true,
    createdAt,
    updatedAt,
    holdings: defaultHoldings,
  }];
  for (const group of extras) {
    list.push({ ...group, isDefault: false });
  }
  return list;
}

function loadPortfolio(user) {
  if (!user) return { funds: [], holdings: {}, portfolios: [], watchlist: [] };
  if (MODE === 'json') {
    const data = readJsonFile(userDataFile(user.id), null);
    const watchlist = data && Array.isArray(data.watchlist) ? data.watchlist : [];
    // 主账号的自选与持仓直接读推送配置：推送和页面永远是同一份。
    if (user.primary) {
      const cfg = loadPushConfig() || {};
      const holdings = fillLegacyAddedAt(normalizeHoldingsMap(cfg.holdings || {}));
      return {
        funds: cfg.funds || [],
        holdings,
        portfolios: buildPortfolioGroups(user, holdings, loadPortfolioGroups(user.id)),
        watchlist,
      };
    }
    const holdings = fillLegacyAddedAt(normalizeHoldingsMap(data && data.holdings));
    return {
      funds: (data && Array.isArray(data.funds) && data.funds) || [],
      holdings,
      portfolios: buildPortfolioGroups(user, holdings, loadPortfolioGroups(user.id)),
      watchlist,
    };
  }
  const conn = openDb();
  const funds = conn
    .prepare('SELECT code, name, type FROM portfolio_funds WHERE user_id = ? ORDER BY sort_order ASC, code ASC')
    .all(String(user.id))
    .map((row) => ({ code: row.code, name: row.name, type: row.type === 'etf' ? 'etf' : 'open' }));
  const holdings = {};
  for (const row of conn
    .prepare('SELECT code, shares, cost, updated_at, removed_at, added_at, ops_json FROM portfolio_holdings WHERE user_id = ? ORDER BY rowid')
    .all(String(user.id))) {
    const entry = normalizeHoldingEntry({
      shares: row.shares,
      cost: row.cost,
      updatedAt: row.updated_at,
      removedAt: row.removed_at,
      addedAt: row.added_at,
      ops: safeParse(row.ops_json, []),
    });
    if (entry) holdings[row.code] = entry;
  }
  const watchlist = conn
    .prepare('SELECT secid, code, name FROM watchlist WHERE user_id = ? ORDER BY sort_order ASC, secid ASC')
    .all(String(user.id))
    .map((row) => ({ secid: row.secid, code: row.code, name: row.name }));
  fillLegacyAddedAt(holdings);
  return {
    funds,
    holdings,
    portfolios: buildPortfolioGroups(user, holdings, loadPortfolioGroups(user.id)),
    watchlist,
  };
}

// 仅提交本人的持仓文档时推进。旧库使用固定起始版本，首次保存后生成时间型版本。
function portfolioRevision(user) {
  if (!user) return 0;
  const rev = MODE === 'json'
    ? readJsonFile(userDataFile(user.id), null)?.updatedAt
    : loadUserExtra(user.id, 'portfolio_revision', null);
  return Number(rev) || 1;
}

function savePortfolio(user, portfolio, { extra } = {}) {
  if (!user) return;
  const payload = {
    funds: Array.isArray(portfolio && portfolio.funds) ? portfolio.funds : [],
    holdings: normalizeHoldingsMap(portfolio && portfolio.holdings),
    watchlist: Array.isArray(portfolio && portfolio.watchlist) ? portfolio.watchlist : [],
    updatedAt: Math.max(Date.now(), portfolioRevision(user) + 1),
  };
  // v2.10.0：额外组合单独落在 user_extras（主持仓仍走原表），传入才写，避免把组合 TAB 清空
  const groups = Array.isArray(portfolio?.portfolios) ? portfolio.portfolios.filter(g => g && g.id !== 'default') : null;
  if (MODE === 'json') {
    if (groups) savePortfolioGroups(user.id, groups);
    if (user.primary) savePushConfig({ funds: payload.funds, holdings: payload.holdings });
    writeJsonFile(userDataFile(user.id), payload);
    if (extra) saveUserExtra(user.id, extra.key, extra.value);
    return;
  }
  savePortfolioSqlite(user.id, payload, { revision: payload.updatedAt, groups, extra });
}

/* =========================================================
   四、推送配置（sqlite 模式不再存 funds/holdings）
   ========================================================= */
function loadPushConfig() {
  if (MODE === 'json') {
    const raw = readJsonFile(PUSH_FILE, null);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  }
  const row = openDb().prepare('SELECT * FROM push_config WHERE id = 1').get();
  if (!row) return null;
  return {
    enabled: Boolean(row.enabled),
    channel: row.channel,
    token: row.token,
    webhook: row.webhook,
    time: row.time,
    weekdaysOnly: Boolean(row.weekdays_only),
    slots: safeParse(row.slots_json, []),
    lastSent: safeParse(row.last_sent_json, {}),
    lastResult: safeParse(row.last_result_json, null),
    followUp: safeParse(row.follow_up_json, {}),
    updatedAt: Number(row.updated_at) || undefined,
  };
}

function safeParse(text, fallback) {
  if (text === undefined || text === null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function savePushConfig(cfg) {
  const safe = cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  if (MODE === 'json') {
    writeJsonFile(PUSH_FILE, safe);
    return;
  }
  // sqlite 模式：funds/holdings 属于 portfolio_*，写在这里只会造成两份真源。
  openDb()
    .prepare(`
      INSERT INTO push_config (id, enabled, channel, token, webhook, time, weekdays_only,
        slots_json, last_sent_json, last_result_json, follow_up_json, updated_at)
      VALUES (1,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        enabled=excluded.enabled, channel=excluded.channel, token=excluded.token,
        webhook=excluded.webhook, time=excluded.time, weekdays_only=excluded.weekdays_only,
        slots_json=excluded.slots_json, last_sent_json=excluded.last_sent_json,
        last_result_json=excluded.last_result_json, follow_up_json=excluded.follow_up_json,
        updated_at=excluded.updated_at
    `)
    .run(
      safe.enabled ? 1 : 0,
      String(safe.channel || 'serverchan'),
      String(safe.token || ''),
      String(safe.webhook || ''),
      String(safe.time || '14:30'),
      safe.weekdaysOnly === false ? 0 : 1,
      JSON.stringify(Array.isArray(safe.slots) ? safe.slots : []),
      JSON.stringify(safe.lastSent && typeof safe.lastSent === 'object' ? safe.lastSent : {}),
      JSON.stringify(safe.lastResult === undefined ? null : safe.lastResult),
      JSON.stringify(safe.followUp === undefined ? null : safe.followUp),
      Date.now(),
    );
}

/* =========================================================
   五、使用统计
   ========================================================= */
let statsBaseline = null; // Map<'day\u0001uid', entryJson>
let loginsBaseline = null; // 上次落盘的 logins 数组（判断是否为纯追加）

function statsSnapshot(days) {
  const out = new Map();
  for (const [day, users] of Object.entries(days || {})) {
    for (const [uid, entry] of Object.entries(users || {})) {
      out.set(`${day}\u0001${uid}`, JSON.stringify(entry || {}));
    }
  }
  return out;
}

function loadStats() {
  let stats;
  if (MODE === 'json') {
    const raw = readJsonFile(STATS_FILE, { days: {}, logins: [] });
    stats = { days: {}, logins: [] };
    if (raw && raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days)) stats.days = raw.days;
    if (raw && Array.isArray(raw.logins)) stats.logins = raw.logins;
  } else {
    const conn = openDb();
    const days = {};
    for (const row of conn.prepare('SELECT * FROM stats_daily').all()) {
      if (!days[row.day]) days[row.day] = {};
      days[row.day][row.user_id] = {
        username: row.username || '',
        requests: Number(row.requests) || 0,
        api: Number(row.api) || 0,
        assets: Number(row.assets) || 0,
        bytes: Number(row.bytes) || 0,
        activeMs: Number(row.active_ms) || 0,
        firstSeen: Number(row.first_seen) || 0,
        lastSeen: Number(row.last_seen) || 0,
        logins: Number(row.logins) || 0,
        views: {},
        ips: {},
        ua: row.ua || '',
      };
    }
    for (const row of conn.prepare('SELECT day, user_id, view, count FROM stats_views').all()) {
      const entry = days[row.day] && days[row.day][row.user_id];
      if (entry) entry.views[row.view] = Number(row.count) || 0;
    }
    for (const row of conn.prepare('SELECT day, user_id, ip, count FROM stats_ips').all()) {
      const entry = days[row.day] && days[row.day][row.user_id];
      if (entry) entry.ips[row.ip] = Number(row.count) || 0;
    }
    const logins = conn
      .prepare('SELECT at, user_id, username, ok, action, reason, ip, ua FROM login_events ORDER BY at ASC, id ASC')
      .all()
      .map((row) => ({
        at: Number(row.at) || 0,
        userId: row.user_id || null,
        username: row.username || '',
        ok: Boolean(row.ok),
        action: row.action || '',
        reason: row.reason || '',
        ip: row.ip || '',
        ua: row.ua || '',
      }));
    stats = { days, logins };
  }
  statsBaseline = statsSnapshot(stats.days);
  loginsBaseline = stats.logins.slice();
  return stats;
}

function saveStats(stats) {
  const state = { days: {}, logins: [] };
  if (stats && stats.days && typeof stats.days === 'object' && !Array.isArray(stats.days)) state.days = stats.days;
  if (stats && Array.isArray(stats.logins)) state.logins = stats.logins;
  if (MODE === 'json') {
    writeJsonFile(STATS_FILE, state);
    statsBaseline = statsSnapshot(state.days);
    loginsBaseline = state.logins.slice();
    return;
  }
  saveStatsSqlite(state);
}

/* =========================================================
   六、运维：初始化 / 备份 / 迁移
   ========================================================= */
function init() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  paper.init();
  return MODE;
}

function backupTo(file) {
  if (!fs.existsSync(DB_FILE)) throw new Error(`数据库不存在：${DB_FILE}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.unlinkSync(file); // VACUUM INTO 要求目标不存在
  openDb().exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`);
  return file;
}

function checkpoint() {
  if (MODE !== 'sqlite' || !db) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 忽略 */ }
}

function readJsonUsers() {
  const store = readJsonFile(USERS_FILE, { users: [] });
  const users = store && Array.isArray(store.users) ? store.users : [];
  normalizeUserRoles(users);
  return users;
}

function readJsonSessions() {
  const store = readJsonFile(SESSIONS_FILE, {});
  if (!store || typeof store !== 'object' || Array.isArray(store)) return {};
  const out = {};
  for (const [key, value] of Object.entries(store)) {
    if (/^[0-9a-f]{64}$/.test(key) && value && value.userId) out[key] = value;
  }
  return out;
}

function readJsonPortfolio(user) {
  const data = readJsonFile(userDataFile(user.id), null);
  const watchlist = data && Array.isArray(data.watchlist) ? data.watchlist : [];
  if (user.primary) {
    const cfg = readJsonFile(PUSH_FILE, {}) || {};
    // v2.16.0：迁移到 SQLite 时保留建仓日与加减仓流水
    return { funds: Array.isArray(cfg.funds) ? cfg.funds : [], holdings: publicPortfolioHoldings(cfg.holdings || {}), watchlist };
  }
  return {
    funds: (data && Array.isArray(data.funds) && data.funds) || [],
    holdings: publicPortfolioHoldings(data && data.holdings),
    watchlist,
  };
}

// 显式迁移一次性搬运策略设置、记录和 QDII 留存账本。不能等第一次请求再补导，
// 否则切换数据库后只备份 SQLite 就会漏掉原文件中的观测与未核对预测。
function readStrategyTransfer() {
  if (!fs.existsSync(STRATEGY_FILE)) return null;
  const bad = () => { throw new Error('策略文件结构异常，未导入，请保留源文件并检查'); };
  let data;
  try { data=JSON.parse(fs.readFileSync(STRATEGY_FILE,'utf8')); } catch { bad(); }
  const object=v=>v && typeof v==='object' && !Array.isArray(v);
  if (!object(data) || (data.records!=null && !Array.isArray(data.records))) bad();
  for (const key of ['rules','bands','quant','autoTune','qdii','backfill'])
    if (data[key]!=null && !object(data[key])) bad();
  if (data.tunes!=null && !Array.isArray(data.tunes)) bad();
  const records=data.records || [], dates=new Set();
  for (const r of records) {
    if (!object(r) || !/^20\d\d-\d\d-\d\d$/.test(r.date) || dates.has(r.date)) bad();
    dates.add(r.date);
  }
  let predictions=0;
  if (data.qdii) {
    if (!object(data.qdii.funds) || !Array.isArray(data.qdii.items)) bad();
    for (const f of Object.values(data.qdii.funds)) {
      if (!Array.isArray(f?.ledger)) bad();
      predictions+=f.ledger.length;
    }
  }
  return {records,meta:strategyPayload(data),predictions};
}

function compareStrategyTransfer(db,archive,allowMissing=false) {
  const matches=(row,expected)=>{
    try { return require('node:util').isDeepStrictEqual(JSON.parse(row.payload),expected); }
    catch { return false; }
  };
  const current=db.prepare('SELECT payload FROM strategy_meta WHERE id=1').get();
  if (current ? !matches(current,archive.meta) : !allowMissing) return false;
  const rows=db.prepare('SELECT date,payload FROM strategy_records').all();
  const byDate=new Map(archive.records.map(r=>[r.date,r]));
  return (allowMissing || rows.length===byDate.size) &&
    rows.every(r=>byDate.has(r.date) && matches(r,byDate.get(r.date)));
}

function importStrategyTransfer(db,archive) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO strategy_meta(id,payload,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO NOTHING')
      .run(JSON.stringify(archive.meta),Date.now());
    const add=db.prepare('INSERT INTO strategy_records(date,slot_time,source,late,created_at,payload) VALUES(?,?,?,?,?,?) ON CONFLICT(date) DO NOTHING');
    for (const rec of archive.records) add.run(rec.date,String(rec.slotTime || ''),String(rec.source || ''),
      rec.late ? 1 : 0,Number(rec.createdAt)||0,JSON.stringify(rec));
    if (!compareStrategyTransfer(db,archive)) throw new Error('策略记录或 QDII 账本不一致，取消本次策略导入');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * JSON → SQLite 迁移。幂等（upsert）。
 * @param {{dryRun?: boolean, verify?: boolean}} opts
 */
function migrateFromJson(opts = {}) {
  const users = readJsonUsers();
  const sessions = readJsonSessions();
  const pushRaw = readJsonFile(PUSH_FILE, {}) || {};
  const statsRaw = readJsonFile(STATS_FILE, { days: {}, logins: [] }) || {};
  const portfolios = users.map((u) => ({ user: u, data: readJsonPortfolio(u) }));
  const archive=readStrategyTransfer();
  const report = {
    mode: 'json→sqlite',
    ...(archive ? {strategyRecords:archive.records.length,qdiiPredictions:archive.predictions} : {}),
    dryRun: Boolean(opts.dryRun),
    users: users.length,
    sessions: Object.keys(sessions).length,
    portfolios: portfolios.length,
    funds: portfolios.reduce((n, p) => n + p.data.funds.length, 0),
    holdings: portfolios.reduce((n, p) => n + Object.keys(p.data.holdings).length, 0),
    watchlist: portfolios.reduce((n, p) => n + p.data.watchlist.length, 0),
    statsDays: Object.keys(statsRaw.days || {}).length,
    loginEvents: Array.isArray(statsRaw.logins) ? statsRaw.logins.length : 0,
    warnings: [],
  };
  if (!users.length) report.warnings.push('users.json 为空：没有可迁移的账号');
  if (!users.some((u) => u.primary)) report.warnings.push('没有 primary 账号：push-config 里的 funds/holdings 无处挂载');
  if (opts.dryRun) return report;

  if (archive && !compareStrategyTransfer(openDb(),archive,true))
    throw new Error('目标库已有不同的策略设置、记录或 QDII 账本，未覆盖，请先独立核对');
  // 1) 账号（先写，外键才能成立）
  saveUsersSqlite(users);
  // 2) 会话（丢掉已经找不到对应用户的孤儿会话，否则外键会拦下整批插入）
  const conn = openDb();
  const knownIds = new Set(users.map((u) => String(u.id)));
  let orphanSessions = 0;
  conn.exec('BEGIN');
  try {
    conn.exec('DELETE FROM sessions');
    const insert = conn.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, remember) VALUES (?,?,?,?,?)');
    for (const [key, value] of Object.entries(sessions)) {
      if (!knownIds.has(String(value.userId))) { orphanSessions += 1; continue; }
      insert.run(key, String(value.userId), Number(value.createdAt) || 0, Number(value.expiresAt) || 0, value.remember ? 1 : 0);
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  if (orphanSessions) report.warnings.push(`跳过 ${orphanSessions} 条找不到用户的会话`);
  // 3) 持仓 / 自选
  for (const item of portfolios) {
    savePortfolioSqlite(item.user.id, item.data);
  }
  // 4) 推送配置（没有配置文件时不建行，行为和「文件不存在」一致）
  const { funds: _f, holdings: _h, ...pushRest } = pushRaw;
  if (Object.keys(pushRest).length) savePushConfigSqlite(pushRest);
  // 5) 统计
  const days = statsRaw.days && typeof statsRaw.days === 'object' ? statsRaw.days : {};
  const logins = Array.isArray(statsRaw.logins) ? statsRaw.logins : [];
  statsBaseline = new Map(); // 强制全量写入
  loginsBaseline = [];
  saveStatsSqlite({ days, logins });

  if (archive) importStrategyTransfer(conn,archive);
  if (opts.verify) report.verify = verifyAgainstJson();
  return report;
}

// 迁移内部用：绕过 MODE 判断，直接写 sqlite
function saveUsersSqlite(users) {
  const conn = openDb();
  const upsert = conn.prepare(`
    INSERT INTO users (id, username, username_lc, salt, hash, is_primary, role,
      created_at, updated_at, last_login_at, last_login_ip, login_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      username=excluded.username, username_lc=excluded.username_lc, salt=excluded.salt,
      hash=excluded.hash, is_primary=excluded.is_primary, role=excluded.role,
      created_at=excluded.created_at, updated_at=excluded.updated_at,
      last_login_at=excluded.last_login_at, last_login_ip=excluded.last_login_ip,
      login_count=excluded.login_count
  `);
  conn.exec('BEGIN');
  try {
    for (const u of users) {
      if (!u || !u.id || !u.username) continue;
      upsert.run(
        String(u.id),
        String(u.username),
        String(u.username).toLowerCase(),
        String(u.salt || ''),
        String(u.hash || ''),
        u.primary ? 1 : 0,
        ['super', 'admin', 'user'].includes(u.role) ? u.role : 'user',
        u.createdAt || null,
        u.updatedAt || null,
        u.lastLoginAt || null,
        u.lastLoginIp || null,
        Number(u.loginCount) || 0,
      );
    }
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

function savePortfolioSqlite(userId, data, { revision, groups, extra } = {}) {
  const conn = openDb();
  const uid = String(userId);
  const insertFund = conn.prepare('INSERT INTO portfolio_funds (user_id, code, name, type, sort_order) VALUES (?,?,?,?,?)');
  // v2.9.2：updated_at / removed_at 参与多端合并（removed_at 只有删除墓碑才有值）
  // v2.10.0：added_at 是建仓日，盈亏统计的起点
  const insertHold = conn.prepare('INSERT INTO portfolio_holdings (user_id, code, shares, cost, updated_at, removed_at, added_at, ops_json) VALUES (?,?,?,?,?,?,?,?)');
  const insertWatch = conn.prepare('INSERT INTO watchlist (user_id, secid, code, name, sort_order, added_at) VALUES (?,?,?,?,?,?)');
  conn.exec('BEGIN');
  try {
    if (groups) savePortfolioGroups(uid, groups);
    if (revision) saveUserExtra(uid, 'portfolio_revision', revision);
    if (extra) saveUserExtra(uid, extra.key, extra.value);
    conn.prepare('DELETE FROM portfolio_funds WHERE user_id = ?').run(uid);
    conn.prepare('DELETE FROM portfolio_holdings WHERE user_id = ?').run(uid);
    conn.prepare('DELETE FROM watchlist WHERE user_id = ?').run(uid);
    (data.funds || []).forEach((f, i) => {
      if (!f || !f.code) return;
      insertFund.run(uid, String(f.code), String(f.name || ''), f.type === 'etf' ? 'etf' : 'open', i);
    });
    for (const [code, h] of Object.entries(data.holdings || {})) {
      if (!code || !h) continue;
      insertHold.run(
        uid,
        String(code),
        Number(h.shares) || 0,
        Number(h.cost) || 0,
        Number(h.updatedAt) || Date.now(),
        Number(h.removedAt) || null,
        Number(h.addedAt) || null,
        JSON.stringify(Array.isArray(h.ops) ? h.ops : []),
      );
    }
    (data.watchlist || []).forEach((w, i) => {
      if (!w || !w.secid) return;
      insertWatch.run(uid, String(w.secid), String(w.code || ''), String(w.name || ''), i, Date.now());
    });
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

function savePushConfigSqlite(cfg) {
  const safe = cfg && typeof cfg === 'object' ? cfg : {};
  openDb()
    .prepare(`
      INSERT INTO push_config (id, enabled, channel, token, webhook, time, weekdays_only,
        slots_json, last_sent_json, last_result_json, follow_up_json, updated_at)
      VALUES (1,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        enabled=excluded.enabled, channel=excluded.channel, token=excluded.token,
        webhook=excluded.webhook, time=excluded.time, weekdays_only=excluded.weekdays_only,
        slots_json=excluded.slots_json, last_sent_json=excluded.last_sent_json,
        last_result_json=excluded.last_result_json, follow_up_json=excluded.follow_up_json,
        updated_at=excluded.updated_at
    `)
    .run(
      safe.enabled ? 1 : 0,
      String(safe.channel || 'serverchan'),
      String(safe.token || ''),
      String(safe.webhook || ''),
      String(safe.time || '14:30'),
      safe.weekdaysOnly === false ? 0 : 1,
      JSON.stringify(Array.isArray(safe.slots) ? safe.slots : []),
      JSON.stringify(safe.lastSent && typeof safe.lastSent === 'object' ? safe.lastSent : {}),
      JSON.stringify(safe.lastResult === undefined ? null : safe.lastResult),
      JSON.stringify(safe.followUp === undefined ? null : safe.followUp),
      Date.now(),
    );
}

function saveStatsSqlite(state) {
  const next = statsSnapshot(state.days);
  const prev = statsBaseline || new Map();
  const conn = openDb();
  const upsertDaily = conn.prepare(`
    INSERT INTO stats_daily (day, user_id, username, requests, api, assets, bytes, active_ms,
      first_seen, last_seen, logins, ua)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(day, user_id) DO UPDATE SET
      username=excluded.username, requests=excluded.requests, api=excluded.api, assets=excluded.assets,
      bytes=excluded.bytes, active_ms=excluded.active_ms, first_seen=excluded.first_seen,
      last_seen=excluded.last_seen, logins=excluded.logins, ua=excluded.ua
  `);
  const deleteDaily = conn.prepare('DELETE FROM stats_daily WHERE day = ? AND user_id = ?');
  const deleteViews = conn.prepare('DELETE FROM stats_views WHERE day = ? AND user_id = ?');
  const deleteIps = conn.prepare('DELETE FROM stats_ips WHERE day = ? AND user_id = ?');
  const insertView = conn.prepare('INSERT INTO stats_views (day, user_id, view, count) VALUES (?,?,?,?)');
  const insertIp = conn.prepare('INSERT INTO stats_ips (day, user_id, ip, count) VALUES (?,?,?,?)');
  const insertLogin = conn.prepare(
    'INSERT INTO login_events (at, user_id, username, ok, action, reason, ip, ua) VALUES (?,?,?,?,?,?,?,?)',
  );
  conn.exec('BEGIN');
  try {
    for (const [key, json] of next) {
      if (prev.get(key) === json) continue;
      const [day, uid] = key.split('\u0001');
      const entry = JSON.parse(json);
      upsertDaily.run(
        day, uid, String(entry.username || ''), Number(entry.requests) || 0, Number(entry.api) || 0,
        Number(entry.assets) || 0, Number(entry.bytes) || 0, Number(entry.activeMs) || 0,
        Number(entry.firstSeen) || 0, Number(entry.lastSeen) || 0, Number(entry.logins) || 0,
        String(entry.ua || ''),
      );
      deleteViews.run(day, uid);
      for (const [view, count] of Object.entries(entry.views || {})) {
        insertView.run(day, uid, String(view).slice(0, 32), Number(count) || 0);
      }
      deleteIps.run(day, uid);
      for (const [ip, count] of Object.entries(entry.ips || {})) {
        insertIp.run(day, uid, String(ip).slice(0, 64), Number(count) || 0);
      }
    }
    for (const key of prev.keys()) {
      if (next.has(key)) continue;
      const [day, uid] = key.split('\u0001');
      deleteDaily.run(day, uid);
      deleteViews.run(day, uid);
      deleteIps.run(day, uid);
    }
    conn.exec('DELETE FROM login_events');
    for (const ev of state.logins) {
      insertLogin.run(
        Number(ev.at) || 0, ev.userId || null, String(ev.username || ''), ev.ok ? 1 : 0,
        String(ev.action || ''), String(ev.reason || ''), String(ev.ip || ''), String(ev.ua || ''),
      );
    }
    conn.exec('DELETE FROM login_events WHERE id NOT IN (SELECT id FROM login_events ORDER BY id DESC LIMIT 2000)');
    conn.exec('COMMIT');
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
  statsBaseline = next;
  loginsBaseline = state.logins.slice();
}

/** 迁移后逐项比对：数据库 vs 源 JSON */
function verifyAgainstJson() {
  const problems = [];
  const users = readJsonUsers();
  const dbUsers = openDb().prepare('SELECT * FROM users').all();
  if (dbUsers.length !== users.length) problems.push(`账号数不一致：db=${dbUsers.length} json=${users.length}`);
  const byId = new Map(dbUsers.map((r) => [r.id, r]));
  for (const u of users) {
    const row = byId.get(u.id);
    if (!row) { problems.push(`缺账号 ${u.username}`); continue; }
    if (row.hash !== u.hash || row.salt !== u.salt) problems.push(`账号 ${u.username} 的哈希/盐不一致`);
    if (String(row.role) !== String(u.role)) problems.push(`账号 ${u.username} 角色不一致`);
    if (Boolean(row.is_primary) !== Boolean(u.primary)) problems.push(`账号 ${u.username} primary 标记不一致`);
  }
  const sessions = readJsonSessions();
  const dbSessions = openDb().prepare('SELECT token_hash, expires_at FROM sessions').all();
  if (dbSessions.length !== Object.keys(sessions).length) {
    problems.push(`会话数不一致：db=${dbSessions.length} json=${Object.keys(sessions).length}`);
  }
  const sessMap = new Map(dbSessions.map((r) => [r.token_hash, Number(r.expires_at)]));
  for (const [key, v] of Object.entries(sessions)) {
    if (sessMap.get(key) !== Number(v.expiresAt)) problems.push(`会话 ${key.slice(0, 8)}… 过期时间不一致`);
  }
  const sortedMap = (o) => {
    const out = {};
    for (const k of Object.keys(o || {}).sort()) out[k] = o[k];
    return JSON.stringify(out);
  };
  for (const u of users) {
    const expected = readJsonPortfolio(u);
    const actual = loadPortfolioSqlite(u.id);
    if (JSON.stringify(expected.funds) !== JSON.stringify(actual.funds)) {
      problems.push(`账号 ${u.username} 自选基金不一致（json=${expected.funds.length} db=${actual.funds.length}）`);
    }
    // 持仓是键值表，顺序没有语义：按 key 排序后比较。
    if (sortedMap(expected.holdings) !== sortedMap(actual.holdings)) {
      problems.push(`账号 ${u.username} 持仓不一致`);
    }
    if (JSON.stringify(expected.watchlist) !== JSON.stringify(actual.watchlist)) {
      problems.push(`账号 ${u.username} 自选股不一致`);
    }
  }
  const pushRaw = readJsonFile(PUSH_FILE, {}) || {};
  const pushRest = (() => {
    const { funds: _f, holdings: _h, ...rest } = pushRaw;
    return rest;
  })();
  const dbPush = loadPushConfigSqlite();
  const strip = (o) => {
    // funds/holdings 已搬到 portfolio_*；updatedAt 是数据库自带的时间戳，不参与比较。
    const { funds: _f, holdings: _h, updatedAt: _u, ...rest } = o || {};
    const keys = Object.keys(rest).sort();
    const out = {};
    for (const k of keys) out[k] = rest[k];
    return JSON.stringify(out);
  };
  if (Object.keys(pushRest).length && strip(pushRaw) !== strip(dbPush)) {
    const a = JSON.parse(strip(pushRaw));
    const b = JSON.parse(strip(dbPush));
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) problems.push(`推送配置字段 ${k} 不一致`);
    }
  } else if (!Object.keys(pushRest).length && dbPush) {
    problems.push('源 JSON 没有推送配置，但库里有一行 push_config');
  }
  const statsRaw = readJsonFile(STATS_FILE, { days: {}, logins: [] }) || {};
  const dbStats = loadStatsSqlite();
  const sum = (days) => {
    let requests = 0; let bytes = 0; let logins = 0;
    for (const users of Object.values(days || {})) {
      for (const entry of Object.values(users || {})) {
        requests += Number(entry.requests) || 0;
        bytes += Number(entry.bytes) || 0;
        logins += Number(entry.logins) || 0;
      }
    }
    return { requests, bytes, logins };
  };
  const a = sum(statsRaw.days);
  const b = sum(dbStats.days);
  for (const k of ['requests', 'bytes', 'logins']) {
    if (a[k] !== b[k]) problems.push(`统计 ${k} 不一致：json=${a[k]} db=${b[k]}`);
  }
  if ((statsRaw.logins || []).length !== dbStats.logins.length) {
    problems.push(`登录事件数不一致：json=${(statsRaw.logins || []).length} db=${dbStats.logins.length}`);
  }
  const archive=readStrategyTransfer();
  if (archive && !compareStrategyTransfer(openDb(),archive)) problems.push('持仓策略或 QDII 留存与 JSON 不一致');
  return { ok: problems.length === 0, problems };
}

// 迁移校验用：不依赖 MODE 的只读查询
function loadPortfolioSqlite(userId) {
  const conn = openDb();
  const uid = String(userId);
  const funds = conn
    .prepare('SELECT code, name, type FROM portfolio_funds WHERE user_id = ? ORDER BY sort_order ASC, code ASC')
    .all(uid)
    .map((row) => ({ code: row.code, name: row.name, type: row.type === 'etf' ? 'etf' : 'open' }));
  const raw = {};
  for (const row of conn
    .prepare('SELECT code, shares, cost, updated_at, removed_at, added_at, ops_json FROM portfolio_holdings WHERE user_id = ? ORDER BY rowid')
    .all(String(uid))) {
    raw[row.code] = {
      shares: row.shares,
      cost: row.cost,
      updatedAt: row.updated_at,
      removedAt: row.removed_at,
      addedAt: row.added_at,
      ops: safeParse(row.ops_json, []),
    };
  }
  const watchlist = conn
    .prepare('SELECT secid, code, name FROM watchlist WHERE user_id = ? ORDER BY sort_order ASC, secid ASC')
    .all(uid)
    .map((row) => ({ secid: row.secid, code: row.code, name: row.name }));
  // 与 readJsonPortfolio 保持同一口径，建仓日和加减仓流水也必须一致。
  return { funds, holdings: publicPortfolioHoldings(raw), watchlist };
}

function loadPushConfigSqlite() {
  const row = openDb().prepare('SELECT * FROM push_config WHERE id = 1').get();
  if (!row) return null;
  return {
    enabled: Boolean(row.enabled),
    channel: row.channel,
    token: row.token,
    webhook: row.webhook,
    time: row.time,
    weekdaysOnly: Boolean(row.weekdays_only),
    slots: safeParse(row.slots_json, []),
    lastSent: safeParse(row.last_sent_json, {}),
    lastResult: safeParse(row.last_result_json, null),
    followUp: safeParse(row.follow_up_json, {}),
    updatedAt: Number(row.updated_at) || undefined,
  };
}

function loadStatsSqlite() {
  const conn = openDb();
  const days = {};
  for (const row of conn.prepare('SELECT * FROM stats_daily').all()) {
    if (!days[row.day]) days[row.day] = {};
    days[row.day][row.user_id] = {
      username: row.username || '',
      requests: Number(row.requests) || 0,
      api: Number(row.api) || 0,
      assets: Number(row.assets) || 0,
      bytes: Number(row.bytes) || 0,
      activeMs: Number(row.active_ms) || 0,
      firstSeen: Number(row.first_seen) || 0,
      lastSeen: Number(row.last_seen) || 0,
      logins: Number(row.logins) || 0,
      views: {},
      ips: {},
      ua: row.ua || '',
    };
  }
  const logins = conn
    .prepare('SELECT at, user_id, username, ok, action, reason, ip, ua FROM login_events ORDER BY at ASC, id ASC')
    .all()
    .map((row) => ({
      at: Number(row.at) || 0,
      userId: row.user_id || null,
      username: row.username || '',
      ok: Boolean(row.ok),
      action: row.action || '',
      reason: row.reason || '',
      ip: row.ip || '',
      ua: row.ua || '',
    }));
  return { days, logins };
}

module.exports = {
  mode: MODE,
  paper,
  DB_FILE,
  SCHEMA,
  SCHEMA_VERSION,
  MIGRATIONS,
  init,
  close: closeDb,
  checkpoint,
  backupTo,
  migrateFromJson,
  verifyAgainstJson,
  // schema 版本与迁移（2026-11-17，方案 A）
  migrateOnOpen,
  runMigrations,
  schemaStatus,
  schemaDrift,
  // 持仓策略存储（2026-11-17 入库）
  loadStrategyRecords,
  saveStrategyRecord,
  loadStrategyMeta,
  saveStrategyMeta,
  // 用户级扩展存储（schema v3：服务端预警 / 模拟交易）
  loadUserExtra,
  saveUserExtra,
  listUserExtraOwners,
  // 通用文件读写（server.js 的行情缓存复用）
  readJsonFile,
  writeJsonFile,
  // 数据接口（与改造前同名同签名）
  loadUsers,
  saveUsers,
  loadSessions,
  saveSessions,
  loadPortfolio,
  portfolioRevision,
  savePortfolio,
  // v2.10.7：旧版本没有建仓日的老持仓统一按 2026-11-01 计
  LEGACY_ADDED_AT,
  fillLegacyAddedAt,
  // 持仓多端合并（v2.9.2）：条目时间戳 / 删除墓碑 / 对外形态
  normalizeHoldingEntry,
  normalizeHoldingsMap,
  publicHoldings,
  mergePortfolioHoldings,
  // v2.10.0：多份持仓组合（主持仓 + user_extras 里的额外组合）
  publicPortfolioHoldings,
  loadPortfolioGroups,
  savePortfolioGroups,
  normalizePortfolioGroup,
  buildPortfolioGroups,
  PORTFOLIO_GROUPS_MAX,
  PORTFOLIO_GROUP_NAME_MAX,
  HOLDING_TOMBSTONE_TTL,
  loadPushConfig,
  savePushConfig,
  loadStats,
  saveStats,
  // 仅迁移/校验用
  loadPortfolioSqlite,
  loadStatsSqlite,
  saveUsersSqlite,
  savePortfolioSqlite,
  savePushConfigSqlite,
  saveStatsSqlite,
  openDb,
};
