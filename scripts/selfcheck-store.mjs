#!/usr/bin/env node
/**
 * P1 存储层自测（隔离环境，可重复跑）
 *
 * 做法：把代码 + 现有 data/*.json 复制到临时目录，先跑 JSON→SQLite 迁移并校验，
 * 再用 STORE=sqlite 起一个隔离实例，注入一个测试会话后跑读写检查；
 * 最后用 STORE=json 再起一次，确认回退路径仍然可用。
 *
 * 用法：node scripts/selfcheck-store.mjs            # 用本机 data/*.json（运维机）
 *       node scripts/selfcheck-store.mjs --fixture  # 用固定假数据（CI / 干净检出，可重复）
 * 退出码：0 全通过；1 有失败。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT_SQLITE = 18100 + Math.floor(Math.random() * 400);
const PORT_JSON = PORT_SQLITE + 400;
const work = mkdtempSync(join(tmpdir(), 'gp-storecheck-'));
const DATA = join(work, 'data');
const FIXTURE = process.argv.includes('--fixture');

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  PASS  ${name}${extra ? `  ${extra}` : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${extra ? `  ${extra}` : ''}`); }
}

function startServer(port, env) {
  const child = spawn(process.execPath, ['server.js', `--port=${port}`, '--host=127.0.0.1'], {
    cwd: work,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  let logs = '';
  child.stdout.on('data', (c) => { logs += c; });
  child.stderr.on('data', (c) => { logs += c; });
  return { child, logs: () => logs };
}
async function waitReady(port, logs) {
  for (let i = 0; i < 100; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch { /* 还没起来 */ }
  }
  throw new Error(`实例启动超时（:${port}）\n${logs()}`);
}
function client(port, cookie) {
  return async (path, opts = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      redirect: 'manual',
      ...opts,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(opts.headers || {}) },
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, text, json };
  };
}

console.log(`准备隔离环境…${FIXTURE ? '（fixture：用确定的假数据，不读本机 data/*.json）' : ''}`);
for (const name of ['server.js', 'package.json']) cpSync(join(ROOT, name), join(work, name));
for (const dir of ['lib', 'src', 'public']) cpSync(join(ROOT, dir), join(work, dir), { recursive: true });
mkdirSync(DATA, { recursive: true });
if (FIXTURE) {
  // data/users.json、data/push-config.json 都在 .gitignore 里（敏感数据），干净检出/CI 上并不存在。
  // 所以自检不能依赖本机数据，否则 CI 永远跑不过；用一组固定假数据保证结果可重复。
  writeFileSync(join(DATA, 'users.json'), JSON.stringify({
    users: [{
      id: 'uselfcheck',
      username: 'selfcheck',
      salt: 'c0ffee1234567890',
      hash: createHash('sha256').update('selfcheck-pass').digest('hex'),
      primary: true,
      role: 'super',
      createdAt: new Date().toISOString(),
      loginCount: 0,
    }],
  }, null, 2), 'utf8');
  writeFileSync(join(DATA, 'push-config.json'), JSON.stringify({
    // 与 src/services/push.js 的 PUSH_DEFAULTS 对齐：迁移校验会逐字段比对，
    // 少一个默认字段就会报「推送配置字段 xxx 不一致」（那不是 bug，是字段没写全）。
    enabled: false,
    channel: 'serverchan',
    token: 'SCTfixturetoken0000',
    webhook: '',
    time: '14:30',
    weekdaysOnly: true,
    slots: [
      { key: 'strategy', label: '持仓策略（加仓/减仓/不变）', time: '14:30', enabled: true },
      { key: 'valuation', label: '当日基金净值/估值', time: '19:30', enabled: true },
    ],
    funds: [{ code: '000001', name: '示例基金', type: 'open' }],
    holdings: { '000001': {
      shares: 200, cost: 1.25, addedAt: Date.UTC(2024, 1, 1), updatedAt: Date.UTC(2024, 2, 1),
      ops: [{ id: 'test-add', at: Date.UTC(2024, 2, 1), type: 'add', shares: 100, nav: 1.5, beforeShares: 100, afterShares: 200 }],
    } },
    lastSent: {},
    lastResult: null,
    followUp: {},
  }, null, 2), 'utf8');
  writeFileSync(join(DATA, 'stats.json'), JSON.stringify({ days: {}, logins: [] }, null, 2), 'utf8');
} else {
  for (const name of ['users.json', 'sessions.json', 'push-config.json', 'stats.json']) {
    const src = join(ROOT, 'data', name);
    if (existsSync(src)) cpSync(src, join(DATA, name));
  }
  if (existsSync(join(ROOT, 'data', 'userdata'))) {
    cpSync(join(ROOT, 'data', 'userdata'), join(DATA, 'userdata'), { recursive: true });
  }
}

const users = JSON.parse(readFileSync(join(DATA, 'users.json'), 'utf8')).users || [];
const primary = users.find((u) => u.primary) || users[0];
if (!users.length) {
  console.error('自测需要至少一个账号（data/users.json）');
  process.exit(1);
}
const pushFile = join(DATA, 'push-config.json');
const push = existsSync(pushFile) ? JSON.parse(readFileSync(pushFile, 'utf8')) : {};
const hasChannelConfig = Object.keys(push).some((k) => !['funds', 'holdings'].includes(k));
const jsonPortfolio = (() => {
  const file = join(DATA, 'userdata', `${String(primary.id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  const own = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { watchlist: [] };
  return {
    funds: (push.funds || []).map((f) => ({ code: f.code, name: f.name || '', type: f.type === 'etf' ? 'etf' : 'open' })),
    holdings: push.holdings || {},
    watchlist: Array.isArray(own.watchlist) ? own.watchlist : [],
  };
})();

// ---------- 1. 迁移 + 校验 ----------
console.log('\n1. JSON → SQLite 迁移');
process.env.STORE = 'json';
const store = require(join(work, 'lib', 'store.js'));
const report = store.migrateFromJson({ verify: true });
ok('迁移报告账号数 = users.json', report.users === users.length, `${report.users}/${users.length}`);
ok('迁移校验全部一致', Boolean(report.verify && report.verify.ok), report.verify && report.verify.ok ? '' : JSON.stringify(report.verify && report.verify.problems));
ok('生成了 gp.sqlite', existsSync(join(DATA, 'gp.sqlite')));
store.close();

// ---------- 2. STORE=sqlite 运行 ----------
console.log('\n2. STORE=sqlite 运行检查');
const token = `selfcheck-${Math.random().toString(16).slice(2)}`;
const tokenHash = createHash('sha256').update(token).digest('hex');
{
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(DATA, 'gp.sqlite'));
  db.prepare('INSERT OR REPLACE INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .run(tokenHash, String(primary.id), Date.now(), Date.now() + 3600 * 1000);
  db.close();
}
const s1 = startServer(PORT_SQLITE, { STORE: 'sqlite' });
await waitReady(PORT_SQLITE, s1.logs);
const api = client(PORT_SQLITE, `gp_sid=${token}`);
const me = await api('/api/auth/me');
ok('会话可用（/api/auth/me）', me.status === 200 && me.json?.user?.id === primary.id, String(me.status));
const pf = await api('/api/portfolio');
ok('自选基金数量与 JSON 一致', Array.isArray(pf.json?.funds) && pf.json.funds.length === jsonPortfolio.funds.length,
  `db=${pf.json?.funds?.length} json=${jsonPortfolio.funds.length}`);
ok('对外持仓的份额和成本与 JSON 一致', isDeepStrictEqual(pf.json?.holdings || {}, store.publicHoldings(jsonPortfolio.holdings)));
const expectedMain = store.publicPortfolioHoldings(store.loadPortfolio(primary).holdings);
const actualMain = pf.json?.portfolios?.find((group) => group.isDefault)?.holdings;
ok('主持仓的建仓日、加减仓流水与 JSON 一致', isDeepStrictEqual(actualMain, expectedMain));
ok('自选股数量与 JSON 一致', (pf.json?.watchlist || []).length === jsonPortfolio.watchlist.length);

const before = (pf.json?.funds || []).map((f) => f.code);
const writeBack = await api('/api/portfolio', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    funds: [...(pf.json?.funds || []), { code: '110022', name: '自测基金', type: 'open' }].slice(0, 30),
    holdings: pf.json?.holdings || {},
    watchlist: pf.json?.watchlist || [],
  }),
});
ok('写入自选（POST /api/portfolio）', writeBack.status === 200, String(writeBack.status));
const after = await api('/api/portfolio');
ok('写入后立即可读（110022）', (after.json?.funds || []).some((f) => f.code === '110022'));

const admin = await api('/api/admin/stats');
ok('统计接口可用（读库内统计）', admin.status === 200, String(admin.status));
const pushCfg = await api('/api/push/config');
const masked = pushCfg.json?.config?.token;
const expectedMask = push.token ? String(push.token).slice(0, 4) + '****' + String(push.token).slice(-4) : '';
ok('推送配置可读，已设置的 token 必须脱敏，未配置时保持为空',
  pushCfg.status === 200 && masked === expectedMask, String(pushCfg.status));

const db2 = new (require('node:sqlite').DatabaseSync)(join(DATA, 'gp.sqlite'), { readOnly: true });
const pushRow = db2.prepare('SELECT * FROM push_config WHERE id = 1').get();
const columns = db2.prepare('PRAGMA table_info(push_config)').all().map((c) => c.name);
ok('push_config 不再保存 funds/holdings', !columns.includes('funds') && !columns.includes('holdings'), columns.join(','));
ok('渠道设置与源文件一致，只有持仓时不创建推送配置',
  hasChannelConfig ? pushRow?.channel === (push.channel || 'serverchan') : !pushRow);
const fundRows = db2.prepare('SELECT COUNT(*) AS n FROM portfolio_funds WHERE user_id = ?').get(String(primary.id));
ok('自选已落到 portfolio_funds', Number(fundRows.n) === before.length + 1, `n=${fundRows.n}`);
db2.close();

s1.child.kill();
await new Promise((r) => setTimeout(r, 400));

// ---------- 4. 并发登录（改造前 JSON 会丢会话） ----------
console.log('\n4. 并发登录 / 统计持久化');
{
  const { scryptSync, randomBytes } = require('node:crypto');
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync('storecheck-pass', salt, 64).toString('hex');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(DATA, 'gp.sqlite'));
  db.prepare(`INSERT OR REPLACE INTO users
    (id, username, username_lc, salt, hash, is_primary, role, created_at, login_count)
    VALUES ('ustorecheck','storecheck','storecheck',?,?,0,'user',?,0)`).run(salt, hash, new Date().toISOString());
  db.close();
}
const s3 = startServer(PORT_SQLITE, { STORE: 'sqlite' });
await waitReady(PORT_SQLITE, s3.logs);
const loginResults = await Promise.all(Array.from({ length: 20 }, () => fetch(`http://127.0.0.1:${PORT_SQLITE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'storecheck', password: 'storecheck-pass' }),
})));
const cookies = (await Promise.all(loginResults.map(async (r) => {
  const body = await r.text();
  void body;
  return (r.headers.get('set-cookie') || '').split(';')[0];
}))).filter(Boolean);
ok('20 次并发登录全部成功', loginResults.every((r) => r.status === 200) && cookies.length === 20, `cookies=${cookies.length}`);
const meAll = await Promise.all(cookies.map((c) => fetch(`http://127.0.0.1:${PORT_SQLITE}/api/auth/me`, { headers: { Cookie: c } })));
const meOk = await Promise.all(meAll.map(async (r) => (r.status === 200 ? (await r.json()).user?.username === 'storecheck' : false)));
ok('20 个会话全部可用（没有互相覆盖）', meOk.every(Boolean), `ok=${meOk.filter(Boolean).length}/20`);

// 触发统计写入（3 秒防抖）后重启，确认统计是从库里恢复的
await fetch(`http://127.0.0.1:${PORT_SQLITE}/api/health`);
const adminCookie = `gp_sid=${token}`;
const statsBefore = await (await fetch(`http://127.0.0.1:${PORT_SQLITE}/api/admin/stats`, { headers: { Cookie: adminCookie } })).json();
await new Promise((r) => setTimeout(r, 3500));
s3.child.kill();
await new Promise((r) => setTimeout(r, 500));
{
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(join(DATA, 'gp.sqlite'), { readOnly: true });
  const row = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(requests),0) AS req FROM stats_daily").get();
  ok('统计已写入 stats_daily', Number(row.n) > 0, `rows=${row.n} requests=${row.req}`);
  db.close();
}

// ---------- 5. 重启后数据仍在 ----------
console.log('\n5. 重启后数据仍在');
const s4 = startServer(PORT_SQLITE, { STORE: 'sqlite' });
await waitReady(PORT_SQLITE, s4.logs);
const apiReload = client(PORT_SQLITE, adminCookie);
const meReload = await apiReload('/api/auth/me');
ok('会话重启后仍有效', meReload.status === 200, String(meReload.status));
const pfReload = await apiReload('/api/portfolio');
ok('自选重启后仍在（含自测基金）', (pfReload.json?.funds || []).some((f) => f.code === '110022'));
const statsReload = await apiReload('/api/admin/stats');
ok('统计重启后仍有数据', statsReload.status === 200 && (statsReload.json?.series || []).some((d) => Number(d.requests) > 0),
  `series=${(statsReload.json?.series || []).length}`);
void statsBefore;
s4.child.kill();
await new Promise((r) => setTimeout(r, 400));

// ---------- 6. 回退到 STORE=json ----------
console.log('\n6. 回退 STORE=json');
const s2 = startServer(PORT_JSON, { STORE: 'json' });
await waitReady(PORT_JSON, s2.logs);
ok('json 模式启动正常', s2.logs().includes('JSON 文件'));
s2.child.kill();
await new Promise((r) => setTimeout(r, 300));

// ---------- 7. 备份 ----------
console.log('\n7. VACUUM INTO 快照');
process.env.STORE = 'sqlite';
const store2 = require(join(work, 'lib', 'store.js'));
const snap = join(work, 'snap.sqlite');
store2.backupTo(snap);
ok('快照文件已生成', existsSync(snap));
if (existsSync(snap)) {
  const { DatabaseSync } = require('node:sqlite');
  const liveDb = new DatabaseSync(join(DATA, 'gp.sqlite'), { readOnly: true });
  const liveUsers = Number(liveDb.prepare('SELECT COUNT(*) AS n FROM users').get().n);
  liveDb.close();
  const snapDb = new DatabaseSync(snap, { readOnly: true });
  const n = snapDb.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  ok('快照里账号数与主库一致', Number(n) === liveUsers, `snap=${n} live=${liveUsers}`);
  snapDb.close();
}
store2.close();

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
try { rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
process.exit(fail ? 1 : 0);
