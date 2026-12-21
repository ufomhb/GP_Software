/**
 * 「线上切换 / 容错接管」功能回归测试（v2.20.0）
 *
 * 与 deploy.test.mjs / imac-deploy.test.mjs 同样的口径：只测不依赖网络的部分。
 * 真实的切换（停隧道、换库、切隧道）需要两侧在线，交给手工演练，不进自动测试。
 *
 * 覆盖：
 *  - 双向 10 步步骤表与顺序不变量（权重合计 100）；
 *  - 纯决策核心：角色/配置规范化、优先级、隧道守卫、看护守卫、容错状态机；
 *  - 快照挑选与冲突检测；
 *  - 引擎快照结构（不发 SSH）；
 *  - 接口鉴权与确认位闸门（401 / 403 / 400 / 503）；
 *  - /api/health 的 instance/role 字段；
 *  - 两侧守卫 CLI（role-agent.mjs）的 --decide 行为（脚本存在才跑）。
 *
 * 全部用例都用 GP_SWITCH_DISABLE=1 起实例：任何一条路径都不许真的连线上机器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startApp, makeUser, bootstrapAdmin } from './helpers/app.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dec = require('../src/lib/switch-decision.js');
const switchover = require('../src/lib/switchover.js');

const OFFLINE = { GP_SWITCH_DISABLE: '1' };

/** 造一个已知密码的超级管理员，并登录成客户端 */
async function loginSuper(username, password) {
  const salt = 'c0ffee1234567890';
  const users = [makeUser({
    id: `usw${username}`.slice(0, 20),
    username,
    salt,
    hash: scryptSync(password, salt, 64).toString('hex'),
    primary: true,
    role: 'super',
  })];
  const seeded = await startApp({ seed: { users }, env: OFFLINE });
  const client = seeded.client();
  const res = await client.post('/api/auth/login', { username, password });
  assert.equal(res.status, 200, `super 登录失败：${res.status} ${res.text}`);
  return { app: seeded, client };
}

/* ---------------- 步骤表 ---------------- */

test('iMac 空闲守卫不占用隧道，未能排除活动进程时不能按停机处理', () => {
  const classify = switchover.classifyMacTunnel;
  for (const state of ['not running', 'waiting', 'unloaded']) {
    assert.equal(classify(state, '1'), 'stopped');
    assert.equal(classify(state, '0'), 'running');
    assert.equal(classify(state, '2'), 'unknown');
    assert.equal(classify(state, undefined), 'unknown');
  }
  assert.equal(classify('running', '1'), 'running');
  assert.equal(classify('unknown', '1'), 'unknown');
  assert.equal(classify('spawn scheduled', '1'), 'unknown');
  assert.equal(classify(undefined, '1'), 'unknown');
});

test('切换步骤表：双向各 10 步、权重合计 100、顺序不变量成立', () => {
  for (const target of ['nas', 'imac']) {
    const steps = switchover.STEPS_BY_TARGET[target];
    assert.equal(steps.length, 10, `${target} 应该是 10 步`);
    assert.deepEqual(steps.map((s) => s.id), [
      'preflight', 'code', 'snapshot', 'stop-active', 'install-db',
      'verify-db', 'promote', 'public', 'guards', 'finish',
    ]);
    assert.ok(steps.every((s) => typeof s.weight === 'number' && s.weight > 0));
    assert.equal(steps.reduce((sum, s) => sum + s.weight, 0), 100, `${target} 权重应合计 100%`);
    const ids = steps.map((s) => s.id);
    assert.ok(ids.indexOf('snapshot') < ids.indexOf('stop-active'), '先在运行中做完整性预检快照');
    assert.ok(ids.indexOf('stop-active') < ids.indexOf('install-db'), '源侧冻结后才装库');
    assert.ok(ids.indexOf('install-db') < ids.indexOf('verify-db'), '装库后立刻核对');
    assert.ok(ids.indexOf('verify-db') < ids.indexOf('promote'), '结构核对通过才切角色/隧道');
    assert.ok(ids.indexOf('promote') < ids.indexOf('public'), '写角色并起隧道后才做公网核对');
    assert.ok(ids.indexOf('public') < ids.indexOf('guards'), '公网确认后才装守卫');
  }
  assert.equal(switchover.STEPS_INSTALL.reduce((sum, s) => sum + s.weight, 0), 100);
});

test('切换引擎：快照结构（不发 SSH、不产生任务）', (t) => {
  // 用临时 rootDir：本机 data/switch-config.json 里可能已经有真实容错配置，
  // 断言「默认关闭」必须跑在空目录上，否则会随本机状态飘。
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gp-switch-root-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const engine = switchover.createSwitchover({ rootDir: tmpRoot, version: 'test-version', env: OFFLINE });
  const snap = engine.snapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.localVersion, 'test-version');
  assert.equal(snap.supported, process.platform === 'win32');
  assert.equal(snap.job, null, '未切换时不应有任务');
  assert.equal(snap.config.failover.mode, 'advise');
  assert.equal(snap.config.failover.enabled, false, '容错默认关闭');
  assert.equal(snap.targets.nas.host, '192.168.31.175');
  assert.equal(snap.targets.imac.host, '192.168.31.59');
});

test('快照校验：stdout 与 stderr 混在一起（含 node:sqlite 的 ExperimentalWarning）也能解析', async (t) => {
  // 回归 2026-12-05 线上问题：切换流水线第 3 步报「本机校验快照失败：输出不是 JSON」。
  // 根因是 run() 把子进程 stdout/stderr 写进同一个捕获文件，Node 24 的
  // `ExperimentalWarning: SQLite is an experimental feature…` 与 JSON 粘在一起，
  // 整段 JSON.parse 必然失败。现在改成「结果写文件 + 括号配平兜底」。
  const dir = mkdtempSync(join(tmpdir(), 'gp-verify-'));
  const dbFile = join(dir, 'snapshot.sqlite');
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(dbFile);
  d.exec('CREATE TABLE users(a INTEGER); INSERT INTO users VALUES(1),(2); CREATE TABLE push_config(k TEXT);');
  d.close();

  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const engine = switchover.createSwitchover({ rootDir: ROOT, version: 'test-version', env: OFFLINE });
  const info = await engine._internals.verifyLocalDb(dbFile);
  assert.equal(info.integrity, 'ok');
  assert.equal(info.stable.users, 2, '应能读出 users 行数');
  assert.equal(info.stable.push_config, 0);
});

/* ---------------- 纯决策核心 ---------------- */

test('角色规范化：缺失 / 坏 JSON / 字符串 / 合法对象', () => {
  const empty = dec.normalizeRole(null);
  assert.equal(empty.role, 'unknown');
  assert.equal(empty.instance, '');
  assert.equal(empty.valid, false);

  const bad = dec.readRoleText('{ 这不是 JSON');
  assert.equal(bad.role, 'unknown');
  assert.deepEqual(bad.problems, ['bad-json']);

  const str = dec.normalizeRole('active');
  assert.equal(str.role, 'active');
  assert.equal(str.instance, '');
  assert.equal(str.priority, 100, '没有 instance 时优先级给保底值');

  const full = dec.normalizeRole({
    instance: 'nas', role: 'active', priority: 20,
    switchAt: 1733400000000, roleChangedAt: 1733400000000, by: 'manual', reason: 'x',
  });
  assert.equal(full.valid, true);
  assert.equal(full.instance, 'nas');
  assert.equal(full.priority, 20);
  assert.equal(full.switchAt, 1733400000000);
});

test('配置规范化：夹取区间、只认三个模式、公网地址兜底', () => {
  const cfg = dec.normalizeConfig({
    failover: { enabled: 'true', mode: '乱写', failureThreshold: 99, intervalSec: 1, publicUrl: 'ftp://x' },
    sync: { keep: 999 },
  });
  assert.equal(cfg.failover.enabled, true);
  assert.equal(cfg.failover.mode, 'advise');
  assert.equal(cfg.failover.failureThreshold, 10);
  assert.equal(cfg.failover.intervalSec, 30);
  assert.equal(cfg.failover.publicUrl, dec.DEFAULT_PUBLIC_URL);
  assert.equal(cfg.sync.keep, 96);
});

test('优先级：数值小优先，同级用 instance 名字兜底（iMac 赢）', () => {
  assert.ok(dec.comparePriority({ instance: 'imac', priority: 10 }, { instance: 'nas', priority: 20 }) < 0);
  assert.ok(dec.comparePriority({ instance: 'nas', priority: 20 }, { instance: 'imac', priority: 10 }) > 0);
  assert.ok(dec.comparePriority({ instance: 'imac', priority: 10 }, { instance: 'nas', priority: 10 }) < 0, '同级 iMac 赢');
  assert.equal(dec.comparePriority({ instance: 'nas', priority: 10 }, { instance: 'nas', priority: 10 }), 0);
});

test('隧道守卫：只有 active 且公网不是别人在服务时才允许连', () => {
  const active = { instance: 'nas', role: 'active', priority: 20 };
  assert.equal(dec.decideTunnel({ role: { instance: 'nas', role: 'standby' } }).allow, false);
  assert.equal(dec.decideTunnel({ role: { instance: 'nas', role: 'unknown' } }).allow, false);

  const peerServing = dec.decideTunnel({
    role: active,
    publicHealth: { ok: true, instance: 'imac', version: '2.20.0' },
  });
  assert.equal(peerServing.allow, false);
  assert.equal(peerServing.reason, 'peer-serving');

  assert.equal(dec.decideTunnel({ role: active, publicHealth: { ok: true, instance: 'nas' } }).allow, true);
  assert.equal(dec.decideTunnel({ role: active, publicHealth: { ok: false } }).allow, true);
  // 老版本没有 instance 字段：不能一直挡着，按公网可用处理
  assert.equal(dec.decideTunnel({ role: active, publicHealth: { ok: true, version: '2.19.0' } }).allow, true);
});

test('看护守卫：备机不拉起应用（避免双写分叉）', () => {
  assert.equal(dec.decideWatchdog({ role: { instance: 'imac', role: 'active' } }).allow, true);
  assert.equal(dec.decideWatchdog({ role: { instance: 'imac', role: 'standby' } }).allow, false);
  assert.equal(dec.decideWatchdog({ role: null }).allow, false);
});

test('容错状态机：开关 / 探测窗口 / 冷却 / 数据新鲜度 / 双活兜底', () => {
  const cfg = dec.normalizeConfig({ failover: { enabled: true, mode: 'auto', failureThreshold: 3, cooldownSec: 900 } });
  const standbyNas = { instance: 'nas', role: 'standby', priority: 20 };
  const activeImac = { instance: 'imac', role: 'active', priority: 10, switchAt: 1000 };
  const snap = { name: 'gp-1.sqlite', ageSec: 120, bytes: 1024 };

  // 关着就不动
  assert.equal(dec.decideFailover({ role: standbyNas, publicHealth: { ok: false }, failures: 9, config: dec.normalizeConfig({}) }).action, 'idle');

  // 观察模式：本该接管，但只记录
  const advise = dec.decideFailover({
    role: standbyNas, publicHealth: { ok: false }, failures: 3,
    config: dec.normalizeConfig({ failover: { enabled: true, mode: 'advise' } }), snapshot: snap,
  });
  assert.equal(advise.action, 'observe');
  assert.equal(advise.wouldBe, 'promote');

  // 探测次数不够
  assert.equal(dec.decideFailover({ role: standbyNas, publicHealth: { ok: false }, failures: 2, config: cfg, snapshot: snap }).action, 'idle');

  // 正常接管
  const promote = dec.decideFailover({ role: standbyNas, publicHealth: { ok: false }, failures: 3, config: cfg, snapshot: snap });
  assert.equal(promote.action, 'promote');
  assert.equal(promote.detail.snapshot, 'gp-1.sqlite');

  // 冷却期内不接管
  assert.equal(dec.decideFailover({
    role: standbyNas, publicHealth: { ok: false }, failures: 5, config: cfg, snapshot: snap,
    now: 10_000_000, lastActionAt: 10_000_000 - 60 * 1000,
  }).action, 'idle');

  // 没有快照
  assert.equal(dec.decideFailover({ role: standbyNas, publicHealth: { ok: false }, failures: 3, config: cfg, snapshot: null }).action, 'alert');

  // 要求数据新鲜：过期话不接管
  const strict = dec.normalizeConfig({ failover: { enabled: true, mode: 'auto', requireFreshData: true, maxDataAgeSec: 600 } });
  const stale = dec.decideFailover({ role: standbyNas, publicHealth: { ok: false }, failures: 3, config: strict, snapshot: { name: 'x', ageSec: 7200 } });
  assert.equal(stale.action, 'alert');
  assert.equal(stale.reason, 'stale-data-refused');

  // 角色未知：永远不自动接管
  assert.equal(dec.decideFailover({ role: { instance: 'nas', role: 'unknown' }, publicHealth: { ok: false }, failures: 3, config: cfg, snapshot: snap }).reason, 'role-unknown');

  // v2.33.0：对端在局域网里还活着 → 是本侧链路问题，不接管（否则旧快照会覆盖线上库）
  const peerAlive = dec.decideFailover({
    role: standbyNas, publicHealth: { ok: false }, failures: 5, config: cfg, snapshot: snap, peerLocalHealthy: true,
  });
  assert.equal(peerAlive.action, 'alert');
  assert.equal(peerAlive.reason, 'peer-alive-lan');

  // 对端确实不可达（null / false）时仍按原逻辑接管
  assert.equal(dec.decideFailover({
    role: standbyNas, publicHealth: { ok: false }, failures: 3, config: cfg, snapshot: snap, peerLocalHealthy: false,
  }).action, 'promote');
  assert.equal(dec.decideFailover({
    role: standbyNas, publicHealth: { ok: false }, failures: 3, config: cfg, snapshot: snap, peerLocalHealthy: null,
  }).action, 'promote');

  // v2.33.0：默认「宁可不接管」——不配 requireFreshData 时也要求数据新鲜
  assert.equal(dec.normalizeConfig({}).failover.requireFreshData, true);
  assert.equal(dec.normalizeConfig({}).failover.maxDataAgeSec, 1800);

  // 公网报的就是自己：修正角色
  assert.equal(dec.decideFailover({ role: standbyNas, publicHealth: { ok: true, instance: 'nas' }, failures: 0, config: cfg, snapshot: snap }).action, 'sync-role');

  // active 侧本地挂了 → 自愈
  assert.equal(dec.decideFailover({ role: activeImac, publicHealth: { ok: false }, localHealthy: false, failures: 1, config: cfg }).action, 'heal');

  // active 侧公网报对方且对方 switchAt 更晚 → 退让
  assert.equal(dec.decideFailover({
    role: activeImac, publicHealth: { ok: true, instance: 'nas', switchAt: 1000 + 5 * 60000 }, failures: 0, config: cfg,
  }).reason, 'peer-took-over');

  // 双活僵局：我的优先级更好 → 我不退让，等对方退
  assert.equal(dec.decideFailover({
    role: activeImac, publicHealth: { ok: true, instance: 'nas', switchAt: 1000 + 1000 }, failures: 0, config: cfg,
  }).action, 'idle');

  // 双活僵局：我的优先级更差 → 我退让
  assert.equal(dec.decideFailover({
    role: { instance: 'nas', role: 'active', priority: 20, switchAt: 1000 },
    publicHealth: { ok: true, instance: 'imac', priority: 10, switchAt: 1000 + 1000 },
    failures: 0, config: cfg,
  }).reason, 'priority-tiebreak');

  // 正常服务中
  assert.equal(dec.decideFailover({
    role: activeImac, publicHealth: { ok: true, instance: 'imac', switchAt: 1000 }, localHealthy: true, failures: 0, config: cfg,
  }).action, 'idle');
});

test('快照挑选：跳过 0 字节，取最新，算出滞后秒数', () => {
  const now = 10_000_000;
  const { best, list } = dec.pickSnapshot({
    now,
    candidates: [
      { name: 'gp-b.sqlite', mtime: now - 60_000, size: 2048 },
      { name: 'gp-a.sqlite', mtime: now - 10_000, size: 4096 },
      { name: 'gp-zero.sqlite', mtime: now, size: 0 },
    ],
  });
  assert.equal(best.name, 'gp-a.sqlite');
  assert.equal(best.ageSec, 10);
  assert.equal(list.length, 2, '0 字节快照视为无效');
});

test('冲突检测：双隧道 / 无隧道 / 版本不一致 / 守卫缺失 / 备份定时器', () => {
  const side = (over) => ({
    instance: 'imac', reachable: true, role: 'active', version: '2.20.0',
    app: { state: 'up' }, tunnel: { state: 'running' }, db: { at: 1000 },
    guards: { tunnel: true, watchdog: true, agent: true }, backupTimer: { state: 'active' }, ...over,
  });
  const both = dec.detectConflicts({
    sides: { imac: side(), nas: side({ instance: 'nas', role: 'standby' }) },
    publicHealth: { ok: true, instance: 'imac' },
    localVersion: '2.20.0',
    config: dec.normalizeConfig({}),
    now: 2000,
  });
  const codes = both.map((c) => c.code);
  assert.ok(codes.includes('BOTH_TUNNELS'), '两侧都在连隧道必须报出来');
  assert.ok(codes.includes('ROLE_CONFLICT') === false, '两侧不是都 active 时不报角色冲突');

  const none = dec.detectConflicts({
    sides: {
      imac: side({ tunnel: { state: 'stopped' }, guards: { tunnel: false } }),
      nas: side({ instance: 'nas', role: 'unknown', tunnel: { state: 'stopped' }, version: '2.19.0', backupTimer: { state: 'inactive' } }),
    },
    publicHealth: { ok: false },
    localVersion: '2.20.0',
    config: dec.normalizeConfig({}),
    now: 2000,
  }).map((c) => c.code);
  assert.ok(none.includes('NO_TUNNEL'));
  assert.ok(none.includes('GUARDS_MISSING'));
  assert.ok(none.includes('VERSION_MISMATCH'));
  assert.ok(none.includes('BACKUP_TIMER_DOWN'));
  assert.ok(none.includes('NO_ROLE'));
});

test('远端写 JSON 命令：参数顺序正确（回归「保存容错配置」崩在 Buffer.from(undefined)）', (t) => {
  // 2026-12-05 线上现象：后台把容错切到 auto 保存后提示
  // 「配置已保存，但 iMac：} / Node.js v24.23.0；NAS：} / Node.js v24.22.3」。
  // 根因是内联 node 脚本把 base64 当成目标文件名、argv[3] 是 undefined 直接抛错，
  // 于是配置只写在本机、从来没推到两侧（自动容错实际没生效）。
  const dir = mkdtempSync(join(tmpdir(), 'gp-wjson-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'switch', 'config.json');
  const payload = { schema: 1, failover: { enabled: true, mode: 'auto', failureThreshold: 3 }, sync: { keep: 24 } };
  const { js, b64 } = switchover.buildWriteJsonCommand('node', target, payload);
  const res = spawnSync(process.execPath, ['-e', js, `${target}.tmp`, b64], { encoding: 'utf8' });
  assert.equal(res.status, 0, `node -e 应正常退出：${res.stderr}`);
  const wrote = JSON.parse(readFileSync(`${target}.tmp`, 'utf8'));
  assert.deepEqual(wrote, payload, '写出来的内容必须和传入对象一致');
  assert.ok(b64.length > 0);
});

/* ---------------- 应用状态判定（备机容器停着不能算「探测失败」） ---------------- */

test('应用状态判定：备机容器停着显示 stopped，不是 unknown', () => {
  // 线上活跃侧
  assert.equal(switchover.classifyAppState('true', ''), 'up');
  assert.equal(switchover.classifyAppState('active', 'running'), 'up');
  assert.equal(switchover.classifyAppState('', 'Up 3 hours'), 'up');
  // 备机（standby）正常的停着状态：docker exited / systemd dead
  assert.equal(switchover.classifyAppState('false', 'Exited (137) 19 minutes ago'), 'stopped');
  assert.equal(switchover.classifyAppState('false', ''), 'stopped');
  assert.equal(switchover.classifyAppState('inactive', 'dead'), 'stopped');
  assert.equal(switchover.classifyAppState('exited', ''), 'stopped');
  assert.equal(switchover.classifyAppState('failed', ''), 'stopped');
  // 真读不到才 unknown
  assert.equal(switchover.classifyAppState('', ''), 'unknown');
  assert.equal(switchover.classifyAppState(undefined, undefined), 'unknown');
});

/* ---------------- 接口闸门 ---------------- */

test('切换接口：未登录被拒绝', async (t) => {
  const app = await startApp({ env: OFFLINE });
  t.after(() => app.stop());
  await bootstrapAdmin(app, 'swowner', 'swownerpass1');
  const anon = app.client();
  const res = await anon.req('/api/admin/switch/start', { method: 'POST', json: { target: 'nas', confirm: true } });
  assert.equal(res.status, 401);
});

test('切换接口：普通管理员被拒绝', async (t) => {
  const app = await startApp({ env: OFFLINE });
  t.after(() => app.stop());
  const admin = await bootstrapAdmin(app, 'swadmin', 'swadminpass1');
  const res = await admin.req('/api/admin/switch/start', { method: 'POST', json: { target: 'nas', confirm: true } });
  assert.equal(res.status, 403);
});

test('切换接口：super 但缺少 confirm 不触发', async (t) => {
  const { app, client } = await loginSuper('swsup1', 'swsuppass1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/switch/start', { method: 'POST', json: { target: 'nas' } });
  assert.equal(res.status, 400);
  assert.match(String((res.body || {}).error || ''), /confirm/i);
});

test('切换接口：target 非法被拒绝', async (t) => {
  const { app, client } = await loginSuper('swsup2', 'swsuppass2');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/switch/start', { method: 'POST', json: { target: 'nas2', confirm: true } });
  assert.equal(res.status, 400);
});

test('切换接口：关闭远端时 start / install / repair 一律拒绝（不会真去连线上）', async (t) => {
  const { app, client } = await loginSuper('swsup3', 'swsuppass3');
  t.after(() => app.stop());
  // 拒绝的口径按平台分两种，但同样保证不碰远端：
  //   win32 开发机（有源文件）→ GP_SWITCH_DISABLE=1 生效 → 503「切换引擎已禁用」
  //   非 win32（CI 的 Ubuntu）→ 引擎 !supported → 400「本机才有源文件」
  const denied = process.platform === 'win32' ? 503 : 400;
  const started = await client.req('/api/admin/switch/start', { method: 'POST', json: { target: 'nas', confirm: true } });
  assert.equal(started.status, denied);
  const installed = await client.req('/api/admin/switch/install', { method: 'POST', json: { confirm: true } });
  assert.equal(installed.status, denied);
  const repaired = await client.req('/api/admin/switch/repair', { method: 'POST', json: { action: 'nas-backup', confirm: true } });
  assert.equal(repaired.status, denied);
});

test('切换状态接口：只读、probe=0 不发 SSH、不产生任务', async (t) => {
  const { app, client } = await loginSuper('swview', 'swviewpass1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/switch/status?probe=0');
  assert.equal(res.status, 200);
  const data = res.body || {};
  assert.equal(data.ok, true);
  assert.equal(data.job, null);
  assert.equal(typeof data.supported, 'boolean');
  assert.ok(data.config && data.config.failover, '应回容错配置');
  assert.ok(Array.isArray(data.conflicts), '应回冲突清单');
});

test('容错配置接口：super 可保存（关闭远端下发时 applied 为失败）', async (t) => {
  const { app, client } = await loginSuper('swsup4', 'swsuppass4');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/switch/config', {
    method: 'POST',
    json: { failover: { enabled: true, mode: 'auto', failureThreshold: 4 } },
  });
  assert.equal(res.status, 200);
  const cfg = (res.body || {}).config || {};
  assert.equal(cfg.failover.enabled, true);
  assert.equal(cfg.failover.mode, 'auto');
  assert.equal(cfg.failover.failureThreshold, 4);
  assert.equal((res.body || {}).applied.nas.ok, false, '关闭远端下发时不应写线上');
});

test('/api/health 带 instance / role 字段（没有 role.json 时为 unknown）', async (t) => {
  const app = await startApp({ env: OFFLINE });
  t.after(() => app.stop());
  const res = await app.client().get('/api/health');
  assert.equal(res.status, 200);
  const body = res.body || {};
  assert.equal(body.ok, true);
  assert.ok('instance' in body);
  assert.ok('role' in body);
  assert.ok('switchAt' in body);
  assert.ok(['active', 'standby', 'unknown'].includes(body.role));
});

/* ---------------- 两侧守卫 CLI（脚本存在才跑） ---------------- */

const AGENT = join(ROOT, 'scripts', 'role-agent.mjs');

/**
 * 异步跑守卫 CLI。
 * 必须用异步 spawn：有的用例要在父进程里起一个 HTTP 桩服务，
 * spawnSync 会把父进程事件循环卡住，子进程的 fetch 等不到响应只能超时，
 * 会误判成「公网不可用」。
 */
function runAgentAsync(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [AGENT, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => resolve({ status: -1, stdout, stderr: `${stderr}${err && err.message}` }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('守卫 CLI：备机拒绝连隧道、active + 公网不可用时放行', { skip: !existsSync(AGENT) }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-role-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roleFile = join(dir, 'role.json');
  writeFileSync(roleFile, JSON.stringify({ schema: 1, instance: 'nas', role: 'standby', priority: 20 }));
  const denied = await runAgentAsync(['--decide', 'tunnel', '--role-file', roleFile, '--data-dir', dir]);
  assert.equal(denied.status, 1, `备机应被拒绝：${denied.stdout} ${denied.stderr}`);
  assert.match(String(denied.stdout), /"allow":false/);

  writeFileSync(roleFile, JSON.stringify({ schema: 1, instance: 'nas', role: 'active', priority: 20 }));
  const allowed = await runAgentAsync(['--decide', 'tunnel', '--role-file', roleFile, '--data-dir', dir, '--public-url', 'http://127.0.0.1:9/api/health']);
  assert.equal(allowed.status, 0, `公网不可用时 active 应放行：${allowed.stdout} ${allowed.stderr}`);
  assert.match(String(allowed.stdout), /"allow":true/);
});

test('守卫 CLI：公网报的是对方时拒绝连隧道', { skip: !existsSync(AGENT) }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-role-'));
  const roleFile = join(dir, 'role.json');
  writeFileSync(roleFile, JSON.stringify({ schema: 1, instance: 'nas', role: 'active', priority: 20 }));
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: '2.20.0', instance: 'imac', role: 'active', switchAt: 1 }));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const res = await runAgentAsync(['--decide', 'tunnel', '--role-file', roleFile, '--data-dir', dir, '--public-url', `http://127.0.0.1:${port}/api/health`]);
  assert.equal(res.status, 1, `公网是 iMac 在服务时 NAS 不应连隧道：${res.stdout} ${res.stderr}`);
  assert.match(String(res.stdout), /peer-serving/);
});

test('备机只用来自对端的有效快照，时间未知或过期时发出告警',()=>{
  const now=Date.now();
  const fresh={name:'gp-valid.sqlite',size:65536,mtime:now-9000,kind:'from-nas'};
  const {best,list}=dec.pickSnapshot({now,incoming:'from-nas',candidates:[
    {...fresh,name:'gp-self.sqlite',kind:'switch',mtime:now},
    {...fresh,name:'gp-unknown.sqlite',mtime:0},
    {...fresh,name:'gp-future.sqlite',mtime:now+7200000},fresh,
  ]});
  assert.equal(best.name,fresh.name);
  assert.equal(list.length,1);
  const config=dec.normalizeConfig({failover:{enabled:true,mode:'auto',maxDataAgeSec:1800}});
  const role={instance:'imac',role:'standby'};
  const check=snapshot=>dec.decideFailover({now,config,role,snapshot,publicHealth:{ok:false},failures:5});
  assert.equal(check({...best,ageSec:null}).reason,'snapshot-time-unknown');
  assert.equal(check({...best,ageSec:2400}).reason,'stale-data-refused');
  assert.equal(check(best).action,'promote');
  const issues=dec.detectConflicts({config,sides:{imac:{reachable:true,...role,snapshot:{ageSec:60000}}}});
  assert.equal(issues.find(x=>x.code==='STANDBY_SNAPSHOT_STALE')?.level,'error');
});
