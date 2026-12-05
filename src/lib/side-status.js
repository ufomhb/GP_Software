'use strict';

/* =========================================================
   系统状态 / 系统日志：跟着「当前线上是哪一侧」走（2026-12-05，v2.22.0）
   ---------------------------------------------------------
   线上可能是两种机器，同一页后台必须跟着切：
     - NAS（默认 192.168.31.175）：裸 systemd。服务 gp-terminal / gp-tunnel；
       定时器 gp-failover.timer（容错每 60 秒）、gp-snapshot.timer（快照每 10 分钟）、
       gp-data-backup.timer（每日 03:30）；备份在 /data/backup/gp-data。
     - iMac（默认 192.168.31.59）：Docker + launchd。容器 gp-terminal；任务 com.gp.*；
       备份在 ~/gp/backup。
   本文件只放「纯逻辑 + 命令构造」，方便单测：
     - 判断这台后台自己跑在哪一侧（dev / nas / imac / unknown）
     - 按 role.json → 公网 health → 最近切换记录 判定线上侧
     - 两侧的采集命令（输出统一 KEY=value + SYS_END）与解析
     - 两侧的日志源与 tail 命令
   SSH / 本地命令 / 读文件的动作由 server.js 注入。
   ========================================================= */

const SIDE_META = {
  nas: { label: 'NAS', host: process.env.GP_NAS_HOST || '192.168.31.175' },
  imac: { label: 'iMac', host: process.env.GP_IMAC_HOST || '192.168.31.59' },
};
const KNOWN_SIDES = Object.keys(SIDE_META);

const TTL = {
  activeSide: 10000,   // 「线上是谁」缓存 10 秒：切换完成后最多 10 秒就反映到状态页
  sideFacts: 15000,    // 一侧事实缓存 15 秒：60 秒自动刷新 + 手动刷新都不会把对端 SSH 打满
  logs: 8000,          // 日志 8 秒（沿用 v2.17.0 的节奏）
};

function sideLabel(side) {
  return (SIDE_META[side] && SIDE_META[side].label) || '本机';
}

function sideHost(side) {
  return (SIDE_META[side] && SIDE_META[side].host) || '';
}

/**
 * 这台后台自己跑在哪一侧：
 *   dev     Windows 开发机（本机 8090），能 SSH 到两侧
 *   nas     NAS 上直接跑（/data/gp + systemd，有宿主机权限）
 *   imac    iMac 的 Docker 容器里（/app/data 是宿主机 ~/gp/data 的挂载）
 *   unknown 其它环境（测试机 / 容器里但挂载不同）
 */
function detectSelfSide({ platform = process.platform, dir = __dirname, existsSync } = {}) {
  if (platform === 'win32') return 'dev';
  const abs = String(dir || '').replace(/\\/g, '/');
  if (abs === '/data/gp' || abs.startsWith('/data/gp/')) return 'nas';
  if (existsSync) {
    try {
      if (existsSync('/app/data')) return 'imac';
    } catch { /* 忽略 */ }
  }
  return 'unknown';
}

/** 规范化 role.json（守卫写的角色文件）；坏数据一律当 unknown，不抛 */
function readLocalRoleFrom(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const roleText = String(raw.role || '').toLowerCase();
  const role = roleText === 'active' ? 'active' : roleText === 'standby' ? 'standby' : 'unknown';
  return {
    role,
    instance: String(raw.instance || ''),
    switchAt: Number(raw.switchAt) > 0 ? Number(raw.switchAt) : 0,
    by: String(raw.by || ''),
  };
}

/**
 * 判定「现在线上是哪一侧」。纯函数，输入由调用方采集：
 *   selfSide        detectSelfSide() 的结果
 *   localRole       readLocalRoleFrom(role.json) 或 null
 *   publicInstance  公网 /api/health 的 instance（'' = 不可达）
 *   lastSwitch      data/switch-state.json 的 last（最近一次切换记录）
 * 返回 { side, source, selfRole, switchAt }
 *
 * 顺序：本机 role=active（自己就是线上，最权威）→ 公网 health 的 instance
 *      → 最近一次成功切换的目标侧；都拿不到就 side=''（页面显示本机 + 说明）。
 */
function resolveActiveSideFrom({ selfSide, localRole, publicInstance, lastSwitch } = {}) {
  const out = {
    side: '',
    source: 'unknown',
    selfRole: localRole && localRole.role ? localRole.role : 'unknown',
    switchAt: localRole && localRole.switchAt ? localRole.switchAt : 0,
  };

  if (localRole && localRole.role === 'active' && (selfSide === 'nas' || selfSide === 'imac')) {
    out.side = selfSide;
    out.source = 'local-role';
  }

  if (!out.side) {
    const inst = String(publicInstance || '').toLowerCase();
    if (KNOWN_SIDES.includes(inst)) {
      out.side = inst;
      out.source = 'public-health';
    }
  }

  if (!out.side && lastSwitch && typeof lastSwitch === 'object') {
    const target = String(lastSwitch.target || '').toLowerCase();
    if (lastSwitch.ok !== false && KNOWN_SIDES.includes(target)) {
      out.side = target;
      out.source = 'last-switch';
      if (!out.switchAt) out.switchAt = Number(lastSwitch.at) > 0 ? Number(lastSwitch.at) : 0;
    }
  }

  return out;
}

/* ---------------- 两侧事实：命令与解析 ---------------- */

/** NAS 侧采集命令：本机直接跑 / 开发机 SSH 都复用这一串，输出 KEY=value，最后 SYS_END */
function nasFactsCommand() {
  return [
    'echo SYS_OK',
    'head -8 /data/gp/package.json 2>/dev/null',
    'echo MT=$(stat -c %Y /data/gp/server.js 2>/dev/null)',
    'echo APP=$(systemctl is-active gp-terminal 2>/dev/null)',
    'echo APPD=$(systemctl show -p SubState --value gp-terminal 2>/dev/null)',
    'echo TUN=$(systemctl is-active gp-tunnel 2>/dev/null)',
    'echo FAILT=$(systemctl is-active gp-failover.timer 2>/dev/null)',
    'echo SNAPT=$(systemctl is-active gp-snapshot.timer 2>/dev/null)',
    'echo BKT=$(systemctl is-active gp-data-backup.timer 2>/dev/null)',
    'echo STATSF=$(stat -c %s /data/gp/data/stats.json 2>/dev/null)',
    'echo DBSZ=$(stat -c %s /data/gp/data/gp.sqlite 2>/dev/null)',
    'echo DF=$(df -h /data 2>/dev/null | tail -1)',
    // 备份按行输出并打上 BK= 前缀：BusyBox 的 tr 在 SSH 里容易被引号转义吃坏，sed 前缀最稳
    'ls -1t /data/backup/gp-data/gp-2*.sqlite 2>/dev/null | head -7 | sed "s/^/BK=/"',
    'echo SYS_END',
  ].join('; ');
}

function _kv(out, key) {
  const m = new RegExp(`^${key}=(.*)$`, 'm').exec(String(out || ''));
  return m ? m[1].trim() : '';
}

/** 采集输出里所有 `BK=<路径>` 行 → 备份文件名列表 */
function _backupsFrom(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/^BK=(.+)$/gm)) {
    const name = String(m[1]).trim().split('/').pop();
    if (/^gp-\d+\.sqlite$/.test(name)) out.push(name);
  }
  return out;
}

function _versionFrom(text) {
  const m = /"version"\s*:\s*"([^"]+)"/.exec(String(text || ''));
  return m ? m[1] : '';
}

function _timerState(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'active') return 'active';
  if (!v) return 'unknown';
  return 'inactive';
}

/** 解析 NAS 采集输出 → 统一结构 */
function parseNasFacts(out, { host = SIDE_META.nas.host, now = Date.now() } = {}) {
  const text = String(out || '');
  const mt = Number(_kv(text, 'MT')) || 0;
  const app = _kv(text, 'APP');
  const appd = _kv(text, 'APPD');
  const tun = _kv(text, 'TUN');
  const dbBytes = Number(_kv(text, 'DBSZ')) || 0;
  const statsJsonBytes = Number(_kv(text, 'STATSF')) || 0;
  const appActive = /^active$/i.test(app);
  const backups = _backupsFrom(text);
  return {
    source: 'nas',
    host,
    hostLabel: `NAS（${host}）`,
    reachable: true,
    platform: 'linux（NAS systemd）',
    version: _versionFrom(text),
    deployedAt: mt ? new Date(mt * 1000).toISOString() : null,
    services: {
      'gp-terminal（systemd 服务）': appActive ? 'active' : (app ? 'stopped' : 'unknown'),
      'cloudflared 隧道（gp-tunnel）': /^active$/i.test(tun) ? 'active' : (tun ? 'inactive' : 'unknown'),
    },
    serviceDetail: {
      'gp-terminal（systemd 服务）': appd ? `SubState=${appd}` : '',
      'cloudflared 隧道（gp-tunnel）': tun ? `systemctl=${tun}` : '',
    },
    timers: {
      'gp-failover.timer（容错代理 · 每 60 秒）': _timerState(_kv(text, 'FAILT')),
      'gp-snapshot.timer（数据库快照 · 每 10 分钟）': _timerState(_kv(text, 'SNAPT')),
      'gp-data-backup.timer（每日 03:30 备份）': _timerState(_kv(text, 'BKT')),
    },
    disk: _kv(text, 'DF'),
    backups,
    container: { status: appActive ? (appd || 'running') : app, image: '' },
    stats: {
      mode: dbBytes > 0 ? 'sqlite' : (statsJsonBytes > 0 ? 'json' : ''),
      fileBytes: dbBytes || statsJsonBytes,
      dbBytes,
      statsJsonBytes,
      days: null,
    },
    checkedAt: now,
  };
}

/** iMac 侧采集命令（launchctl + docker），输出同样以 SYS_END 收尾 */
function imacFactsCommand() {
  return [
    'echo SYS_OK',
    'head -8 ~/gp/package.json 2>/dev/null',
    'echo MT=$(stat -f %m ~/gp/server.js 2>/dev/null)',
    // -a：备机容器本来就停着，用 -a 才能拿到 Exited 状态；否则备机只显示 unknown，看着像探测失败
    "echo APP=$(PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin /usr/local/bin/docker ps -a --filter name='^gp-terminal$' --format '{{.Status}}' 2>/dev/null | head -1)",
    "echo IMG=$(PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin /usr/local/bin/docker inspect -f '{{.Config.Image}}' gp-terminal 2>/dev/null)",
    'launchctl list 2>/dev/null | grep "com.gp." || true',
    'echo STATSF=$(stat -f %z ~/gp/data/stats.json 2>/dev/null)',
    'echo DBSZ=$(stat -f %z ~/gp/data/gp.sqlite 2>/dev/null)',
    'echo DF=$(df -h ~ 2>/dev/null | tail -1)',
    'ls -1t ~/gp/backup/gp-2*.sqlite 2>/dev/null | head -7 | sed "s/^/BK=/"',
    'echo SYS_END',
  ].join('; ');
}

/** launchctl list → { 'com.gp.xxx': 'running(123)' | 'loaded' } */
function parseLaunchctl(out) {
  const rows = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const label = parts[parts.length - 1];
    if (!/^com\.gp\./.test(label)) continue;
    rows[label] = parts[0] === '-' ? 'loaded' : `running(${parts[0]})`;
  }
  return rows;
}

const IMAC_TIMER_LABELS = [
  ['com.gp.watchdog', '看护任务 · 每 5 分钟'],
  ['com.gp.backup', '数据库快照 · 每 10 分钟'],
  ['com.gp.nas-sync', '异地同步'],
  ['com.gp.failover', '容错代理 · 每 60 秒'],
  ['com.gp.status', '状态采集 · 每 60 秒'],
];

/** 解析 iMac 采集输出 → 统一结构 */
function parseImacFacts(out, { host = SIDE_META.imac.host, now = Date.now() } = {}) {
  const text = String(out || '');
  const mt = Number(_kv(text, 'MT')) || 0;
  const containerStatus = _kv(text, 'APP');
  const containerImage = _kv(text, 'IMG') === '-' ? '' : _kv(text, 'IMG');
  const launch = parseLaunchctl(text);
  const tunnel = Object.keys(launch).find((k) => /tunnel/.test(k)) || '';
  const timers = {};
  for (const [label, human] of IMAC_TIMER_LABELS) {
    timers[`${label}（${human}）`] = launch[label] ? 'active' : 'inactive';
  }
  const dbBytes = Number(_kv(text, 'DBSZ')) || 0;
  const statsJsonBytes = Number(_kv(text, 'STATSF')) || 0;
  // 隧道是常驻进程：只有拿到 PID（running(x)）才算在跑；'-' 只代表 job 已加载（备机就是这种）
  const tunnelRunning = Boolean(tunnel) && /^running/.test(launch[tunnel] || '');
  const up = /^Up\b/i.test(containerStatus);
  const backups = _backupsFrom(text);
  return {
    source: 'imac',
    host,
    hostLabel: `iMac（${host}）`,
    reachable: true,
    platform: 'darwin（iMac / Docker）',
    version: _versionFrom(text),
    deployedAt: mt ? new Date(mt * 1000).toISOString() : null,
    services: {
      'gp-terminal（Docker 容器）': up ? 'active' : (containerStatus ? 'stopped' : 'unknown'),
      'cloudflared 隧道（launchd）': tunnelRunning ? 'active' : 'inactive',
    },
    serviceDetail: {
      'gp-terminal（Docker 容器）': [containerStatus, containerImage].filter(Boolean).join(' · '),
      'cloudflared 隧道（launchd）': tunnel ? `${tunnel} ${launch[tunnel]}` : '',
    },
    timers,
    disk: _kv(text, 'DF'),
    backups,
    container: { status: containerStatus, image: containerImage },
    stats: {
      mode: dbBytes > 0 ? 'sqlite' : (statsJsonBytes > 0 ? 'json' : ''),
      fileBytes: dbBytes || statsJsonBytes,
      dbBytes,
      statsJsonBytes,
      days: null,
    },
    checkedAt: now,
  };
}

/* ---------------- 统计存储 / 提示文案 ---------------- */

/**
 * 合并「线上侧的事实」与「本进程的统计口径」。
 * 统计天数只有本机自己的 store 能算出来；看的是对端时留 null（前端显示 —），
 * 不能拿本机的天数冒充线上。
 */
function mergeStats(sideStats, localStats, { sameSide = false } = {}) {
  const s = sideStats || {};
  const l = localStats || {};
  const dbBytes = Number(s.dbBytes) || 0;
  const statsJsonBytes = Number(s.statsJsonBytes) || 0;
  const mode = s.mode || (dbBytes > 0 ? 'sqlite' : statsJsonBytes > 0 ? 'json' : l.mode || '');
  // 注意：s.days 可能是显式 null（对端的采集结果），Number(null)=0 不能当成「0 天」
  const sideDays = s.days == null || s.days === '' ? null : Number(s.days);
  return {
    mode,
    fileBytes: Number(s.fileBytes) || dbBytes || statsJsonBytes || 0,
    dbBytes,
    statsJsonBytes,
    days: sameSide
      ? (Number.isFinite(Number(l.days)) ? Number(l.days) : null)
      : (Number.isFinite(sideDays) ? sideDays : null),
    keepDays: Number(l.keepDays) || 0,
    loginLimit: Number(l.loginLimit) || 0,
    onlineWindowMin: Number(l.onlineWindowMin) || 0,
  };
}

/** 系统状态页顶部的说明：为什么显示的是这一侧 */
function statusNote({ side, selfSide, selfRole, source } = {}) {
  if (!side) {
    return '暂时判断不出线上跑在 NAS 还是 iMac（公网健康检查不可达，也没有最近的切换记录）。下面是本机进程的状态；切一次「系统部署 · 线上切换」或恢复公网后会自动识别。';
  }
  if (side === selfSide) {
    return `线上就在本机（${sideLabel(side)}），下面是本机宿主机的实时状态。`;
  }
  if (selfSide === 'dev') {
    const via = source === 'last-switch' ? '（线上侧取自最近一次切换记录）' : '';
    return `线上在 ${sideLabel(side)}（${sideHost(side)}）${via}；本机后台通过部署私钥 SSH 读取该侧状态，15 秒内复用缓存。`;
  }
  const roleText = selfRole === 'standby' ? '备机（standby）' : selfRole === 'active' ? '主机（active）' : '角色未知';
  return `当前这台是${roleText}，线上在 ${sideLabel(side)}；本页只能显示本机这一侧的状态，切换情况以「系统部署 · 线上切换」为准。`;
}

/* ---------------- 日志源 ---------------- */

const IMAC_LOG_SOURCES = [
  { id: 'app', label: '应用日志（docker logs gp-terminal）', unit: 'gp-terminal', docker: true },
  { id: 'server', label: 'server.log（宿主机 ~/gp/logs）', file: '~/gp/logs/server.log' },
  { id: 'watchdog', label: 'watchdog.log（看护任务）', file: '~/gp/logs/watchdog.log' },
  { id: 'backup', label: 'backup.out.log（每 10 分钟快照）', file: '~/gp/logs/backup.out.log' },
  { id: 'nas-sync', label: 'nas-sync.log（异地同步）', file: '~/gp/logs/nas-sync.log' },
  { id: 'crash', label: 'crash.log（崩溃 / 强杀）', file: '~/gp/data/crash.log' },
];

const NAS_LOG_SOURCES = [
  { id: 'app', label: '应用日志（journalctl -u gp-terminal）', unit: 'gp-terminal' },
  { id: 'server', label: 'server.log（/data/gp/logs）', file: '/data/gp/logs/server.log' },
  { id: 'snapshot', label: '快照（journalctl -u gp-snapshot）', unit: 'gp-snapshot' },
  { id: 'backup', label: '备份（journalctl -u gp-data-backup）', unit: 'gp-data-backup' },
  { id: 'failover', label: '容错（journalctl -u gp-failover）', unit: 'gp-failover' },
  { id: 'crash', label: 'crash.log（崩溃 / 强杀）', file: '/data/gp/data/crash.log' },
];

function logSources(side) {
  return side === 'nas' ? NAS_LOG_SOURCES : IMAC_LOG_SOURCES;
}

function pickLogSource(side, id) {
  const list = logSources(side);
  return list.find((x) => x.id === id) || list[0];
}

/**
 * 两侧日志的取法：
 *   journal/docker → 统一交给远端命令（行数由命令限制）
 *   文件 → 先 stat 取大小/mtime，再 tail（输出 ===LOG=== 分界）
 */
function nasLogCommand(source, lines) {
  const n = Math.max(10, Math.min(2000, Number(lines) || 200));
  if (source.unit) return `echo LOG_OK; journalctl -u ${source.unit} --no-pager -o cat -n ${n} 2>/dev/null`;
  return `echo LOG_OK; stat -c '%s|%Y' ${source.file} 2>/dev/null; echo '===LOG==='; tail -n ${n} ${source.file} 2>/dev/null`;
}

function imacLogCommand(source, lines) {
  const n = Math.max(10, Math.min(2000, Number(lines) || 200));
  if (source.docker) {
    return `echo LOG_OK; PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin /usr/local/bin/docker logs --tail ${n} gp-terminal 2>&1`;
  }
  return `echo LOG_OK; stat -f '%z|%m' ${source.file} 2>/dev/null; echo '===LOG==='; tail -n ${n} ${source.file} 2>/dev/null`;
}

function logCommand(side, source, lines) {
  return side === 'nas' ? nasLogCommand(source, lines) : imacLogCommand(source, lines);
}

module.exports = {
  SIDE_META,
  KNOWN_SIDES,
  TTL,
  sideLabel,
  sideHost,
  detectSelfSide,
  readLocalRoleFrom,
  resolveActiveSideFrom,
  nasFactsCommand,
  parseNasFacts,
  imacFactsCommand,
  parseImacFacts,
  parseLaunchctl,
  mergeStats,
  statusNote,
  IMAC_TIMER_LABELS,
  IMAC_LOG_SOURCES,
  NAS_LOG_SOURCES,
  logSources,
  pickLogSource,
  nasLogCommand,
  imacLogCommand,
  logCommand,
};
