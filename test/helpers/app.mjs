/**
 * 测试脚手架：把代码复制到临时目录，起一个隔离实例（不碰仓库里的 data/）。
 *
 * 用法：
 *   const app = await startApp();                  // 默认 json 存储
 *   const app = await startApp({ mode: 'sqlite' }); // 先迁移再起 sqlite
 *   const c = app.client();                         // 带 cookie 的简易客户端
 *   await app.stop();
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let portCursor = 19000 + Math.floor(Math.random() * 400);

/** 真占一下端口再释放，确认没被别的测试进程占了 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * 挑一个真正空闲的端口。
 * 背景：多个测试文件是独立进程并行跑的，各自随机起点仍可能撞到同一个端口，
 * 撞上时请求会打到兄弟实例（例如对方已有账号 → 注册被 403 拒绝），表现为莫名的 flake。
 */
async function pickFreePort() {
  for (let i = 0; i < 80; i += 1) {
    const port = portCursor++;
    if (await isPortFree(port)) return port;
  }
  throw new Error('找不到空闲端口给测试实例');
}

export class Client {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }

  async req(path, { method = 'GET', json, headers = {}, cookie } = {}) {
    const h = { ...headers };
    if (json !== undefined) h['Content-Type'] = 'application/json';
    const useCookie = cookie === undefined ? this.cookie : cookie;
    if (useCookie) h.Cookie = useCookie;
    const res = await fetch(`${this.base}${path}`, {
      method,
      redirect: 'manual',
      headers: h,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 非 JSON */ }
    const setCookie = res.headers.get('set-cookie');
    if (setCookie && cookie === undefined) {
      const first = setCookie.split(';')[0];
      this.cookie = first.endsWith('=') ? '' : first;
    }
    return { status: res.status, headers: res.headers, text, body };
  }

  get(path, opts) { return this.req(path, opts); }
  post(path, json, opts = {}) { return this.req(path, { ...opts, method: 'POST', json }); }
}

export async function startApp(opts = {}) {
  const {
    mode = 'json',
    env = {},
    seed = {}, // { users: [...], pushConfig: {...}, userdata: { userId: {...} } }
  } = opts;

  const work = mkdtempSync(join(tmpdir(), 'gp-test-'));
  for (const name of ['server.js', 'package.json']) {
    cpSync(join(ROOT, name), join(work, name));
  }
  for (const dir of ['lib', 'src', 'public', 'scripts']) {
    if (existsSync(join(ROOT, dir))) cpSync(join(ROOT, dir), join(work, dir), { recursive: true });
  }
  const dataDir = join(work, 'data');
  mkdirSync(dataDir, { recursive: true });

  if (seed.users) {
    writeFileSync(join(dataDir, 'users.json'), JSON.stringify({ users: seed.users }, null, 2));
  }
  if (seed.pushConfig) {
    writeFileSync(join(dataDir, 'push-config.json'), JSON.stringify(seed.pushConfig, null, 2));
  }
  for (const [userId, payload] of Object.entries(seed.userdata || {})) {
    const dir = join(dataDir, 'userdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${userId}.json`), JSON.stringify(payload, null, 2));
  }

  if (mode === 'sqlite') {
    const store = require(join(work, 'lib', 'store.js'));
    const report = store.migrateFromJson({ verify: true });
    if (report.verify && !report.verify.ok) {
      throw new Error(`测试数据迁移校验失败：${JSON.stringify(report.verify.problems)}`);
    }
    store.close();
  }

  // 故障恢复演练只在本次新建的隔离目录启动前放置测试快照。
  if (opts.beforeStart) {
    try { await opts.beforeStart({work,dataDir}); }
    catch (err) { rmSync(work,{recursive:true,force:true}); throw err; }
  }
  /*
   * 端口冲突重试：多个测试文件并行时，pickFreePort 的「探测-释放-再占」之间
   * 仍可能被兄弟实例抢先。此时子进程会 EADDRINUSE 直接退出，而 /api/health
   * 会被兄弟实例应答、把「别人的服务」误判成就绪（表现为 403/ECONNRESET 之类的怪失败）。
   * 这里用子进程自己的启动横幅（含本次端口）校验身份：日志里没有自己的端口，
   * 说明应答的是兄弟实例，就换端口重来。/api/health 仍只暴露状态与版本。
   */
  let child = null;
  let logs = '';
  let base = '';
  let ready = false;
  let lastError = '';
  for (let attempt = 0; attempt < 6 && !ready; attempt += 1) {
    const port = await pickFreePort();
    base = `http://127.0.0.1:${port}`;
    logs = '';
    child = spawn(process.execPath, ['server.js', `--port=${port}`, '--host=127.0.0.1'], {
      cwd: work,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_OPTIONS: '--disable-warning=ExperimentalWarning',
        ...(mode === 'sqlite' ? { STORE: 'sqlite' } : { STORE: 'json' }),
        // 测试默认不受 A 股交易时段影响（很多用例在晚上跑）；需要验证休市规则的用例显式传 0
        GP_PAPER_HOURS_DISABLE: process.env.GP_PAPER_HOURS_DISABLE || '1',
        // v2.30.0：行业查询默认关掉（CI 里没有外网，单测不该依赖东财接口）
        GP_PAPER_INDUSTRY_DISABLE: process.env.GP_PAPER_INDUSTRY_DISABLE || '1',
        ...env,
      },
    });
    child.stdout.on('data', (c) => { logs += c; });
    child.stderr.on('data', (c) => { logs += c; });

    for (let i = 0; i < 120; i += 1) {
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
      try {
        const res = await fetch(`${base}/api/health`);
        if (res.ok && logs.includes(`:${port}`)) { ready = true; break; }
      } catch { /* 还没起来 */ }
    }
    if (!ready) {
      lastError = logs;
      try { child.kill(); } catch { /* 已经退出 */ }
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!ready) {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响报错 */ }
    throw new Error(`实例启动超时（已重试）：\n${lastError}`);
  }

  return {
    base,
    work,
    dataDir,
    logs: () => logs,
    client: (cookie) => {
      const c = new Client(base);
      if (cookie) c.cookie = cookie;
      return c;
    },
    readData: (name) => readFileSync(join(dataDir, name), 'utf8'),
    // 只允许中断本次调用在临时目录启动的子进程，模拟突然掉电后的 WAL 恢复。
    async interrupt() {
      if (child.exitCode !== null || child.signalCode) return;
      await new Promise((resolve,reject)=>{
        child.once('exit',resolve);
        child.once('error',reject);
        if (!child.kill('SIGKILL')) reject(new Error('无法中断隔离进程'));
      });
    },
    async stop() {
      if (child.exitCode === null && !child.signalCode) child.kill();
      await new Promise((r) => setTimeout(r, 250));
      try { rmSync(work, { recursive: true, force: true }); } catch { /* 清理失败不影响测试结果 */ }
    },
  };
}

/** 注册第一个账号（空库时允许），返回已带 cookie 的客户端 */
export async function bootstrapAdmin(app, username = 'testadmin', password = 'testpass123') {
  const c = app.client();
  const res = await c.post('/api/auth/register', { username, password });
  if (res.status !== 200) throw new Error(`注册首个账号失败：${res.status} ${res.text}`);
  return c;
}

export function makeUser(overrides = {}) {
  return {
    id: 'utest0001',
    username: 'user1',
    salt: 'c0ffee',
    hash: 'deadbeef',
    primary: false,
    role: 'user',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}
