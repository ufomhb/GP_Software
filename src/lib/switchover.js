'use strict';
/**
 * 线上切换引擎（v2.20.0）
 * =========================================================
 * 背景：线上在 2026-12-01 从 NAS 迁到了 iMac，但两边都还活着：
 *   - NAS 有 `/data/gp`（systemd gp-terminal + gp-tunnel），库停在 12-01 前后；
 *   - iMac 有 `~/gp`（Docker 容器 gp-terminal + launchd com.gp.tunnel），是当前线上。
 * 两套 data/ 各自独立，公网隧道只能有一侧在连（同一个 Cloudflare 隧道，两个
 * connector 会让请求随机打到两个库上）。所以「切换」不是点一下重启，而是：
 *
 *   对齐代码 → 冻结源侧写入（停隧道、停应用、停看护） → 取一致性快照 →
 *   装到目标侧 → 校验结构与行数 → 写角色 → 起目标侧隧道 → 公网核对 →
 *   装守卫（防止重启后抢连） → 留痕
 *
 * 本模块只做「手动切换 + 状态探测 + 守卫安装」；两侧的自动容错在
 * scripts/role-agent.mjs 里（它跑在线上机器自己的 launchd/systemd 上，不依赖本机）。
 * 决策规则两边共用 src/lib/switch-decision.js。
 *
 * 工程约定沿用两条部署引擎（src/lib/{nas,imac}-deploy.js）：
 *   - 只在 win32 开发机可用（源文件在本机）；
 *   - 子进程不用管道 stdio（DSH 沙箱下 spawn + pipe 会 EPERM），输出重定向到临时文件；
 *   - 全程 execFile 语义（argv 数组、不经 shell）；远端命令只用单引号包内层参数；
 *   - 同一时间只允许一个任务，前端轮询 status。
 *
 * 可被环境变量覆盖（仅用于沙盒/演练，默认即生产）：
 *   GP_NAS_HOST / GP_NAS_USER / GP_NAS_DIR / GP_NAS_KEY / GP_NAS_NODE
 *   GP_IMAC_HOST / GP_IMAC_USER / GP_IMAC_DIR / GP_IMAC_KEY / GP_IMAC_NODE
 *   GP_SWITCH_PUBLIC_URL / GP_SWITCH_CONFIG / GP_SWITCH_STATE
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const decision = require('./switch-decision');
const writer = require('./writer-authority');

const APPS_PORT = 8090;
const LOG_LIMIT = 300;               // 状态里保留的日志条数
const INFO_TTL = 20000;              // 两侧探测缓存（轮询时避免每次 SSH）
const DEPLOY_WAIT_MS = 20 * 60 * 1000;
const PUBLIC_TIMEOUT_MS = 5000;
const VERIFY_INTERVAL_MS = 3000;

/** 只比较这些表（统计表与登录事件会随时间增长，不适合行数对比） */
const STABLE_TABLES = [
  'users', 'sessions', 'portfolio_funds', 'portfolio_holdings', 'watchlist',
  'user_extras', 'push_config', 'strategy_records', 'strategy_meta', 'paper_state',
];

// 已能读取旧数据库并不代表可把它直接交给新版。旧版规则在库外，只读预检
// 可以继续检查磁盘和守卫，但最终必须明确拒绝不具备切换条件的快照。
async function inspectSwitchSource(file) {
  const { inspect } = await import('../../scripts/recovery-check.mjs');
  const store = require('../../lib/store.js');
  const summary = inspect(file, require('../../lib/paper-state.js').validate);
  if (summary.tables.users < 1) throw new Error('源端快照没有账号，已停止切换');
  const version = summary.version;
  if (version < 8) {
    return '源端库为 v' + version + '，模拟盘规则和批次未随库保存。请先在源端备份并完成 v8 升级，再用新快照预检';
  }
  if (version > store.SCHEMA_VERSION) throw new Error('源端库版本高于本机，请先对齐版本');
  if (!summary.paper.embedded) throw new Error('源端快照缺少随库模拟盘规则，已停止切换');
  const {drift} = store.schemaStatus(file);
  if (drift.missingTables.length || drift.missingColumns.length
      || STABLE_TABLES.some(k=>!Number.isInteger(summary.tables[k]) || summary.tables[k]<0)) {
    throw new Error('源端快照结构不完整，已停止切换');
  }
  return '';
}

const SCRIPT_FILES = [
  'scripts/role-agent.mjs',
  'scripts/writer-authority.mjs',
  'src/lib/writer-authority.js',
  'src/lib/witness.js',
  'src/lib/witness-host.js',
  'src/lib/switch-decision.js',
  'scripts/standby-db.mjs',
  'scripts/recovery-check.mjs',
  'scripts/tunnel-guard.sh',
  'scripts/watchdog-guard.sh',
  'scripts/pull-nas-snapshots.sh',
  'scripts/pull-smb.py',
  'scripts/push-smb.py',
  'scripts/sync-nas.sh',
  'scripts/pull-smb-requirements.txt',
  'scripts/db-counts.mjs',
  'scripts/install-role-guards.sh',
];

/**
 * 双向 10 步，权重合计 100。
 * 顺序上的硬约束（测试会断言）：
 *   snapshot 在 stop-active 之前（先在运行中做一次完整性预检）；
 *   stop-active 在 install-db 之前（源侧冻结后再取正式快照、再装库）；
 *   install-db 在 verify-db 之前；verify-db 在 promote 之前；
 *   promote（写 role=active）在 public 之前（守卫看到 active 才放行隧道）。
 */
const STEPS_BY_TARGET = {
  nas: [
    { id: 'preflight', label: '检查两侧连通性与当前角色', weight: 8 },
    { id: 'code', label: '对齐 NAS 代码版本', weight: 10 },
    { id: 'snapshot', label: '取 iMac 最新数据库快照并校验', weight: 12 },
    { id: 'stop-active', label: '停 iMac 隧道与容器并切为备机', weight: 8 },
    { id: 'install-db', label: '把数据库安装到 NAS', weight: 14 },
    { id: 'verify-db', label: '核对 NAS 数据库结构与行数', weight: 12 },
    { id: 'promote', label: '写角色并拉起 NAS 隧道', weight: 10 },
    { id: 'public', label: '公网核对（instance / 版本）', weight: 12 },
    { id: 'guards', label: '安装两侧守卫与每日备份', weight: 8 },
    { id: 'finish', label: '记录切换结果', weight: 6 },
  ],
  imac: [
    { id: 'preflight', label: '检查两侧连通性与当前角色', weight: 8 },
    { id: 'code', label: '对齐 iMac 代码版本', weight: 10 },
    { id: 'snapshot', label: '取 NAS 最新数据库快照并校验', weight: 12 },
    { id: 'stop-active', label: '停 NAS 隧道与服务并切为备机', weight: 8 },
    { id: 'install-db', label: '把数据库安装到 iMac', weight: 14 },
    { id: 'verify-db', label: '核对 iMac 数据库结构与行数', weight: 12 },
    { id: 'promote', label: '写角色并拉起 iMac 隧道', weight: 10 },
    { id: 'public', label: '公网核对（instance / 版本）', weight: 12 },
    { id: 'guards', label: '安装两侧守卫与快照任务', weight: 8 },
    { id: 'finish', label: '记录切换结果', weight: 6 },
  ],
};

const STEPS_INSTALL = [
  { id: 'preflight', label: '检查两侧连通性与当前角色', weight: 20 },
  { id: 'upload', label: '上传守卫脚本到两侧', weight: 30 },
  { id: 'install', label: '安装 / 刷新两侧守卫与代理', weight: 30 },
  { id: 'verify', label: '回读校验角色与守卫状态', weight: 20 },
];

function httpError(message, status) {
  return Object.assign(new Error(message), { status });
}

/**
 * 构造「用 node -e 把 JSON 原子写到远端」的命令。
 *
 * 2026-12-05 的 bug：内联脚本把 argv 用错（把 base64 当成目标文件名、
 * `Buffer.from(undefined)` 直接抛 TypeError），于是「保存容错配置」只写了本机、
 * 推不到两侧 —— 界面上那句 `… / Node.js v24.23.0` 就是它崩溃的尾巴。
 * 现在参数顺序固定：argv[1] = 目标文件（先写 .tmp 再 mv），argv[2] = base64 内容。
 * 抽成模块级纯函数是为了能用本机 node 直接跑一遍做回归测试（见 test/switchover.test.mjs）。
 */
function buildWriteJsonCommand(nodePath, remotePath, data) {
  const b64 = Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8').toString('base64');
  const js = 'const fs=require("fs"),path=require("path");const out=process.argv[1];'
    + 'fs.mkdirSync(path.dirname(out),{recursive:true});'
    + 'fs.writeFileSync(out,Buffer.from(process.argv[2],"base64"))';
  return {
    b64,
    js,
    cmd: `${nodePath} -e '${js}' ${remotePath}.tmp '${b64}' && mv ${remotePath}.tmp ${remotePath} && echo JSON_OK`,
  };
}

/**
 * 应用状态判定（纯函数，便于单测）。
 *   up      ：docker inspect=true / systemd active / docker ps -a 状态以 Up 开头
 *   stopped ：false、inactive、dead、exited、failed，或 docker ps -a 拿到了状态行
 *   unknown ：SSH 通了但完全读不到应用信息（例如命令不存在）
 * 备机（standby）容器停着是设计状态，必须判成 stopped，不能判成 unknown，
 * 否则后台会显示成「探测失败」，让人以为预检坏了。
 */
function classifyAppState(appRaw, appDetail) {
  const raw = String(appRaw == null ? '' : appRaw).trim();
  const detail = String(appDetail == null ? '' : appDetail).trim();
  if (/^(true|active)$/i.test(raw) || /^Up\b/i.test(detail)) return 'up';
  if (/^(false|inactive|dead|exited|failed)$/i.test(raw) || Boolean(detail)) return 'stopped';
  return 'unknown';
}

// 备机登录后 launchd 仍会加载守卫，守卫检查角色后退出。仅在任务空闲或
// 已卸载且 pgrep 明确没有找到进程时，才允许把这台机器当作隧道已停止。
function classifyMacTunnel(state, processCode) {
  if (state === 'running' || processCode === '0') return 'running';
  if (processCode === '1' && ['not running', 'waiting', 'unloaded'].includes(state)) return 'stopped';
  return 'unknown';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function createSwitchover(options = {}) {
  const rootDir = options.rootDir || path.join(__dirname, '..', '..');
  const localVersion = options.version || '';
  const deployToNas = options.deployToNas || null;
  const deployToImac = options.deployToImac || null;
  const env = options.env || process.env;

  const supported = process.platform === 'win32';

  const localDataDir = path.join(rootDir, 'data');
  const configFile = path.join(localDataDir, String(env.GP_SWITCH_CONFIG || 'switch-config.json'));
  const stateFile = path.join(localDataDir, String(env.GP_SWITCH_STATE || 'switch-state.json'));
  const tmpDirBase = path.join(os.tmpdir(), 'gp-switch');

  const sides = {
    nas: {
      name: 'nas',
      label: 'NAS',
      host: env.GP_NAS_HOST || '192.168.31.175',
      user: env.GP_NAS_USER || 'root',
      keyPath: env.GP_NAS_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519_minas'),
      gpDir: env.GP_NAS_DIR || '/data/gp',
      node: env.GP_NAS_NODE || '/data/node24/bin/node',
      appUnit: 'gp-terminal',
      tunnelUnit: 'gp-tunnel',
      scpLegacy: true,          // NAS 是 BusyBox，没有 sftp-server
      kind: 'linux',
    },
    imac: {
      name: 'imac',
      label: 'iMac',
      host: env.GP_IMAC_HOST || '192.168.31.59',
      user: env.GP_IMAC_USER || 'meng-haibo',
      keyPath: env.GP_IMAC_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519_imac'),
      gpDir: env.GP_IMAC_DIR || `/Users/${env.GP_IMAC_USER || 'meng-haibo'}/gp`,
      node: env.GP_IMAC_NODE || '/usr/local/node24/bin/node',
      appUnit: 'gp-terminal',
      tunnelLabel: 'com.gp.tunnel',
      watchdogLabel: 'com.gp.watchdog',
      failoverLabel: 'com.gp.failover',
      scpLegacy: false,
      kind: 'darwin',
    },
  };
  for (const side of Object.values(sides)) side.dataDir = env[`GP_${side.name.toUpperCase()}_DATA`] || `${side.gpDir}/data`;

  function peerUrl(name) {
    const peer = sides[name==='nas'?'imac':'nas'].host;
    if (!/^[a-zA-Z0-9.-]+$/.test(peer)) throw new Error('对端局域网主机名非法');
    return 'http://'+peer+':'+APPS_PORT+'/api/health';
  }
  function sideConfig(cfg, name) {
    return {...cfg,failover:{...cfg.failover,peerLocalUrl:peerUrl(name)}};
  }
  async function commandWriter(name,args) {
    const side=sides[name];
    if (!args.every(a=>/^[A-Za-z0-9._-]+$/.test(String(a)))) throw new Error('交接参数无效');
    const res=await ssh(name,'cd '+side.gpDir+' && '+side.node+' scripts/writer-authority.mjs '
      +[args[0],name,...args.slice(1)].join(' '),{timeoutMs:45000});
    const obj=extractJsonObject(res.output);
    if (!res.ok || !obj) throw new Error(side.label+' 写入许可核验失败，请核对两侧状态与交接任务');
    return obj;
  }
  async function ensureOwner(name) {
    const [owner,backup]=await Promise.all([commandWriter(name,['status']), commandWriter(name==='nas'?'imac':'nas',['status'])]);
    return writer.assertPair(owner,backup,name);
  }

  const manager=require('./witness-admin');
  const control=manager.create({data:localDataDir});
  let controlling=false;
  let reading=null;
  async function queryWitness(action,revision) {
    if (!supported) {
      try { return await (action==='status' ? control.status() : control.execute(action,revision)); }
      catch (e) { if (e.status) throw e; throw httpError('本机仲裁状态暂不可读，请检查策略与守卫',503); }
    }
    const nas=sides.nas;
    if (!fs.existsSync(nas.keyPath)) {
      if (action==='status') return {configured:false,unavailable:true,at:Date.now()};
      throw httpError('本机未接入 NAS',503);
    }
    const cmd='cd '+nas.gpDir+' && '+nas.node+' --no-warnings scripts/witness-admin.mjs '
      +(action==='status'?'status':action+' '+revision);
    const args=sshArgs(nas,cmd).map(v=>v==='StrictHostKeyChecking=accept-new'?'StrictHostKeyChecking=yes':v);
    const response=await run(['ssh',...args],{timeoutMs:35000});
    const line=String(response.output).split(/\r?\n/).find(x=>x.startsWith('GP_WITNESS '));
    let data=null;
    try { if (line) data=JSON.parse(line.slice('GP_WITNESS '.length)); } catch {}
    if (data?.error==='conflict') throw httpError('状态变化或操作进行中，请刷新后复核',409);
    if (!response.ok || !data || data.error) throw httpError('NAS 仲裁管理不可用，请核验设备连接或服务版本',503);
    return data;
  }
  async function witnessStatus() {
    if (!reading) reading=queryWitness('status').finally(()=>{ reading=null; });
    const data=await reading;
    return {...data,busy:busy().running || deployRunning() || env.GP_SWITCH_DISABLE==='1'};
  }
  async function witnessControl(action,revision) {
    if (!manager.actions.includes(action) || !require('./witness').validHash(revision))
      throw httpError('无效的仲裁动作或状态标记',400);
    if (env.GP_SWITCH_DISABLE==='1') throw httpError('主备操作已禁用',503);
    assertIdle();
    if (deployRunning()) throw httpError('正在部署，请稍后操作',409);
    controlling=true;
    try { return await queryWitness(action,revision); }
    finally { controlling=false; }
  }

  /** 当前（或最近一次）任务 */
  let job = null;
  let infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
  let publicCache = { at: 0, data: null };
  let configCache = { at: 0, data: null };
  let lastSwitch = readJsonFile(stateFile, null);

  /* ---------------- 本地小工具 ---------------- */

  function readJsonFile(file, fallback) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch {
      return fallback;
    }
  }

  function writeLocalJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, file);
      return true;
    } catch {
      return false;
    }
  }

  function loadConfig() {
    const now = Date.now();
    if (configCache.data && now - configCache.at < 10000) return configCache.data;
    const raw = readJsonFile(configFile, null);
    const cfg = decision.normalizeConfig(raw);
    configCache = { at: now, data: cfg };
    return cfg;
  }

  function publicUrl() {
    return loadConfig().failover.publicUrl || decision.DEFAULT_PUBLIC_URL;
  }

  let seqLog = 0;
  let tmpDir = null;
  function getTmpDir() {
    if (tmpDir) return tmpDir;
    tmpDir = path.join(tmpDirBase);
    fs.mkdirSync(tmpDir, { recursive: true });
    return tmpDir;
  }

  /* ---------------- 子进程：输出重定向到文件，避免管道 ---------------- */

  function run(argv, opts = {}) {
    const { cwd, timeoutMs = 120000, onLine } = opts;
    return new Promise((resolve) => {
      const logPath = path.join(getTmpDir(), `step-${Date.now()}-${(seqLog += 1)}.log`);
      let fd = null;
      try {
        fs.writeFileSync(logPath, '');
        fd = fs.openSync(logPath, 'a');
      } catch (err) {
        resolve({ ok: false, code: 'tmp_error', output: String(err && err.message), timedOut: false });
        return;
      }
      let child = null;
      let tailTimer = null;
      let hardTimer = null;
      let seenLines = 0;
      let timedOut = false;
      let done = false;

      function collect() {
        let text;
        try { text = fs.readFileSync(logPath, 'utf8'); } catch { return; }
        const lines = text.split(/\r?\n/);
        const upto = lines.length - 1; // 最后一行可能还没写完
        for (let i = seenLines; i < upto; i += 1) {
          if (lines[i] && onLine) onLine(lines[i]);
        }
        if (upto > seenLines) seenLines = upto;
      }

      function finish(code) {
        if (done) return;
        done = true;
        if (tailTimer) clearInterval(tailTimer);
        if (hardTimer) clearTimeout(hardTimer);
        collect();
        try { fs.closeSync(fd); } catch { /* 已关闭 */ }
        let output = '';
        try { output = fs.readFileSync(logPath, 'utf8'); } catch { output = ''; }
        try { fs.unlinkSync(logPath); } catch { /* 临时文件删不掉就算 */ }
        resolve({ ok: code === 0 && !timedOut, code: timedOut ? 'timeout' : code, output, timedOut });
      }

      try {
        child = spawn(argv[0], argv.slice(1), {
          cwd,
          windowsHide: true,
          stdio: ['ignore', fd, fd], // 关键：不用管道
        });
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* 忽略 */ }
        resolve({ ok: false, code: 'spawn_error', output: String(err && err.message), timedOut: false });
        return;
      }

      child.on('error', (err) => {
        try {
          const fdErr = fs.openSync(logPath, 'a');
          fs.writeSync(fdErr, `[spawn 失败] ${err && err.code ? err.code : ''} ${err && err.message ? err.message : ''}\n`);
          fs.closeSync(fdErr);
        } catch { /* 只靠退出码 */ }
        finish(-1);
      });
      child.on('close', (code) => finish(code));
      tailTimer = setInterval(collect, 400);
      hardTimer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* 进程可能已退出 */ }
      }, timeoutMs);
    });
  }

  /* ---------------- 远端命令 ---------------- */

  function sshArgs(side, remoteCmd) {
    const args = [
      '-i', side.keyPath,
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=12',
    ];
    if (side.kind === 'darwin') args.push('-o', 'IdentitiesOnly=yes');
    args.push(`${side.user}@${side.host}`, remoteCmd);
    return args;
  }

  function ssh(sideName, remoteCmd, opts = {}) {
    const side = sides[sideName];
    if (!side) return Promise.resolve({ ok: false, code: 'no_side', output: '未知目标', timedOut: false });
    return run(['ssh', ...sshArgs(side, remoteCmd)], opts);
  }

  function scpOptions(side, legacy) {
    const args = ['-i', side.keyPath, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
    if (side.kind === 'darwin') args.push('-o', 'IdentitiesOnly=yes');
    if (legacy) args.push('-O');
    return args;
  }

  /** NAS 需要 -O 旧协议，失败再退回默认（与 nas-deploy 一致） */
  async function scp(sideName, from, to, opts = {}) {
    const side = sides[sideName];
    const timeoutMs = opts.timeoutMs || 240000;
    const first = side.scpLegacy ? true : false;
    let res = await run(['scp', ...scpOptions(side, first), from, to], { timeoutMs, onLine: opts.onLine });
    if (!res.ok && side.scpLegacy) {
      res = await run(['scp', ...scpOptions(side, false), from, to], { timeoutMs, onLine: opts.onLine });
    }
    return res;
  }

  function tailLines(output, count = 4) {
    return String(output || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-count);
  }

  /**
   * 把 JSON 原子写到远端（用 node 写，避免 shell 引用地狱）。
   * base64 只含 [A-Za-z0-9+/=]，单引号包住即可，两侧 shell 都能吃。
   */
  async function writeRemoteJson(sideName, remotePath, data) {
    const side = sides[sideName];
    const { cmd } = buildWriteJsonCommand(side.node, remotePath, data);
    const res = await ssh(sideName, cmd, { timeoutMs: 30000 });
    const ok = /JSON_OK/.test(String(res.output || ''));
    return {
      ok,
      output: String(res.output || ''),
      message: ok ? '已写入' : (tailLines(res.output, 2).join(' / ') || '写入失败（node 执行异常）'),
    };
  }

  /* ---------------- 任务日志 / 步骤 ---------------- */

  function stepsOf(target) {
    return target === 'imac' ? STEPS_BY_TARGET.imac : STEPS_BY_TARGET.nas;
  }

  function pushLog(level, text) {
    if (!job) return;
    job.seq += 1;
    job.log.push({ seq: job.seq, at: Date.now(), level, text: String(text).slice(0, 400) });
    if (job.log.length > LOG_LIMIT) job.log.splice(0, job.log.length - LOG_LIMIT);
  }

  function setStep(id, status, detail) {
    if (!job) return;
    const steps = job.steps;
    const idx = steps.findIndex((s) => s.id === id);
    if (idx < 0) return;
    job.stepIndex = idx;
    job.current = id;
    steps[idx].status = status; // pending / running / done / failed
    if (detail) steps[idx].detail = String(detail).slice(0, 200);
    let base = 0;
    for (let i = 0; i < steps.length; i += 1) {
      if (i < idx) base += steps[i].weight;
      else if (i === idx && status === 'done') base += steps[i].weight;
    }
    if (status === 'running') job.basePercent = base;
    job.percent = Math.min(100, base);
  }

  function newJob(kind, target, dryRun) {
    const steps = kind === 'install' ? STEPS_INSTALL : stepsOf(target);
    return {
      id: `sw-${Date.now().toString(36)}`,
      kind,
      target: target || '',
      dryRun: Boolean(dryRun),
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      percent: 0,
      basePercent: 0,
      stepIndex: 0,
      current: '',
      error: '',
      seq: 0,
      log: [],
      steps: steps.map((s) => ({ id: s.id, label: s.label, weight: s.weight, status: 'pending', detail: '' })),
    };
  }

  function writeLastSwitch(next) {
    lastSwitch = next;
    writeLocalJson(stateFile, next);
  }

  /**
   * 本地留痕：预检/切换的结果（含失败原因）追加到 data/switch-jobs.log。
   * 任务对象只存在内存里，页面一刷新或服务一重启就再也查不到「刚才为什么失败」，
   * 排障时只能靠猜。保留最近 50 条，纯本地、不上传。
   */
  function appendJobLog(entry) {
    try {
      fs.mkdirSync(localDataDir, { recursive: true });
      const file = path.join(localDataDir, 'switch-jobs.log');
      fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
      const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (rows.length > 50) fs.writeFileSync(file, `${rows.slice(-50).join('\n')}\n`, 'utf8');
    } catch { /* 留痕失败不影响主流程 */ }
  }

  /* ---------------- 状态探测：两侧 / 公网 ---------------- */

  function factsCommand(side) {
    const d = side.dataDir;
    const g = side.gpDir;
    const isMac = side.kind === 'darwin';
    if (isMac) {
      return [
        'echo PF_OK',
        `echo WRITER=$(cd ${g} && ${side.node} scripts/writer-authority.mjs status ${side.name} 2>/dev/null)`,
        `echo ROLE=$(cat ${d}/switch/role.json 2>/dev/null | tr -d '\\n\\r')`,
        `echo APP=$(/usr/local/bin/docker inspect -f '{{.State.Running}}' ${side.appUnit} 2>/dev/null || echo missing)`,
        // -a：备机容器本来就应该停着，用 -a 才能拿到「Exited (0) …」这种状态说明，
        // 否则备机的应用状态在后台只会显示成了「unknown」，看着像探测失败。
        `echo APPD=$(/usr/local/bin/docker ps -a --filter name='^${side.appUnit}$' --format '{{.Status}}' 2>/dev/null | head -1)`,
        `echo IMG=$(/usr/local/bin/docker inspect -f '{{.Config.Image}}' ${side.appUnit} 2>/dev/null || echo -)`,
        `jobInfo=$(/bin/launchctl print gui/$(id -u)/${side.tunnelLabel} 2>/dev/null); jobRc=$?`,
        // launchctl 找不到该服务时返回 113。其他错误不视为已停止。
        'if [ "$jobRc" = 113 ]; then echo TUN=unloaded; elif [ "$jobRc" = 0 ]; then '
          + `echo TUN="$(printf '%s\\n' "$jobInfo" | sed -n 's/^[[:space:]]*state = //p' | head -1)"; else echo TUN=unknown; fi`,
        '/usr/bin/pgrep -x cloudflared >/dev/null 2>&1; echo CFRC=$?',
        `echo VER=$(grep -m1 '"version"' ${g}/package.json 2>/dev/null | sed 's/.*"version"[[:space:]]*:[[:space:]]*"//; s/".*//')`,
        `echo DBSZ=$(stat -f %z ${d}/gp.sqlite 2>/dev/null)`,
        `echo DBMT=$(stat -f %m ${d}/gp.sqlite 2>/dev/null)`,
        `echo WALSZ=$(stat -f %z ${d}/gp.sqlite-wal 2>/dev/null)`,
        `echo AGENT=$(test -f ${g}/scripts/role-agent.mjs && echo 1 || echo 0)`,
        `echo GUARDT=$(grep -c tunnel-guard ~/Library/LaunchAgents/${side.tunnelLabel}.plist 2>/dev/null)`,
        `echo GUARDW=$(grep -c watchdog-guard ~/Library/LaunchAgents/${side.watchdogLabel}.plist 2>/dev/null)`,
        `echo AGENTRUN=$(launchctl print gui/$(id -u)/${side.failoverLabel} >/dev/null 2>&1 && echo 1 || echo 0)`,
        'echo BKTIMER=n/a',
        `SNAP=$(ls -1t ${g}/backup/from-nas/gp-*.sqlite 2>/dev/null | head -1); echo SNAP=$SNAP; echo SNAPMT=$(stat -f %m "$SNAP" 2>/dev/null)`,
        `echo HEALTH=$(curl -s --max-time 3 http://127.0.0.1:${APPS_PORT}/api/health | tr -d '\\n\\r')`,
        `tail -n 5 ${d}/switch/events.jsonl 2>/dev/null | sed 's/^/EV=/'`,
        'echo PF_END',
      ].join('; ');
    }
    return [
      'echo PF_OK',
      `echo WRITER=$(cd ${g} && ${side.node} scripts/writer-authority.mjs status ${side.name} 2>/dev/null)`,
      `echo ROLE=$(cat ${d}/switch/role.json 2>/dev/null | tr -d '\\n\\r')`,
      `echo APP=$(systemctl is-active ${side.appUnit} 2>/dev/null)`,
      `echo APPD=$(systemctl show -p SubState --value ${side.appUnit} 2>/dev/null)`,
      'echo IMG=-',
      `echo TUN=$(systemctl is-active ${side.tunnelUnit} 2>/dev/null)`,
      `echo TUNEN=$(systemctl is-enabled ${side.tunnelUnit} 2>/dev/null)`,
      `echo VER=$(grep -m1 '"version"' ${g}/package.json 2>/dev/null | sed 's/.*"version"[[:space:]]*:[[:space:]]*"//; s/".*//')`,
      `echo DBSZ=$(stat -c %s ${d}/gp.sqlite 2>/dev/null)`,
      `echo DBMT=$(stat -c %Y ${d}/gp.sqlite 2>/dev/null)`,
      `echo WALSZ=$(stat -c %s ${d}/gp.sqlite-wal 2>/dev/null)`,
      `echo AGENT=$(test -f ${g}/scripts/role-agent.mjs && echo 1 || echo 0)`,
      `echo GUARDT=$(grep -c tunnel-guard /etc/systemd/system/${side.tunnelUnit}.service 2>/dev/null)`,
      `echo GUARDW=$(test -f ${g}/scripts/watchdog-guard.sh && echo 1 || echo 0)`,
      `echo AGENTRUN=$(systemctl is-enabled gp-failover.timer 2>/dev/null)`,
      `echo BKTIMER=$(systemctl is-active gp-data-backup.timer 2>/dev/null)`,
      `SNAP=$(ls -1t ${d}/switch/snapshots/gp-*.sqlite 2>/dev/null | head -1); echo SNAP=$SNAP; echo SNAPMT=$(stat -c %Y "$SNAP" 2>/dev/null)`,
      `SNAP2=$(ls -1t ${d}/bridge-backup/gp-*.sqlite 2>/dev/null | head -1); echo SNAP2=$SNAP2; echo SNAP2MT=$(stat -c %Y "$SNAP2" 2>/dev/null)`,
      `echo HEALTH=$(curl -s --max-time 3 http://127.0.0.1:${APPS_PORT}/api/health | tr -d '\\n\\r')`,
      `tail -n 5 ${d}/switch/events.jsonl 2>/dev/null | sed 's/^/EV=/'`,
      'echo PF_END',
    ].join('; ');
  }

  function parseFacts(output) {
    const map = {};
    const events = [];
    for (const raw of String(output || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1];
      const value = m[2];
      if (key === 'EV') {
        try { events.push(JSON.parse(value)); } catch { /* 坏行忽略 */ }
        continue;
      }
      map[key] = value;
    }
    return { map, events };
  }

  function parseHealth(text) {
    // 远端 curl 的输出理论上只有 JSON，但 ssh 会把 stderr 一起带回来（例如 Node 的
    // ExperimentalWarning），所以用 extractJsonObject 抠出对象，避免误判「健康检查失败」。
    const parsed = extractJsonObject(text);
    return decision.normalizeHealth(parsed);
  }

  function asNum(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }

  /** 探测一侧：角色、版本、应用、隧道、库、快照、守卫、事件 */
  async function probeSide(sideName, { force = false } = {}) {
    const side = sides[sideName];
    const cache = infoCache[sideName];
    const now = Date.now();
    if (!force && cache.data && now - cache.at < INFO_TTL) return cache.data;

    const res = await ssh(sideName, factsCommand(side), { timeoutMs: 40000 });
    const out = String(res.output || '');
    const reachable = /PF_END/.test(out);
    if (!reachable) {
      const data = {
        instance: side.name,
        reachable: false,
        role: 'unknown',
        priority: decision.defaultPriority(side.name),
        switchAt: 0,
        roleChangedAt: 0,
        version: '',
        app: { state: 'unknown', detail: res.timedOut ? 'SSH 超时' : 'SSH 失败' },
        rawTail: tailLines(out, 3).join(' / ').slice(0, 300),
        tunnel: { state: 'unknown', detail: '' },
        db: { at: 0, sizeBytes: 0, walBytes: 0, ageSec: null },
        snapshot: { name: '', ageSec: null },
        guards: { tunnel: false, watchdog: false, agent: false },
        backupTimer: { state: 'unknown' },
        events: [],
        checkedAt: now,
      };
      infoCache[sideName] = { at: now, data };
      return data;
    }

    const { map, events } = parseFacts(out);
    const role = decision.readRoleText(map.ROLE || '');
    const appRaw = String(map.APP || '').trim();
    const appDetail = String(map.APPD || '').trim();
    const appState = classifyAppState(appRaw, appDetail);
    const appRunning = appState === 'up';
    const appStopped = appState === 'stopped';
    const tunnelState = side.kind === 'darwin' ? classifyMacTunnel(map.TUN, map.CFRC)
      : /^(active|running)$/i.test(String(map.TUN || '')) ? 'running' : 'stopped';
    const dbAt = asNum(map.DBMT) * 1000;
    const measured = (file,mtime) => {
      const ts = asNum(mtime) * 1000;
      return ts <= now+60000 ? decision.snapshotTime(path.basename(file || ''),ts) : 0;
    };
    const snapAt = measured(map.SNAP,map.SNAPMT);
    const snap2At = measured(map.SNAP2,map.SNAP2MT);
    // 备机本地旧库的快照不代表主机已同步。
    const useSnap2 = side.name === 'nas' && role.role === 'standby' ? true : snap2At > snapAt;
    const data = {
      instance: side.name,
      reachable: true,
      role: role.role,
      priority: role.priority,
      switchAt: role.switchAt,
      roleChangedAt: role.roleChangedAt,
      roleReason: role.reason,
      version: String(map.VER || '').trim(),
      writer: extractJsonObject(map.WRITER||'') || null,
      app: {
        state: appRunning ? 'up' : (appStopped ? 'stopped' : 'unknown'),
        detail: [appDetail, String(map.IMG || '').trim()].filter(Boolean).join(' · '),
      },
      tunnel: {
        state: tunnelState,
        detail: side.kind === 'linux' ? `enabled=${String(map.TUNEN || '?').trim()}` : `launchd=${map.TUN || 'unknown'}`,
      },
      db: {
        at: dbAt,
        sizeBytes: asNum(map.DBSZ),
        walBytes: asNum(map.WALSZ),
        ageSec: dbAt > 0 ? Math.max(0, Math.round((now - dbAt) / 1000)) : null,
      },
      snapshot: {
        name: path.basename((useSnap2 ? String(map.SNAP2 || '') : String(map.SNAP || '')).trim()),
        ageSec: (useSnap2 ? snap2At : snapAt) > 0 ? Math.max(0, Math.round((now - (useSnap2 ? snap2At : snapAt)) / 1000)) : null,
      },
      guards: {
        tunnel: asNum(map.GUARDT) > 0,
        watchdog: asNum(map.GUARDW) > 0,
        agent: /^(enabled|1)$/i.test(String(map.AGENTRUN || '')),
      },
      backupTimer: { state: String(map.BKTIMER || 'unknown').trim() || 'unknown' },
      events: events.slice(-5),
      checkedAt: now,
    };
    infoCache[sideName] = { at: now, data };
    return data;
  }

  /**
   * 带一次重试的探测。
   * 预检第一步最怕「一次 SSH 抖动就把整个预检判死」：iMac 待机休眠、sshd 瞬时拒绝、
   * 家里 Wi-Fi 掉一下，都会让单次探测返回 reachable=false。这里失败后隔 1.2 秒再探
   * 一次，两次都失败才算真的连不上，并把 ssh 的原始输出尾部带进错误信息。
   */
  async function probeSideRetry(sideName, { force = true } = {}) {
    const first = await probeSide(sideName, { force });
    if (first.reachable) return { info: first, attempts: 1 };
    await sleep(1200);
    const second = await probeSide(sideName, { force: true });
    return { info: second, attempts: 2 };
  }

  /** 探测公网 /api/health（容错仲裁的唯一外部依据） */
  async function probePublic({ force = false } = {}) {
    const now = Date.now();
    if (!force && publicCache.data && now - publicCache.at < 8000) return publicCache.data;
    const url = publicUrl();
    const startedAt = Date.now();
    let health = decision.normalizeHealth(null);
    let latencyMs = 0;
    let error = '';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PUBLIC_TIMEOUT_MS);
      const res = await fetch(url, { signal: controller.signal, headers: { 'cache-control': 'no-cache' } });
      const text = await res.text();
      clearTimeout(timer);
      latencyMs = Date.now() - startedAt;
      if (res.ok) health = parseHealth(text);
      else error = `HTTP ${res.status}`;
    } catch (err) {
      latencyMs = Date.now() - startedAt;
      error = err && err.name === 'AbortError' ? '超时' : String((err && err.message) || err).slice(0, 160);
    }
    const data = { ...health, latencyMs, checkedAt: now, url, error };
    publicCache = { at: now, data };
    return data;
  }

  /** 两侧 + 公网一起探测（后台「当前线上」卡片用） */
  async function probeAll({ force = true } = {}) {
    const [imac, nas, pub] = await Promise.all([
      probeSide('imac', { force }),
      probeSide('nas', { force }),
      probePublic({ force }),
    ]);
    return { imac, nas, public: pub };
  }

  /* ---------------- 冲突检测 ---------------- */

  function conflictsOf({ sidesInfo, pub }) {
    const extra=[];
    if (sidesInfo.nas?.reachable && sidesInfo.imac?.reachable) {
      try {
        const active=sidesInfo.nas.role==='active'?'nas':'imac';
        writer.assertPair(sidesInfo[active].writer,sidesInfo[active==='nas'?'imac':'nas'].writer,active);
      } catch (e) { extra.push({level:'error',code:'WRITER',text:e.message}); }
      for (const node of ['imac','nas']) {
        const grant=sidesInfo[node].writer;
        if (grant?.peerUrl!==peerUrl(node) || !grant?.fresh) extra.push({level:'warn', code:'PEER_'+node,text:sides[node].label+' 的局域网互检或快照时效检查未正确配置'});
      }
    }
    return extra.concat(decision.detectConflicts({
      sides: sidesInfo,
      publicHealth: pub,
      localVersion,
      config: loadConfig(),
      now: Date.now(),
    }));
  }

  /* ---------------- 部署引擎联动（代码对齐） ---------------- */

  function deployEngine(sideName) {
    return sideName === 'nas' ? deployToNas : deployToImac;
  }

  function deployRunning() {
    for (const engine of [deployToNas, deployToImac]) {
      if (!engine || typeof engine.snapshot !== 'function') continue;
      try {
        const snap = engine.snapshot();
        if (snap && snap.job && snap.job.status === 'running') return true;
      } catch { /* 引擎状态读不到就当我没在跑 */ }
    }
    return false;
  }

  /** 复用「部署到 NAS / iMac」引擎推一次代码，并把进度映射到 code 步 */
  async function runDeployFor(sideName) {
    const engine = deployEngine(sideName);
    if (!engine) throw new Error('部署引擎不可用（本机后台未注入 deployToNas/deployToImac）');
    const step = job.steps.find((s) => s.id === 'code');
    const base = job.basePercent;
    const weight = step ? step.weight : 10;
    pushLog('info', `启动「部署到 ${sides[sideName].label}」，等它跑完（最多 20 分钟）…`);
    engine.start();
    const deadline = Date.now() + DEPLOY_WAIT_MS;
    let lastPct = -1;
    let lastSeq = 0;
    for (;;) {
      await sleep(1200);
      const snap = engine.snapshot();
      const dJob = snap && snap.job;
      if (!dJob) throw new Error('部署任务丢失（引擎没有返回 job）');
      const pct = Math.max(0, Math.min(100, asNum(dJob.percent)));
      job.percent = Math.min(99, Math.round(base + (weight * pct) / 100));
      if (pct !== lastPct && pct % 10 === 0) {
        pushLog('info', `部署进度 ${pct}%${dJob.current ? ` · ${dJob.current}` : ''}`);
        lastPct = pct;
      }
      for (const entry of (dJob.log || [])) {
        if (entry.seq <= lastSeq) continue;
        lastSeq = entry.seq;
        if (entry.level === 'error' || entry.level === 'warn') pushLog(entry.level, entry.text);
      }
      if (dJob.status === 'success') {
        pushLog('info', `部署完成：${sides[sideName].label} 已到 ${snap.localVersion || localVersion}`);
        return { version: snap.localVersion || localVersion, image: snap.imac && snap.imac.image };
      }
      if (dJob.status === 'failed') {
        throw new Error(`部署到 ${sides[sideName].label} 失败：${dJob.error || '未知原因'}`);
      }
      if (Date.now() > deadline) throw new Error(`部署到 ${sides[sideName].label} 超时（20 分钟）`);
    }
  }

  /**
   * 从可能混入杂音的文本里抠出一个 JSON 对象。
   * 背景（2026-12-05 线上踩到）：run() 把子进程的 stdout 和 stderr 写进**同一个文件**
   * （DSH 沙箱下不能用管道），而 Node 24 首次 require('node:sqlite') 会往 stderr 打
   * `ExperimentalWarning: SQLite is an experimental feature…`。于是「JSON + 警告」
   * 拼在一起，JSON.parse 整段就会报 "Unexpected non-whitespace character"。
   * 这里改成：先整段试；不行就从第一个 '{' 开始做括号配平，抠出第一个完整对象。
   * 字符串里的括号与转义会被跳过，所以不会把 JSON 内容截断。
   */
  function extractJsonObject(text) {
    const raw = String(text || '');
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try { return JSON.parse(trimmed); } catch { /* 继续按括号配平找 */ }
    const start = raw.indexOf('{');
    if (start < 0) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(raw.slice(start, i + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  /* ---------------- 数据库快照 / 校验 / 安装 ---------------- */

  /**
   * 本机校验一个 sqlite 快照：完整性 + 版本 + 逐表行数。
   *
   * 结果**写到文件**再读（不依赖 stdout）：node:sqlite 的 ExperimentalWarning 走 stderr，
   * 而 stderr 与 stdout 共用同一个捕获文件，直接从 stdout 解析必然被污染。
   * 写文件 + extractJsonObject 双保险：警告出现在前面、后面、还是同一行都不影响。
   */
  async function verifyLocalDb(file) {
    const outFile = path.join(getTmpDir(), `verify-${Date.now()}-${(seqLog += 1)}.json`);
    try { fs.unlinkSync(outFile); } catch { /* 不存在 */ }
    // 用 node -e 内联一段只读检查：不依赖 scripts/db-counts.mjs 是否已部署到目标侧
    const code = [
      'const fs=require("fs");',
      'const{DatabaseSync}=require("node:sqlite");',
      'const d=new DatabaseSync(process.argv[1],{readOnly:true});',
      'd.exec("PRAGMA trusted_schema=OFF");',
      'if(d.prepare("PRAGMA foreign_key_check").get())throw Error("foreign-key-check");',
      'const one=(s)=>{try{return d.prepare(s).get()}catch(e){return null}};',
      'const integrity=(one("PRAGMA integrity_check")||{}).integrity_check||"unknown";',
      'const user_version=(one("PRAGMA user_version")||{}).user_version||0;',
      'const tables={};',
      'const list=d.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ?").all("table","sqlite_%");',
      'for(const row of list){try{tables[row.name]=d.prepare("SELECT COUNT(*) AS c FROM \\""+row.name+"\\"").get().c}catch(e){tables[row.name]=-1}}',
      'fs.writeFileSync(process.argv[2], JSON.stringify({integrity,user_version,tables}));',
    ].join('');
    const res = await run([process.execPath, '-e', code, file, outFile], { timeoutMs: 60000 });

    let parsed = null;
    try {
      parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    } catch {
      parsed = extractJsonObject(res.output);
    }
    try { fs.unlinkSync(outFile); } catch { /* 忽略 */ }

    if (!parsed) {
      const why = res.ok ? '输出不是 JSON' : `子进程退出码 ${res.code}`;
      throw new Error(`本机校验快照失败：${why}${res.output ? `（${tailLines(res.output, 2).join(' / ')}）` : ''}`);
    }
    if (parsed.integrity !== 'ok') throw new Error(`快照完整性检查未通过（${parsed.integrity}）`);
    const stable = {};
    for (const t of STABLE_TABLES) if (Number.isFinite(Number(parsed.tables[t]))) stable[t] = Number(parsed.tables[t]);
    return { integrity: parsed.integrity, userVersion: parsed.user_version, tables: parsed.tables, stable };
  }

  /** 在源侧生成一份一致性快照并拉回本机（VACUUM INTO，运行中也安全） */
  async function takeSnapshot(sideName, tag) {
    const side = sides[sideName];
    // 任务外调用（自检 / 排查）时没有 job，用一个临时 id，避免解引用空对象
    const jobId = job ? job.id : `probe-${Date.now().toString(36)}`;
    const remote = `/tmp/gp-switch-${jobId}-${tag}.sqlite`;
    const cmd = `cd ${side.gpDir} && ${side.node} scripts/backup-sqlite.mjs ${remote} && echo SNAP_OK`;
    pushLog('info', `${side.label}：生成数据库快照（${tag}）…`);
    const local = path.join(getTmpDir(), `${jobId}-${tag}.sqlite`);
    let keep = false;
    try {
      const made = await ssh(sideName, cmd, { timeoutMs: 240000 });
      if (!/SNAP_OK/.test(String(made.output || ''))) {
        throw new Error(`${side.label} 生成数据库快照失败：${tailLines(made.output, 2).join(' / ') || '脚本退出异常'}`);
      }
      const down = await scp(sideName, `${side.user}@${side.host}:${remote}`, local, {
        onLine: (line) => { if (/%/.test(line)) pushLog('info', line); },
      });
      if (!down.ok) throw new Error(`从 ${side.label} 拉取快照失败：${tailLines(down.output, 2).join(' / ')}`);
      const size = fs.statSync(local).size;
      if (!size) throw new Error('拉回来的快照是 0 字节');
      const info = await verifyLocalDb(local);
      const blocker = await inspectSwitchSource(local);
      if (blocker && tag !== 'dry') throw new Error(blocker);
      pushLog('info', `${side.label} 快照完整性通过：${(size / 1024 / 1024).toFixed(2)} MB · schema v${info.userVersion} · users=${info.stable.users}`);
      // 只有正式停写后的独立快照需要用于传输、留存。预检失败或成功都清除临时副本。
      keep = tag === 'frozen';
      return { local, size, info, remote, blocker };
    } finally {
      if (!keep) {
        for (const suffix of ['','-shm','-wal','-journal']) {
          try { fs.unlinkSync(local+suffix); } catch (err) {
            if (err.code!=='ENOENT') pushLog('warn','请检查本机快照临时文件清理结果');
          }
        }
      }
      await ssh(sideName, `rm -f ${remote}`, { timeoutMs: 20000 }).catch(()=>{});
    }
  }

  /** 停应用（两侧语义不同） */
  async function stopApp(sideName) {
    const side = sides[sideName];
    const cmd = side.kind === 'darwin'
      ? `/usr/local/bin/docker stop ${side.appUnit} >/dev/null 2>&1 && /usr/local/bin/docker inspect -f '{{.State.Running}}' ${side.appUnit} | grep -qx false && echo STOP_DONE`
      : `systemctl stop ${side.appUnit} >/dev/null 2>&1 && systemctl show -p ActiveState --value ${side.appUnit} | grep -qx inactive && echo STOP_DONE`;
    const res = await ssh(sideName, cmd, { timeoutMs: 90000 });
    return /STOP_DONE/.test(String(res.output || ''));
  }

  async function startApp(sideName) {
    const side = sides[sideName];
    const cmd = side.kind === 'darwin'
      ? `/usr/local/bin/docker start ${side.appUnit} >/dev/null 2>&1; sleep 3; /usr/local/bin/docker inspect -f '{{.State.Running}}' ${side.appUnit} 2>/dev/null`
      : `systemctl start ${side.appUnit} >/dev/null 2>&1; sleep 3; systemctl is-active ${side.appUnit}`;
    const res = await ssh(sideName, cmd, { timeoutMs: 120000 });
    return /^(true|active)/m.test(String(res.output || '').trim());
  }

  /** 停隧道（源侧降级的第一步；iMac 上必须 bootout，否则 launchd 会立刻重启） */
  async function stopTunnel(sideName) {
    const side = sides[sideName];
    const cmd = side.kind === 'darwin'
      ? `launchctl bootout gui/$(id -u)/${side.tunnelLabel} >/dev/null 2>&1; `
        + `launchctl bootout gui/$(id -u) $HOME/Library/LaunchAgents/${side.tunnelLabel}.plist >/dev/null 2>&1; `
        + 'sleep 2; /usr/bin/pgrep -x cloudflared >/dev/null 2>&1; [ "$?" = 1 ] && echo TUN_STOPPED || echo TUN_NOT_CONFIRMED'
      : `systemctl disable --now ${side.tunnelUnit} >/dev/null 2>&1; sleep 2; `
        + `systemctl is-active ${side.tunnelUnit} 2>/dev/null`;
    const res = await ssh(sideName, cmd, { timeoutMs: 90000 });
    const out = String(res.output || '');
    if (side.kind === 'darwin') return /TUN_STOPPED/.test(out);
    return /^(inactive|failed)$/m.test(out.trim());
  }

  /** 起隧道（目标侧提升的最后一步；守卫会看 role 决定是否真的连） */
  async function startTunnel(sideName) {
    const side = sides[sideName];
    const cmd = side.kind === 'darwin'
      // 已加载的空闲任务需要 kickstart。省略 -k，避免重启已有的连接。
      ? `if /bin/launchctl print gui/$(id -u)/${side.tunnelLabel} >/dev/null 2>&1; then `
        + `/bin/launchctl kickstart gui/$(id -u)/${side.tunnelLabel}; `
        + `else /bin/launchctl bootstrap gui/$(id -u) "$HOME/Library/LaunchAgents/${side.tunnelLabel}.plist"; fi >/dev/null 2>&1 || exit 1; `
        + 'for n in 1 2 3 4 5 6 7 8 9 10; do sleep 1; /usr/bin/pgrep -x cloudflared >/dev/null 2>&1 && { echo TUN_ON; exit 0; }; done; echo TUN_OFF'
      : `systemctl enable ${side.tunnelUnit} >/dev/null 2>&1; systemctl start ${side.tunnelUnit} >/dev/null 2>&1; `
        + `sleep 3; systemctl is-active ${side.tunnelUnit} 2>/dev/null`;
    const res = await ssh(sideName, cmd, { timeoutMs: 90000 });
    const out = String(res.output || '');
    return side.kind === 'darwin' ? /TUN_ON/.test(out) : /^active$/m.test(out.trim());
  }

  async function writeRole(sideName, role, by, reason, switchId) {
    const side = sides[sideName];
    const now = Date.now();
    const payload = {
      schema: 1,
      instance: sideName,
      role,
      priority: decision.defaultPriority(sideName),
      switchAt: role === 'active' ? now : 0,
      roleChangedAt: now,
      by,
      reason: String(reason || '').slice(0, 200),
      switchId: switchId || job.id,
    };
    const cmd = `cd ${side.gpDir} && ${side.node} scripts/role-agent.mjs --role `
      + `--instance=${sideName} --role=${role} --by=${by} `
      + `--reason='${String(reason || '').replace(/'/g, ' ').slice(0, 120)}' `
      + `--priority=${payload.priority}`;
    const res = await ssh(sideName, cmd, { timeoutMs: 30000 });
    if (!/ROLE_OK/.test(String(res.output || ''))) {
      throw new Error(side.label+' 未通过角色守卫，已停止切换');
    }
    infoCache[sideName] = { at: 0, data: null };
    return payload;
  }

  // 只在目标侧确认停写和备份成功后换库。返回的摘要与原库一起用于失败回滚。
  async function installDb(sideName, localFile, stamp) {
    const side = sides[sideName];
    const remote = `/tmp/gp-switch-${job.id}-install.sqlite`;
    const { sha256 } = await import('../../scripts/recovery-check.mjs');
    const digest = sha256(localFile);
    try {
      const up = await scp(sideName, localFile, `${side.user}@${side.host}:${remote}`, {
        onLine: line => { if (/%/.test(line)) pushLog('info',line); },
      });
      if (!up.ok) throw new Error(`上传快照到 ${side.label} 失败`);
      if (!(await stopApp(sideName))) throw new Error(`${side.label} 停止应用未确认，未换库`);
      const command = `cd ${side.gpDir} && ${side.node} scripts/standby-db.mjs install ${job.id} ${stamp} ${digest}`;
      const result = await ssh(sideName,command,{timeoutMs:240000});
      const hash = String(result.output || '').match(/^DB_VERIFIED ([a-f0-9]{64})$/m)?.[1];
      if (!hash) throw new Error(`${side.label} 原库备份或换库确认失败，请检查目标副本`);
      const installed=String(result.output || '').match(/^DB_INSTALLED ([a-f0-9]{64})$/m)?.[1];
      if (!installed) throw new Error('目标端缺少安装后摘要，停止交接');
      return {backupName:'gp.sqlite.bak-switch-'+stamp, hash, installed};
    } finally {
      await ssh(sideName,`rm -f ${remote}`,{timeoutMs:20000}).catch(()=>{});
    }
  }

  /** 目标侧：迁移 + 结构核对 + 健康 + 行数对比 */
  async function verifyTarget(sideName, expectedStable) {
    const side = sides[sideName];
    const cmd = `cd ${side.gpDir} && ${side.node} scripts/check-schema.mjs && echo VERIFY_OK`;
    const res = await ssh(sideName, cmd, { timeoutMs: 240000 });
    const out = String(res.output || '');
    for (const line of tailLines(out, 8)) pushLog(/ok|一致|通过/i.test(line) ? 'info' : 'warn', line);
    if (!/VERIFY_OK/.test(out)) {
      throw new Error(`${side.label} 数据库结构核对未通过：${tailLines(out, 3).join(' / ')}`);
    }

    const health = parseHealth((await ssh(sideName, `curl -s --max-time 5 http://127.0.0.1:${APPS_PORT}/api/health`, { timeoutMs: 30000 })).output);
    if (!health.ok || health.instance!==sideName || health.role!=='standby') {
      throw new Error(`${side.label} 装库后健康检查或备机身份未通过`);
    }

    let targetStable = null;
    const counts = await ssh(sideName, `cd ${side.gpDir} && ${side.node} scripts/db-counts.mjs --db=${side.dataDir}/gp.sqlite`, { timeoutMs: 120000 });
    // 同样别整段 parse：Node 的 ExperimentalWarning 会跟着一起回来
    const parsedCounts = extractJsonObject(counts.output);
    if (parsedCounts?.ok && parsedCounts.integrity === 'ok') targetStable = parsedCounts.stable || null;
    if (!targetStable) throw new Error('目标侧完整性或关键表核对失败，停止提升角色');
    const diffs = [];
    for (const key of Object.keys(expectedStable || {})) {
      const want = Number(expectedStable[key]);
      const got = Number(targetStable[key]);
      if (!Number.isInteger(want) || !Number.isInteger(got) || got < 0 || want !== got) diffs.push(`${key}: ${want}→${got}`);
    }
    if (diffs.length) throw new Error(`${side.label} 数据库行数与源侧不一致：${diffs.join('，')}`);
    pushLog('info', `${side.label} 行数一致：${Object.keys(expectedStable || {}).map((k) => `${k}=${expectedStable[k]}`).join(' ')}`);
    return { health, stable: targetStable };
  }

  /** 公网核对：必须是目标侧在服务，且版本一致 */
  async function verifyPublic(target, timeoutSec) {
    const side = sides[target];
    const deadline = Date.now() + Math.max(30, timeoutSec) * 1000;
    let last = null;
    while (Date.now() < deadline) {
      const pub = await probePublic({ force: true });
      last = pub;
      if (pub.ok && pub.instance === target && pub.role === 'active') {
        if (localVersion && pub.version && pub.version !== localVersion) {
          pushLog('warn', `公网版本 ${pub.version} ≠ 本机 ${localVersion}（若是刚部署，刷新缓存后再看）`);
        }
        pushLog('info', `公网已由 ${side.label} 服务（v${pub.version || '?'} · ${pub.latencyMs}ms）`);
        return pub;
      }
      await sleep(VERIFY_INTERVAL_MS);
    }
    throw new Error(`公网核对超时：90 秒内没看到 ${side.label}（${target}）在服务${last && last.error ? `（最后错误：${last.error}）` : ''}`);
  }

  async function localHealth(sideName) {
    const side = sides[sideName];
    const res = await ssh(sideName, `curl -s --max-time 5 http://127.0.0.1:${APPS_PORT}/api/health`, { timeoutMs: 20000 });
    return parseHealth(res.output);
  }

  /* ---------------- 守卫安装 ---------------- */

  async function uploadScripts(sideName) {
    const side = sides[sideName];
    const items = SCRIPT_FILES.filter((f) => fs.existsSync(path.join(rootDir, f)));
    const missing = SCRIPT_FILES.filter((f) => !fs.existsSync(path.join(rootDir, f)));
    if (missing.length) throw new Error(`本机缺少脚本：${missing.join('、')}（守卫无法安装）`);
    const pkg = path.join(getTmpDir(), `gp-guards-${job.id}.tar.gz`);
    try { fs.unlinkSync(pkg); } catch { /* 残留 */ }
    const tar = await run(['tar', '-czf', pkg, ...items], { cwd: rootDir, timeoutMs: 120000 });
    if (!tar.ok) throw new Error(`打包守卫脚本失败：${tailLines(tar.output, 2).join(' / ')}`);
    const remote = `/tmp/gp-guards-${job.id}.tar.gz`;
    const up = await scp(sideName, pkg, `${side.user}@${side.host}:${remote}`, { timeoutMs: 180000 });
    if (!up.ok) throw new Error(`上传守卫脚本到 ${side.label} 失败：${tailLines(up.output, 2).join(' / ')}`);
    const extract = await ssh(sideName, `rm -rf /tmp/gp-guards-${job.id} && mkdir -p /tmp/gp-guards-${job.id} && tar xzf ${remote} -C /tmp/gp-guards-${job.id} && echo EXTRACT_OK`, { timeoutMs: 120000 });
    if (!/EXTRACT_OK/.test(String(extract.output || ''))) {
      throw new Error(`${side.label} 解压守卫脚本失败：${tailLines(extract.output, 2).join(' / ')}`);
    }
    try { fs.unlinkSync(pkg); } catch { /* 忽略 */ }
    return `/tmp/gp-guards-${job.id}/scripts/install-role-guards.sh`;
  }

  /**
   * 装/刷新一侧守卫。
   * --reload=0：只落文件 + 角色/enable 状态，不 bootout/bootstrap。
   * 切换流水线里 guards 步排在 public 之后，此时目标侧隧道已经在跑，
   * 无条件重载会制造 2–5 秒公网抖动；新守卫在下次自然重启时生效即可。
   */
  async function installGuards(sideName, { role, enableFailover, reload = false }) {
    const side = sides[sideName];
    const installer = await uploadScripts(sideName);
    const cfg = loadConfig();
    const cfgJson = JSON.stringify(sideConfig(cfg,sideName)).replace(/'/g, ' ');
    const cmd = `sh ${installer} --instance=${sideName} ${role ? `--role=${role}` : ''} `
      + `--gp-dir=${side.gpDir} --data-dir=${side.dataDir} --reload=${reload ? 1 : 0} `
      + `--enable-failover=${enableFailover ? 1 : 0} --public-url=${cfg.failover.publicUrl} `
      + `--config-json='${cfgJson}'`;
    const res = await ssh(sideName, cmd, { timeoutMs: 180000 });
    const out = String(res.output || '');
    const okLine = out.split(/\r?\n/).find((l) => /^GUARDS_OK\b/.test(l.trim())) || '';
    for (const line of tailLines(out, 6)) pushLog(/GUARDS_OK/.test(line) ? 'info' : 'warn', line);
    if (!okLine) {
      const fail = out.split(/\r?\n/).find((l) => /^GUARDS_FAIL\b/.test(l.trim()));
      throw new Error(`${side.label} 守卫安装失败：${fail || tailLines(out, 3).join(' / ') || '无输出'}`);
    }
    if (!side.dataDir) throw new Error('数据目录未配置');
    infoCache[sideName] = { at: 0, data: null };
    return okLine.trim();
  }

  /* ---------------- 切换主流程 ---------------- */

  function makeJobContext(target, src, opts) {
    return {
      target,
      src,
      dryRun: Boolean(opts.dryRun),
      skipCode: Boolean(opts.skipCode),
      stamp: nowStamp(),
      facts: {},
      srcSnapshot: null,
      targetInstall: null,
      undo: [],
      details: {},
    };
  }

  async function rollbackAll(ctx) {
    if (!ctx.undo.length) {
      pushLog('info', '没有需要回滚的远端改动');
      return;
    }
    pushLog('warn', `开始回滚（${ctx.undo.length} 个动作，逆序）…`);
    for (let i = ctx.undo.length - 1; i >= 0; i -= 1) {
      const entry = ctx.undo[i];
      try {
        await entry.run();
        pushLog('info', `回滚完成：${entry.label}`);
      } catch (err) {
        pushLog('error', `回滚失败（${entry.label}）：${err && err.message ? err.message : err}`);
        if (entry.requiresIsolation) {
          job.error += '。目标停写未确认，已阻止原主机自动恢复写入，请核对两端角色';
          pushLog('error',job.error);
          break;
        }
      }
    }
    ctx.undo = [];
  }

  async function stepPreflight(ctx) {
    pushLog('info', `本机版本 ${localVersion}，切换目标 ${sides[ctx.target].label}`);
    for (const name of ['nas', 'imac']) {
      if (!fs.existsSync(sides[name].keyPath)) {
        throw new Error(`缺少 ${sides[name].label} 的 SSH 私钥：${sides[name].keyPath}`);
      }
    }
    const [imacProbe, nasProbe, pub] = await Promise.all([
      probeSideRetry('imac'),
      probeSideRetry('nas'),
      probePublic({ force: true }),
    ]);
    const imac = imacProbe.info;
    const nas = nasProbe.info;
    ctx.facts = { imac, nas, pub };
    for (const [name, probe] of Object.entries({ imac: imacProbe, nas: nasProbe })) {
      const side = sides[name];
      const info = probe.info;
      if (!info.reachable) {
        const why = info.rawTail
          ? `${info.app.detail}：${info.rawTail}`
          : (info.app.detail || 'SSH 失败');
        throw new Error(`无法连接 ${side.label}（${side.host}）：${why}（已重试 ${probe.attempts} 次；`
          + '若两侧都连不上，先确认这台机器能 ssh 过去、对端没休眠）');
      }
      if (probe.attempts > 1) {
        pushLog('warn', `${side.label} 第一次探测失败，重试后成功（瞬时抖动，不影响继续）`);
      }
      // 备机容器/服务停着是正常状态，这里只提示、不拦截
      if (info.app.state === 'stopped' && info.role === 'standby') {
        pushLog('info', `${side.label} 应用已停止（备机状态，符合预期）${info.app.detail ? `：${info.app.detail}` : ''}`);
      }
      pushLog('info', `${side.label}：v${info.version || '?'} · 应用 ${info.app.state} · 隧道 ${info.tunnel.state} · 角色 ${info.role} · 库 ${info.db.sizeBytes ? `${(info.db.sizeBytes / 1024 / 1024).toFixed(2)} MB` : '无'} · 快照 ${info.snapshot.name || '无'}`);
      if (!info.version) throw new Error(`${side.label} 上读不到 package.json 版本，目标目录可能不对`);
      const dbProbe = await ssh(name, `test -f ${side.dataDir}/gp.sqlite && echo HAS_DB || echo NO_DB`, { timeoutMs: 20000 });
      if (!/HAS_DB/.test(String(dbProbe.output || ''))) {
        throw new Error(`${side.label} 上没有 ${side.dataDir}/gp.sqlite（不是 SQLite 存储模式？本功能只支持 sqlite 模式）`);
      }
    }
    if (deployRunning()) throw new Error('有部署任务正在运行，请等它结束再切换');
    if (pub.ok && pub.instance && pub.instance !== ctx.src && pub.instance !== ctx.target) {
      pushLog('warn', `公网由 ${pub.instance} 在服务（既不是源侧也不是目标侧），继续前请确认`);
    }
    pushLog('info', `公网：${pub.ok ? `正常 v${pub.version} · instance=${pub.instance || '未知（旧版本没有该字段）'} · ${pub.latencyMs}ms` : `不可用（${pub.error || '超时'}）`}`);
    if (ctx.facts[ctx.src].role !== 'active' || ctx.facts[ctx.target].role !== 'standby'
        || ctx.facts[ctx.target].tunnel.state !== 'stopped' || (pub.ok && pub.instance && pub.instance !== ctx.src)) {
      throw new Error('当前主备身份或公网入口与切换方向不符，请先核对两端角色和隧道');
    }
    ctx.epoch=writer.assertPair(ctx.facts[ctx.src].writer,ctx.facts[ctx.target].writer,ctx.src);
    for (const name of [ctx.src,ctx.target]) {
      const grant=ctx.facts[name].writer;
      if (grant.peerUrl!==peerUrl(name) || !grant.fresh) throw new Error(sides[name].label+' 的局域网互检或快照时效检查未正确配置');
    }
    pushLog('info','写入许可与局域网配置核对通过，当前持有方 '+ctx.src+' · 第 '+ctx.epoch+' 代');
    // 实切先核对规则是否随库，禁止旧源库在目标代码部署后才报错。
    if (!ctx.dryRun) ctx.srcSnapshot = await takeSnapshot(ctx.src, 'pre');
    ctx.details.preflight = `${sides[ctx.src].label} v${ctx.facts[ctx.src].version} → ${sides[ctx.target].label} v${ctx.facts[ctx.target].version}`;
  }

  async function stepCode(ctx) {
    const side = sides[ctx.target];
    const info = ctx.facts[ctx.target] || await probeSide(ctx.target, { force: true });
    const needsDeploy = !info.version || info.version !== localVersion || !info.guards || !info.guards.tunnel;
    if (ctx.skipCode) {
      pushLog('warn', '按参数跳过代码对齐（skipCode=true），守卫安装可能失败');
      return;
    }
    if (!needsDeploy) {
      pushLog('info', `${side.label} 代码版本 ${info.version} 与本机一致，跳过推送`);
      ctx.details.code = '版本一致';
      return;
    }
    if (info.version && info.version !== localVersion) {
      pushLog('info', `${side.label} 是 v${info.version}，本机 v${localVersion}，先推送一次代码…`);
    } else {
      pushLog('info', `${side.label} 还没有守卫脚本（pre-2.20.0），先推送一次代码…`);
    }
    await runDeployFor(ctx.target);
    const after = await probeSide(ctx.target, { force: true });
    ctx.facts[ctx.target] = after;
    if (!after.reachable || (localVersion && after.version !== localVersion)) {
      throw new Error(`目标版本核对失败（${after.version || '未知'}，期望 ${localVersion}），源端继续服务`);
    }
    ctx.details.code = `已推送到 v${after.version || localVersion}`;
  }

  async function stepSnapshot(ctx) {
    const target=sides[ctx.target];
    const utility=await ssh(ctx.target,`cd ${target.gpDir} && test -f scripts/standby-db.mjs && test -f scripts/recovery-check.mjs && test -f scripts/db-counts.mjs && ${target.node} --check scripts/standby-db.mjs && echo STANDBY_DB_READY`,{timeoutMs:20000});
    if (!/STANDBY_DB_READY/.test(utility.output || '')) throw new Error('目标侧缺少安全换库脚本，请先对齐目标侧版本');
    const live=await probeSide(ctx.target,{force:true});
    if (!live.reachable || live.role!=='standby') throw new Error('目标侧备机角色未确认，源端继续服务');
    const pre = ctx.srcSnapshot;
    ctx.details.snapshot = `${(pre.size / 1024 / 1024).toFixed(2)} MB · schema v${pre.info.userVersion}`;
  }

  async function stepStopActive(ctx) {
    const side = sides[ctx.src];
    pushLog('info', `${side.label}：停隧道（${side.kind === 'darwin' ? 'launchctl bootout' : 'systemctl disable --now'}）…`);
    ctx.undo.push({
      label: `恢复 ${side.label} 隧道`,
      run: async () => { if (!(await startTunnel(ctx.src))) throw new Error('源侧隧道恢复未确认'); },
    });
    if (!(await stopTunnel(ctx.src))) throw new Error(`${side.label} 隧道停止未确认，中止切换`);
    if (side.kind === 'darwin') {
      pushLog('info', `${side.label}：停看护任务 com.gp.watchdog（否则 60 秒内会把容器拉回来）…`);
      const wd = await ssh(ctx.src, 'launchctl bootout gui/$(id -u)/com.gp.watchdog >/dev/null 2>&1; launchctl print gui/$(id -u)/com.gp.watchdog >/dev/null 2>&1 && echo WD_ON || echo WD_OFF', { timeoutMs: 30000 });
      ctx.undo.push({
        label: `恢复 ${side.label} 看护任务`,
        run: async () => { await ssh(ctx.src, 'launchctl bootstrap gui/$(id -u) $HOME/Library/LaunchAgents/com.gp.watchdog.plist >/dev/null 2>&1; true', { timeoutMs: 30000 }); },
      });
      if (!/WD_OFF/.test(String(wd.output || ''))) throw new Error(`${side.label} 看护任务停止未确认`);
    }
    pushLog('info', `${side.label}：停应用…`);
    ctx.undo.push({
      label: `恢复 ${side.label} 应用`,
      run: async () => { if (!(await startApp(ctx.src))) throw new Error('原应用恢复未确认'); },
    });
    if (!(await stopApp(ctx.src))) throw new Error(`${side.label} 停止写入未确认，中止切换`);
    const appInfo = await ssh(ctx.src, `curl -s --max-time 3 http://127.0.0.1:${APPS_PORT}/api/health >/dev/null 2>&1 && echo APP_ON || echo APP_OFF`, { timeoutMs: 20000 });
    if (!/APP_OFF/.test(String(appInfo.output || ''))) throw new Error(`${side.label} 应用仍在响应，停止切换`);
    ctx.undo.push({
      label: `把 ${side.label} 角色写回 active`,
      run: async () => { await writeRole(ctx.src, 'active', 'manual', '切换回滚', ''); },
    });
    await writeRole(ctx.src, 'standby', 'manual', `切换到 ${ctx.target}`, '');
    pushLog('info', `${side.label} 已降级为备机（隧道关闭、应用停止、角色 standby）`);

    // 源侧冻结后再取一次正式快照（这次才是真正要装到目标侧的库）
    ctx.srcSnapshot = await takeSnapshot(ctx.src, 'frozen');
    ctx.details.snapshot = `${(ctx.srcSnapshot.size / 1024 / 1024).toFixed(2)} MB · schema v${ctx.srcSnapshot.info.userVersion}`;
  }

  async function stepInstallDb(ctx) {
    const side = sides[ctx.target];
    pushLog('info', `${side.label}：安装数据库…`);
    const installed = await installDb(ctx.target, ctx.srcSnapshot.local, ctx.stamp);
    ctx.targetInstall = installed;
    if (installed.backupName) {
      ctx.undo.push({
        label: `还原 ${side.label} 原数据库（${installed.backupName}）`,
        run: async () => {
          if (!(await stopApp(ctx.target))) throw new Error('目标侧仍可能写入，保留两份数据库待核对');
          const restored = await ssh(ctx.target,`cd ${side.gpDir} && ${side.node} scripts/standby-db.mjs rollback ${job.id} ${ctx.stamp} ${installed.hash}`,{timeoutMs:120000});
          if (!/^DB_VERIFIED [a-f0-9]{64}$/m.test(restored.output || '')) throw new Error('目标侧原库恢复未确认');
        },
      });
    }
    ctx.undo.push({
      label: `停止 ${side.label} 应用（目标侧保持备机）`,
      requiresIsolation: true,
      run: async () => {
        const tunnelOff=await stopTunnel(ctx.target);
        const stopped=await stopApp(ctx.target);
        await writeRole(ctx.target, 'standby', 'manual', '切换回滚', '');
        if (!tunnelOff || !stopped) throw new Error('未确认目标侧隧道和应用均已停止');
      },
    });
    if (!(await startApp(ctx.target))) throw new Error(`${side.label} 装库后应用未能启动`);
    ctx.details['install-db'] = installed.backupName ? `旧库备份 ${installed.backupName}` : '目标侧原先没有库';
  }

  async function stepVerifyDb(ctx) {
    const out = await verifyTarget(ctx.target, ctx.srcSnapshot.info.stable);
    ctx.details['verify-db'] = `v${out.health.version} · 行数一致`;
  }

  async function stepPromote(ctx) {
    const side = sides[ctx.target];
    const digest=ctx.targetInstall.installed;
    const checked=await commandWriter(ctx.target,['digest']);
    // 传输大快照时，已经停稳及降为 standby 的源端不再由角色守卫续租。
    // 只续同一持有方与代次，已被隔离或已交接时仲裁器必须拒绝。
    if (ctx.facts[ctx.src].writer?.witness?.mode==='enforce') await commandWriter(ctx.src,['renew']);
    if (checked.digest!==digest || await ensureOwner(ctx.src)!==ctx.epoch) throw new Error('交接前目标库或写入许可已变化');
    // SSH 超时不能证明远端未执行。自此禁止自动恢复旧库或启动旧主，保留两端供核对。
    ctx.transferStarted=true;
    ctx.undo=[];
    pushLog('info','交接写入许可，任务 '+job.id+'，源机停写确认后方可签发');
    const result=await commandWriter(ctx.src,['release',job.id,digest,ctx.epoch]);
    if (!result.receipt) throw new Error('未收到源端交接凭证');
    await commandWriter(ctx.target,['accept',job.id,digest,result.receipt]);
    if (await ensureOwner(ctx.target)!==ctx.epoch+1) throw new Error('写入许可交接未确认');
    await writeRole(ctx.target,'active','manual','取得写入许可 '+job.id,job.id);
    let ready=false;
    for (let i=0;i<15;i++) {
      await sleep(1000);
      const h=await localHealth(ctx.target);
      if (h.ok && h.instance===ctx.target && h.role==='active') {ready=true;break;}
    }
    if (!ready) throw new Error('新主应用尚未确认就绪');
    pushLog('info', `${side.label}：拉起隧道…`);
    const on = await startTunnel(ctx.target);
    if (!on) {
      // 失败时把管理器的日志带回来：2026-12-05 的真实原因是脚本缺 +x 位
      // （systemd 直接执行 → status=203/EXEC），但表面只看到「隧道没起来」。
      const diag = await ssh(ctx.target, side.kind === 'darwin'
        ? 'tail -n 12 $HOME/gp/logs/tunnel.err.log 2>/dev/null; echo ---; tail -n 6 $HOME/gp/logs/tunnel.log 2>/dev/null'
        : 'journalctl -u gp-tunnel -n 15 --no-pager 2>/dev/null', { timeoutMs: 30000 });
      const lines = tailLines(diag.output, 12);
      for (const line of lines) pushLog('warn', `隧道诊断：${line}`);
      const execBroken = lines.some((l) => /203\/EXEC|Permission denied|Exec format/i.test(l));
      throw new Error(`${side.label} 隧道没起来${execBroken
        ? '：systemd 报 203/EXEC（脚本没有可执行位或解释器不对），请重跑「安装/修复两侧守卫」或手工 chmod +x'
        : '（守卫可能因为角色/公网判断拒绝放行，诊断日志见上）'}`);
    }
    const pubNow = await probePublic({ force: true });
    if (pubNow.ok && pubNow.instance && pubNow.instance !== ctx.target) {
      throw new Error(`拉起隧道后公网仍是 ${pubNow.instance} 在服务（源侧没停干净？）`);
    }
    ctx.details.promote = `${side.label} 隧道已启动`;
  }

  async function stepPublic(ctx) {
    const pub = await verifyPublic(ctx.target, loadConfig().failover.verifyTimeoutSec);
    // 入口已验证，目标可能开始接受新写入。此后守卫安装失败应告警，不再把业务库退回冻结时刻。
    ctx.undo = [];
    ctx.publicVerified = true;
    ctx.details.public = `instance=${pub.instance} · v${pub.version} · ${pub.latencyMs}ms`;
  }

  async function stepGuards(ctx) {
    const cfg = loadConfig();
    for (const [name, role] of [[ctx.target, 'active'], [ctx.src, 'standby']]) {
      pushLog('info', `${sides[name].label}：安装守卫（role=${role}）…`);
      const line = await installGuards(name, { role, enableFailover: cfg.failover.enabled, reload: false });
      pushLog('info', line);
    }
    // NAS 每日备份：迁回 NAS（NAS 成为 active）时顺手拉起；备机不做每日备份（备的是旧库）
    if (ctx.target === 'nas') {
      const res = await ssh('nas', 'systemctl enable gp-data-backup.timer >/dev/null 2>&1; systemctl start gp-data-backup.timer >/dev/null 2>&1; sleep 1; systemctl is-active gp-data-backup.timer 2>/dev/null', { timeoutMs: 60000 });
      const state = String(res.output || '').trim().split(/\r?\n/).pop() || '';
      if (/^active$/.test(state)) pushLog('info', 'NAS 每日备份定时器已启动（gp-data-backup.timer）');
      else pushLog('warn', `NAS 每日备份定时器没起来（${state || '未知'}），可在「容错」卡片单独修复`);
      ctx.details.guards = `守卫已装，backup=${state || '?'}`;
    } else {
      ctx.details.guards = '守卫已装';
    }
  }

  async function stepFinish(ctx) {
    const pub = await probePublic({ force: true });
    const record = {
      at: Date.now(),
      ok: true,
      target: ctx.target,
      src: ctx.src,
      mode: ctx.dryRun ? 'dry-run' : 'manual',
      fromVersion: (ctx.facts[ctx.src] || {}).version || '',
      toVersion: (ctx.facts[ctx.target] || {}).version || localVersion,
      dbSnapshot: ctx.srcSnapshot ? path.basename(ctx.srcSnapshot.local) : '',
      dbSnapshotBytes: ctx.srcSnapshot ? ctx.srcSnapshot.size : 0,
      dbBackup: ctx.targetInstall ? ctx.targetInstall.backupName : '',
      publicInstance: pub.instance,
      operator: ctx.operator || '',
    };
    if (!ctx.dryRun) writeLastSwitch(record);
    infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
    publicCache = { at: 0, data: null };
    pushLog('info', `切换完成：${sides[ctx.src].label} → ${sides[ctx.target].label}（公网 instance=${pub.instance || '?'}）`);
    pushLog('info', '提示：切换后第一次访问如果样式/脚本不对，刷新一次浏览器即可（Cloudflare 浏览器缓存）。');
    ctx.details.finish = `instance=${pub.instance}`;
  }

  /* ---------------------------------------------------------
     预检（dry-run）的「只读深检」
     ---------------------------------------------------------
     旧版预检只真跑第 1 步，其余 9 步直接标「预检跳过」，等于没验证。
     2026-12-05 第一次真点「迁回 NAS」就死在预检没覆盖的第 3 步（快照校验），
     所以现在每一步都配一个只读检查：
       - 能真跑的就真跑：取快照 + 拉回本机 + 校验完整性/schema/行数（源侧只写 /tmp 临时文件，用完删）；
       - 会改线上的一律只检查前置条件（目录可写、空间够、脚本齐全、schema 方向对）；
       - 任何一项不满足就中止，且不会留下任何远端改动。
     --------------------------------------------------------- */
  const DRY_IMPL = {
    async code(ctx) {
      const side = sides[ctx.target];
      const info = ctx.facts[ctx.target] || await probeSide(ctx.target, { force: true });
      const needDeploy = !info.version || info.version !== localVersion || !info.guards.tunnel;
      const probe = await ssh(ctx.target, [
        `test -f ${side.gpDir}/scripts/role-agent.mjs && echo HAS_AGENT`,
        `test -f ${side.gpDir}/scripts/install-role-guards.sh && echo HAS_INSTALLER`,
        `test -f ${side.gpDir}/scripts/backup-sqlite.mjs && echo HAS_BACKUP`,
      ].join('; '), { timeoutMs: 30000 });
      const out = String(probe.output || '');
      if (!/HAS_BACKUP/.test(out)) {
        throw new Error(`${side.label} 上缺少 scripts/backup-sqlite.mjs：第 3 步没法生成一致性快照`);
      }
      ctx.details.code = needDeploy
        ? `会先推送一次代码：v${info.version || '未知'} → v${localVersion}`
        : `版本一致（v${info.version}），不会推送代码`;
      pushLog('info', `${side.label}：${ctx.details.code}`);
      if (!/HAS_AGENT/.test(out) || !/HAS_INSTALLER/.test(out)) {
        pushLog('warn', `${side.label} 上还缺守卫脚本：真切换时第 2 步会先推一次代码把它们带过去`);
      }
    },

    async snapshot(ctx) {
      // 真跑只读链路：源侧 VACUUM INTO → scp 回本机 → 校验完整性/schema/行数（看完删掉临时文件）
      const snap = await takeSnapshot(ctx.src, 'dry');
      ctx.srcSnapshot = snap;
      ctx.details.snapshot = `${(snap.size / 1024 / 1024).toFixed(2)} MB · 完整性 OK · schema v${snap.info.userVersion} · users=${snap.info.stable.users} · holdings=${snap.info.stable.portfolio_holdings}`;
      if (snap.blocker) {
        ctx.details.snapshot += ' · 需先升级源库';
        pushLog('warn', snap.blocker);
      }
    },

    async finish(ctx) {
      if (ctx.srcSnapshot?.blocker) throw new Error(ctx.srcSnapshot.blocker);
      ctx.details.finish = '只读检查通过，未执行切换';
    },

    async 'stop-active'(ctx) {
      const side = sides[ctx.src];
      const info = ctx.facts[ctx.src] || await probeSide(ctx.src, { force: true });
      ctx.details['stop-active'] = `将停 ${side.label}：隧道 ${info.tunnel.state}、应用 ${info.app.state}`;
      if (info.tunnel.state !== 'running') {
        pushLog('warn', `${side.label} 的隧道当前不是 running：公网本来就不由它承接，切换窗口会更短，请确认这是你要的状态`);
      }
      if (info.app.state !== 'up') {
        pushLog('warn', `${side.label} 的应用当前不是 up，真切换时第 6 步的行数核对以快照为准`);
      }
      const can = await ssh(ctx.src, side.kind === 'darwin'
        ? 'launchctl print gui/$(id -u) >/dev/null 2>&1 && echo CAN_STOP || echo NO_STOP'
        : 'command -v systemctl >/dev/null 2>&1 && echo CAN_STOP || echo NO_STOP', { timeoutMs: 30000 });
      if (!/CAN_STOP/.test(String(can.output || ''))) {
        pushLog('warn', `${side.label} 上无法确认进程管理器可用（真执行时停隧道/应用可能失败）`);
      }
    },

    async 'install-db'(ctx) {
      const side = sides[ctx.target];
      const snapBytes = ctx.srcSnapshot ? ctx.srcSnapshot.size : 2 * 1024 * 1024;
      const needBytes = snapBytes * 3 + 200 * 1024 * 1024; // 新库 + 旧库备份 + 余量
      const probe = await ssh(ctx.target, [
        `test -w ${side.dataDir} && echo DATA_WRITABLE`,
        'test -w /tmp && echo TMP_WRITABLE',
        `test -f ${side.dataDir}/gp.sqlite && echo HAS_DB`,
        `df -k ${side.dataDir} | tail -1`,
      ].join('; '), { timeoutMs: 30000 });
      const out = String(probe.output || '');
      if (!/DATA_WRITABLE/.test(out)) throw new Error(`${side.label} 的数据目录不可写：${side.dataDir}`);
      if (!/TMP_WRITABLE/.test(out)) throw new Error(`${side.label} 的 /tmp 不可写（scp 落点）`);
      if (!/HAS_DB/.test(out)) throw new Error(`${side.label} 上没有 ${side.dataDir}/gp.sqlite（不是 SQLite 存储模式？）`);
      const dfRow = out.split(/\r?\n/).find((l) => /\d+%/.test(l) && /\d{3,}/.test(l)) || '';
      const parts = dfRow.trim().split(/\s+/);
      const availKb = parts.length >= 4 ? Number(parts[3]) : 0;
      if (availKb && availKb * 1024 < needBytes) {
        throw new Error(`${side.label} 可用空间不足：需要约 ${Math.round(needBytes / 1024 / 1024)} MB，实际 ${Math.round((availKb * 1024) / 1024 / 1024)} MB`);
      }
      ctx.details['install-db'] = `目录与 /tmp 可写，可用空间 ${availKb ? `${(availKb / 1024).toFixed(0)} MB` : '未知'}；真执行时先把现有库备份成 gp.sqlite.bak-switch-*`;
    },

    async 'verify-db'(ctx) {
      const side = sides[ctx.target];
      const probe = await ssh(ctx.target, [
        `test -f ${side.gpDir}/scripts/migrate.mjs && echo HAS_MIGRATE`,
        `test -f ${side.gpDir}/scripts/check-schema.mjs && echo HAS_SCHEMA`,
        `test -f ${side.gpDir}/scripts/db-counts.mjs && echo HAS_COUNTS`,
        `${side.node} -v`,
      ].join('; '), { timeoutMs: 30000 });
      const out = String(probe.output || '');
      const missing = [];
      if (!/HAS_MIGRATE/.test(out)) missing.push('migrate.mjs');
      if (!/HAS_SCHEMA/.test(out)) missing.push('check-schema.mjs');
      if (!/HAS_COUNTS/.test(out)) missing.push('db-counts.mjs');
      if (missing.length) throw new Error(`${side.label} 上缺少 ${missing.join('、')}：第 6 步没法核对结构与行数`);
      const ver = /v(\d+\.\d+\.\d+)/.exec(out);
      const targetCounts = await ssh(ctx.target, `cd ${side.gpDir} && ${side.node} scripts/db-counts.mjs --db=${side.dataDir}/gp.sqlite`, { timeoutMs: 60000 });
      const parsed = extractJsonObject(targetCounts.output);
      if (!parsed?.ok || parsed.integrity !== 'ok' || !Number.isInteger(parsed.user_version)) {
        throw new Error('目标库结构或完整性检查不可用，不能确认切换条件');
      }
      const srcSchema = ctx.srcSnapshot ? ctx.srcSnapshot.info.userVersion : null;
      const tgtSchema = parsed && Number.isFinite(Number(parsed.user_version)) ? Number(parsed.user_version) : null;
      if (srcSchema != null && tgtSchema != null && tgtSchema > srcSchema) {
        throw new Error(`目标库 schema v${tgtSchema} 比源侧快照 v${srcSchema} 新：装库后 migrate 不会降级，接口可能报错，请先对齐两侧代码`);
      }
      ctx.details['verify-db'] = `脚本齐全（node ${ver ? ver[1] : '?'}）；源 schema v${srcSchema ?? '?'}、目标 v${tgtSchema ?? '?'}${ctx.srcSnapshot?.blocker ? '（当前版本尚不支持随库规则）' : tgtSchema === srcSchema ? '（一致）' : '（安装后核对版本）'}`;
    },

    async promote(ctx) {
      const side = sides[ctx.target];
      const isMac = side.kind === 'darwin';
      const guard = `${side.gpDir}/scripts/tunnel-guard.sh`;
      const cloudflared = isMac ? '$HOME/gp/bin/cloudflared' : '/data/cf/cloudflared';
      const probe = await ssh(ctx.target, [
        `test -f ${side.gpDir}/scripts/role-agent.mjs && echo HAS_AGENT`,
        `test -f ${side.gpDir}/scripts/install-role-guards.sh && echo HAS_INSTALLER`,
        isMac ? `test -f ${guard} && echo HAS_GUARD` : 'test -f /etc/systemd/system/gp-tunnel.service && echo HAS_UNIT',
        `test -r ${guard} && echo GUARD_READ`,
        `test -x ${guard} && echo GUARD_EXEC`,
        `${isMac ? '/bin/bash' : 'sh'} -n ${guard} >/dev/null 2>&1 && echo GUARD_SYNTAX`,
        `test -x ${cloudflared} && echo CLD_EXEC`,
        isMac ? 'echo UNITSTYLE=interpreter' : 'grep ExecStart /etc/systemd/system/gp-tunnel.service 2>/dev/null',
      ].join('; '), { timeoutMs: 30000 });
      const out = String(probe.output || '');
      if (!/HAS_AGENT/.test(out) || !/HAS_INSTALLER/.test(out)) {
        throw new Error(`${side.label} 缺少守卫脚本（role-agent.mjs / install-role-guards.sh）：第 2 步会先推送代码，若版本一致请手动部署一次`);
      }
      if (!isMac && !/HAS_UNIT/.test(out)) throw new Error(`${side.label} 上找不到 gp-tunnel.service：第 7 步没法拉起隧道`);
      if (isMac && !/HAS_GUARD/.test(out)) throw new Error(`${side.label} 上找不到 tunnel-guard.sh：第 7 步没法拉起隧道`);
      if (!/GUARD_READ/.test(out)) throw new Error(`${side.label} 的隧道守卫脚本不可读：${guard}`);
      if (!/GUARD_SYNTAX/.test(out)) throw new Error(`${side.label} 的隧道守卫脚本语法检查不通过：${guard}`);
      if (!/CLD_EXEC/.test(out)) throw new Error(`${side.label} 上的 cloudflared 不可执行：${cloudflared}`);

      // 关键检查（2026-12-05 的真实故障点）：systemd 直接执行脚本时脚本必须有 +x 位。
      // 代码部署的 tar 从 Windows 打包、解压后是 666，会把安装器 chmod 出来的 +x 覆盖掉，
      // 表现为 status=203/EXEC、隧道起不来，而表面只说「隧道没起来」。
      const unitLine = (/ExecStart=(.+)/.exec(out) || [])[1] || '';
      const viaInterpreter = /^(\/bin\/sh|\/bin\/bash|sh|bash)\s/.test(unitLine.trim()) || isMac;
      if (!viaInterpreter && !/GUARD_EXEC/.test(out)) {
        throw new Error(`${side.label} 的 gp-tunnel.service 直接执行 ${guard}，但该脚本没有可执行位（部署会把 +x 覆盖成 666）。`
          + '先执行 `chmod +x /data/gp/scripts/*.sh`，或重跑「安装/修复两侧守卫」（新版会把 ExecStart 改成 /bin/sh 解释执行）');
      }
      if (!viaInterpreter) pushLog('warn', `${side.label} 的 unit 直接执行脚本（无 +x 时会在启动阶段 203/EXEC）；建议重跑一次守卫安装把它改成 /bin/sh 解释执行`);

      const info = ctx.facts[ctx.target];
      ctx.details.promote = `将写 role=active 并拉起 ${side.label} 的隧道（当前角色 ${info ? info.role : '?'}；守卫可执行性、cloudflared、脚本语法均已检查）`;
    },

    async public(ctx) {
      const pub = await probePublic({ force: true });
      if (pub.ok && pub.instance && pub.instance !== ctx.src && pub.instance !== ctx.target) {
        pushLog('warn', `公网当前由 ${pub.instance} 在服务（既不是源侧也不是目标侧）`);
      }
      ctx.details.public = pub.ok
        ? `当前公网由 ${pub.instance || '旧版本（没有 instance 字段）'} 服务 v${pub.version}；真切换后会要求 instance=${ctx.target}`
        : `当前公网不可用（${pub.error || '超时'}）；真切换成功后应恢复为 instance=${ctx.target}`;
    },

    async guards(ctx) {
      const missing = SCRIPT_FILES.filter((f) => !fs.existsSync(path.join(rootDir, f)));
      if (missing.length) throw new Error(`本机缺少守卫脚本：${missing.join('、')}`);
      for (const name of ['imac', 'nas']) {
        const side = sides[name];
        const probe = await ssh(name, [
          `test -w ${side.gpDir}/scripts && echo SCRIPTS_WRITABLE`,
          `test -w ${side.dataDir} && echo DATA_WRITABLE`,
          side.kind === 'darwin'
            ? 'test -w $HOME/Library/LaunchAgents && echo UNITS_WRITABLE'
            : 'test -w /etc/systemd/system && echo UNITS_WRITABLE',
        ].join('; '), { timeoutMs: 30000 });
        const out = String(probe.output || '');
        if (!/SCRIPTS_WRITABLE/.test(out) || !/UNITS_WRITABLE/.test(out)) {
          throw new Error(`${side.label} 上没有写权限（${side.kind === 'darwin' ? '~/Library/LaunchAgents' : '/etc/systemd/system'} 或 scripts/），守卫装不上`);
        }
      }
      ctx.details.guards = '两侧 scripts/ 与 launchd/systemd 目录可写，守卫可安装（本机脚本齐全）';
    },
  };

  const STEP_IMPL = {
    preflight: stepPreflight,
    code: stepCode,
    snapshot: stepSnapshot,
    'stop-active': stepStopActive,
    'install-db': stepInstallDb,
    'verify-db': stepVerifyDb,
    promote: stepPromote,
    public: stepPublic,
    guards: stepGuards,
    finish: stepFinish,
  };

  async function runSwitch(ctx) {
    const startedAt = Date.now();
    try {
      for (const step of job.steps) {
        setStep(step.id, 'running');
        const impl = STEP_IMPL[step.id];
        if (!impl) continue;
        if (ctx.dryRun && step.id !== 'preflight') {
          const dryImpl = DRY_IMPL[step.id];
          if (!dryImpl) {
            pushLog('info', `[预检] ${step.label}：真执行时才动作`);
            setStep(step.id, 'done', '预检跳过（写操作）');
            continue;
          }
          pushLog('info', `[预检] ${step.label}：只读检查…`);
          await dryImpl(ctx);
          setStep(step.id, 'done', ctx.details[step.id] ? String(ctx.details[step.id]) : '只读检查通过');
          continue;
        }
        await impl(ctx);
        const detail = ctx.details[step.id];
        setStep(step.id, 'done', detail ? String(detail) : '');
      }
      job.status = 'success';
      job.percent = 100;
      job.finishedAt = Date.now();
      pushLog('info', `全部完成，用时 ${((job.finishedAt - startedAt) / 1000).toFixed(1)} 秒`);
      appendJobLog({ at: job.finishedAt, kind: ctx.dryRun ? 'dry' : 'switch', ok: true, target: ctx.target, src: ctx.src, error: '' });
    } catch (err) {
      job.status = 'failed';
      job.error = (err && err.message) || String(err);
      if (ctx.dryRun) job.error = `预检失败（未改动线上）：${job.error}`;
      if (ctx.transferStarted && !ctx.publicVerified) job.error='已开始写入许可交接，保留两端数据且未自动回滚。请按任务 '+job.id+' 核对两端授权与隧道。'+job.error;
      if (ctx.publicVerified) job.error = `目标已接管并通过公网验证，保留新写入。后续步骤失败，需核查守卫状态。${job.error}`;
      pushLog('error', `${ctx.dryRun ? '预检' : '切换'}失败：${job.error}`);
      appendJobLog({ at: Date.now(), kind: ctx.dryRun ? 'dry' : 'switch', ok: false, target: ctx.target, src: ctx.src, error: job.error });
      const failed = job.steps.find((s) => s.status === 'running');
      if (failed) {
        failed.status = 'failed';
        if (!failed.detail) failed.detail = job.error.slice(0,200);
      }
      try {
        await rollbackAll(ctx);
      } catch (rollbackErr) {
        pushLog('error', `回滚过程异常：${rollbackErr && rollbackErr.message}`);
      }
      if (!ctx.dryRun) {
        writeLastSwitch({
          at: Date.now(),
          ok: false,
          target: ctx.target,
          src: ctx.src,
          mode: 'manual',
          error: job.error,
          operator: ctx.operator || '',
        });
      }
      job.finishedAt = Date.now();
      infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
      publicCache = { at: 0, data: null };
    }
  }

  /* ---------------- 守卫安装任务（独立于切换） ---------------- */

  const INSTALL_IMPL = {
    async preflight() {
      for (const name of ['nas', 'imac']) {
        const info = await probeSide(name, { force: true });
        if (!info.reachable) throw new Error(`无法连接 ${sides[name].label}（${sides[name].host}）`);
        pushLog('info', `${sides[name].label}：v${info.version || '?'} · 角色 ${info.role} · 隧道 ${info.tunnel.state}`);
      }
    },
    async upload() {
      for (const name of ['nas', 'imac']) await uploadScripts(name);
      pushLog('info', '守卫脚本已上传到两侧 /tmp');
    },
    async install() {
      const pub = await probePublic({ force: true });
      const imac = await probeSide('imac', { force: true });
      const nas = await probeSide('nas', { force: true });
      // 角色以「公网正在服务的那一侧」为准；公网不可用时按现有角色/隧道状态推断
      let active = '';
      if (pub.ok && pub.instance) active = pub.instance;
      else if (imac.tunnel.state === 'running' && nas.tunnel.state !== 'running') active = 'imac';
      else if (nas.tunnel.state === 'running' && imac.tunnel.state !== 'running') active = 'nas';
      else if (imac.role === 'active' && nas.role !== 'active') active = 'imac';
      else if (nas.role === 'active' && imac.role !== 'active') active = 'nas';
      if (!active) throw new Error('无法判定当前线上是哪一侧（公网不可用且两侧角色都不确定），请先手工确认再装守卫');
      await ensureOwner(active);
      pushLog('info', `判定当前线上 = ${sides[active].label}（依据：${pub.ok ? '公网 /api/health' : '隧道/角色状态'}）`);
      const cfg = loadConfig();
      for (const name of ['imac', 'nas']) {
        const role = name === active ? 'active' : 'standby';
        // 独立安装任务要「立刻生效」，所以允许重载（active 侧隧道会抖 2–5 秒）
        const line = await installGuards(name, { role, enableFailover: cfg.failover.enabled, reload: true });
        pushLog('info', line);
      }
    },
    async verify() {
      const imac = await probeSide('imac', { force: true });
      const nas = await probeSide('nas', { force: true });
      const missing = [];
      for (const [name, info] of Object.entries({ imac, nas })) {
        if (!info.guards.tunnel) missing.push(`${sides[name].label} 隧道守卫`);
        if (!info.guards.watchdog) missing.push(`${sides[name].label} 看门狗守卫`);
      }
      if (missing.length) throw new Error(`守卫回读缺项：${missing.join('、')}`);
      pushLog('info', `回读通过：iMac ${imac.role}/${imac.guards.agent ? 'agent-on' : 'agent-off'} · NAS ${nas.role}/${nas.guards.agent ? 'agent-on' : 'agent-off'}`);
    },
  };

  async function runInstall() {
    const startedAt = Date.now();
    try {
      for (const step of job.steps) {
        setStep(step.id, 'running');
        await INSTALL_IMPL[step.id]();
        setStep(step.id, 'done');
      }
      job.status = 'success';
      job.percent = 100;
      pushLog('info', `守卫安装完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(1)} 秒`);
    } catch (err) {
      job.status = 'failed';
      job.error = (err && err.message) || String(err);
      pushLog('error', `守卫安装失败：${job.error}`);
      const failed = job.steps.find((s) => s.status === 'running');
      if (failed) failed.status = 'failed';
    } finally {
      job.finishedAt = Date.now();
      infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
    }
  }

  /* ---------------- 对外：任务 ---------------- */

  function start({ target, dryRun = false, skipCode = false, operator = '' } = {}) {
    if (!supported) throw httpError('本机才有源文件，线上不能自行切换', 400);
    if (String(env.GP_SWITCH_DISABLE || '') === '1') throw httpError('切换引擎已禁用（GP_SWITCH_DISABLE=1）', 503);
    const t = target === 'imac' ? 'imac' : target === 'nas' ? 'nas' : '';
    if (!t) throw httpError('target 必须是 nas 或 imac', 400);
    assertIdle('已有切换任务正在进行');
    if (deployRunning()) throw httpError('有部署任务正在运行，请等它结束再切换', 409);
    if (!fs.existsSync(sides.nas.keyPath) || !fs.existsSync(sides.imac.keyPath)) {
      throw httpError('缺少部署私钥（NAS 用 id_ed25519_minas，iMac 用 id_ed25519_imac）', 400);
    }
    job = newJob('switch', t, dryRun);
    const ctx = makeJobContext(t, t === 'nas' ? 'imac' : 'nas', { dryRun, skipCode });
    ctx.operator = operator;
    pushLog('info', `${dryRun ? '[预检]' : ''}开始切换：${sides[ctx.src].label} → ${sides[t].label}（本机 v${localVersion}）`);
    runSwitch(ctx).catch((err) => {
      pushLog('error', `切换流程异常退出：${(err && err.message) || err}`);
      if (job) {
        job.status = 'failed';
        job.error = (err && err.message) || String(err);
        job.finishedAt = Date.now();
      }
    });
    return { id: job.id };
  }

  function install({ operator = '' } = {}) {
    if (!supported) throw httpError('本机才有源文件，线上不能自行安装守卫', 400);
    if (String(env.GP_SWITCH_DISABLE || '') === '1') throw httpError('切换引擎已禁用（GP_SWITCH_DISABLE=1）', 503);
    assertIdle('已有任务正在进行');
    job = newJob('install', '', false);
    job.operator = operator;
    pushLog('info', '开始安装/刷新两侧守卫…');
    runInstall();
    return { id: job.id };
  }

  /** 小修小补：不该触发整条切换流水线 */
  async function repair({ action, target = '', operator = '' } = {}) {
    if (!supported) throw httpError('本机才有源文件，线上不能自行操作', 400);
    if (String(env.GP_SWITCH_DISABLE || '') === '1') throw httpError('切换引擎已禁用（GP_SWITCH_DISABLE=1）', 503);
    // v2.33.0：repair 以前不查自己有没有在跑，连点两次会并发停应用/改角色
    assertIdle('有任务正在进行，请等它结束再操作');
    const act = String(action || '');
    if (act === 'nas-backup') {
      const res = await ssh('nas', 'systemctl enable gp-data-backup.timer >/dev/null 2>&1; systemctl start gp-data-backup.timer >/dev/null 2>&1; sleep 1; systemctl is-active gp-data-backup.timer; systemctl is-enabled gp-data-backup.timer', { timeoutMs: 90000 });
      const out = String(res.output || '').trim();
      infoCache.nas = { at: 0, data: null };
      if (!/^active/m.test(out)) throw new Error(`NAS 每日备份定时器没起来：${tailLines(out, 2).join(' / ') || '无输出'}`);
      return { ok: true, message: `NAS 每日备份已启动（${out.replace(/\s+/g, ' / ')}）。Persistent=true，如果错过了 03:30 会立刻补跑一次。` };
    }
    if (act === 'collapse') {
      const t = target === 'imac' ? 'imac' : target === 'nas' ? 'nas' : '';
      if (!t) throw httpError('收敛操作需要 target=nas|imac', 400);
      const other = t === 'nas' ? 'imac' : 'nas';
      const lines = [];
      await ensureOwner(t);
      // 先把「另一侧」停干净，再确保目标侧角色与隧道
      await stopTunnel(other);
      await stopApp(other);
      await writeRole(other, 'standby', 'manual', '收敛到 ' + t, '');
      lines.push(`${sides[other].label} 已停隧道/应用并切为备机`);
      const targetInfo = await probeSide(t, { force: true });
      if (targetInfo.app.state !== 'up') await startApp(t);
      await writeRole(t, 'active', 'manual', '收敛到 ' + t, '');
      const tun = await startTunnel(t);
      lines.push(`${sides[t].label} 隧道${tun ? '已启动' : '启动未确认'}`);
      const pub = await probePublic({ force: true });
      await sleep(3000);
      const pub2 = await probePublic({ force: true });
      if (pub2.ok && pub2.instance === t) lines.push(`公网已收敛到 ${sides[t].label}`);
      else lines.push(`公网还没切换过来（instance=${pub2.instance || pub.instance || '未知'}），请稍后刷新`);
      infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
      return { ok: true, message: lines.join('；') };
    }
    if (act === 'reset-role') {
      const pub = await probePublic({ force: true });
      if (!pub.ok || !pub.instance) throw new Error('公网不可用或没有 instance 字段，无法按公网重置角色');
      const other = pub.instance === 'nas' ? 'imac' : 'nas';
      await ensureOwner(pub.instance);
      await writeRole(pub.instance, 'active', 'manual', '按公网重置角色', '');
      await writeRole(other, 'standby', 'manual', '按公网重置角色', '');
      infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
      return { ok: true, message: `已按公网（${pub.instance}）重置两侧角色` };
    }
    throw httpError(`未知的修复动作：${act || '空'}`, 400);
  }

  /* ---------------- 对外：配置 ---------------- */

  function saveConfig(patch) {
    const current = readJsonFile(configFile, null) || {};
    const merged = {
      ...decision.DEFAULT_CONFIG,
      ...current,
      failover: { ...decision.DEFAULT_CONFIG.failover, ...(current.failover || {}), ...((patch && patch.failover) || {}) },
      sync: { ...decision.DEFAULT_CONFIG.sync, ...(current.sync || {}), ...((patch && patch.sync) || {}) },
    };
    const cfg = decision.normalizeConfig(merged);
    if (!writeLocalJson(configFile, cfg)) throw httpError('写入本机 switch-config.json 失败', 500);
    configCache = { at: 0, data: null };
    return cfg;
  }

  /** 把配置推到两侧（守卫/代理读的就是这份） */
  async function pushConfig(cfg) {
    if (String(env.GP_SWITCH_DISABLE || '') === '1') {
      // 测试/离线场景：不动远端，只回报未下发
      return {
        imac: { ok: false, message: '已禁用远端下发（GP_SWITCH_DISABLE=1）' },
        nas: { ok: false, message: '已禁用远端下发（GP_SWITCH_DISABLE=1）' },
      };
    }
    const applied = {};
    await Promise.all(['imac', 'nas'].map(async (name) => {
      const side = sides[name];
      try {
        const res = await writeRemoteJson(name, `${side.dataDir}/switch/config.json`, sideConfig(cfg,name));
        applied[name] = { ok: res.ok, message: res.ok ? '已写入' : tailLines(res.output, 2).join(' / ') || '写入失败' };
      } catch (err) {
        applied[name] = { ok: false, message: (err && err.message) || String(err) };
      }
    }));
    return applied;
  }

  async function configure({ failover, sync, operator = '' } = {}) {
    const before = loadConfig();
    const cfg = saveConfig({ failover, sync });
    const applied = await pushConfig(cfg);
    /**
     * 从「关」变「开」时顺手把两侧代理/定时器装起来；
     * 另外：如果已经是「开」但某侧代理没加载（例如上次安装失败），也补一次，避免
     * 「后台显示 auto、实际没有代理在跑」这种假生效。
     * 失败不算保存失败，只在 applied 里说明（可点「安装/修复两侧守卫」重试）。
     */
    const switched = !before.failover.enabled && cfg.failover.enabled;
    let needInstall = switched && cfg.failover.enabled;
    if (cfg.failover.enabled && !needInstall && String(env.GP_SWITCH_DISABLE || '') !== '1') {
      // 已开着：只补装「代理没加载」的那一侧，避免每次保存都重载两侧守护
      for (const name of ['imac', 'nas']) {
        try {
          const info = await probeSide(name, { force: true });
          if (info.reachable && !info.guards.agent) needInstall = true;
        } catch { /* 探测不到就不强装 */ }
      }
    }
    if (needInstall && String(env.GP_SWITCH_DISABLE || '') !== '1') {
      for (const name of ['imac', 'nas']) {
        try {
          const line = await installGuards(name, { role: '', enableFailover: true, reload: false });
          const pushMsg = applied[name] && applied[name].ok === false ? `（配置推送异常：${applied[name].message}）` : '';
          applied[name] = { ok: true, message: `配置已写入${pushMsg}，容错代理已加载（${line}）` };
        } catch (err) {
          const pushMsg = applied[name] && applied[name].ok === false ? `配置推送失败：${applied[name].message}；` : '配置已写入；';
          applied[name] = {
            ok: false,
            message: `${pushMsg}容错代理没装起来：${(err && err.message) || err}（请点「安装/修复两侧守卫」重试）`,
          };
        }
      }
    } else if (cfg.failover.enabled) {
      // 不需要补装时，把推送结果原样保留（成功的显示已写入，失败的显示原因）
      for (const name of ['imac', 'nas']) {
        if (applied[name] && applied[name].ok) applied[name] = { ok: true, message: '配置已写入并生效' };
      }
    }
    infoCache = { imac: { at: 0, data: null }, nas: { at: 0, data: null } };
    return { config: cfg, applied, operator };
  }

  /* ---------------- 对外：状态 ---------------- */

  function snapshot() {
    return {
      ok: true,
      supported,
      platform: process.platform,
      localVersion,
      config: loadConfig(),
      last: lastSwitch,
      targets: {
        nas: { host: sides.nas.host, dir: sides.nas.gpDir, app: sides.nas.appUnit, tunnel: sides.nas.tunnelUnit },
        imac: { host: sides.imac.host, dir: sides.imac.gpDir, app: sides.imac.appUnit, tunnel: sides.imac.tunnelLabel },
      },
      job: job
        ? {
            id: job.id,
            kind: job.kind,
            target: job.target,
            dryRun: job.dryRun,
            status: job.status,
            percent: job.percent,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            current: job.current,
            error: job.error,
            steps: job.steps.map((s) => ({ ...s })),
            log: job.log.slice(-150),
          }
        : null,
    };
  }

  /** 供 GET /api/admin/switch/status 用：本地快照 + 两侧/公网实探（20s 缓存，fresh=1 时强制刷新） */
  async function status({ probe = true, fresh = false } = {}) {
    const snap = snapshot();
    if (!supported) {
      return { ...snap, public: decision.normalizeHealth(null), sides: null, conflicts: [] };
    }
    if (!probe) {
      return {
        ...snap,
        public: publicCache.data || decision.normalizeHealth(null),
        sides: { imac: infoCache.imac.data, nas: infoCache.nas.data },
        conflicts: conflictsOf({
          sidesInfo: { imac: infoCache.imac.data || {}, nas: infoCache.nas.data || {} },
          pub: publicCache.data || decision.normalizeHealth(null),
        }),
      };
    }
    let imac;
    let nas;
    let pub;
    try {
      ({ imac, nas, public: pub } = await probeAll({ force: fresh }));
    } catch (err) {
      pub = await probePublic({ force: true }).catch(() => decision.normalizeHealth(null));
      imac = imac || infoCache.imac.data || { instance: 'imac', reachable: false, app: { detail: String(err && err.message) } };
      nas = nas || infoCache.nas.data || { instance: 'nas', reachable: false, app: { detail: String(err && err.message) } };
    }
    return {
      ...snap,
      public: pub,
      sides: { imac, nas },
      conflicts: conflictsOf({ sidesInfo: { imac, nas }, pub }),
      effective: {
        // 「线上是谁」：公网 instance 优先，其次角色 active 的一侧
        active: (pub && pub.instance) || (imac && imac.role === 'active' ? 'imac' : (nas && nas.role === 'active' ? 'nas' : '')),
      },
    };
  }

  /**
   * 有没有正在跑的切换/安装任务（v2.33.0）
   *
   * 互斥以前是单向的：切换开始前会查 deployRunning()，但部署开始前不查切换，
   * 「收敛」「安装守卫」也都不查自己的 job。结果可以在切换中途发起部署，
   * 两侧停应用/换库/重启容器交错，最容易把线上搞成半死。
   * 对外暴露这个便宜的同步查询，让部署引擎与 repair/install 也能反过来挡一下。
   */
  function busy() {
    if (controlling) return {running:true,kind:'witness',target:'nas',id:''};
    const running = job && job.status === 'running';
    return {
      running: Boolean(running),
      kind: running ? job.kind : '',
      target: running ? job.target : '',
      id: running ? job.id : '',
    };
  }

  function assertIdle(message = '有切换任务正在进行，请等它结束再操作') {
    const b = busy();
    if (b.running) throw httpError(message, 409);
  }

  return {
    start,
    install,
    repair,
    configure,
    saveConfig,
    pushConfig,
    snapshot,
    status,
    witnessStatus,
    witnessControl,
    supported,
    loadConfig,
    busy,
    assertIdle,
    sides: { nas: { host: sides.nas.host, dir: sides.nas.gpDir }, imac: { host: sides.imac.host, dir: sides.imac.gpDir } },
    path: { configFile, stateFile, rootDir },
    _internals: { probeSide, probePublic, verifyLocalDb, inspectSwitchSource, takeSnapshot, validate: () => true },
  };
}

module.exports = {
  createSwitchover,
  buildWriteJsonCommand,
  classifyAppState,
  classifyMacTunnel,
  STEPS_BY_TARGET,
  STEPS_INSTALL,
  STABLE_TABLES,
  SCRIPT_FILES,
};
