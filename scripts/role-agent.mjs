#!/usr/bin/env node
/**
 * 两端角色代理（v2.20.0：iMac / NAS 双活切换的「本机执行者」）
 * =========================================================================
 * 为什么需要它：
 *   手动切换引擎（src/lib/switchover.js）负责「把代码/数据推过去」，
 *   但真正决定「这一刻谁该连隧道、谁该跑应用、谁该退让」的，
 *   必须是每台机器上的一个常驻/定时进程 —— 因为任何一侧都可能掉线，
 *   不能在掉线的那一侧执行命令。
 *
 * 职责边界（很重要）：
 *   - 只操作**本机**：docker / systemctl / launchctl / 本机文件，绝不 SSH 对方；
 *   - 判定规则全部来自 src/lib/switch-decision.js（纯函数），这里只做 I/O 和执行；
 *   - 所有写文件都是「写 .tmp 再 rename」的原子写，读坏文件当 unknown，不抛异常；
 *   - 每一步外部命令都用 execFileSync（argv 数组、不经 shell），避免引号/注入问题。
 *
 * 角色与隧道的关系：
 *   role=active  → 允许连隧道（tunnel-guard.sh 会问 --decide tunnel）、允许看护应用；
 *   role=standby → 隧道必须关、应用保持冷备（避免双写分叉）；
 *   role=unknown → 一律不动，只告警（防止两侧同时接管）。
 *
 * CLI：
 *   node scripts/role-agent.mjs --tick                 容错主循环（launchd/systemd 每 60s）
 *   node scripts/role-agent.mjs --decide tunnel|watchdog
 *   node scripts/role-agent.mjs --role --instance=imac|nas --role=active|standby
 *                              [--by=manual|failover|bootstrap] [--reason=...] [--priority=N]
 *   node scripts/role-agent.mjs --snapshot [--keep=N] [--if-active]
 *                                    VACUUM INTO 快照；--if-active = 只有 role=active 才拍
 *                                    （备机的库是旧数据，拍出来会污染「最新快照」选择）
 *   node scripts/role-agent.mjs --status [--json]
 *   node scripts/role-agent.mjs --self-check
 *   node scripts/role-agent.mjs --set-config [--config-json=<json>] [--enable-failover=0|1]
 *                               [--public-url=...]    （安装器内部用，规范化后整体写 config.json）
 *
 * 公共参数：--data-dir= --config= --role-file= --public-url= --app-port= --instance= --gp-dir=
 *
 * 退出码约定：
 *   --decide    允许 0 / 不允许 1（guard 脚本只看这个）；
 *   --role      参数非法 2；
 *   其余        0（--tick 永远 0：容错循环不能因为一次异常被 launchd/systemd 判失败重刷）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
/** 部署后 scripts/ 的上一级就是 GP 目录（repo 根 = ~/gp = /data/gp），src/lib 也在这下面 */
const ROOT_DIR = path.dirname(SCRIPT_DIR);
const IS_WIN = process.platform === 'win32';
const IS_DARWIN = process.platform === 'darwin';
const IS_LINUX = process.platform === 'linux';
const PATH_ENV = '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin';
const TICK_INTERVAL_HINT_MS = 60 * 1000;
const HEAL_HOUR_LIMIT = 3;

/* ---------------------------------------------------------
   0) 复用纯决策核心（只读引用，绝不修改它）
   --------------------------------------------------------- */
let decision = null;
let decisionError = '';
try {
  // switch-decision.js 是 CommonJS；.mjs 里用 createRequire 引入
  decision = require(path.join(ROOT_DIR, 'src', 'lib', 'switch-decision.js'));
} catch (err) {
  decisionError = String((err && err.message) || err);
}
if (decision && typeof decision.decideFailover !== 'function') {
  decisionError = 'src/lib/switch-decision.js 缺少 decideFailover（接口不符）';
  decision = null;
}

/* ---------------------------------------------------------
   1) 参数解析 / 路径
   --------------------------------------------------------- */
const argv = process.argv.slice(2);

/** 纯开关（后面即使跟一个非 -- 开头的词，也不能把它吃掉） */
const BOOLEAN_FLAGS = new Set(['tick', 'json', 'self-check', 'snapshot', 'status', 'set-config', 'help', 'version', 'if-active']);

/**
 * 解析 --key=value 与 --key value 两种写法（上游 switchover.js 用空格写法调我们：
 * `role-agent.mjs --role --role-file /path`，所以必须两种都支持）。
 * 裸 --role 是「写角色」模式；紧跟 active|standby 时也把后一个词当值（--role active）。
 */
function parseArgs(list) {
  const map = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const tok = String(list[i]);
    if (!tok.startsWith('--') || tok === '--') continue;
    // --decide 是特殊开关：值不带等号（--decide tunnel）
    if (tok === '--decide') {
      const next = list[i + 1];
      if (next !== undefined && !String(next).startsWith('--')) {
        map.set('decide', String(next));
        i += 1;
      } else {
        map.set('decide', true);
      }
      continue;
    }
    const eq = tok.indexOf('=');
    if (eq > 0) {
      map.set(tok.slice(2, eq), tok.slice(eq + 1));
      continue;
    }
    const key = tok.slice(2);
    const next = list[i + 1];
    if (key === 'role') {
      if (next !== undefined && (String(next) === 'active' || String(next) === 'standby')) {
        map.set('role', String(next));
        i += 1;
      } else {
        map.set('role', true);
      }
      continue;
    }
    if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !String(next).startsWith('--')) {
      map.set(key, String(next));
      i += 1;
      continue;
    }
    map.set(key, true);
  }
  return map;
}

const flags = parseArgs(argv);

function flagValue(name) {
  const v = flags.get(name);
  if (v === undefined || v === true) return '';
  return String(v);
}

function hasFlag(name) {
  return flags.has(name);
}

/** 模式识别：裸 --role 是「写角色」模式，--role=active 才是值（两者可同时出现） */
function detectMode(list) {
  for (const tok of list) {
    const t = String(tok);
    if (t === '--tick') return 'tick';
    if (t === '--decide' || t.startsWith('--decide=')) return 'decide';
    if (t === '--role' || t.startsWith('--role=')) return 'role';
    if (t === '--snapshot' || t.startsWith('--snapshot=')) return 'snapshot';
    if (t === '--status') return 'status';
    if (t === '--self-check') return 'self-check';
    if (t === '--set-config') return 'set-config';
  }
  return '';
}

const mode = detectMode(argv);

function resolveAbs(p) {
  return path.isAbsolute(String(p)) ? path.normalize(String(p)) : path.resolve(process.cwd(), String(p));
}

const dataDir = resolveAbs(flagValue('data-dir') || process.env.GP_DATA_DIR || path.join(ROOT_DIR, 'data'));
const switchDir = path.join(dataDir, 'switch');
const snapshotsDir = path.join(switchDir, 'snapshots');
const roleFile = resolveAbs(flagValue('role-file') || path.join(switchDir, 'role.json'));
const configFile = resolveAbs(flagValue('config') || path.join(switchDir, 'config.json'));
const stateFile = path.join(switchDir, 'agent-state.json');
const eventsFile = path.join(switchDir, 'events.jsonl');
const lockFile = path.join(switchDir, 'agent.lock');
const dbFile = path.join(dataDir, 'gp.sqlite');
const authority = require('../src/lib/writer-authority.js');
const witnessHost = require('../src/lib/witness-host.js');
function writerStatus(instance) {
  const mandatory = authority.required(dataDir) || fs.existsSync(path.join(authority.stateDir(),'writer.json'));
  return authority.status(dataDir,instance,authority.stateDir(),mandatory);
}
const appPort = Number(flagValue('app-port')) || 8090;

function gpDir() {
  const env = flagValue('gp-dir') || process.env.GP_DIR;
  if (env) return resolveAbs(env);
  if (IS_DARWIN) return path.join(os.homedir(), 'gp');
  if (IS_LINUX) return '/data/gp';
  return ROOT_DIR;
}

function platformInstance() {
  if (IS_DARWIN) return 'imac';
  if (IS_LINUX) return 'nas';
  return '';
}

/** instance 解析顺序：显式参数 → role.json → 环境变量 GP_INSTANCE → 平台 */
function resolveInstance(role) {
  if (!decision) {
    return platformInstance();
  }
  const fromFlag = decision.normalizeInstance(flagValue('instance'));
  if (fromFlag) return fromFlag;
  const fromRole = role && role.instance ? role.instance : '';
  if (fromRole) return fromRole;
  const fromEnv = decision.normalizeInstance(process.env.GP_INSTANCE);
  if (fromEnv) return fromEnv;
  return platformInstance();
}

/* ---------------------------------------------------------
   2) 基础工具：原子写 / 容错读 / 时间戳 / sleep
   --------------------------------------------------------- */
function mkdirp(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 目录已存在或无权限，后续写会暴露 */ }
}

function readTextSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function readJsonSafe(file, fallback = null) {
  const text = readTextSafe(file);
  if (!text.trim()) return fallback;
  try {
    const parsed = JSON.parse(text);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

/** 原子写：先写同目录 .tmp 再 rename，读方永远不会读到半截文件 */
function atomicWriteText(file, text) {
  mkdirp(path.dirname(file));
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function atomicWriteJson(file, obj) {
  atomicWriteText(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 快照文件名用的 UTC 时间戳：gp-20261205T102750Z.sqlite（字典序 = 时间序） */
function stampUtc(d = new Date()) {
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(value, min, max, fallback) {
  if (decision && typeof decision.clampInt === 'function') return decision.clampInt(value, min, max, fallback);
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function outLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function errLine(text) {
  process.stderr.write(`${text}\n`);
}

/* ---------------------------------------------------------
   3) 外部命令：一律 execFileSync + argv 数组（不经 shell）
   --------------------------------------------------------- */
function run(file, args, opts = {}) {
  const started = Date.now();
  try {
    const stdout = execFileSync(file, args || [], {
      encoding: 'utf8',
      timeout: opts.timeoutMs || 60000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: PATH_ENV, LC_ALL: 'C' },
    });
    return { ok: true, code: 0, stdout: String(stdout || ''), stderr: '', tookMs: Date.now() - started };
  } catch (err) {
    const code = err && typeof err.status === 'number' ? err.status : null;
    return {
      ok: false,
      code,
      stdout: String((err && err.stdout) || ''),
      stderr: String((err && err.stderr) || ''),
      error: String((err && err.message) || err),
      tookMs: Date.now() - started,
    };
  }
}

function hasBin(file) {
  if (!file) return false;
  if (path.isAbsolute(file)) {
    try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
  }
  const r = run('/usr/bin/which', [file], { timeoutMs: 5000 });
  return r.ok && String(r.stdout || '').trim().length > 0;
}

function nodeBin() {
  const candidates = IS_DARWIN ? ['/usr/local/node24/bin/node'] : (IS_LINUX ? ['/data/node24/bin/node'] : []);
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 继续找 */ }
  }
  return process.execPath;
}

function dockerBin() {
  const candidates = ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker'];
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 继续找 */ }
  }
  return 'docker';
}

function cloudflaredBin() {
  const candidates = IS_DARWIN
    ? [path.join(gpDir(), 'bin', 'cloudflared'), '/usr/local/bin/cloudflared', '/opt/homebrew/bin/cloudflared']
    : ['/data/cf/cloudflared', '/usr/local/bin/cloudflared'];
  for (const p of candidates) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 继续找 */ }
  }
  return candidates[0] || '';
}

function systemctlBin() {
  for (const p of ['/usr/bin/systemctl', '/bin/systemctl']) {
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* 继续找 */ }
  }
  return 'systemctl';
}

function uidNum() {
  try {
    const r = run('/usr/bin/id', ['-u'], { timeoutMs: 5000 });
    const n = Number(String(r.stdout || '').trim());
    if (Number.isFinite(n) && n >= 0) return n;
  } catch { /* 忽略 */ }
  try { return os.userInfo().uid; } catch { return 501; }
}

function tailText(text, max = 400) {
  const s = String(text || '').trim();
  return s.length > max ? s.slice(-max) : s;
}

/* ---------------------------------------------------------
   4) 健康探测：公网 / 本机
   --------------------------------------------------------- */
/**
 * fetch JSON。
 * 注意：Node 内置 fetch（undici）默认不读 HTTP(S)_PROXY 环境变量，
 * 所以 iMac 上系统级 127.0.0.1:7890 代理不会把探测带偏（这是实测结论）。
 */
async function probeUrl(url, timeoutMs = 5000) {
  const started = Date.now();
  if (!url) return { ok: false, status: 0, json: null, ms: 0, error: 'no-url' };
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      redirect: 'follow',
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return {
      ok: res.ok && json !== null,
      status: res.status,
      json,
      ms: Date.now() - started,
      error: json === null ? 'bad-json' : '',
    };
  } catch (err) {
    return { ok: false, status: 0, json: null, ms: Date.now() - started, error: String((err && err.message) || err) };
  }
}

function readConfig() {
  if (!decision) {
    return { cfg: null, exists: fs.existsSync(configFile) };
  }
  const raw = readJsonSafe(configFile, null);
  if (!raw || typeof raw !== 'object') {
    // 缺配置 / 坏配置：一律按 DEFAULT_CONFIG（enabled=false）处理，先装守卫再观察，绝不擅自接管
    return { cfg: decision.normalizeConfig(decision.DEFAULT_CONFIG), exists: false };
  }
  return { cfg: decision.normalizeConfig(raw), exists: true };
}

function publicUrlOf(cfg) {
  const fromFlag = flagValue('public-url');
  if (fromFlag && decision) return decision.normalizePublicUrl(fromFlag);
  if (cfg && cfg.failover && cfg.failover.publicUrl) return cfg.failover.publicUrl;
  return decision ? decision.DEFAULT_PUBLIC_URL : '';
}

async function probePublicHealth(cfg) {
  return probeUrl(publicUrlOf(cfg), 5000);
}

async function probeLocalHealth() {
  return probeUrl(`http://127.0.0.1:${appPort}/api/health`, 4000);
}

/** probe 结果 → normalizeHealth 结构；HTTP 非 2xx / JSON 坏都算不健康 */
function healthFromProbe(res) {
  if (!decision) return { ok: false, version: '', instance: '', role: 'unknown', switchAt: 0, priority: 0, store: '', time: '' };
  const h = decision.normalizeHealth(res && res.json ? res.json : {});
  if (!res || !res.ok) h.ok = false;
  return h;
}

function localReady(instance) {
  if (!hasBin(nodeBin())) return false;
  if (instance === 'imac') return hasBin(dockerBin());
  if (instance === 'nas') return hasBin(systemctlBin());
  return false;
}

/* ---------------------------------------------------------
   5) 本机文件：角色 / 配置 / 代理状态 / 事件日志
   --------------------------------------------------------- */
function readRole() {
  if (!decision) {
    return { role: 'unknown', instance: platformInstance(), priority: 100, switchAt: 0, roleChangedAt: 0, by: '', reason: '', switchId: '', valid: false, problems: ['decision-missing'] };
  }
  return decision.readRoleText(readTextSafe(roleFile));
}

function writeRoleObject(src) {
  const instance = decision.normalizeInstance(src.instance) || platformInstance();
  if (!instance) return { ok: false, error: 'no-instance' };
  const role = ['active', 'standby', 'unknown'].includes(String(src.role)) ? String(src.role) : 'unknown';
  const permission=writerStatus(instance);
  if (permission.required && (!permission.valid || (role==='active' && !permission.owns))) {
    return {ok:false,error:'当前节点无写入许可，禁止单独改为主机'};
  }
  const priorityArg = Number(src.priority);
  const obj = {
    schema: 1,
    instance,
    role,
    priority: Number.isFinite(priorityArg) && priorityArg >= 0
      ? Math.round(priorityArg)
      : decision.defaultPriority(instance),
    switchAt: Number(src.switchAt) || 0,
    roleChangedAt: Number(src.roleChangedAt) || 0,
    by: ['manual', 'failover', 'bootstrap'].includes(String(src.by)) ? String(src.by) : '',
    reason: String(src.reason || '').slice(0, 200),
    switchId: String(src.switchId || '').slice(0, 60),
  };
  try {
    atomicWriteJson(roleFile, obj);
    return { ok: true, role: obj };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

function defaultAgentState() {
  return {
    schema: 1,
    at: 0,
    instance: '',
    role: '',
    failures: 0,
    lastActionAt: 0,
    healCount: 0,
    hourStart: 0,
    lastEventReason: '',
    lastDecision: null,
    lastPublic: null,
    lastLocalHealthy: null,
    lastResult: null,
    snapshot: null,
  };
}

function readAgentState() {
  const raw = readJsonSafe(stateFile, null);
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = defaultAgentState();
  return {
    ...base,
    at: Number(src.at) || 0,
    instance: decision ? decision.normalizeInstance(src.instance) : String(src.instance || ''),
    role: String(src.role || ''),
    failures: clampInt(src.failures, 0, 999, 0),
    lastActionAt: Number(src.lastActionAt) || 0,
    healCount: clampInt(src.healCount, 0, 99, 0),
    hourStart: Number(src.hourStart) || 0,
    lastEventReason: String(src.lastEventReason || ''),
    lastDecision: src.lastDecision && typeof src.lastDecision === 'object' ? src.lastDecision : null,
    lastPublic: src.lastPublic && typeof src.lastPublic === 'object' ? src.lastPublic : null,
    lastLocalHealthy: typeof src.lastLocalHealthy === 'boolean' ? src.lastLocalHealthy : null,
    lastResult: src.lastResult && typeof src.lastResult === 'object' ? src.lastResult : null,
    snapshot: src.snapshot && typeof src.snapshot === 'object' ? src.snapshot : null,
  };
}

function writeAgentState(state) {
  try { atomicWriteJson(stateFile, state); } catch { /* 状态写失败不影响决策 */ }
}

/** 追加一行事件；文件超过 256KB 时只保留最后 200 行（JSON lines 逐行独立，按行裁剪安全） */
function appendEvent(event) {
  try {
    mkdirp(path.dirname(eventsFile));
    try {
      const st = fs.statSync(eventsFile);
      if (st.size > 256 * 1024) {
        const lines = readTextSafe(eventsFile).split(/\r?\n/).filter((line) => line.trim());
        atomicWriteText(eventsFile, lines.length ? `${lines.slice(-200).join('\n')}\n` : '');
      }
    } catch { /* 文件还不存在 */ }
    fs.appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, 'utf8');
  } catch { /* 事件日志失败不影响容错 */ }
}

/* ---------------------------------------------------------
   6) 快照收集（切库用）：switch/snapshots + bridge-backup + ../backup/from-nas
   --------------------------------------------------------- */
function snapshotDirs() {
  return [
    { dir: snapshotsDir, kind: 'switch' },
    { dir: path.join(dataDir, 'bridge-backup'), kind: 'bridge' },
    { dir: path.resolve(dataDir, '..', 'backup', 'from-nas'), kind: 'from-nas' },
  ];
}

function collectSnapshots(now = Date.now(), role = readRole()) {
  const candidates = [];
  const files = new Map();
  for (const item of snapshotDirs()) {
    let names = [];
    try { names = fs.readdirSync(item.dir).filter((n) => /^gp-.*\.sqlite$/.test(n)); } catch { continue; }
    for (const name of names) {
      const file = path.join(item.dir, name);
      let st;
      try { st = fs.lstatSync(file); } catch { continue; }
      if (!st.isFile()) continue;
      files.set(`${item.kind}:${name}`, file);
      candidates.push({ name, mtime: st.mtimeMs, size: st.size, kind: item.kind });
    }
  }
  if (!decision) return { best: null, list: [], files };
  const incoming = role?.role === 'standby' ? (resolveInstance(role) === 'imac' ? 'from-nas' : 'bridge') : '';
  const picked = decision.pickSnapshot({ candidates, now, incoming });
  const best = picked.best
    ? { ...picked.best, file: files.get(`${picked.best.kind}:${picked.best.name}`) || '' }
    : null;
  return { best, list: picked.list, files };
}

function keepCount() {
  const arg = Number(flagValue('keep'));
  if (Number.isFinite(arg) && arg >= 1) return clampInt(arg, 1, 400, 24);
  const { cfg } = readConfig();
  if (cfg && cfg.sync) return cfg.sync.keep;
  return 24;
}

function pruneSnapshotDir(dir, keep) {
  const removed = [];
  try {
    const names = fs.readdirSync(dir)
      .filter((n) => /^gp-.*\.sqlite$/.test(n))
      .sort()
      .reverse();
    for (const name of names.slice(Math.max(0, keep))) {
      try { fs.rmSync(path.join(dir, name), { force: true }); removed.push(name); } catch { /* 忽略单个失败 */ }
    }
  } catch { /* 目录不存在 */ }
  return removed;
}

/* ---------------------------------------------------------
   7) 隧道 / 应用 / Docker 守护进程（只动本机）
   --------------------------------------------------------- */
function tunnelPlistPath() {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.gp.tunnel.plist');
}

function tunnelState() {
  if (IS_DARWIN) {
    const domain = `gui/${uidNum()}`;
    const r = run('/bin/launchctl', ['print', `${domain}/com.gp.tunnel`], { timeoutMs: 15000 });
    if (r.ok) return { state: 'loaded', detail: 'launchctl print 成功' };
    // 老系统可能没有 print 子命令：退回 launchctl list 里找 label
    const list = run('/bin/launchctl', ['list'], { timeoutMs: 15000 });
    if (list.ok && /com\.gp\.tunnel/.test(list.stdout)) return { state: 'loaded', detail: 'launchctl list 命中' };
    return { state: 'inactive', detail: 'launchctl 未找到 com.gp.tunnel' };
  }
  if (IS_LINUX) {
    const r = run(systemctlBin(), ['is-active', 'gp-tunnel'], { timeoutMs: 15000 });
    const state = String(r.stdout || '').trim() || 'unknown';
    return { state, detail: r.stderr ? tailText(r.stderr, 200) : '' };
  }
  return { state: 'n/a', detail: '当前平台不管理隧道' };
}

function startTunnel() {
  if (IS_DARWIN) {
    const domain = `gui/${uidNum()}`;
    const plist = tunnelPlistPath();
    if (!fs.existsSync(plist)) return { ok: false, error: `缺少 ${plist}（先跑 install-role-guards.sh）` };
    const boot = run('/bin/launchctl', ['bootstrap', domain, plist], { timeoutMs: 30000 });
    if (boot.ok) return { ok: true, note: 'bootstrap' };
    const probe = tunnelState();
    if (probe.state === 'loaded') return { ok: true, note: 'already-loaded' };
    // bootstrap 在「已加载」/无 Aqua 会话时会失败，依次回退 kickstart / load -w
    const kick = run('/bin/launchctl', ['kickstart', '-k', `${domain}/com.gp.tunnel`], { timeoutMs: 15000 });
    if (kick.ok) return { ok: true, note: 'kickstart' };
    const load = run('/bin/launchctl', ['load', '-w', plist], { timeoutMs: 30000 });
    if (load.ok) return { ok: true, note: 'load' };
    return { ok: false, error: tailText(boot.stderr || boot.error, 300) };
  }
  if (IS_LINUX) {
    const r = run(systemctlBin(), ['start', 'gp-tunnel'], { timeoutMs: 60000 });
    return r.ok ? { ok: true, note: 'systemctl-start' } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  return { ok: false, error: 'unsupported-platform' };
}

function stopTunnel() {
  if (IS_DARWIN) {
    const domain = `gui/${uidNum()}`;
    const plist = tunnelPlistPath();
    const results = [];
    results.push(run('/bin/launchctl', ['bootout', domain, plist], { timeoutMs: 20000 }));
    results.push(run('/bin/launchctl', ['bootout', `${domain}/com.gp.tunnel`], { timeoutMs: 20000 }));
    const state = tunnelState();
    if (state.state !== 'loaded') return { ok: true, note: 'bootout' };
    // bootout 失败但进程还在：再尝试 kill（launchd KeepAlive 不会在 bootout 后重启）
    const kill = run('/usr/bin/pkill', ['-f', 'cloudflared.*config.yml'], { timeoutMs: 15000 });
    return { ok: kill.ok || tunnelState().state !== 'loaded', note: 'pkill-fallback', error: tailText(results.map((x) => x.stderr).join(' '), 300) };
  }
  if (IS_LINUX) {
    const r = run(systemctlBin(), ['stop', 'gp-tunnel'], { timeoutMs: 60000 });
    return r.ok ? { ok: true, note: 'systemctl-stop' } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  return { ok: false, error: 'unsupported-platform' };
}

function appControl(verb) {
  if (IS_DARWIN) {
    const r = run(dockerBin(), [verb, 'gp-terminal'], { timeoutMs: verb === 'stop' ? 180000 : 120000 });
    return r.ok ? { ok: true, note: `${verb}-gp-terminal`, stdout: r.stdout } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  if (IS_LINUX) {
    const r = run(systemctlBin(), [verb, 'gp-terminal'], { timeoutMs: 180000 });
    return r.ok ? { ok: true, note: `${verb}-gp-terminal` } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  return { ok: false, error: 'unsupported-platform' };
}

/**
 * iMac 上应用在 Docker 里：Docker Desktop 没起来时 docker stop/start 全都会失败。
 * 备机平时看护任务被停掉，Docker Desktop 可能就是关着的，接管前必须先把它拉起来
 * （实测冷启动约 156 秒，所以等 150 秒；仍然失败就按「本机没准备好」回滚告警）。
 */
async function ensureDockerReady() {
  if (!IS_DARWIN) return { ok: true, note: 'n/a' };
  const docker = dockerBin();
  const probe = run(docker, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 15000 });
  if (probe.ok) return { ok: true, note: 'daemon-ready' };
  run('/usr/bin/open', ['-a', 'Docker'], { timeoutMs: 15000 });
  const started = Date.now();
  while (Date.now() - started < 150000) {
    await sleep(5000);
    const r = run(docker, ['info', '--format', '{{.ServerVersion}}'], { timeoutMs: 10000 });
    if (r.ok) return { ok: true, note: 'daemon-started' };
  }
  return { ok: false, error: 'docker-daemon-unavailable' };
}

async function waitLocalHealthy(timeoutMs = 60000, instance = '', expectedRole = 'standby') {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await probeLocalHealth();
    const health = healthFromProbe(last);
    if (health.ok && (!instance || (health.instance===instance && health.role===expectedRole))) {
      return { ok: true, detail: `${last.ms}ms` };
    }
    await sleep(2000);
  }
  return { ok: false, detail: last ? (last.error || `status=${last.status}`) : 'timeout' };
}

async function waitPublicSelf(cfg, timeoutSec, instance) {
  const timeoutMs = clampInt(timeoutSec, 10, 600, 90) * 1000;
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await probePublicHealth(cfg);
    const h = healthFromProbe(last);
    if (h.ok && h.instance === instance && h.role === 'active') {
      return { ok: true, detail: `${instance} 已在公网服务（${last.ms}ms）`, health: h };
    }
    await sleep(3000);
  }
  const h = last ? healthFromProbe(last) : { ok: false, instance: '' };
  return {
    ok: false,
    detail: `验证超时：公网 ${last ? (last.ok ? `由 ${h.instance || '未知实例'} 服务` : last.error || `status=${last.status}`) : '无响应'}`,
    health: h,
  };
}

/* ---------------------------------------------------------
   8) 动作实现：heal / promote / demote / sync-role（只动本机）
   --------------------------------------------------------- */
function restartApp() {
  if (IS_DARWIN) {
    const r = run(dockerBin(), ['restart', 'gp-terminal'], { timeoutMs: 180000 });
    return r.ok ? { ok: true } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  if (IS_LINUX) {
    const r = run(systemctlBin(), ['restart', 'gp-terminal'], { timeoutMs: 180000 });
    return r.ok ? { ok: true } : { ok: false, error: tailText(r.stderr || r.error, 300) };
  }
  return { ok: false, error: 'unsupported-platform' };
}

// Docker 的启动和校验可能持续几分钟。变更本机状态前重新确认对端仍不可用，且未发生人工切换。
async function takeoverStillNeeded(role, cfg) {
  const pub = await probePublicHealth(cfg);
  if (healthFromProbe(pub).ok) return false;
  const peer = cfg.failover.peerLocalUrl;
  if (peer && (await probeUrl(peer,3000)).ok) return false;
  const latest = readRole();
  return latest.role === 'standby' && latest.instance === role.instance && latest.switchId === role.switchId
    && latest.roleChangedAt === role.roleChangedAt && JSON.stringify(cfg) === JSON.stringify(readConfig().cfg);
}

async function doPromote({ role, cfg, snapshots, instance, now, witness }) {
  const guarded=writerStatus(instance).required;
  if (guarded && !(witness?.eligible && witness?.fenced && cfg.failover.requireFreshData))
    throw new Error('未取得独立仲裁授权，禁止接管');
  const steps = [];
  const step = (name, ok, detail = '') => {
    steps.push({ name, ok: Boolean(ok), detail: String(detail || '').slice(0, 300) });
  };
  const me = instance;
  const snapshot = snapshots.best;
  if (!snapshot || !snapshot.file || !fs.existsSync(snapshot.file)) {
    step('pick-snapshot', false, '没有可用快照');
    return { ok: false, changedRole: false, note: 'no-snapshot', steps };
  }
  const stamp = stampUtc(new Date(now));

  let prepared;
  try {
    const { prepareStandbyDatabase } = await import('./standby-db.mjs');
    prepared = prepareStandbyDatabase({snapshot, dbFile, instance:me, failover:cfg.failover});
    step('snapshot-check',true,'独立副本摘要、完整性、外键与结构核验通过，版本 v'+prepared.summary.version);
  } catch (error) {
    step('snapshot-check',false,error.message);
    return {ok:false,changedRole:false,note:'invalid-snapshot',steps};
  }

  let backupFile = '';
  // 仅在本侧尚未成为主机时回滚数据库，启动后可能存在的新写入也单独归档。
  const abortBeforeActive = (note) => {
    const current = readRole();
    if (current.role !== 'standby' || current.switchId !== role.switchId || current.roleChangedAt !== role.roleChangedAt) {
      return {ok:false,changedRole:false,note:'role-changed',steps,rollback:false,backupFile};
    }
    const stopped = appControl('stop');
    step('stop-before-rollback',stopped.ok,stopped.error || '');
    let rollback = false;
    if (stopped.ok) {
      try {
        prepared.rollback();
        rollback = true;
        step('restore-old-db',true);
      } catch (error) { step('restore-old-db',false,error.message); }
    }
    return {ok:false,changedRole:false,note,steps,rollback,backupFile};
  };

  try {
    const docker = await ensureDockerReady();
    step('docker-ready', docker.ok, docker.error || docker.note);
    if (!docker.ok) return {ok:false,changedRole:false,note:'docker-not-ready',steps};
    if (!(await takeoverStillNeeded(role, cfg))) {
      return {ok:false,changedRole:false,note:'peer-recovered-or-role-changed',steps};
    }
    const stop = appControl('stop');
    step('stop-app', stop.ok, stop.error || stop.note);
    if (!stop.ok) return {ok:false,changedRole:false,note:'stop-app-failed',steps};

    try {
      backupFile = prepared.install();
      step('backup-db',true,backupFile ? path.basename(backupFile) : 'no-existing-db');
      step('restore-db',true,snapshot.kind+'/'+snapshot.name);
    } catch (error) {
      step('restore-db',false,error.message);
      return {ok:false,changedRole:false,note:'restore-db-failed',steps};
    }

    const start = appControl('start');
    step('start-app', start.ok, start.error || start.note);
    if (!start.ok) return abortBeforeActive('start-app-failed');
    const local = await waitLocalHealthy(60000,me);
    step('local-health',local.ok,local.detail);
    if (!local.ok) return abortBeforeActive('local-unhealthy');
    if (!(await takeoverStillNeeded(role, cfg))) {
      if (readRole().role !== 'standby') return {ok:false,changedRole:false,note:'role-changed',steps};
      return abortBeforeActive('peer-recovered-or-role-changed');
    }
    try {
      prepared.confirmBeforeActivation();
      step('fresh-before-active', true, '接管前复核时效及来源摘要通过');
    } catch (error) {
      step('fresh-before-active', false, error.message);
      return abortBeforeActive('candidate-expired-or-changed');
    }
    if (guarded) {
      // 此后仲裁器可能已推进代次。即使 SSH/HTTP 响应丢失也只可核对、续办，
      // 不自动恢复旧库或重新打开旧主。重复请求使用同一签名任务和快照。
      const job='sw-fail-'+witness.epoch+'-'+witness.digest.slice(0,16);
      let confirmed=false;
      for (let attempt=0;attempt<2 && !confirmed;attempt++) {
        try {
          const grant=await witnessHost.takeover({data:dataDir,instance,job,digest:witness.digest,
            snapshotAt:witness.snapshotAt,verify:expected=>prepared.verifyFrozen(expected)});
          if (!grant.owns || grant.epoch!==witness.epoch+1) throw new Error('仲裁代次不符');
          confirmed=true;
          step('witness-commit',true,job);
        } catch (e) {step('witness-commit',false,e.message);}
      }
      if (!confirmed) return {ok:false,changedRole:false,note:'witness-unconfirmed',rollback:false,steps,backupFile};
    }
    const activatedAt = Date.now();
    const roleWrite = writeRoleObject({
      role:'active', instance:me, by:'failover', reason:'failover-takeover', priority:role.priority,
      switchAt:activatedAt, roleChangedAt:activatedAt, switchId:'failover-'+stamp,
    });
    step('write-role',roleWrite.ok,roleWrite.error || 'active');
    if (!roleWrite.ok) return guarded
      ? {ok:false,changedRole:false,note:'witness-granted-role-pending',rollback:false,steps,backupFile}
      : abortBeforeActive('write-role-failed');
    if (guarded) {
      const ready=await waitLocalHealthy(30000,me,'active');
      step('witness-active',ready.ok,ready.detail);
      if (!ready.ok) return {ok:false,changedRole:true,note:'witness-active-pending',rollback:false,steps,backupFile};
    }
  } finally {
    prepared.close();
  }

  // 7) 起隧道（guard 脚本会再问一次 --decide tunnel，角色已 active 所以会放行）
  const tunnel = startTunnel();
  step('start-tunnel', tunnel.ok, tunnel.error || tunnel.note);
  const abortAfterActive = note => {
    // 已成为主机后可能接收过新写入，只撤角色，不直接用旧库覆盖。明确报告每一步失败。
    const latest = readRole();
    if (latest.role !== 'active' || latest.switchId !== 'failover-'+stamp) {
      return { ok:false, changedRole:true, rollback:false, note:'role-changed', steps, backupFile };
    }
    const rollback = doDemote({ role, instance:me, reason:'failover-rollback', now:Date.now() });
    for (const s of rollback.steps) step('rollback-'+s.name, s.ok, s.detail);
    return { ok:false, changedRole:true, rollback:rollback.ok,
      note:rollback.ok ? note : note+'-rollback-incomplete', steps, backupFile };
  };
  if (!tunnel.ok) return abortAfterActive('start-tunnel-failed');

  // 8) 验证公网确实是自己在服务（唯一可信依据：/api/health 里的 instance）
  const verify = await waitPublicSelf(cfg, cfg.failover.verifyTimeoutSec, me);
  step('verify-public', verify.ok, verify.detail);
  if (!verify.ok) return abortAfterActive('verify-failed');
  return { ok: true, changedRole: true, note: 'promoted', steps, snapshot: snapshot.name, backupFile };
}

function doDemote({ role, instance, reason, now }) {
  const steps = [];
  // 顺序很重要：先关隧道（立刻让公网收敛到对方），再停应用（避免继续写库）
  const tunnel = stopTunnel();
  steps.push({ name: 'stop-tunnel', ok: tunnel.ok, detail: tunnel.error || tunnel.note || '' });
  const app = appControl('stop');
  steps.push({ name: 'stop-app', ok: app.ok, detail: app.error || app.note || '' });
  const wrote = writeRoleObject({
    role: 'standby',
    instance,
    by: 'failover',
    reason,
    priority: role.priority,
    switchAt: role.switchAt,
    roleChangedAt: now,
    switchId: role.switchId,
  });
  steps.push({ name: 'write-role', ok: wrote.ok, detail: wrote.error || 'standby' });
  const ok = wrote.ok && tunnel.ok && app.ok;
  return { ok, changedRole: wrote.ok, note: ok ? 'demoted' : 'demote-incomplete', steps };
}

function doSyncRole({ role, instance, now }) {
  const wrote = writeRoleObject({
    role: 'active',
    instance,
    by: 'failover',
    reason: 'public-reports-me',
    priority: role.priority,
    switchAt: role.switchAt || now,
    roleChangedAt: now,
    switchId: role.switchId,
  });
  return { ok: wrote.ok, changedRole: true, note: 'synced', steps: [{ name: 'write-role', ok: wrote.ok, detail: wrote.error || 'active' }] };
}

function doHeal({ role, state, now }) {
  if (role.role !== 'active') return { ok: false, changedRole: false, note: 'role-not-active' };
  // 每小时最多 3 次：防止应用反复崩溃时把机器拖死（也防止脚本自身把 docker 打爆）
  if (state.healCount >= HEAL_HOUR_LIMIT && now - state.hourStart < 3600 * 1000) {
    return { ok: false, changedRole: false, note: 'heal-budget-exhausted' };
  }
  state.healCount += 1;
  const r = restartApp();
  return { ok: r.ok, changedRole: false, note: r.ok ? 'restarted' : `restart-failed:${tailText(r.error, 160)}` };
}

/* ---------------------------------------------------------
   9) 子命令实现
   --------------------------------------------------------- */
function usage() {
  errLine(`role-agent usage:
  --tick                                  容错主循环（60s 一次）
  --decide tunnel|watchdog                守卫判定（允许 0 / 不允许 1）
  --role --instance=imac|nas --role=active|standby [--by=...] [--reason=...] [--priority=N]
  --snapshot [--keep=N] [--if-active]    VACUUM INTO 快照（--if-active：仅 active 侧拍）
  --status [--json]                       本侧状态
  --self-check                            平台与命令路径
  --set-config [--config-json=<json>] [--enable-failover=0|1] [--public-url=...]
公共参数：--data-dir= --config= --role-file= --public-url= --app-port= --instance= --gp-dir=`);
}

async function cmdDecide() {
  const what = flagValue('decide');
  if (!decision) {
    outLine({ allow: false, reason: 'decision-missing', detail: decisionError || 'src/lib/switch-decision.js 不可用' });
    return 1;
  }
  const role = readRole();
  if (!writerStatus(resolveInstance(role)).owns) {
    outLine({allow:false,reason:'not-writer',detail:'当前节点未持有写入许可'});
    return 1;
  }
  if (what === 'watchdog') {
    const d = decision.decideWatchdog({ role });
    outLine({ allow: Boolean(d.allow), reason: d.reason || '', detail: d.detail || '' });
    return d.allow ? 0 : 1;
  }
  if (what !== 'tunnel') {
    outLine({ allow: false, reason: 'bad-decide-argument', detail: '--decide 只接受 tunnel|watchdog' });
    return 2;
  }
  // 只有 active 侧才需要判断「公网是不是别人」，standby 直接拒绝，省掉一次网络探测
  let publicHealth = {};
  if (role.role === 'active') {
    const { cfg } = readConfig();
    // 注意：decideTunnel 内部会对入参做 normalizeHealth，这里必须先转成 health 结构，
    // 否则 probe 包装对象（{ok,status,json,...}）会被当成「老版本 health」而丢掉 instance。
    publicHealth = healthFromProbe(await probePublicHealth(cfg));
  }
  const d = decision.decideTunnel({ role, publicHealth });
  outLine({ allow: Boolean(d.allow), reason: d.reason || '', detail: d.detail || '' });
  return d.allow ? 0 : 1;
}

function cmdRole() {
  if (!decision) return 2;
  const roleRaw = flagValue('role').trim().toLowerCase();
  if (roleRaw !== 'active' && roleRaw !== 'standby') {
    errLine('--role 需要 active|standby（注意：裸 --role 是模式，值要写成 --role=active）');
    return 2;
  }
  const existing = readRole();
  const instance = resolveInstance(existing);
  if (instance !== 'imac' && instance !== 'nas') {
    errLine('无法确定 instance：请显式 --instance=imac|nas（Windows 开发机上必须给）');
    return 2;
  }
  const byRaw = flagValue('by').trim().toLowerCase();
  const by = ['manual', 'failover', 'bootstrap'].includes(byRaw) ? byRaw : 'manual';
  const now = Date.now();
  const changed = existing.role !== roleRaw;
  const roleWrite = writeRoleObject({
    role: roleRaw,
    instance,
    by,
    reason: flagValue('reason'),
    priority: flagValue('priority') !== '' ? flagValue('priority') : existing.priority,
    switchAt: changed ? now : (existing.switchAt || now),
    roleChangedAt: changed ? now : (existing.roleChangedAt || now),
    switchId: changed ? `local-${stampUtc(new Date(now))}` : existing.switchId,
  });
  if (!roleWrite.ok) {
    errLine(`写 role.json 失败：${roleWrite.error}`);
    return 2;
  }
  appendEvent({
    at: new Date(now).toISOString(),
    kind: 'role',
    action: 'set-role',
    reason: by,
    detail: `${existing.role || 'unknown'} -> ${roleRaw}`,
    instance,
  });
  // 管理端必须收到 ROLE_OK，拒绝时不得绕过守卫直接写文件。
  process.stdout.write(`ROLE_OK ${JSON.stringify({
    ok: true,
    instance,
    role: roleRaw,
    by,
    changed,
    roleFile,
    switchAt: roleWrite.role.switchAt,
    roleChangedAt: roleWrite.role.roleChangedAt,
  })}\n`);
  return 0;
}

function cmdSnapshot() {
  // --if-active（安装器给 NAS 的 gp-snapshot.timer 用）：只有本侧 active 才给「自己的库」拍快照。
  // 为什么：备机手上的库是上次接管/退让时的数据，拍出来 mtime 很新、内容很旧；
  // 一旦被容错当成「最新快照」选走，接管就会用旧数据覆盖。备机的快照应该来自
  // 对方 active 侧的同步（NAS 的 bridge-backup / iMac 的 from-nas），不该由自己生产。
  if (hasFlag('if-active')) {
    const role = readRole();
    if (role.role !== 'active' || !writerStatus(resolveInstance(role)).owns) {
      outLine({ ok: true, skipped: 'not-active', role: role.role, db: dbFile });
      return 0;
    }
  }
  if (!fs.existsSync(dbFile)) {
    outLine({ ok: false, error: 'db-missing', db: dbFile });
    return 1;
  }
  mkdirp(snapshotsDir);
  const name = `gp-${stampUtc()}.sqlite`;
  const dest = path.join(snapshotsDir, name);
  const staged = dest+'.'+process.pid+'.tmp';
  try {
    if (fs.existsSync(dest)) throw new Error('同名快照已存在');
    fs.rmSync(staged, {force:true});
    const { DatabaseSync } = require('node:sqlite');
    // readOnly 只影响源连接；VACUUM INTO 在只读源上也能生成一致快照（实测 Node 24）
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      db.exec(`VACUUM INTO '${staged.replace(/'/g, "''")}'`);
    } finally {
      try { db.close(); } catch { /* 已关闭 */ }
    }
    fs.renameSync(staged,dest);
    const bytes = fs.statSync(dest).size;
    const keep = keepCount();
    const removed = pruneSnapshotDir(snapshotsDir, keep);
    const result = { ok: true, db: dbFile, file: dest, name, bytes, keep, removed: removed.length };
    appendEvent({
      at: new Date().toISOString(),
      kind: 'snapshot',
      action: 'snapshot',
      reason: 'vacuum-into',
      detail: `${name} ${bytes}B keep=${keep} removed=${removed.length}`,
      instance: resolveInstance(readRole()),
    });
    outLine(result);
    return 0;
  } catch (err) {
    fs.rmSync(staged,{force:true});
    outLine({ ok: false, error: String((err && err.message) || err), db: dbFile, file: dest });
    return 1;
  }
}

async function cmdStatus() {
  const role = readRole();
  const instance = resolveInstance(role);
  const { cfg, exists } = readConfig();
  const snapshots = collectSnapshots();
  const local = await probeLocalHealth();
  const publicRes = await probePublicHealth(cfg);
  const pub = healthFromProbe(publicRes);
  const result = {
    at: Date.now(),
    atIso: new Date().toISOString(),
    platform: `${process.platform} ${os.release()} ${os.arch()}`,
    instance,
    dataDir,
    role: {
      instance: role.instance,
      role: role.role,
      priority: role.priority,
      switchAt: role.switchAt,
      roleChangedAt: role.roleChangedAt,
      by: role.by,
      reason: role.reason,
      valid: role.valid,
      problems: role.problems,
    },
    config: {
      file: configFile,
      exists,
      enabled: cfg ? cfg.failover.enabled : false,
      mode: cfg ? cfg.failover.mode : 'off',
      publicUrl: cfg ? cfg.failover.publicUrl : '',
      failureThreshold: cfg ? cfg.failover.failureThreshold : 0,
      cooldownSec: cfg ? cfg.failover.cooldownSec : 0,
      verifyTimeoutSec: cfg ? cfg.failover.verifyTimeoutSec : 0,
      keep: cfg ? cfg.sync.keep : 0,
    },
    snapshot: snapshots.best
      ? { name: snapshots.best.name, kind: snapshots.best.kind, mtime: snapshots.best.mtime, ageSec: snapshots.best.ageSec, bytes: snapshots.best.size, file: snapshots.best.file }
      : null,
    app: { port: appPort, healthy: local.ok === true, status: local.status, ms: local.ms, error: local.error || '' },
    tunnel: tunnelState(),
    public: { ok: pub.ok, status: publicRes.status, instance: pub.instance, role: pub.role, version: pub.version, switchAt: pub.switchAt, ms: publicRes.ms, error: publicRes.error || '' },
  };
  if (hasFlag('json')) outLine(result);
  else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

function cmdSelfCheck() {
  const role = readRole();
  const instance = resolveInstance(role);
  const node = nodeBin();
  const docker = dockerBin();
  const cf = cloudflaredBin();
  const result = {
    ok: true,
    platform: process.platform,
    platformDetail: `${process.platform} ${os.release()} ${os.arch()}`,
    instance,
    gpDir: gpDir(),
    dataDir,
    roleFile,
    configFile,
    dbFile,
    snapshotsDir,
    nodeBin: node,
    nodeOk: hasBin(node),
    dockerBin: docker,
    dockerOk: hasBin(docker),
    cloudflaredBin: cf,
    cloudflaredOk: hasBin(cf),
    systemctl: systemctlBin(),
    decisionModule: decision ? 'ok' : `missing:${decisionError}`,
    appPort,
    uid: uidNum(),
    tunnelPlist: IS_DARWIN ? tunnelPlistPath() : '',
  };
  outLine(result);
  return 0;
}

function cmdSetConfig() {
  if (!decision) {
    errLine(`无法规范化 config：${decisionError}`);
    return 2;
  }
  const existing = readJsonSafe(configFile, null);
  let base = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : decision.DEFAULT_CONFIG;
  const rawJson = flagValue('config-json');
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch (err) {
      errLine(`--config-json 不是合法 JSON：${(err && err.message) || err}`);
      return 2;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errLine('--config-json 必须是 JSON 对象');
      return 2;
    }
    // failover / sync 整体覆盖（其它顶层键保留），再交给 normalizeConfig 夹区间/补默认
    base = { ...base, ...parsed };
  }
  const cfg = decision.normalizeConfig(base);
  const enable = flagValue('enable-failover').trim();
  if (enable === '0' || enable === '1') cfg.failover.enabled = enable === '1';
  const publicUrl = flagValue('public-url');
  if (publicUrl) cfg.failover.publicUrl = decision.normalizePublicUrl(publicUrl);
  try {
    atomicWriteJson(configFile, cfg);
  } catch (err) {
    errLine(`写 config.json 失败：${(err && err.message) || err}`);
    return 2;
  }
  outLine({
    ok: true,
    config: configFile,
    enabled: cfg.failover.enabled,
    mode: cfg.failover.mode,
    publicUrl: cfg.failover.publicUrl,
    sync: cfg.sync,
  });
  return 0;
}

/* ---------------------------------------------------------
   10) --tick：容错主循环
   --------------------------------------------------------- */
function acquireTickLock() {
  try {
    mkdirp(switchDir);
  } catch { /* 目录不可写下面会失败 */ }
  const payload = JSON.stringify({ pid: process.pid, at: Date.now() });
  try {
    fs.writeFileSync(lockFile, payload, { flag: 'wx' });
    return true;
  } catch (err) {
    if (err && err.code !== 'EEXIST') return true; // 锁不可写不该让容错停摆
    // 上一次运行可能被强杀留下锁：超过 10 分钟视为陈旧（promote 最长约 150+90 秒）
    try {
      const st = fs.statSync(lockFile);
      if (Date.now() - st.mtimeMs > 10 * 60 * 1000) {
        fs.rmSync(lockFile, { force: true });
        fs.writeFileSync(lockFile, payload, { flag: 'wx' });
        return true;
      }
    } catch { /* 竞争下忽略 */ }
    return false;
  }
}

function releaseTickLock() {
  try { fs.rmSync(lockFile, { force: true }); } catch { /* 忽略 */ }
}

function describeDetail(d, actionResult) {
  const parts = [];
  if (d && d.detail) parts.push(typeof d.detail === 'string' ? d.detail : JSON.stringify(d.detail));
  if (d && d.wouldBe) parts.push(`wouldBe=${d.wouldBe}`);
  if (actionResult && actionResult.note) parts.push(`note=${actionResult.note}`);
  if (actionResult && Array.isArray(actionResult.steps)) {
    const bad = actionResult.steps.filter((s) => !s.ok);
    parts.push(`steps=${bad.length ? bad.map((s) => `${s.name}:${s.detail}`).join('|') : 'all-ok'}`);
  }
  return parts.join('；').slice(0, 1000);
}

async function cmdTick() {
  // Windows 只是开发机：线上动作（docker/launchctl/systemctl）在这里一律不跑
  if (IS_WIN) {
    process.stdout.write('role-agent tick skipped on win32（开发机只做开发，线上分支跑在 iMac / NAS）\n');
    return 0;
  }
  if (!decision) {
    appendEvent({ at: new Date().toISOString(), kind: 'alert', action: 'tick', reason: 'decision-missing', detail: decisionError, instance: platformInstance() });
    return 0;
  }
  if (!acquireTickLock()) {
    process.stdout.write('role-agent tick skipped（上一轮还在跑）\n');
    return 0;
  }
  try {
    const { cfg, exists } = readConfig();
    const role = readRole();
    const instance = resolveInstance(role);
    const state = readAgentState();
    const snapshots = collectSnapshots(Date.now(),role);
    const before=writerStatus(instance);
    let witness=null;
    // 续租与“允许切换”是两件事。禁用自动切换不能意外中断已绑定的主机。
    if (before.witness) {
      try {
        const {sha256}=await import('./recovery-check.mjs');
        witness=await witnessHost.maintain({data:dataDir,instance},
          {role:role.role,snapshot:snapshots.best,hash:sha256});
      } catch {
        witness={mode:before.witness.mode,reachable:false,eligible:false,reason:'witness-unavailable'};
      }
    }
    if (!exists || !cfg || !cfg.failover.enabled) return 0;
    const now = Date.now();

    // 每小时重置自愈预算
    if (!state.hourStart || now - state.hourStart >= 3600 * 1000) {
      state.hourStart = now;
      state.healCount = 0;
    }

    // 公网与局域网探测只判断连通性，不能给备机签发写权限。
    const publicRes = await probePublicHealth(cfg);
    const publicHealth = healthFromProbe(publicRes);
    const localRes = await probeLocalHealth();
    const localHealthy = localRes.ok === true; // 探测过就一定知道真假
    // v2.33.0：可选地再探一次对端局域网。配了 peerLocalUrl 且对端健康，
    // 说明「不是对端挂了，是本侧到公网不畅」，此时不接管（否则会用旧快照覆盖线上库）。
    let peerLocalHealthy = null;
    const peerUrl = cfg && cfg.failover ? String(cfg.failover.peerLocalUrl || '') : '';
    if (peerUrl) {
      const peerRes = await probeUrl(peerUrl, 3000);
      peerLocalHealthy = peerRes.ok === true;
    }
    state.failures = publicHealth.ok ? 0 : clampInt(state.failures + 1, 0, 999, 0);

    const writer=writerStatus(instance);
    const d = decision.decideFailover({
      writer, witness,
      now,
      role,
      publicHealth,
      localHealthy,
      peerLocalHealthy,
      failures: state.failures,
      config: cfg,
      snapshot: snapshots.best,
      localReady: localReady(instance),
      lastActionAt: state.lastActionAt,
    });

    // 执行决策（advise 模式下 decideFailover 已把动作降级成 observe，这里天然不动手）
    let actionResult = { ok: true, changedRole: false, note: '' };
    if (d.action === 'heal') {
      actionResult = doHeal({ role, state, now });
      if (!actionResult.ok && actionResult.note === 'heal-budget-exhausted') {
        actionResult.note = `heal-budget-exhausted（本小时已 ${state.healCount} 次）`;
      }
    } else if (d.action === 'promote') {
      if (writerStatus(instance).required && d.reason!=='witness-fenced') throw new Error('未核对隔离和写入许可');
      actionResult = await doPromote({ role, cfg, snapshots, instance, now, witness });
    } else if (d.action === 'demote') {
      actionResult = doDemote({ role, instance, reason: d.reason, now });
    } else if (d.action === 'sync-role') {
      actionResult = doSyncRole({ role, instance, now });
    }
    if (actionResult.changedRole) state.lastActionAt = Date.now();

    const roleAfter = readRole();
    state.at = now;
    state.instance = instance;
    state.role = roleAfter.role;
    state.lastDecision = { action: d.action, reason: d.reason, wouldBe: d.wouldBe || '', at: now };
    state.lastPublic = {
      ok: publicHealth.ok,
      instance: publicHealth.instance,
      status: publicRes.status,
      ms: publicRes.ms,
      error: publicRes.error || '',
      at: now,
    };
    state.lastLocalHealthy = localHealthy;
    // v2.33.0：对端局域网健康（null=没配/没探），后台状态页据此解释「为什么不接管」
    state.peerLocalHealthy = peerLocalHealthy;
    const latestWriter=writerStatus(instance);
    state.writer = {required:latestWriter.required,valid:latestWriter.valid,owns:latestWriter.owns,epoch:latestWriter.epoch};
    if (witness) {
      const {digest,...summary}=witness;
      state.writer.witness=summary;
    }
    state.snapshot = snapshots.best
      ? { name: snapshots.best.name, kind: snapshots.best.kind, mtime: snapshots.best.mtime, ageSec: snapshots.best.ageSec, size: snapshots.best.size }
      : null;
    if (d.action !== 'idle') {
      state.lastResult = { action: d.action, at: now, ok: actionResult.ok, note: actionResult.note, steps: actionResult.steps || null };
    }

    // 事件：决策变化或非 idle 时记一行（idle 只在 reason 变化时记，避免 60s 刷一整屏）
    const eventKey = `${d.action}:${d.reason}`;
    if (d.action !== 'idle' || state.lastEventReason !== eventKey) {
      appendEvent({
        at: new Date(now).toISOString(),
        kind: d.action,
        action: d.action,
        reason: d.reason,
        detail: describeDetail(d, actionResult),
        instance,
        role: roleAfter.role,
      });
      state.lastEventReason = eventKey;
    }

    writeAgentState(state);
    process.stdout.write(`tick ${instance} role=${roleAfter.role} action=${d.action} reason=${d.reason}${actionResult.note ? ` note=${actionResult.note}` : ''}\n`);
    return 0;
  } catch (err) {
    // 容错循环本身绝不能因为异常退出非 0：launchd/systemd 会不停重刷
    const message = String((err && err.message) || err);
    appendEvent({
      at: new Date().toISOString(),
      kind: 'alert',
      action: 'tick-crash',
      reason: 'exception',
      detail: message.slice(0, 800),
      instance: platformInstance(),
    });
    errLine(`role-agent tick 异常（已记录，退出 0）：${message}`);
    return 0;
  } finally {
    releaseTickLock();
  }
}

/* ---------------------------------------------------------
   11) 入口
   --------------------------------------------------------- */
async function main() {
  if (!mode) {
    usage();
    return 2;
  }
  if (mode === 'tick') return cmdTick();
  if (mode === 'decide') return cmdDecide();
  if (mode === 'role') return cmdRole();
  if (mode === 'snapshot') return cmdSnapshot();
  if (mode === 'status') return cmdStatus();
  if (mode === 'self-check') return cmdSelfCheck();
  if (mode === 'set-config') return cmdSetConfig();
  usage();
  return 2;
}

main()
  .then((code) => process.exit(typeof code === 'number' ? code : 0))
  .catch((err) => {
    errLine(`role-agent 未捕获异常：${(err && err.stack) || err}`);
    process.exit(1);
  });
