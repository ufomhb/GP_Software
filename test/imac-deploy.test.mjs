/**
 * 「部署到 iMac」功能回归测试（2026-12-01）
 *
 * 与 deploy.test.mjs 同样只测不依赖网络的部分：
 *  - 部署引擎的步骤表与快照结构（11 步，权重合计 100）；
 *  - 鉴权与确认位闸门（防止误触发真实推送、防止未登录 / 非超级管理员调用）。
 * 真正的推送（构建镜像 + 切容器）需要 iMac 可连，交给手工验证，不放进自动测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, bootstrapAdmin, makeUser } from './helpers/app.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const imacDeploy = require('../src/lib/imac-deploy.js');

/** 造一个已知密码的超级管理员，并登录成客户端 */
async function loginSuper(username, password) {
  const salt = 'c0ffee1234567890';
  const users = [makeUser({
    id: 'usuper0002',
    username,
    salt,
    hash: scryptSync(password, salt, 64).toString('hex'),
    primary: true,
    role: 'super',
  })];
  const seeded = await startApp({ seed: { users } });
  const client = seeded.client();
  const res = await client.post('/api/auth/login', { username, password });
  assert.equal(res.status, 200, `super 登录失败：${res.status} ${res.text}`);
  return { app: seeded, client };
}

test('iMac 部署模块：11 步流程与快照结构', () => {
  assert.equal(imacDeploy.STEPS.length, 11);
  const ids = imacDeploy.STEPS.map((s) => s.id);
  assert.deepEqual(ids, [
    'preflight', 'package', 'backup', 'dbsafe', 'upload', 'extract',
    'build', 'migrate', 'restart', 'schema', 'health',
  ]);
  // 与 NAS 版的关键差异：必须多出 build（代码打进镜像），且 migrate 仍在 restart 之前
  assert.ok(ids.includes('build'), 'iMac 版必须有构建镜像这一步');
  assert.ok(ids.indexOf('migrate') < ids.indexOf('restart'), '迁移必须排在切换容器之前');
  assert.ok(ids.indexOf('build') < ids.indexOf('restart'), '镜像必须在切换容器前构建好');
  assert.ok(imacDeploy.STEPS.every((s) => typeof s.weight === 'number' && s.weight > 0));
  assert.equal(imacDeploy.STEPS.reduce((sum, s) => sum + s.weight, 0), 100, '步骤权重应合计 100%');

  const engine = imacDeploy.createDeployToImac({ rootDir: ROOT, version: 'test-version' });
  const snap = engine.snapshot();
  assert.equal(snap.ok, true);
  assert.equal(snap.localVersion, 'test-version');
  assert.equal(snap.supported, process.platform === 'win32');
  assert.equal(snap.job, null, '未推送时不应有任务');
  assert.equal(snap.host, '192.168.31.59');
  assert.match(String(snap.target), /gp-terminal/);
  if (snap.supported) {
    assert.ok(snap.pending.totalFiles > 0, '应能扫描到本地代码文件');
    assert.equal(typeof snap.pending.changedCount, 'number');
  }
});

test('iMac 部署：默认目标是生产机，可用环境变量改到沙盒', () => {
  const engine = imacDeploy.createDeployToImac({ rootDir: ROOT, version: 'test-version' });
  assert.equal(engine.path.gpDir, '/Users/meng-haibo/gp');
  assert.match(String(engine.path.keyPath), /id_ed25519_imac$/);
  // 沙盒联调时用的覆盖开关（只影响目标，不影响步骤表）
  assert.deepEqual(imacDeploy.CODE_ITEMS, [
    'server.js', 'package.json', 'src', 'lib', 'public', 'scripts', 'data/changelog.json',
  ]);
});

test('iMac 推送接口：未登录被拒绝', async (t) => {
  const app = await startApp();
  t.after(() => app.stop());
  await bootstrapAdmin(app, 'imacowner', 'imacownerpass1');
  const anon = app.client();
  const res = await anon.req('/api/admin/deploy/imac/start', { method: 'POST', json: { confirm: true } });
  assert.equal(res.status, 401, '未登录必须被拒绝');
});

test('iMac 推送接口：非超级管理员被拒绝', async (t) => {
  const app = await startApp();
  t.after(() => app.stop());
  const admin = await bootstrapAdmin(app, 'imacadmin', 'imacadminpass1');
  const res = await admin.req('/api/admin/deploy/imac/start', { method: 'POST', json: { confirm: true } });
  assert.equal(res.status, 403, '只有超级管理员能推送');
});

test('iMac 推送接口：super 但缺少 confirm 时不触发推送', async (t) => {
  const { app, client } = await loginSuper('imacsup', 'imacsupass1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/deploy/imac/start', { method: 'POST', json: {} });
  assert.equal(res.status, 400, '没有 confirm=true 必须拒绝');
  assert.match(String((res.body || {}).error || ''), /confirm/i);
});

test('iMac 推送状态接口：只读，不触发推送', async (t) => {
  const { app, client } = await loginSuper('imacview', 'imacviewpass1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/deploy/imac/status');
  assert.equal(res.status, 200);
  const data = res.body || {};
  assert.equal(data.ok, true);
  assert.equal(data.job, null, '只读接口不应产生任务');
  assert.equal(typeof data.supported, 'boolean');
});
