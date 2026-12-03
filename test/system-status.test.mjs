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
