/**
 * v2.18.0：iMac 宿主机状态文件 → 线上后台系统状态
 * ---------------------------------------------------------
 * iMac 上的 com.gp.status 每 60 秒写 ~/gp/data/host-status.json；
 * 容器内后台读不到宿主机 launchd / Docker，必须直接展示这份文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from './helpers/app.mjs';

function statusFile(mut = {}) {
  return {
    source: 'imac',
    schema: 1,
    host: '192.168.31.59',
    hostLabel: 'iMac（192.168.31.59）',
    reachable: true,
    platform: 'darwin（23.6.0）',
    hostname: 'imac.local',
    version: '2.18.0',
    deployedAt: '2026-12-03T12:00:00.000Z',
    uptimeSeconds: 3600,
    loadavg: [0.5, 0.4, 0.3],
    services: {
      'gp-terminal（Docker 容器）': 'active',
      'cloudflared 隧道（launchd）': 'active',
    },
    serviceDetail: {
      'gp-terminal（Docker 容器）': 'Up 3 hours · gp-terminal:current',
      'cloudflared 隧道（launchd）': 'com.gp.tunnel running(123)',
    },
    timers: {
      'com.gp.watchdog': 'active',
      'com.gp.backup': 'active',
      'com.gp.nas-sync': 'active',
      'com.gp.status': 'active',
    },
    disk: '/dev/disk1s1 234Gi 120Gi 100Gi 55% /',
    backups: ['gp-20261203230000.sqlite', 'gp-20261203225000.sqlite'],
    container: { status: 'Up 3 hours', image: 'gp-terminal:current' },
    writer: { script: 'scripts/host-status.mjs', pid: 123, tookMs: 80 },
    checkedAt: Date.now(),
    note: '',
    ...mut,
  };
}

async function withApp(file, fn) {
  const app = await startApp({
    env: { ALLOW_REGISTER: '1', GP_IMAC_DISABLE: '1', GP_HOST_STATUS_FILE: file },
  });
  try {
    const c = app.client();
    const r = await c.post('/api/auth/register', { username: 'sysstat1', password: 'sysstat-pw-100' });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    return await fn(c);
  } finally {
    await app.stop();
  }
}

test('v2.18.0 系统状态：容器内直接读 iMac 宿主机状态文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-host-status-'));
  const file = join(dir, 'host-status.json');
  try {
    writeFileSync(file, JSON.stringify(statusFile()), 'utf8');
    await withApp(file, async (c) => {
      const sys = await c.get('/api/admin/system');
      assert.equal(sys.status, 200, JSON.stringify(sys.body));
      assert.equal(sys.body.source, 'imac');
      assert.equal(sys.body.fromStatusFile, true);
      assert.equal(sys.body.host, '192.168.31.59');
      assert.equal(sys.body.services['gp-terminal（Docker 容器）'], 'active');
      assert.equal(sys.body.timers['com.gp.nas-sync'], 'active');
      assert.deepEqual(sys.body.backups, ['gp-20261203230000.sqlite', 'gp-20261203225000.sqlite']);
      assert.match(sys.body.note, /com\.gp\.status/);
      assert.equal(sys.body.repository, undefined);
      assert.ok(sys.body.repo, 'repo 字段仍保留');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.18.0 系统状态：状态文件超过 10 分钟未更新时提示 stale', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-host-status-'));
  const file = join(dir, 'host-status.json');
  try {
    writeFileSync(file, JSON.stringify(statusFile({ checkedAt: Date.now() - 30 * 60 * 1000 })), 'utf8');
    await withApp(file, async (c) => {
      const sys = await c.get('/api/admin/system');
      assert.equal(sys.status, 200, JSON.stringify(sys.body));
      assert.equal(sys.body.stale, true);
      assert.match(sys.body.note, /分钟未更新|com\.gp\.status/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------
   v2.22.0：系统状态 / 系统日志跟着「当前线上侧」走
   --------------------------------------------------------- */

test('v2.22.0 系统状态：明确标出线上侧、本机角色、取数方式与统计存储', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-host-status-'));
  const file = join(dir, 'host-status.json');
  try {
    writeFileSync(file, JSON.stringify(statusFile({
      stats: { mode: 'sqlite', fileBytes: 4194304, dbBytes: 4194304, statsJsonBytes: 0, days: null },
    })), 'utf8');
    await withApp(file, async (c) => {
      const sys = await c.get('/api/admin/system?fresh=1');
      assert.equal(sys.status, 200, JSON.stringify(sys.body));
      const b = sys.body;
      assert.equal(b.activeSide, 'imac', '状态文件场景线上侧就是 iMac');
      assert.equal(b.sideLabel, 'iMac');
      assert.equal(b.fetchMode, 'status-file');
      assert.equal(b.selfRole, 'active');
      assert.ok(b.stats, '必须返回 stats 对象（统计存储卡片用它）');
      assert.equal(b.stats.mode, 'sqlite');
      assert.equal(b.stats.fileBytes, 4194304);
      assert.equal(b.stats.keepDays, 120, '保留上限来自服务端常量');
      assert.equal(b.stats.loginLimit, 2000);
      assert.equal(b.stats.onlineWindowMin, 5);
      assert.equal(b.statsFileBytes, b.stats.fileBytes, '旧字段保持兼容');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.22.0 系统状态：禁止连远端（测试环境）时给出本机状态 + 明确说明，不冒充线上', async () => {
  const app = await startApp({ env: { ALLOW_REGISTER: '1', GP_IMAC_DISABLE: '1' } });
  try {
    const c = app.client();
    const r = await c.post('/api/auth/register', { username: 'syslocal1', password: 'syslocal-pw-100' });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    const sys = await c.get('/api/admin/system?fresh=1');
    assert.equal(sys.status, 200, JSON.stringify(sys.body));
    const b = sys.body;
    assert.equal(b.ok, true);
    assert.ok(b.stats && typeof b.stats.fileBytes === 'number', '统计存储始终有结构');
    // 本机侧按平台取：Windows 开发机 = dev；Linux/macOS 非部署路径下识别不出 = unknown。
    // 红线是不许冒充线上侧（nas / imac），所以只断言「不是线上侧」
    assert.ok(['dev', 'unknown'].includes(b.selfSide), `selfSide=${b.selfSide}`);
    // 没有公网 / 没有 role.json：不猜线上侧，交给页面显示「判断不出」
    assert.equal(b.activeSide, '');
    assert.match(b.note, /判断不出|本机/);
    assert.ok(Array.isArray(b.backups));
  } finally {
    await app.stop();
  }
});

test('v2.22.0 系统日志：返回本机日志时也带 sideLabel / fetchMode，不再固定写 iMac', async () => {
  const app = await startApp({ env: { ALLOW_REGISTER: '1', GP_IMAC_DISABLE: '1' } });
  try {
    const c = app.client();
    const r = await c.post('/api/auth/register', { username: 'syslogs1', password: 'syslogs-pw-100' });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.body));
    const logs = await c.get('/api/admin/logs?file=app&lines=10');
    assert.equal(logs.status, 200, JSON.stringify(logs.body));
    assert.equal(logs.body.source, 'self');
    assert.equal(logs.body.sideLabel, '本机');
    assert.equal(logs.body.fetchMode, 'local');
    assert.ok(Array.isArray(logs.body.files));
  } finally {
    await app.stop();
  }
});
