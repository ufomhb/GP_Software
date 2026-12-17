'use strict';
/**
 * 部署到 iMac（2026-12-01）
 *
 * 背景：2026-12-01 起线上跑在 iMac（192.168.31.59）的 Docker 里，
 * 原来的「部署到 NAS」引擎（src/lib/nas-deploy.js）用的是 systemd + 裸 node，
 * 在 iMac 上不成立：代码是打进镜像里的，容器只挂载 data/ 目录。
 * 因此这里是一套并行引擎，**步骤语义与 NAS 一致**（备份 → 上传 → 覆盖 →
 * 迁移 → 重启 → 核对结构 → 健康检查），只是中间多了「构建镜像」和
 * 「切换容器」两个动作。
 *
 * 与 nas-deploy 的关键差异：
 *   1) 认证用独立私钥 ~/.ssh/id_ed25519_imac（macOS sshd 支持公钥登录）。
 *      Windows 的 OpenSSH 无法用管道喂密码，所以必须走 key，BatchMode 保证不卡住。
 *   2) scp 不需要 -O：macOS 自带 sftp-server，走默认 SFTP 协议即可。
 *   3) 重启 = 用新镜像重建容器（docker stop + rm + run），而不是 systemctl。
 *      重建前先把「当前容器用的镜像 ID」记下来，失败可以原样切回去。
 *   4) 成功后额外给镜像打一个 :current 标签，看护脚本（watchdog.sh）在容器
 *      丢失时用它重建，避免被硬编码的旧版本号悄悄回滚。
 *
 * 工程约定沿用 nas-deploy.js（那套子进程/日志写法已被验证过，这里不共用模块
 * 是为了不动已经跑通的 NAS 路径）：
 *   - 子进程不用管道 stdio（DSH 沙箱下 spawn + pipe 会 EPERM），输出重定向到临时文件；
 *   - 全程 execFile 语义（argv 数组、不经 shell）；
 *   - 远端命令只用单引号包内层参数，内部不出现双引号嵌套；
 *   - 同一时间只允许一个任务，前端靠 GET status 轮询。
 *
 * 目标可被环境变量覆盖（仅用于沙盒联调，默认即生产）：
 *   GP_IMAC_HOST / GP_IMAC_USER / GP_IMAC_DIR / GP_IMAC_SERVICE / GP_IMAC_IMAGE
 *   GP_IMAC_PORT / GP_IMAC_KEY / GP_IMAC_STATE
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APPS_PORT = 8090;          // 容器内应用端口（镜像里写死 HOST=0.0.0.0 PORT=8090）
const DOCKER = '/usr/local/bin/docker';
const NODE_BIN = '/usr/local/node24/bin/node';
const REMOTE_PKG = '/tmp/gp-deploy.tar.gz';
const CURRENT_TAG = 'current';

// 只同步代码，不同步 data/（iMac 上的 data 是容器挂载的运行时数据）；
// data/changelog.json 是版本履历，必须随代码发布，否则后台「更新履历」不更新。
const CODE_ITEMS = ['server.js', 'package.json', 'src', 'lib', 'public', 'scripts', 'data/changelog.json'];

/**
 * 11 步，权重合计 100。
 * build 是 iMac 独有的（NAS 上是 systemd 直接起 node，没有镜像）；
 * migrate 仍然排在 restart 之前：迁移失败时容器还跑着旧镜像，
 * 只回滚代码文件就行，站点不受影响 —— 与 NAS 的口径一致。
 */
const STEPS = [
  { id: 'preflight', label: '检查本机工具与 iMac 连通性', weight: 6 },
  { id: 'package', label: '打包本地最新代码', weight: 7 },
  { id: 'backup', label: '备份 iMac 现有代码', weight: 10 },
  { id: 'dbsafe', label: '备份 iMac 数据库快照', weight: 8 },
  { id: 'upload', label: '上传代码包到 iMac', weight: 18 },
  { id: 'extract', label: '解压覆盖到 ~/gp', weight: 6 },
  { id: 'build', label: '构建新版 Docker 镜像', weight: 14 },
  { id: 'migrate', label: '执行数据库结构迁移', weight: 10 },
  { id: 'restart', label: '切换容器并等待就绪', weight: 10 },
  { id: 'schema', label: '核对数据库结构', weight: 5 },
  { id: 'health', label: '健康检查与版本核对', weight: 6 },
];

const LOG_LIMIT = 260;          // 状态里保留的日志条数
const IMAC_INFO_TTL = 30000;    // iMac 版本信息缓存时长（轮询时避免每次 SSH）
const PENDING_TTL = 5000;       // 本地改动扫描缓存

function createDeployToImac(options = {}) {
  const rootDir = options.rootDir || path.join(__dirname, '..', '..');
  const localVersion = options.version || '';

  const env = process.env;
  const host = env.GP_IMAC_HOST || '192.168.31.59';
  const user = env.GP_IMAC_USER || 'meng-haibo';
  const gpDir = env.GP_IMAC_DIR || `/Users/${user}/gp`;
  const service = env.GP_IMAC_SERVICE || 'gp-terminal';
  const image = env.GP_IMAC_IMAGE || 'gp-terminal';
  const port = Number(env.GP_IMAC_PORT || APPS_PORT);
  const keyPath = env.GP_IMAC_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519_imac');
  const stateFile = path.join(rootDir, 'data', env.GP_IMAC_STATE || 'deploy-imac-state.json');
  const codeBackupDir = `${gpDir}/backup/code`;
  const dbBackupDir = `${gpDir}/backup/deploy`;

  const supported = process.platform === 'win32';

  /** 当前（或最近一次）推送任务 */
  let job = null;
  let imacInfoCache = { at: 0, data: null };
  let pendingCache = { at: 0, data: null };
  let lastDeploy = readJson(stateFile, null);

  function readJson(file, fallback) {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch {
      return fallback;
    }
  }

  function writeLastDeploy(next) {
    lastDeploy = next;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
    } catch {
      /* 写状态失败不影响推送本身 */
    }
  }

  /* ---------- 子进程：输出重定向到文件，避免管道 ---------- */

  let seqLog = 0;
  let tmpDir = null;
  function getTmpDir() {
    if (tmpDir) return tmpDir;
    tmpDir = path.join(os.tmpdir(), 'gp-deploy-imac');
    fs.mkdirSync(tmpDir, { recursive: true });
    return tmpDir;
  }

  function run(argv, opts = {}) {
    const { cwd, timeoutMs = 120000, onLine } = opts;
    return new Promise((resolve) => {
      const logPath = path.join(getTmpDir(), `step-${Date.now()}-${(seqLog += 1)}.log`);
      fs.writeFileSync(logPath, '');
      const fd = fs.openSync(logPath, 'a');
      let child = null;
      let tailTimer = null;
      let hardTimer = null;
      let seenLines = 0;
      let timedOut = false;
      let done = false;

      function collect() {
        let text;
        try {
          text = fs.readFileSync(logPath, 'utf8');
        } catch {
          return;
        }
        const lines = text.split(/\r?\n/);
        const upto = lines.length - 1; // 最后一行可能还没写完，先不消费
        for (let i = seenLines; i < upto; i += 1) {
          const line = lines[i];
          if (line && onLine) onLine(line);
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
        try { fs.unlinkSync(logPath); } catch { /* 临时文件删不掉就算了 */ }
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
        } catch { /* 写不进去就只靠退出码 */ }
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

  /* ---------- 远端命令构造 ---------- */

  function sshArgs(remoteCmd) {
    // BatchMode 保证不会卡在密码/口令提示；IdentitiesOnly 只用这一把 key，避免试探其它身份。
    return [
      '-i', keyPath,
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', 'ConnectTimeout=12',
      `${user}@${host}`,
      remoteCmd,
    ];
  }

  function ssh(remoteCmd, opts = {}) {
    return run(['ssh', ...sshArgs(remoteCmd)], opts);
  }

  /** scp 选项：macOS 有 sftp-server，不需要 -O；参数顺序固定为 源在前、目的地在最后 */
  function scpOptions() {
    return [
      '-i', keyPath,
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
    ];
  }

  /* ---------- 任务日志 ---------- */

  function pushLog(level, text) {
    if (!job) return;
    job.seq += 1;
    job.log.push({ seq: job.seq, at: Date.now(), level, text: String(text).slice(0, 400) });
    if (job.log.length > LOG_LIMIT) job.log.splice(0, job.log.length - LOG_LIMIT);
  }

  function setStep(id, status, detail) {
    if (!job) return;
    const idx = STEPS.findIndex((s) => s.id === id);
    if (idx < 0) return;
    job.stepIndex = idx;
    job.current = id;
    job.steps[idx].status = status; // pending / running / done / failed
    if (detail) job.steps[idx].detail = String(detail).slice(0, 200);
    let base = 0;
    for (let i = 0; i < STEPS.length; i += 1) {
      if (i < idx) base += STEPS[i].weight;
      else if (i === idx && status === 'done') base += STEPS[i].weight;
    }
    if (status === 'running') job.basePercent = base;
    job.percent = Math.min(100, base);
  }

  /* ---------- 本地未推送改动 ---------- */

  function collectFiles(dirpath, acc, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = fs.readdirSync(dirpath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dirpath, entry.name);
      if (entry.isDirectory()) collectFiles(full, acc, depth + 1);
      else if (entry.isFile()) acc.push(full);
    }
  }

  function scanPending() {
    const now = Date.now();
    if (pendingCache.data && now - pendingCache.at < PENDING_TTL) return pendingCache.data;
    const since = lastDeploy && lastDeploy.at ? Number(lastDeploy.at) : 0;
    const files = [];
    for (const item of CODE_ITEMS) {
      const full = path.join(rootDir, item);
      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        const acc = [];
        collectFiles(full, acc, 0);
        files.push(...acc);
      } else {
        files.push(full);
      }
    }
    let count = 0;
    let latestMtime = 0;
    const changed = [];
    for (const file of files) {
      let mtime = 0;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (mtime > latestMtime) latestMtime = mtime;
      if (mtime > since) {
        count += 1;
        if (changed.length < 8) changed.push(path.relative(rootDir, file));
      }
    }
    const data = {
      totalFiles: files.length,
      changedCount: count,
      changedFiles: changed,
      latestMtime,
      since,
    };
    pendingCache = { at: now, data };
    return data;
  }

  /* ---------- iMac 当前状态（按需缓存） ---------- */

  async function imacInfo(force = false) {
    const now = Date.now();
    if (!force && imacInfoCache.data && now - imacInfoCache.at < IMAC_INFO_TTL) return imacInfoCache.data;
    // 末尾 echo PRE_END 保证 ssh 退出码不受前面命令影响，连不通时输出里不会有 PRE_END
    const cmd = [
      'echo PRE_OK',
      `grep -m1 version ${gpDir}/package.json`,
      `${DOCKER} ps --filter name='^${service}$' --format '{{.Image}}|{{.Status}}' 2>&1 | head -2`,
      'echo PRE_END',
    ].join('; ');
    const res = await ssh(cmd, { timeoutMs: 30000 });
    const out = String(res.output || '');
    let version = '';
    const m = /"version"\s*:\s*"([^"]+)"/.exec(out);
    if (m) version = m[1];
    let status = '';
    let imageTag = '';
    const rows = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const row of rows) {
      if (!row.includes('|')) continue;
      const [img, st] = row.split('|');
      imageTag = (img || '').trim();
      status = (st || '').trim();
      break;
    }
    const reachable = /PRE_END/.test(out);
    let message = '';
    if (!reachable) {
      message = `无法连接 iMac（${res.timedOut ? '超时' : 'SSH 失败'}）`;
    } else if (!status && /Cannot connect to the Docker daemon|error during connect/i.test(out)) {
      message = 'Docker Desktop 未就绪（看护任务 60 秒内会自动拉起）';
    }
    const data = {
      reachable,
      version,
      service: status,
      image: imageTag,
      checkedAt: now,
      message,
    };
    imacInfoCache = { at: now, data };
    return data;
  }

  /* ---------- 容器操作 ---------- */

  /** 用指定镜像（tag 或 image id）重建容器；成功输出 RUN_OK */
  async function runContainer(imageRef, opts = {}) {
    const spec = [
      `--name ${service} --init --restart unless-stopped`,
      `-p ${port}:${APPS_PORT} -v ${gpDir}/data:/app/data -e TZ=Asia/Shanghai`,
      '-v "$HOME/.gp-writer/state:/run/gp-writer:ro" -e GP_INSTANCE=imac -e GP_REQUIRE_WRITER=1 -e GP_WRITER_DIR=/run/gp-writer',
      '--log-opt max-size=20m --log-opt max-file=5',
      imageRef,
    ].join(' ');
    // 正常退出，让在途请求、统计与 WAL 完成收尾。上次创建失败且容器不存在时也允许回退。
    const cmd = `if ${DOCKER} inspect ${service} >/dev/null 2>&1; then `
      + `${DOCKER} stop -t 15 ${service} >/dev/null && ${DOCKER} rm ${service} >/dev/null || exit 1; fi; `
      + `${DOCKER} run -d ${spec} && echo RUN_OK`;
    return ssh(cmd, { timeoutMs: 120000, ...opts });
  }

  /** 等 /api/health 有响应：输出 READY=<json> 或 NOT_READY（最多 45×2 秒） */
  async function waitReady(timeoutMs = 150000) {
    // 写成单行 for 循环：多段拼接时 `do` 后面若跟分号会变成语法错误
    const cmd = `ok=0; for n in $(seq 1 45); do out=$(curl -s --max-time 2 http://127.0.0.1:${port}/api/health); `
      + `if [ -n "$out" ]; then echo "READY=$out"; ok=1; break; fi; sleep 2; done; `
      + '[ "$ok" = "1" ] || echo NOT_READY';
    return ssh(cmd, { timeoutMs });
  }

  /** 从健康响应里取版本号 */
  function versionOfHealth(output) {
    const m = /READY=(\{.*\})/.exec(String(output || '').replace(/\r/g, ''));
    if (!m) return '';
    try {
      return String(JSON.parse(m[1]).version || '');
    } catch {
      return '';
    }
  }

  /* ---------------------------------------------------------
     v2.17.0：给「后台系统状态 / 日志 / 持仓互通」用的通用 SSH 入口
     和部署共用同一把私钥、同一套 BatchMode / IdentitiesOnly 选项。
     --------------------------------------------------------- */
  function exec(remoteCmd, opts = {}) {
    return ssh(remoteCmd, opts);
  }

  /** 本机 → iMac：把导出的持仓 JSON 交给 iMac 上的 portfolio-import.mjs */
  async function pushPortfolio({ file, remoteFile, userId, mode = 'merge' } = {}) {
    if (!file || !fs.existsSync(file)) throw new Error('待推送的持仓文件不存在');
    if (!userId) throw new Error('缺少账号 ID');
    const remote = remoteFile || `/tmp/gp-portfolio-push-${Date.now()}.json`;
    const probe = await ssh(`cd ${gpDir} && test -f scripts/portfolio-import.mjs && echo HAS_IMPORT`, { timeoutMs: 25000 });
    if (!/HAS_IMPORT/.test(String(probe.output || ''))) {
      throw new Error('iMac 上还没有 scripts/portfolio-import.mjs：请先用后台「部署到 iMac」推送一次代码，再做数据互通');
    }
    const up = await run(['scp', ...scpOptions(), file, `${user}@${host}:${remote}`], { timeoutMs: 120000 });
    if (!up.ok) throw new Error(`上传持仓文件到 iMac 失败：${tailLines(up.output, 2).join(' / ') || 'scp 退出异常'}`);
    const imported = await ssh(`cd ${gpDir} && ${NODE_BIN} scripts/portfolio-import.mjs ${remote} --user=${userId} --mode=${mode}`, { timeoutMs: 180000 });
    await ssh(`rm -f ${remote}`, { timeoutMs: 20000 });
    if (!imported.ok) {
      throw new Error(`iMac 导入持仓失败：${tailLines(imported.output, 3).join(' / ') || '脚本退出异常'}`);
    }
    return { ok: true, remoteFile: remote, output: String(imported.output || '').trim().slice(-600) };
  }

  /** iMac → 本机：让 iMac 导出某账号的持仓 JSON 并拉回来 */
  async function pullPortfolio({ file, remoteFile, userId } = {}) {
    if (!file) throw new Error('缺少本地落盘路径');
    if (!userId) throw new Error('缺少账号 ID');
    const remote = remoteFile || `/tmp/gp-portfolio-pull-${Date.now()}.json`;
    const probe = await ssh(`cd ${gpDir} && test -f scripts/portfolio-export.mjs && echo HAS_EXPORT`, { timeoutMs: 25000 });
    if (!/HAS_EXPORT/.test(String(probe.output || ''))) {
      throw new Error('iMac 上还没有 scripts/portfolio-export.mjs：请先用后台「部署到 iMac」推送一次代码，再做数据互通');
    }
    const exported = await ssh(`cd ${gpDir} && ${NODE_BIN} scripts/portfolio-export.mjs --user=${userId} --out=${remote}`, { timeoutMs: 120000 });
    if (!exported.ok) {
      throw new Error(`iMac 导出持仓失败：${tailLines(exported.output, 3).join(' / ') || '脚本退出异常'}`);
    }
    const down = await run(['scp', ...scpOptions(), `${user}@${host}:${remote}`, file], { timeoutMs: 120000 });
    await ssh(`rm -f ${remote}`, { timeoutMs: 20000 });
    if (!down.ok) throw new Error(`从 iMac 下载持仓文件失败：${tailLines(down.output, 2).join(' / ') || 'scp 退出异常'}`);
    return { ok: true, remoteFile: remote, output: String(exported.output || '').trim().slice(-600) };
  }

  function tailLines(output, n = 6) {
    return String(output || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-n);
  }

  /** 回滚代码文件到推送前的备份（容器未切换时用，线上不受影响） */
  async function rollbackCode(name) {
    if (!name) {
      pushLog('warn', `没有可用的代码备份，未自动回滚；如需人工恢复：tar xzf ${codeBackupDir}/<备份> -C ${gpDir}`);
      return false;
    }
    const restore = await ssh(`cd ${gpDir} && tar xzf ${codeBackupDir}/${name} && echo CODE_RESTORED`, { timeoutMs: 180000 });
    if (/CODE_RESTORED/.test(restore.output || '')) {
      pushLog('info', `已回滚代码（${name}），容器仍跑切换前的镜像，站点不受影响`);
      return true;
    }
    pushLog('error', `代码回滚失败：${tailLines(restore.output, 3).join(' / ')}；请人工恢复：cd ${gpDir} && tar xzf ${codeBackupDir}/${name}`);
    return false;
  }

  /* ---------- 推送主流程 ---------- */

  async function runDeploy() {
    const startedAt = Date.now();
    const pkgPath = path.join(getTmpDir(), 'gp-deploy.tar.gz');
    const stamp = new Date().toISOString().replace(/[-:TZ]/g, '').slice(0, 14);
    const tagVer = String(localVersion || 'latest').replace(/[^0-9A-Za-z_.-]/g, '-');
    const imageRef = `${image}:${tagVer}`;
    const backupName = `gp-before-${localVersion || 'x'}-${stamp}.tar.gz`;
    const dbSnapName = `gp-before-${localVersion || 'x'}-${stamp}.sqlite`;
    let imacBefore = '';
    let oldImageRef = '';   // 切换前容器用的镜像（id 或 tag），用于失败回滚
    let imacVersion = '';
    let backupMade = false; // 代码备份是否真的生成了（没有备份就不能自动回滚代码）

    try {
      // 1. preflight
      setStep('preflight', 'running');
      pushLog('info', '检查本机 ssh / scp 与部署私钥…');
      if (!fs.existsSync(keyPath)) {
        throw new Error(`缺少部署私钥：${keyPath}（跑一次 tools/_imac_key_setup.py 安装公钥）`);
      }
      const ver = await run(['ssh', '-V'], { timeoutMs: 15000 });
      const vm = /OpenSSH.*?(\d+)\.(\d+)/.exec(ver.output || '');
      pushLog('info', `本机 OpenSSH 版本：${vm ? `${vm[1]}.${vm[2]}` : '未知'}`);

      const pingCmd = [
        'echo PRE_OK',
        `grep -m1 version ${gpDir}/package.json`,
        `${DOCKER} ps --filter name='^${service}$' --format '{{.Image}}|{{.Status}}' 2>&1 | head -2`,
        `test -f ${gpDir}/deploy/Dockerfile && echo HAS_DOCKERFILE`,
        `test -x ${NODE_BIN} && echo HAS_NODE || command -v node`,
        `df -k ${gpDir} 2>/dev/null | tail -1`,
        'echo PRE_END',
      ].join('; ');
      const ping = await ssh(pingCmd, { timeoutMs: 45000 });
      const pout = String(ping.output || '');
      if (!/PRE_END/.test(pout)) {
        throw new Error(`无法连接 iMac ${host}：${ping.timedOut ? '连接超时' : 'SSH 认证或网络失败（私钥未安装？）'}`);
      }
      const pm = /"version"\s*:\s*"([^"]+)"/.exec(pout);
      imacBefore = pm ? pm[1] : '';
      if (!/HAS_DOCKERFILE/.test(pout)) {
        throw new Error(`iMac 上缺少 ${gpDir}/deploy/Dockerfile，无法构建镜像（先补一次部署目录）`);
      }
      if (!/HAS_NODE/.test(pout)) {
        throw new Error(`iMac 上找不到 node：${NODE_BIN}（迁移与结构核对要直接调它）`);
      }
      // 磁盘余量：构建镜像需要几百 MB 临时空间
      const dfRow = pout.split(/\r?\n/).find((l) => /\d+%/.test(l) && /\d{3,}/.test(l)) || '';
      const dfParts = dfRow.trim().split(/\s+/);
      if (dfParts.length >= 4) pushLog('info', `iMac 磁盘可用 ${dfParts[3]}（已用 ${dfParts[4] || '?'}）`);

      let containerStatus = '';
      for (const row of pout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
        if (!row.includes('|')) continue;
        const [img, st] = row.split('|');
        oldImageRef = (img || '').trim();
        containerStatus = (st || '').trim();
        break;
      }
      if (!containerStatus) {
        if (/Cannot connect to the Docker daemon|error during connect/i.test(pout)) {
          throw new Error('iMac 上的 Docker Desktop 未就绪：看护任务会在 60 秒内拉起，稍等再试');
        }
        throw new Error('iMac 上找不到 gp-terminal 容器，无法确定回滚目标，请先手工恢复容器');
      }
      // 用镜像 ID 做回滚锚点：同版本号重复部署时 tag 会被覆盖，ID 不会。
      const imgIdProbe = await ssh(`${DOCKER} inspect -f '{{.Image}}' ${service} 2>/dev/null`, { timeoutMs: 25000 });
      const imgId = String(imgIdProbe.output || '').trim().split(/\r?\n/).pop() || '';
      if (/^sha256:[0-9a-f]{64}$/.test(imgId)) oldImageRef = imgId;
      pushLog('info', `iMac 当前版本：${imacBefore || '未知'}，容器：${containerStatus}`);
      pushLog('info', `回滚锚点镜像：${oldImageRef}`);
      setStep('preflight', 'done', `当前 v${imacBefore || '?'}`);

      // 2. package
      setStep('package', 'running');
      const items = CODE_ITEMS.filter((item) => fs.existsSync(path.join(rootDir, item)));
      pushLog('info', `打包 ${items.length} 项：${items.join(' ')}`);
      try { fs.unlinkSync(pkgPath); } catch { /* 上次残留 */ }
      const tar = await run(['tar', '-czf', pkgPath, ...items], {
        cwd: rootDir,
        timeoutMs: 180000,
        onLine: (line) => pushLog('warn', line),
      });
      if (!tar.ok) {
        throw new Error(`打包失败：${tailLines(tar.output, 3).join(' / ') || 'tar 退出异常'}`);
      }
      const size = fs.statSync(pkgPath).size;
      pushLog('info', `代码包大小 ${(size / 1024 / 1024).toFixed(2)} MB`);
      setStep('package', 'done', `${(size / 1024 / 1024).toFixed(2)} MB`);

      // 3. backup：iMac 上的现有代码（不动 data/）
      setStep('backup', 'running');
      const backup = await ssh(
        `mkdir -p ${codeBackupDir} && cd ${gpDir} && tar czf ${codeBackupDir}/${backupName} ${items.join(' ')} && ls -l ${codeBackupDir}/${backupName}`,
        { timeoutMs: 180000 },
      );
      if (!backup.ok) {
        // 备份失败不阻断（例如磁盘满），但必须留痕，否则回滚没有依据
        pushLog('warn', `备份未成功（继续推送）：${tailLines(backup.output, 2).join(' / ')}`);
        setStep('backup', 'done', '跳过/失败');
      } else {
        backupMade = true;
        pushLog('info', `备份完成：${backupName}`);
        setStep('backup', 'done', backupName);
      }

      // 4. dbsafe：代码不推 data/，但改结构前必须先有一份可回滚的库。
      // VACUUM INTO 是在线一致性快照，容器在跑也能安全执行；失败只告警不阻断。
      setStep('dbsafe', 'running');
      const dbBackup = await ssh(
        `mkdir -p ${dbBackupDir} && cd ${gpDir} && if [ -f data/gp.sqlite ]; then ${NODE_BIN} scripts/backup-sqlite.mjs ${dbBackupDir}/${dbSnapName}; else echo NO_SQLITE; fi`,
        { timeoutMs: 240000 },
      );
      if (!dbBackup.ok) {
        pushLog('warn', `数据库快照未成功（继续推送）：${tailLines(dbBackup.output, 2).join(' / ')}`);
        setStep('dbsafe', 'done', '跳过/失败');
      } else if (/NO_SQLITE/.test(dbBackup.output || '')) {
        pushLog('info', 'iMac 上没有 SQLite 库（JSON 存储模式），跳过数据库快照');
        setStep('dbsafe', 'done', 'JSON 模式跳过');
      } else {
        pushLog('info', `数据库快照完成：${dbSnapName}`);
        setStep('dbsafe', 'done', dbSnapName);
      }

      // 5. upload
      setStep('upload', 'running');
      pushLog('info', `上传到 ${host}:${REMOTE_PKG}…`);
      const remoteTarget = `${user}@${host}:${REMOTE_PKG}`;
      const uploadProgress = (line) => {
        pushLog('info', line);
        const pm2 = /(\d{1,3})%/.exec(line);
        if (pm2 && job) {
          const sub = Math.min(100, Number(pm2[1]));
          const step = STEPS.find((s) => s.id === 'upload');
          job.percent = Math.min(99, Math.round(job.basePercent + (step.weight * sub) / 100));
        }
      };
      // 参数顺序：本地文件在前，远端地址在最后（scp 的语义是 源... 目的地）
      const upload = await run(['scp', ...scpOptions(), pkgPath, remoteTarget], {
        timeoutMs: 300000,
        onLine: uploadProgress,
      });
      if (!upload.ok) {
        throw new Error(`上传失败：${tailLines(upload.output, 3).join(' / ') || 'scp 退出异常'}`);
      }
      setStep('upload', 'done');

      // 6. extract
      setStep('extract', 'running');
      const extract = await ssh(
        // 2026-12-05：代码包从 Windows 打包，解压后 scripts/*.sh 没有 +x 位，
        // 会把安装器 chmod 出来的可执行位覆盖掉（NAS 上 systemd 直接执行脚本会 203/EXEC）。
        // 解压后统一补回来，保证部署不破坏守卫脚本的可执行性。
        `cd ${gpDir} && tar xzf ${REMOTE_PKG} && chmod +x scripts/*.sh 2>/dev/null; echo EXTRACT_OK && grep -m1 version package.json`,
        { timeoutMs: 180000 },
      );
      if (!/EXTRACT_OK/.test(extract.output || '')) {
        throw new Error(`解压失败：${tailLines(extract.output, 3).join(' / ')}`);
      }
      pushLog('info', `代码已覆盖到 ${gpDir}`);
      // v2.18.0：安装 / 更新宿主机状态采集任务（com.gp.status，每 60 秒写 ~/gp/data/host-status.json）。
      // 失败不阻断部署：后台容器读不到文件时会退回「当前容器」自述。
      const hostStatus = await ssh(
        `sh ${gpDir}/scripts/install-host-status.sh 2>&1 | tail -3`,
        { timeoutMs: 60000 },
      );
      const hsOut = String(hostStatus.output || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
      if (/HOST_STATUS_INSTALLED/.test(hsOut)) pushLog('info', `宿主机状态任务：${hsOut}`);
      else pushLog('warn', `宿主机状态任务未确认（不影响本次部署）：${hsOut || '无输出'}`);
      // 安装脚本会立即跑一次；文件存在就说明 node 路径 / 写权限 / 脚本都没问题
      const hsFile = await ssh(`test -s ${gpDir}/data/host-status.json && echo HOST_STATUS_FILE_OK`, { timeoutMs: 15000 });
      if (/HOST_STATUS_FILE_OK/.test(hsFile.output || '')) pushLog('info', '宿主机状态文件已生成（~/gp/data/host-status.json）');
      else pushLog('warn', '宿主机状态文件尚未生成，线上后台会先显示容器自身状态；下一轮 com.gp.status 运行后再看');
      setStep('extract', 'done');

      // 7. build：代码是打进镜像的，所以必须重建；基础镜像 node:24-bookworm-slim 已在本机，
      // 不用联网。BuildKit 会去 auth.docker.io 校验基础镜像导致超时，故走经典构建器。
      setStep('build', 'running');
      // 构建上下文是 ~/gp（里面有 bin/cloudflared 41MB、backup、data 共约 60MB）。
      // 幂等写一份 .dockerignore，把这些运行时/工具目录排除在上下文之外，每次少传 50MB+。
      const ignoreItems = [
        'data', 'backup', 'logs', 'bin', 'cf', 'deploy', 'data.prev',
        'node_modules', '.git', '*.log', '.nas-cred', '.nas-mnt',
      ];
      const ignoreWrite = await ssh(
        `cd ${gpDir} && printf '%s\\n' ${ignoreItems.map((x) => `'${x}'`).join(' ')} > .dockerignore && echo IGNORE_OK`,
        { timeoutMs: 20000 },
      );
      if (!/IGNORE_OK/.test(ignoreWrite.output || '')) {
        pushLog('warn', `写入 .dockerignore 失败（不影响构建，只是上下文会更大）：${tailLines(ignoreWrite.output, 2).join(' / ')}`);
      }
      pushLog('info', `构建镜像 ${imageRef}…`);
      const buildStarted = Date.now();
      const build = await ssh(
        `cd ${gpDir}/deploy && DOCKER_BUILDKIT=0 ${DOCKER} build -t ${imageRef} -f Dockerfile ..`,
        { timeoutMs: 600000 },
      );
      const buildLines = tailLines(build.output, 8);
      for (const line of buildLines) pushLog(build.ok ? 'info' : 'warn', line.slice(0, 200));
      if (!build.ok) {
        pushLog('warn', '构建失败，回滚代码文件（容器仍跑旧镜像，站点不受影响）…');
        await rollbackCode(backupMade ? backupName : '');
        throw new Error(`镜像构建失败：${buildLines.slice(-2).join(' / ') || 'docker build 退出异常'}`);
      }
      const buildSecs = ((Date.now() - buildStarted) / 1000).toFixed(1);
      pushLog('info', `镜像构建完成，用时 ${buildSecs} 秒`);
      setStep('build', 'done', `${imageRef} · ${buildSecs}s`);

      // 8. migrate：用刚上传的新代码把库升到新结构（脚本按 PRAGMA user_version 逐条执行）。
      // 特意放在切换容器之前：迁移失败时容器仍跑旧镜像，回滚代码即恢复原状。
      setStep('migrate', 'running');
      const migrate = await ssh(`cd ${gpDir} && ${NODE_BIN} scripts/migrate.mjs`, { timeoutMs: 240000 });
      const migrateLines = tailLines(migrate.output, 12);
      for (const line of migrateLines) pushLog(migrate.ok ? 'info' : 'warn', line);
      if (!migrate.ok) {
        pushLog('warn', '迁移失败，回滚代码文件…');
        await rollbackCode(backupMade ? backupName : '');
        throw new Error(`数据库迁移失败，代码已自动回滚、容器未切换（数据库快照：${dbSnapName}）`);
      }
      setStep('migrate', 'done', migrateLines[0] || '无需迁移');

      // 9. restart：重建容器（这是唯一真正停机的几秒）
      setStep('restart', 'running');
      pushLog('info', `切换容器 ${service} → ${imageRef}…`);
      const swap = await runContainer(imageRef);
      if (!/RUN_OK/.test(swap.output || '')) {
        pushLog('warn', `容器启动失败：${tailLines(swap.output, 3).join(' / ')}`);
        // v2.33.0：以前这里直接抛错就走人。可容器已经在 runContainer 里移除了，
        // 结果是「旧容器没了 + 新容器起不来 = 站点直接不可用」，明明 oldImageRef 早就备好了。
        if (oldImageRef) {
          pushLog('warn', `立即回滚到切换前的镜像 ${oldImageRef}…`);
          const back = await runContainer(oldImageRef);
          if (/RUN_OK/.test(back.output || '')) {
            const backReady = await waitReady(150000);
            const recovered = /READY=/.test(backReady.output || '');
            pushLog(recovered ? 'info' : 'error',
              recovered ? `已回滚到 ${oldImageRef}，站点恢复（旧版本）` : '回滚后仍未就绪，需人工介入');
          } else {
            pushLog('error', `回滚失败：${tailLines(back.output, 3).join(' / ')}`);
          }
        }
        throw new Error(`容器启动失败${oldImageRef ? '，已自动回滚到切换前的镜像' : ''}（数据库快照：${dbSnapName}）`);
      }
      const ready = await waitReady(150000);
      if (!/READY=/.test(ready.output || '')) {
        const logs = await ssh(`${DOCKER} logs --tail 25 ${service} 2>&1`, { timeoutMs: 40000 });
        for (const line of tailLines(logs.output, 10)) pushLog('warn', `启动日志：${line.slice(0, 200)}`);
        pushLog('warn', '健康检查未通过，回滚到切换前的镜像…');
        const back = await runContainer(oldImageRef);
        if (/RUN_OK/.test(back.output || '')) {
          const backReady = await waitReady(150000);
          const recovered = /READY=/.test(backReady.output || '');
          pushLog(recovered ? 'info' : 'error',
            recovered ? `已回滚到 ${oldImageRef}，站点恢复（旧版本）` : '回滚后仍未就绪，需人工介入');
        } else {
          pushLog('error', `回滚失败：${tailLines(back.output, 3).join(' / ')}`);
        }
        throw new Error(`新版本健康检查失败，已回滚到切换前的镜像（数据库快照：${dbSnapName}）`);
      }
      imacVersion = versionOfHealth(ready.output);
      pushLog('info', `/api/health 已响应（容器内版本 ${imacVersion || '未知'}）`);
      // 最新标签：看护脚本在容器丢失时用它重建，避免被硬编码的旧版本号悄悄回滚
      await ssh(`${DOCKER} tag ${imageRef} ${image}:${CURRENT_TAG} 2>&1 | tail -1`, { timeoutMs: 30000 });
      setStep('restart', 'done', imageRef);

      // 10. schema：代码结构 vs 线上库结构对照。
      // 推送不动 data/gp.sqlite，所以「加列/改约束」这类改动不会自动生效；
      // 这里把问题变成一次明确的失败提示（而不是等某个接口静默 500）。
      setStep('schema', 'running');
      const schemaCheck = await ssh(`cd ${gpDir} && ${NODE_BIN} scripts/check-schema.mjs`, { timeoutMs: 120000 });
      const schemaLines = tailLines(schemaCheck.output, 14);
      for (const line of schemaLines) pushLog(schemaCheck.ok ? 'info' : 'warn', line);
      if (!schemaCheck.ok) {
        throw new Error('数据库结构与新代码不一致：服务已用新镜像启动，缺表/缺列的接口会报错。请按上面的差异做迁移，或回滚代码（数据库快照已生成）');
      }
      setStep('schema', 'done', schemaLines.find((l) => /版本|一致/.test(l)) || '一致');

      // 11. health：版本核对 + 启动日志里的错误
      setStep('health', 'running');
      const health = await waitReady(60000);
      const liveVersion = versionOfHealth(health.output) || imacVersion;
      if (!liveVersion) {
        throw new Error('健康检查失败：/api/health 返回异常');
      }
      pushLog('info', `iMac 健康检查通过，线上版本：${liveVersion}`);
      if (localVersion && liveVersion !== localVersion) {
        pushLog('warn', `版本不一致：本机 ${localVersion} / iMac ${liveVersion}（若刚改过版本号，请确认 package.json 已随包上传）`);
      }
      const ps = await ssh(`${DOCKER} ps --filter name='^${service}$' --format '{{.Status}}|{{.Image}}' 2>&1`, { timeoutMs: 30000 });
      pushLog('info', `容器状态：${tailLines(ps.output, 2).join(' / ') || '未知'}`);
      const errTail = await ssh(`${DOCKER} logs --tail 30 ${service} 2>&1`, { timeoutMs: 40000 });
      const errLines = String(errTail.output || '').split(/\r?\n/).filter((l) => /Error|ERROR|error:|stack/.test(l)).slice(-4);
      for (const line of errLines) pushLog('warn', `启动日志：${line.slice(0, 200)}`);
      imacInfoCache = {
        at: Date.now(),
        data: {
          reachable: true,
          version: liveVersion,
          service: 'Up (healthy)',
          image: imageRef,
          checkedAt: Date.now(),
          message: '',
        },
      };
      pendingCache = { at: 0, data: null };
      setStep('health', 'done', `线上版本 ${liveVersion}`);

      job.status = 'success';
      job.percent = 100;
      const durationMs = Date.now() - startedAt;
      writeLastDeploy({
        at: Date.now(),
        ok: true,
        fromVersion: localVersion,
        imacVersion: liveVersion,
        previousImacVersion: imacBefore,
        image: imageRef,
        durationMs,
        backup: backupName,
        dbSnapshot: dbSnapName,
      });
      pushLog('info', `推送完成，用时 ${(durationMs / 1000).toFixed(1)} 秒`);
    } catch (err) {
      job.status = 'failed';
      job.error = err.message || String(err);
      if (job.steps[job.stepIndex] && job.steps[job.stepIndex].status === 'running') {
        job.steps[job.stepIndex].status = 'failed';
      }
      pushLog('error', `推送失败：${job.error}`);
      writeLastDeploy({
        at: Date.now(),
        ok: false,
        fromVersion: localVersion,
        imacVersion: '',
        previousImacVersion: imacBefore,
        image: imageRef,
        durationMs: Date.now() - startedAt,
        error: job.error,
      });
    } finally {
      try { fs.unlinkSync(pkgPath); } catch { /* 临时包删不掉不影响 */ }
      job.finishedAt = Date.now();
    }
  }

  function newJob() {
    return {
      id: `imac-${Date.now().toString(36)}`,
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
      steps: STEPS.map((s) => ({ id: s.id, label: s.label, weight: s.weight, status: 'pending', detail: '' })),
    };
  }

  function start() {
    if (!supported) {
      throw Object.assign(new Error('本机才有源文件，iMac 上不能自行推送'), { status: 400 });
    }
    if (job && job.status === 'running') {
      throw Object.assign(new Error('已有推送任务正在进行'), { status: 409 });
    }
    job = newJob();
    runDeploy();
    return { id: job.id };
  }

  function snapshot() {
    const pending = supported ? scanPending() : null;
    return {
      ok: true,
      supported,
      platform: process.platform,
      host,
      dir: gpDir,
      service,
      image,
      port,
      target: `${gpDir} · ${service}`,
      localVersion,
      last: lastDeploy,
      pending,
      job: job
        ? {
            id: job.id,
            status: job.status,
            percent: job.percent,
            startedAt: job.startedAt,
            finishedAt: job.finishedAt,
            current: job.current,
            error: job.error,
            steps: job.steps.map((s) => ({ ...s })),
            log: job.log.slice(-120),
          }
        : null,
      imac: imacInfoCache.data || null,
    };
  }

  /** 供 status 接口异步补 iMac 实时信息（缓存期内不重复 SSH） */
  async function snapshotWithImac() {
    const snap = snapshot();
    if (supported) {
      try {
        snap.imac = await imacInfo();
      } catch {
        snap.imac = snap.imac || { reachable: false, version: '', message: 'iMac 状态查询失败' };
      }
    }
    return snap;
  }

  return {
    start,
    snapshot,
    snapshotWithImac,
    imacInfo,
    exec,
    pushPortfolio,
    pullPortfolio,
    supported,
    host,
    user,
    path: { keyPath, rootDir, stateFile, gpDir, codeBackupDir, dbBackupDir },
  };
}

module.exports = { createDeployToImac, STEPS, CODE_ITEMS };
