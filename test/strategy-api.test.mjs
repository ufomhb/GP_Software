/**
 * 持仓策略接口集成测试（2026-11-17）
 *
 * 用真实启动的实例跑 HTTP 往返：确认路由接线、鉴权、参数保存与回读一致。
 * 只覆盖不依赖行情的路径（GET 快照 / POST 参数）；记录与评价要打行情接口，
 * 逻辑部分已在 test/strategy-log.test.mjs 里用注入数据覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { startApp, makeUser } from './helpers/app.mjs';

async function loginSuper(username, password, mode = 'json') {
  const salt = 'c0ffee1234567890';
  const users = [makeUser({
    id: 'ustrategy01',
    username,
    salt,
    hash: scryptSync(password, salt, 64).toString('hex'),
    primary: true,
    role: 'super',
  })];
  const app = await startApp({ mode, seed: { users } });
  const client = app.client();
  const res = await client.post('/api/auth/login', { username, password });
  assert.equal(res.status, 200, `super 登录失败：${res.status} ${res.text}`);
  return { app, client };
}

for (const mode of ['json','sqlite']) test('持仓复核独立保存、拒绝未知模式并保留旧模型设置 ' + mode, async t => {
  const {app,client} = await loginSuper('reviewtest','reviewtest1',mode);
  t.after(()=>app.stop());
  const snapshot = async () => (await client.req('/api/admin/strategy')).body;
  const before = await snapshot();
  assert.equal(before.paperReview.mode,'auto');
  assert.equal(before.paperReview.passed,false);
  assert.equal(before.paperReview.base.hitRate,null);
  const post = patch => client.post('/api/admin/strategy/config',patch);
  assert.equal((await post({paperMode:'invalid'})).status,400);
  for (const paperMode of ['shadow','off','auto']) {
    const result = await post({paperMode});
    assert.equal(result.status,200);
    assert.equal(result.body.paperReview.mode,paperMode);
    assert.deepEqual(result.body.rules,before.rules);
    await post({rules:{...before.rules}});
    const after = await snapshot();
    assert.equal(after.paperReview.mode,paperMode);
    assert.equal(after.quant.enabled,before.quant.enabled);
  }
});

test('策略接口：未登录被拒绝', async (t) => {
  const app = await startApp();
  t.after(() => app.stop());
  const anon = app.client();
  const res = await anon.req('/api/admin/strategy');
  assert.equal(res.status, 401);
});

test('策略接口：快照字段完整，参数保存后可回读', async (t) => {
  const { app, client } = await loginSuper('stsup', 'stsuppass1');
  t.after(() => app.stop());

  const snap = await client.req('/api/admin/strategy');
  assert.equal(snap.status, 200, `快照失败：${snap.text}`);
  const data = snap.body || {};
  assert.equal(data.ok, true);
  assert.ok(data.today, '应返回今天的日期');
  assert.equal(typeof data.isWeekday, 'boolean');
  assert.ok(data.rules && typeof data.rules.addScore === 'number', '应返回规则参数');
  assert.ok(data.bands && typeof data.bands.holdBand === 'number', '应返回评价口径');
  assert.ok(Array.isArray(data.records), 'records 应是数组');
  assert.ok(data.stats && data.stats.byAction, '应返回命中率统计');
  assert.ok(Array.isArray(data.suggestions), '应返回改进建议');
  assert.equal(data.todayRecord, null, '新建实例当天还没有记录');

  // 保存参数 → 回读一致
  const saved = await client.req('/api/admin/strategy/config', {
    method: 'POST',
    json: { rules: { addScore: 70 }, bands: { holdBand: 1.1, evalWindow: 2 } },
  });
  assert.equal(saved.status, 200, `保存失败：${saved.text}`);
  assert.equal(saved.body?.rules?.addScore, 70);
  assert.equal(saved.body?.bands?.holdBand, 1.1);

  const again = await client.req('/api/admin/strategy');
  assert.equal(again.body?.rules?.addScore, 70, '参数应已持久化');
  assert.equal(again.body?.bands?.evalWindow, 2);

  // 非法值应被夹取，而不是原样写入
  const clamped = await client.req('/api/admin/strategy/config', {
    method: 'POST',
    json: { rules: { addScore: 999 }, bands: { evalWindow: 99 } },
  });
  assert.ok(clamped.body?.rules?.addScore <= 100);
  assert.ok(clamped.body?.bands?.evalWindow <= 10);
});

/* ---------------- v2.23.0 量化增强接口 ---------------- */

test('量化接口：未登录访问训练 / 配置端点返回 401', async (t) => {
  const app = await startApp();
  t.after(() => app.stop());
  const anon = app.client();
  for (const path of ['/api/admin/strategy/quant/train', '/api/admin/strategy/quant/config']) {
    const res = await anon.req(path, { method: 'POST', json: {} });
    assert.equal(res.status, 401, `${path} 未登录应 401，实际 ${res.status}`);
  }
});

test('量化接口：训练必须带确认位（防止误触/路由探测真训练）', async (t) => {
  const { app, client } = await loginSuper('quantapi', 'quantpass1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/strategy/quant/train', { method: 'POST', json: {} });
  assert.equal(res.status, 400, '缺 confirm 应 400');
  assert.match(String(res.body.error || ''), /confirm/);
});

test('量化接口：配置保存后可回读，越界值被夹取，快照带量化段', async (t) => {
  const { app, client } = await loginSuper('quantcfg', 'quantpass2');
  t.after(() => app.stop());

  const snap = await client.req('/api/admin/strategy');
  assert.equal(snap.status, 200);
  assert.ok(snap.body.quant, '快照应含量化段');
  assert.equal(typeof snap.body.quant.usable, 'boolean');
  assert.equal(snap.body.quant.enabled, false, '默认关闭');
  assert.ok(Array.isArray(snap.body.quant.factors));

  const empty = await client.req('/api/admin/strategy/quant/config', { method: 'POST', json: {} });
  assert.equal(empty.status, 400, '空配置应 400，不能静默成功');

  const saved = await client.req('/api/admin/strategy/quant/config', {
    method: 'POST',
    json: { enabled: true, autoTrain: false, days: 999 },
  });
  assert.equal(saved.status, 200, `保存失败：${saved.text}`);
  assert.equal(saved.body.quant.enabled, true);
  assert.equal(saved.body.quant.autoTrain, false);
  assert.ok(saved.body.quant.days <= 180, 'days 应被夹取');

  const again = await client.req('/api/admin/strategy');
  assert.equal(again.body.quant.enabled, true, '开关应持久化');

  // 量化参数（权重/门槛/否决模式）走策略参数接口，且不能被其它字段保存重置
  const cfg = await client.req('/api/admin/strategy/config', {
    method: 'POST',
    json: { rules: { addScore: 68, quantWeight: 5, quantAddProb: 0.2, quantCutProb: 0.6, quantVeto: '乱填' } },
  });
  assert.equal(cfg.status, 200);
  assert.ok(cfg.body.rules.quantWeight <= 1, 'quantWeight 应夹到 0~1');
  assert.ok(cfg.body.rules.quantAddProb >= 0.5, 'quantAddProb 应夹到 0.5~0.95');
  assert.equal(cfg.body.rules.quantVeto, 'soft', '非法否决模式回落到 soft');
  assert.equal(cfg.body.rules.addScore, 68);
});
