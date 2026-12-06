/**
 * v2.24.0 新接口回归：预警中心 / 基金云端预警 / 组合体检 / 策略表现 / 选股补评分 / 归档状态
 * 只测接线、鉴权与参数夹取；计算逻辑在各自单测里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { startApp, makeUser } from './helpers/app.mjs';

async function loginSuper(username, password) {
  const salt = 'c0ffee1234567890';
  const users = [makeUser({
    id: 'uv2240001',
    username,
    salt,
    hash: scryptSync(password, salt, 64).toString('hex'),
    primary: true,
    role: 'super',
  })];
  const app = await startApp({ seed: { users } });
  const client = app.client();
  const res = await client.post('/api/auth/login', { username, password });
  assert.equal(res.status, 200, `登录失败：${res.status} ${res.text}`);
  return { app, client };
}

test('v2.24.0：新接口未登录一律 401（不能泄露数据）', async (t) => {
  const app = await startApp();
  t.after(() => app.stop());
  const anon = app.client();
  for (const path of ['/api/alerts/all', '/api/fund-alerts', '/api/portfolio/health', '/api/strategy/performance', '/api/admin/archive']) {
    const res = await anon.get(path);
    assert.equal(res.status, 401, `${path} 未登录应 401，实际 ${res.status}`);
  }
  const score = await anon.req('/api/screener/score', { method: 'POST', json: { secids: [] } });
  assert.equal(score.status, 401, '选股补评分未登录应 401');
});

test('基金云端预警：保存后能在预警中心里读回（同一套规则模型）', async (t) => {
  const { app, client } = await loginSuper('fundalert', 'fundalert1');
  t.after(() => app.stop());

  const saved = await client.req('/api/fund-alerts', {
    method: 'POST',
    json: {
      enabled: true,
      items: [
        { id: 'f1', code: '110022', name: '易方达消费行业', kind: 'fundPct', op: 'above', value: 2, active: true },
        { id: 'f2', code: '000001', name: '华夏成长', kind: 'fundProfitPct', op: 'below', value: -5, active: true },
        { id: 'f3', code: '', name: '没有代码的脏数据', kind: 'fundPct', op: 'above', value: 1 },
      ],
    },
  });
  assert.equal(saved.status, 200, `保存失败：${saved.text}`);
  assert.equal(saved.body.enabled, true);
  assert.equal(saved.body.items.length, 2, '缺少基金代码的规则应被丢掉');
  assert.ok(saved.body.items.every((x) => x.scope === 'fund'));

  const center = await client.req('/api/alerts/all');
  assert.equal(center.status, 200);
  assert.equal(center.body.fund.enabled, true);
  assert.equal(center.body.fund.total, 2);
  assert.equal(center.body.fund.active, 2);
  assert.ok(center.body.stock && center.body.paper, '三类预警都要在预警中心里');
  assert.equal(typeof center.body.totalActive, 'number');
  assert.ok(center.body.kindLabel && center.body.kindLabel.fundPct, '要带中文口径');

  // 关掉之后 enabled=false 也要持久化
  const off = await client.req('/api/fund-alerts', { method: 'POST', json: { enabled: false } });
  assert.equal(off.body.enabled, false);
  const again = await client.req('/api/alerts/all');
  assert.equal(again.body.fund.enabled, false);
});

test('组合体检：没持仓时给出可读的空态，而不是 5xx', async (t) => {
  const { app, client } = await loginSuper('healthchk', 'healthchk1');
  t.after(() => app.stop());
  const res = await client.req('/api/portfolio/health?days=60');
  assert.equal(res.status, 200, `应 200，实际 ${res.status} ${res.text}`);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.empty, true);
  assert.ok(res.body.reason);
  assert.deepEqual(res.body.holdings, []);
});

test('策略表现：返回聚合数字，且不含持仓代码/金额', async (t) => {
  const { app, client } = await loginSuper('perfchk', 'perfchk1');
  t.after(() => app.stop());
  const res = await client.req('/api/strategy/performance');
  assert.equal(res.status, 200);
  const b = res.body || {};
  assert.equal(b.ok, true);
  assert.ok(b.all && typeof b.all.days === 'number');
  assert.ok(b.byAction && b.byAction.add, '要按动作拆分');
  assert.ok(b.quant && typeof b.quant.enabled === 'boolean');
  assert.match(String(b.note || ''), /不构成投资建议/);
  const text = JSON.stringify(b);
  assert.ok(!/"items"\s*:\s*\[\s*\{\s*"code"/.test(text), '不应下发持仓明细');
});

test('选股补评分：空列表返回 0 条而不是报错', async (t) => {
  const { app, client } = await loginSuper('scorechk', 'scorechk1');
  t.after(() => app.stop());
  const res = await client.req('/api/screener/score', { method: 'POST', json: { secids: [] } });
  assert.equal(res.status, 200, `应 200，实际 ${res.status} ${res.text}`);
  assert.equal(res.body.count, 0);
  assert.deepEqual(res.body.items, []);
  assert.match(String(res.body.note || ''), /最多/);
});

test('归档状态：管理员可读，字段完整', async (t) => {
  const { app, client } = await loginSuper('archchk', 'archchk1');
  t.after(() => app.stop());
  const res = await client.req('/api/admin/archive');
  assert.equal(res.status, 200, `应 200，实际 ${res.status} ${res.text}`);
  const b = res.body || {};
  assert.equal(b.ok, true);
  assert.equal(typeof b.count, 'number');
  assert.equal(b.keepDays, 30);
  assert.ok(Array.isArray(b.dates));
  assert.ok('latest' in b);
});
