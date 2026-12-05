/**
 * v2.22.0：系统状态 / 系统日志跟随当前线上侧（NAS / iMac）
 * ---------------------------------------------------------
 * 这里测的是 src/lib/side-status.js 的纯逻辑：
 *   - 这台后台自己跑在哪一侧（dev / nas / imac / unknown）
 *   - 「线上是哪一侧」的判定顺序（本机 role → 公网 health → 最近切换记录）
 *   - 两侧采集命令与解析（NAS systemd / iMac launchctl + docker）
 *   - 日志源与取法、统计存储合并、页面说明文案
 * 真正的 SSH / 本地命令由 server.js 注入，不在单测里跑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const side = require('../src/lib/side-status.js');

test('detectSelfSide：Windows=dev，/data/gp=nas，/app/data=iMac 容器', () => {
  assert.equal(side.detectSelfSide({ platform: 'win32', dir: 'E:\\x' }), 'dev');
  assert.equal(side.detectSelfSide({ platform: 'linux', dir: '/data/gp' }), 'nas');
  assert.equal(side.detectSelfSide({ platform: 'linux', dir: '/data/gp/src/lib' }), 'nas');
  assert.equal(side.detectSelfSide({
    platform: 'linux',
    dir: '/app',
    existsSync: (p) => p === '/app/data',
  }), 'imac');
  assert.equal(side.detectSelfSide({ platform: 'linux', dir: '/opt/app', existsSync: () => false }), 'unknown');
});

test('readLocalRoleFrom：active / standby 规范化，坏数据不抛', () => {
  assert.deepEqual(
    side.readLocalRoleFrom({ role: 'ACTIVE', instance: 'nas', switchAt: 123, by: 'manual' }),
    { role: 'active', instance: 'nas', switchAt: 123, by: 'manual' },
  );
  assert.equal(side.readLocalRoleFrom({ role: 'standby' }).role, 'standby');
  assert.equal(side.readLocalRoleFrom({ role: 'weird' }).role, 'unknown');
  assert.equal(side.readLocalRoleFrom(null), null);
});

test('resolveActiveSideFrom：本机 role 优先 → 公网 health → 最近一次切换记录', () => {
  // 自己是 NAS 且 role=active：不用问任何人
  assert.deepEqual(
    side.resolveActiveSideFrom({ selfSide: 'nas', localRole: { role: 'active', switchAt: 111 } }),
    { side: 'nas', source: 'local-role', selfRole: 'active', switchAt: 111 },
  );
  // iMac 容器是备机：线上在 NAS，靠公网 health 的 instance 判定
  assert.deepEqual(
    side.resolveActiveSideFrom({
      selfSide: 'imac',
      localRole: { role: 'standby', switchAt: 0 },
      publicInstance: 'nas',
    }),
    { side: 'nas', source: 'public-health', selfRole: 'standby', switchAt: 0 },
  );
  // 开发机：没有 role.json，公网可达时看 instance
  assert.equal(
    side.resolveActiveSideFrom({ selfSide: 'dev', publicInstance: 'imac' }).side,
    'imac',
  );
  // 公网也不可达：退回最近一次成功的切换记录
  assert.deepEqual(
    side.resolveActiveSideFrom({
      selfSide: 'dev',
      publicInstance: '',
      lastSwitch: { ok: true, target: 'nas', at: 456 },
    }),
    { side: 'nas', source: 'last-switch', selfRole: 'unknown', switchAt: 456 },
  );
  // 失败的那次切换记录不能当线上侧
  assert.equal(
    side.resolveActiveSideFrom({ selfSide: 'dev', lastSwitch: { ok: false, target: 'nas' } }).side,
    '',
  );
  // 全都拿不到：不瞎猜，交给页面显示「判断不出」
  const none = side.resolveActiveSideFrom({ selfSide: 'dev' });
  assert.equal(none.side, '');
  assert.equal(none.source, 'unknown');
});

const NAS_OUT = [
  'SYS_OK',
  '{',
  '  "name": "global-pulse-terminal",',
  '  "version": "2.22.0",',
  '  "private": true',
  '}',
  'MT=1796438347',
  'APP=active',
  'APPD=running',
  'TUN=active',
  'FAILT=active',
  'SNAPT=active',
  'BKT=inactive',
  'STATSF=4500',
  'DBSZ=1572864',
  'DF=/dev/mapper/data_sec  9.7G  1.1G  8.2G   12% /data',
  'BK=/data/backup/gp-data/gp-20261205.sqlite',
  'BK=/data/backup/gp-data/gp-20261201.sqlite',
  'BK=/data/backup/gp-data/gp-20261130.sqlite',
  'SYS_END',
].join('\n');

test('parseNasFacts：服务 / 定时任务 / 备份 / 磁盘 / 统计存储都取到', () => {
  const f = side.parseNasFacts(NAS_OUT, { host: '192.168.31.175', now: 1000 });
  assert.equal(f.source, 'nas');
  assert.equal(f.version, '2.22.0');
  assert.equal(f.reachable, true);
  assert.equal(f.services['gp-terminal（systemd 服务）'], 'active');
  assert.equal(f.services['cloudflared 隧道（gp-tunnel）'], 'active');
  assert.equal(f.timers['gp-failover.timer（容错代理 · 每 60 秒）'], 'active');
  assert.equal(f.timers['gp-snapshot.timer（数据库快照 · 每 10 分钟）'], 'active');
  assert.equal(f.timers['gp-data-backup.timer（每日 03:30 备份）'], 'inactive');
  assert.deepEqual(f.backups, ['gp-20261205.sqlite', 'gp-20261201.sqlite', 'gp-20261130.sqlite']);
  assert.match(f.disk, /9\.7G/);
  assert.equal(f.stats.mode, 'sqlite');
  assert.equal(f.stats.fileBytes, 1572864);
  assert.equal(f.stats.statsJsonBytes, 4500);
  assert.equal(f.deployedAt, new Date(1796438347 * 1000).toISOString());
});

test('parseNasFacts：备机（服务停着）判成 stopped/inactive，不是 unknown', () => {
  const f = side.parseNasFacts([
    'SYS_OK', 'APP=inactive', 'APPD=dead', 'TUN=inactive', 'FAILT=inactive',
    'SNAPT=inactive', 'BKT=inactive', 'SYS_END',
  ].join('\n'));
  assert.equal(f.services['gp-terminal（systemd 服务）'], 'stopped');
  assert.equal(f.services['cloudflared 隧道（gp-tunnel）'], 'inactive');
  assert.deepEqual(f.backups, []);
});

const IMAC_OUT = [
  'SYS_OK',
  '{',
  '  "version": "2.20.0",',
  '}',
  'MT=1796400000',
  'APP=Up 3 hours',
  'IMG=gp-terminal:current',
  '123  0  com.gp.watchdog',
  '999  0  com.gp.tunnel',
  '-    0  com.gp.backup',
  '-    0  com.gp.nas-sync',
  '456  0  com.gp.failover',
  '-    0  com.gp.status',
  'STATSF=0',
  'DBSZ=4194304',
  'DF=/dev/disk1s1  234Gi  120Gi  100Gi  55% /',
  'BK=/Users/meng-haibo/gp/backup/gp-20261203230000.sqlite',
  'BK=/Users/meng-haibo/gp/backup/gp-20261203225000.sqlite',
  'SYS_END',
].join('\n');

test('parseImacFacts：备机容器停着判成 stopped（不是 unknown）', () => {
  const f = side.parseImacFacts([
    'SYS_OK', 'APP=Exited (0) 2 hours ago', 'IMG=gp-terminal:2.20.0',
    '-    0  com.gp.tunnel', '-    0  com.gp.failover', 'SYS_END',
  ].join('\n'));
  assert.equal(f.services['gp-terminal（Docker 容器）'], 'stopped');
  assert.equal(f.services['cloudflared 隧道（launchd）'], 'inactive');
  assert.equal(f.container.image, 'gp-terminal:2.20.0');
});

test('parseImacFacts：Docker 容器 / launchd 任务 / 备份都取到', () => {
  const f = side.parseImacFacts(IMAC_OUT, { host: '192.168.31.59', now: 2000 });
  assert.equal(f.source, 'imac');
  assert.equal(f.version, '2.20.0');
  assert.equal(f.services['gp-terminal（Docker 容器）'], 'active');
  assert.equal(f.services['cloudflared 隧道（launchd）'], 'active');
  assert.match(f.serviceDetail['gp-terminal（Docker 容器）'], /Up 3 hours/);
  assert.equal(f.timers['com.gp.watchdog（看护任务 · 每 5 分钟）'], 'active');
  assert.equal(f.timers['com.gp.backup（数据库快照 · 每 10 分钟）'], 'active');
  assert.equal(f.timers['com.gp.failover（容错代理 · 每 60 秒）'], 'active');
  assert.deepEqual(f.backups, ['gp-20261203230000.sqlite', 'gp-20261203225000.sqlite']);
  assert.equal(f.stats.mode, 'sqlite');
  assert.equal(f.stats.dbBytes, 4194304);
});

test('parseLaunchctl：pid 列是数字=在跑，是 - 只算 loaded', () => {
  assert.deepEqual(side.parseLaunchctl('123 0 com.gp.watchdog\n- 0 com.gp.backup\n'), {
    'com.gp.watchdog': 'running(123)',
    'com.gp.backup': 'loaded',
  });
});

test('采集命令都带 SYS_OK / SYS_END 与关键字段（远端失败靠它判断）', () => {
  const nas = side.nasFactsCommand();
  for (const key of ['SYS_OK', 'SYS_END', 'systemctl is-active gp-terminal', 'gp-failover.timer', 'gp-data-backup.timer', '/data/backup/gp-data/', 'df -h /data']) {
    assert.ok(nas.includes(key), `NAS 采集命令缺少 ${key}`);
  }
  const imac = side.imacFactsCommand();
  for (const key of ['SYS_OK', 'SYS_END', 'docker ps', 'launchctl list', '~/gp/backup/', 'df -h ~']) {
    assert.ok(imac.includes(key), `iMac 采集命令缺少 ${key}`);
  }
});

test('日志：NAS 走 journalctl / 文件，iMac 走 docker logs / 文件，id 不认识时回退第一项', () => {
  assert.equal(side.pickLogSource('nas', 'app').unit, 'gp-terminal');
  assert.match(side.nasLogCommand(side.pickLogSource('nas', 'app'), 100), /journalctl -u gp-terminal .* -n 100/);
  assert.match(side.nasLogCommand(side.pickLogSource('nas', 'server'), 100), /tail -n 100 \/data\/gp\/logs\/server\.log/);
  assert.match(side.imacLogCommand(side.pickLogSource('imac', 'app'), 50), /docker logs --tail 50 gp-terminal/);
  assert.equal(side.pickLogSource('nas', 'not-exist').id, 'app');
  assert.equal(side.pickLogSource('imac', 'not-exist').id, 'app');
  assert.equal(side.logCommand('nas', side.pickLogSource('nas', 'app'), 10).slice(0, 12), 'echo LOG_OK;');
});

test('mergeStats：看的是对端时统计天数留空，不拿本机天数冒充', () => {
  const local = { mode: 'json', days: 14, keepDays: 120, loginLimit: 2000, onlineWindowMin: 5 };
  const remote = side.mergeStats({ mode: 'sqlite', dbBytes: 1572864, fileBytes: 1572864, days: null }, local, { sameSide: false });
  assert.equal(remote.mode, 'sqlite');
  assert.equal(remote.fileBytes, 1572864);
  assert.equal(remote.days, null);
  assert.equal(remote.keepDays, 120);

  const same = side.mergeStats({ mode: 'sqlite', dbBytes: 100 }, local, { sameSide: true });
  assert.equal(same.days, 14, '本机就是线上时天数用本进程 store');
});

test('statusNote：本机 / 开发机 / 备机 / 判断不出 各有明确说明', () => {
  assert.match(side.statusNote({ side: 'nas', selfSide: 'nas', selfRole: 'active' }), /就在本机（NAS）/);
  assert.match(side.statusNote({ side: 'nas', selfSide: 'dev', source: 'public-health' }), /线上在 NAS.*SSH/);
  assert.match(side.statusNote({ side: 'nas', selfSide: 'imac', selfRole: 'standby' }), /备机.*线上在 NAS/);
  assert.match(side.statusNote({ side: '', selfSide: 'dev' }), /判断不出/);
  assert.equal(side.sideLabel('nas'), 'NAS');
  assert.equal(side.sideLabel('imac'), 'iMac');
  assert.equal(side.sideLabel(''), '本机');
});
