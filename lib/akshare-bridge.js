'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const root = path.join(__dirname, '..');
const worker = path.join(root, 'scripts', 'akshare_worker.py');

function pythonPath(env) {
  if (env.GP_AKSHARE === '0') return '';
  const exe = env.GP_AKSHARE_PYTHON || path.join(root, '.venv-akshare',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  return path.isAbsolute(exe) && fs.existsSync(exe) && fs.existsSync(worker) ? exe : '';
}

// A local, lazy child process. Only a fixed executable and script are passed to spawn.
// Do not give the data reader the application's account, push or database credentials.
function readerEnv() {
  const keep = /^(path|home|userprofile|systemroot|windir|localappdata|appdata|temp|tmp|tmpdir|lang|lc_all|https?_proxy|all_proxy|no_proxy|requests_ca_bundle|ssl_cert_file)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k))),
    OPENBLAS_NUM_THREADS: '1', TQDM_DISABLE: '1' };
}

function readerError(kind) {
  const messages = {
    import: 'AKShare 依赖未安装或导入失败',
    version: 'AKShare 版本不匹配，请按项目依赖文件安装',
    timeout: 'AKShare 请求超时',
    empty: 'AKShare 暂无该标的数据',
    busy: 'AKShare 请求队列已满',
    offline: 'AKShare 本地进程不可用',
  };
  const error = new Error(messages[kind] || 'AKShare 上游请求失败');
  if (kind === 'empty' || kind === 'busy') error.soft = true;
  return error;
}

function createBridge({ python = pythonPath(process.env), launch = spawn,
  startupMs = 20000, requestMs = 12000, idleMs = 180000 } = {}) {
  let child, timer, ready = false, sequence = 0, retryAt = 0;
  const pending = new Map();
  const inflight = new Map();
  const queue = [];

  function close(reason) {
    clearTimeout(timer);
    const proc = child;
    child = null;
    ready = false;
    if (reason) retryAt = Date.now() + 60000;
    proc?.stdin.end();
    proc?.kill();
    for (const job of [...pending.values(), ...queue]) {
      clearTimeout(job.timeout);
      job.reject(readerError(reason || 'offline'));
    }
    pending.clear();
    queue.length = 0;
  }

  function dispatch() {
    if (!ready) return;
    while (pending.size < 3 && queue.length) {
      const job = queue.shift();
      clearTimeout(job.timeout);
      pending.set(job.id, job);
      job.timeout = setTimeout(() => close('timeout'), requestMs);
      child.stdin.write(JSON.stringify({ ...job.args, id: job.id }) + '\n');
    }
    if (!pending.size) {
      timer = setTimeout(() => close(), idleMs);
      timer.unref();
      for (const stream of [child, child.stdin, child.stdout]) stream.unref?.();
    }
  }

  function start(retry = true) {
    const proc = launch(python, ['-I', '-X', 'utf8', '-u', worker], {
      cwd: root, env: readerEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    child = proc;
    const abort = () => { if (child === proc) close('offline'); };
    proc.once('error', abort);
    proc.once('close', (code) => {
      if (child !== proc) return;
      // Windows 的 venv 启动器偶尔因系统解释器尚未就绪退出 101。
      // 握手之前没有任何请求写入，只有这时才允许重启一次。
      if (!ready && retry && code === 101) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          try { start(false); } catch { close('offline'); }
        }, 250);
      } else abort();
    });
    proc.stdin.on('error', abort);
    const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on('error', abort);
    timer = setTimeout(() => close('timeout'), startupMs);
    lines.on('line', (line) => {
      if (child !== proc || !line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return abort(); }
      if (!ready) {
        if (!msg?.ready) return close(msg?.error || 'offline');
        clearTimeout(timer);
        ready = true;
      } else {
        const job = pending.get(msg?.id);
        if (!job) return abort();
        pending.delete(job.id);
        clearTimeout(job.timeout);
        if (Array.isArray(msg.rows) && msg.rows.length) job.resolve(msg.rows);
        else job.reject(readerError(msg.error || 'empty'));
      }
      dispatch();
    });
  }

  function request(args) {
    const key = JSON.stringify(args);
    if (inflight.has(key)) return inflight.get(key);
    if (!python || retryAt > Date.now()) return Promise.reject(readerError('offline'));
    if (queue.length >= 18) return Promise.reject(readerError('busy'));
    const result = new Promise((resolve, reject) => {
      const job = { args, resolve, reject, id: ++sequence };
      // Backpressure applies even if several long histories block all readers.
      job.timeout = setTimeout(() => {
        const index = queue.indexOf(job);
        if (index < 0) return;
        queue.splice(index, 1);
        reject(readerError('busy'));
      }, ready ? requestMs : startupMs + 500);
      queue.push(job);
      if (!child) {
        try { start(); } catch { close('offline'); }
      } else if (ready) {
        clearTimeout(timer);
        for (const stream of [child, child.stdin, child.stdout]) stream.ref?.();
        dispatch();
      }
    }).finally(() => inflight.delete(key));
    inflight.set(key, result);
    return result;
  }

  return { enabled: Boolean(python), request, close: () => close() };
}

module.exports = { createBridge, pythonPath };
