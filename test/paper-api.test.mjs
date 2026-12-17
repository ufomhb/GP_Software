/**
 * 模拟盘自动化接口测试（v2.12.0）
 * ---------------------------------------------------------
 * 走隔离实例（临时目录 + 随机端口），验证：
 * 后台费率 / 规则 / 委托有效期、限价委托与撤单、T+1 开关的实际效果、
 * 条件单、网格 / 定投、跟单、持仓预警、复盘、分红除权、更新履历拆分。
 *
 * 涉及实时行情的用例取不到行情时跳过（不把网络当测试前提）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApp } from './helpers/app.mjs';

async function withUsers(fn, { count = 1 } = {}) {
  const app = await startApp({ env: { ALLOW_REGISTER: '1' } });
  const clients = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const c = app.client();
      const r = await c.post('/api/auth/register', { username: `papi${i}`, password: `papi-pw-${i}00` });
      assert.ok([200, 201].includes(r.status), `注册失败：${r.status} ${JSON.stringify(r.body)}`);
      clients.push(c);
    }
    return await fn(clients[0], clients, app);
  } finally {
    await app.stop();
  }
}

/** 取不到实时行情时给一个明确的跳过原因（返回 null 表示跳过） */
async function liveQuote(c, secid = '1.600519') {
  const r = await c.get(`/api/quotes?secids=${encodeURIComponent(secid)}`);
  const q = (r.body && r.body.items || [])[0];
  if (!q || !(Number(q.price) > 0) || (q.priceMode && q.priceMode !== 'live')) return null;
  return q;
}

/* ---------------- 后台配置：费率 / 规则 / 委托有效期 ---------------- */

test('后台配置：费率、T+1/涨跌停/停牌开关、委托有效期都能读回并被夹取', async () => {
  await withUsers(async (admin) => {
    const set = await admin.post('/api/admin/paper/config', {
      fees: { rate: 0.0003, min: 6, taxRate: 0.0006, slippageBps: 8 },
      trading: { t1: false, limitCheck: true, suspend: false, hoursCheck: false },
      order: { validDays: 3 },
    });
    assert.equal(set.status, 200);
    assert.equal(set.body.config.fees.rate, 0.0003);
    assert.equal(set.body.config.fees.slippageBps, 8);
    assert.equal(set.body.config.trading.t1, false);
    assert.equal(set.body.config.trading.suspend, false);
    assert.equal(set.body.config.trading.limitCheck, true);
    assert.equal(set.body.config.trading.hoursCheck, false);
    assert.equal(set.body.config.order.validDays, 3);

    // 越界值夹取
    const clamp = await admin.post('/api/admin/paper/config', {
      fees: { rate: 0.5, min: -3, taxRate: 9, slippageBps: 9999 },
      order: { validDays: 99 },
    });
    assert.equal(clamp.status, 200);
    assert.equal(clamp.body.config.fees.rate, 0.01);
    assert.equal(clamp.body.config.fees.min, 0);
    assert.equal(clamp.body.config.fees.taxRate, 0.02);
    assert.equal(clamp.body.config.fees.slippageBps, 100);
    assert.equal(clamp.body.config.order.validDays, 30);

    // 客户端能拿到 rules（旧字段兼容 + 新字段）
    const paper = await admin.get('/api/paper');
    assert.equal(paper.status, 200);
    assert.ok(Number.isFinite(paper.body.rules.feeRate));
    assert.ok(paper.body.rules.fees && paper.body.rules.trading && paper.body.rules.order);
    assert.ok(Array.isArray(paper.body.orders));
    assert.ok(Array.isArray(paper.body.conditions));
    assert.ok(Array.isArray(paper.body.plans));
    assert.ok(paper.body.periods && 'todayPct' in paper.body.periods);
    assert.equal(paper.body.rules.order.validDays, 30);
  });
});

/* ---------------- 限价委托 / 撤单 / 部分成交 ---------------- */

test('限价委托：挂单 → 出现在委托列表 → 撤单成功（无行情则跳过）', async (t) => {
  await withUsers(async (c) => {
    const q = await liveQuote(c);
    if (!q) { t.diagnostic('跳过：需要实时行情'); return; }
    const limitPrice = Math.max(0.01, Math.round(Number(q.price) * 0.5 * 100) / 100);
    const place = await c.post('/api/paper/trade', {
      secid: '1.600519', side: 'buy', orderType: 'limit', limitPrice, shares: 100, validDays: 1,
    });
    if (place.status !== 200) { t.diagnostic(`跳过：下单返回 ${place.status} ${JSON.stringify(place.body)}`); return; }
    assert.equal(place.body.pending, true, '远低于现价的限价单应当挂着');
    assert.equal(place.body.order.status, 'pending');
    assert.equal(place.body.order.limitPrice, limitPrice);
    assert.ok(place.body.order.expiresAt > Date.now(), '到期时间应在未来');

    const paper = await c.get('/api/paper');
    const order = paper.body.orders.find((o) => o.id === place.body.order.id);
    assert.ok(order, '委托应出现在列表里');
    assert.equal(order.canCancel, true);
    assert.equal(order.remainingShares, 100);

    const cancel = await c.post('/api/paper/order/cancel', { orderId: place.body.order.id });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.order.status, 'cancelled');
    const again = await c.post('/api/paper/order/cancel', { orderId: place.body.order.id });
    assert.equal(again.status, 400, '已结束的委托不能重复撤单');
    const missing = await c.post('/api/paper/order/cancel', { orderId: 'not-exist' });
    assert.equal(missing.status, 404);
  });
});

test('限价委托：卖价高于现价时挂着不成交；限价超出涨停价被拒（无行情则跳过）', async (t) => {
  await withUsers(async (c) => {
    const q = await liveQuote(c);
    if (!q) { t.diagnostic('跳过：需要实时行情'); return; }
    // 先用市价买 100 股（T+1 关掉，后面才有持仓可卖）
    await c.post('/api/admin/paper/config', { trading: { t1: false } });
    const buy = await c.post('/api/paper/trade', { secid: '1.600519', side: 'buy', shares: 100 });
    if (buy.status !== 200) { t.diagnostic(`跳过：买入返回 ${buy.status}`); return; }
    const sellLimit = Math.round(Number(q.price) * 1.5 * 100) / 100;
    const sell = await c.post('/api/paper/trade', {
      secid: '1.600519', side: 'sell', orderType: 'limit', limitPrice: sellLimit, shares: 100,
    });
    assert.equal(sell.status, 200);
    assert.equal(sell.body.pending, true, '高于现价的卖出限价单应挂着');
    assert.equal(sell.body.trade, null);

    // 涨停价校验：买入限价设成明显高于涨停价 → 400
    const prevClose = Number(q.prevClose);
    if (prevClose > 0) {
      const over = await c.post('/api/paper/trade', {
        secid: '1.600519', side: 'buy', orderType: 'limit', limitPrice: prevClose * 3, shares: 100,
      });
      assert.equal(over.status, 400);
      assert.match(String(JSON.stringify(over.body)), /涨停价/);
    }
  });
});

/* ---------------- T+1 强校验 ---------------- */

test('T+1：默认开，当日买入当日卖出被拒；关掉后可以卖（无行情则跳过）', async (t) => {
  await withUsers(async (c) => {
    const q = await liveQuote(c);
    if (!q) { t.diagnostic('跳过：需要实时行情'); return; }
    const buy = await c.post('/api/paper/trade', { secid: '1.600519', side: 'buy', shares: 100 });
    if (buy.status !== 200) { t.diagnostic(`跳过：买入返回 ${buy.status}`); return; }
    const pos = buy.body.account.positions.find((p) => p.secid === '1.600519');
    assert.equal(pos.available, 0, '当日买入的可卖应为 0');
    assert.equal(pos.locked, 100);
    assert.ok(pos.limitUp > 0, '应带涨停价');

    const blocked = await c.post('/api/paper/trade', { secid: '1.600519', side: 'sell', shares: 100 });
    assert.equal(blocked.status, 400);
    assert.match(String(JSON.stringify(blocked.body)), /T\+1/);

    await c.post('/api/admin/paper/config', { trading: { t1: false } });
    const ok = await c.post('/api/paper/trade', { secid: '1.600519', side: 'sell', shares: 100 });
    assert.equal(ok.status, 200, '关掉 T+1 后可以当日卖出');
    // v2.17.0：清仓当天保留 0 股记录
    assert.equal(ok.body.account.positions.length, 1);
    assert.equal(ok.body.account.positions[0].shares, 0);
  });
});

/* ---------------- 条件单 ---------------- */

test('条件单：价格条件能新增/取消，止盈止损没持仓被拒，非法值被拒', async () => {
  await withUsers(async (c) => {
    const add = await c.post('/api/paper/condition', {
      secid: '1.600519', code: '600519', name: '贵州茅台', kind: 'priceBelow', value: 1, side: 'buy', shares: 100,
    });
    assert.equal(add.status, 200);
    assert.equal(add.body.condition.status, 'active');
    const list = (await c.get('/api/paper')).body.conditions;
    assert.equal(list.filter((x) => x.status === 'active').length, 1);

    const cancel = await c.post('/api/paper/condition/cancel', { id: add.body.condition.id });
    assert.equal(cancel.status, 200);
    assert.equal(cancel.body.conditions.find((x) => x.id === add.body.condition.id).status, 'cancelled');
    const missing = await c.post('/api/paper/condition/cancel', { id: 'nope' });
    assert.equal(missing.status, 404);

    // 没有持仓不能挂止盈止损
    const tp = await c.post('/api/paper/condition', {
      secid: '1.600519', kind: 'takeProfit', value: 8, side: 'sell',
    });
    assert.equal(tp.status, 400);
    assert.match(String(JSON.stringify(tp.body)), /持有/);

    // 触发值非法
    const bad = await c.post('/api/paper/condition', {
      secid: '1.600519', kind: 'priceAbove', value: 0,
    });
    assert.equal(bad.status, 400);
    // 非法标的
    const bad2 = await c.post('/api/paper/condition', { secid: 'xx', kind: 'priceAbove', value: 10 });
    assert.equal(bad2.status, 400);
  });
});

/* ---------------- 网格 / 定投 ---------------- */

test('网格与定投：创建、暂停/启用、删除；非法参数被拒', async () => {
  await withUsers(async (c) => {
    const grid = await c.post('/api/paper/plan', {
      kind: 'grid', secid: '1.600519', code: '600519', name: '贵州茅台',
      lower: 1000, upper: 2000, grids: 5, sharesPerGrid: 100,
    });
    assert.equal(grid.status, 200);
    assert.deepEqual(grid.body.plan.levels, [1000, 1200, 1400, 1600, 1800, 2000]);
    const dca = await c.post('/api/paper/plan', {
      kind: 'dca', secid: '1.600519', amount: 5000, freq: 'weekly', weekday: 3,
    });
    assert.equal(dca.status, 200);
    assert.match(String(dca.body.plan.nextDateKey), /^\d{4}-\d{2}-\d{2}$/);

    const plans = (await c.get('/api/paper')).body.plans;
    assert.equal(plans.length, 2);
    assert.equal(plans[0].kind, 'grid');
    assert.ok(Array.isArray(plans[0].levels), '网格要带档位给前端画图');

    const paused = await c.post('/api/paper/plan/update', { id: grid.body.plan.id, status: 'paused' });
    assert.equal(paused.status, 200);
    assert.equal(paused.body.plans.find((p) => p.id === grid.body.plan.id).status, 'paused');
    const resumed = await c.post('/api/paper/plan/update', { id: grid.body.plan.id, status: 'active' });
    assert.equal(resumed.status, 200);

    const del = await c.post('/api/paper/plan/delete', { id: dca.body.plan.id });
    assert.equal(del.status, 200);
    assert.equal((await c.get('/api/paper')).body.plans.length, 1);
    const delMissing = await c.post('/api/paper/plan/delete', { id: 'nope' });
    assert.equal(delMissing.status, 404);

    // 下界不小于上界 / 每期金额太小 / 非法标的
    assert.equal((await c.post('/api/paper/plan', { kind: 'grid', secid: '1.600519', lower: 20, upper: 10, sharesPerGrid: 100 })).status, 400);
    assert.equal((await c.post('/api/paper/plan', { kind: 'dca', secid: '1.600519', amount: 100 })).status, 400);
    assert.equal((await c.post('/api/paper/plan', { kind: 'grid', secid: 'bad', lower: 1, upper: 2, sharesPerGrid: 100 })).status, 400);
  });
});

/* ---------------- 跟单 ---------------- */

test('跟单：A 跟 B → 双向订阅；不能跟自己；重复跟单 409；取消后两边都清理', async () => {
  await withUsers(async (a, clients) => {
    const b = clients[1];
    const f1 = await a.post('/api/paper/follow', { username: 'papi1', ratio: 0.5 });
    assert.equal(f1.status, 200);
    assert.equal(f1.body.following.length, 1);
    assert.equal(f1.body.following[0].ratio, 0.5);

    const mine = await a.get('/api/paper');
    assert.equal(mine.body.following.length, 1);
    const theirs = await b.get('/api/paper');
    assert.equal(theirs.body.followers.length, 1, '被跟单人应看到订阅者');
    assert.equal(theirs.body.followers[0].target, 'papi0');

    assert.equal((await a.post('/api/paper/follow', { username: 'papi0' })).status, 400, '不能跟自己');
    assert.equal((await a.post('/api/paper/follow', { username: 'papi1' })).status, 409, '重复跟单');
    assert.equal((await a.post('/api/paper/follow', { username: 'nobody' })).status, 404);

    // 对方关掉跟单权限 → 403
    await b.post('/api/paper/follow/allow', { allow: false });
    assert.equal((await a.post('/api/paper/unfollow', { username: 'papi1' })).status, 200);
    const denied = await a.post('/api/paper/follow', { username: 'papi1' });
    assert.equal(denied.status, 403);
    assert.equal((await b.get('/api/paper')).body.allowFollow, false);
    assert.equal((await b.get('/api/paper')).body.followers.length, 0, '取消跟单后订阅者被清掉');
  }, { count: 2 });
});

/* ---------------- 持仓条件预警 ---------------- */

test('持仓预警：存在独立的 paper_alerts 盒子里，与自选股预警互不覆盖', async () => {
  await withUsers(async (c) => {
    const post = await c.post('/api/paper/alerts', {
      enabled: true,
      items: [
        { id: 'pa1', secid: '1.600519', code: '600519', name: '贵州茅台', kind: 'holdingPct', op: 'above', value: 8 },
        { id: 'pa2', kind: 'accountPct', op: 'below', value: -10 },
        { id: 'bad', secid: '', kind: 'holdingPct', op: 'above', value: 'x' },
      ],
    });
    assert.equal(post.status, 200);
    assert.equal(post.body.items.length, 2, '非法规则被丢弃');
    assert.equal(post.body.items[0].scope, 'paper');

    const read = await c.get('/api/paper/alerts');
    assert.equal(read.body.enabled, true);
    assert.equal(read.body.items.length, 2);
    // 账户级规则允许没有 secid
    assert.equal(read.body.items.find((x) => x.id === 'pa2').secid, '');

    // 自选股预警仍是空的（两套不混）
    const stock = await c.get('/api/alerts');
    assert.equal(stock.body.enabled, false);
    assert.deepEqual(stock.body.items, []);
  });
});

/* ---------------- 复盘 ---------------- */

test('复盘：没有成交时指标为空但接口可用；字段齐全', async () => {
  await withUsers(async (c) => {
    const r = await c.get('/api/paper/review');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    for (const key of ['winRate', 'payoffRatio', 'profitFactor', 'mdd', 'topWeight', 'hhi', 'trades', 'realizedTotal', 'curve', 'totalPct']) {
      assert.ok(key in r.body, `缺少字段 ${key}`);
    }
    assert.equal(r.body.trades, 0);
    assert.equal(r.body.winRate, null, '没有卖出不给 0%');
    assert.ok(Array.isArray(r.body.curve));
    // 排行榜详情也带复盘摘要
    const det = await c.get('/api/paper/ranking/detail?username=papi0');
    assert.equal(det.status, 200);
    assert.ok(det.body.review && det.body.periods);
  });
});

/* ---------------- 分红除权 ---------------- */

test('分红除权：管理员新增 / 列表 / 重复 409 / 删除 / 非法参数', async () => {
  await withUsers(async (admin) => {
    const add = await admin.post('/api/admin/paper/dividends', {
      secid: '1.600519', code: '600519', name: '贵州茅台', exDate: '2026-11-20', cashPerShare: 2.5, shareRatio: 0,
    });
    assert.equal(add.status, 200);
    assert.equal(add.body.events.length, 1);
    assert.equal(add.body.events[0].cashPerShare, 2.5);

    const dup = await admin.post('/api/admin/paper/dividends', {
      secid: '1.600519', code: '600519', exDate: '2026-11-20', cashPerShare: 3,
    });
    assert.equal(dup.status, 409);

    const adminPaper = await admin.get('/api/admin/paper');
    assert.equal(adminPaper.body.corporateEvents.length, 1);
    assert.equal(adminPaper.body.totals.corporate, 1);

    // 分红和送转都为 0 → 400；缺除权日 → 400
    assert.equal((await admin.post('/api/admin/paper/dividends', { secid: '1.600519', exDate: '2026-11-20', cashPerShare: 0, shareRatio: 0 })).status, 400);
    assert.equal((await admin.post('/api/admin/paper/dividends', { secid: '1.600519', cashPerShare: 2 })).status, 400);

    const del = await admin.post('/api/admin/paper/dividends/remove', { id: add.body.events[0].id });
    assert.equal(del.status, 200);
    assert.equal(del.body.events.length, 0);
  });
});

/* ---------------- 撮合 tick（手动触发） ---------------- */

test('撮合：手动触发 /api/paper/sweep 返回结构正常；权益快照随账户写入', async () => {
  await withUsers(async (c) => {
    const sweep = await c.post('/api/paper/sweep', {});
    assert.equal(sweep.status, 200);
    assert.equal(sweep.body.ok, true);
    assert.equal(typeof sweep.body.changed, 'boolean');
    const paper = await c.get('/api/paper');
    assert.ok(paper.body.periods.equityDays >= 0);
  });
});

/* ---------------- 排行榜周期字段 ---------------- */

test('排行榜：带今日/本周/本月/今年收益率与回撤，且不新增敏感字段', async () => {
  await withUsers(async (c) => {
    const rank = await c.get('/api/paper/ranking');
    assert.equal(rank.status, 200);
    const item = rank.body.items[0];
    for (const key of ['todayPct', 'weekPct', 'monthPct', 'yearPct', 'totalPct', 'mdd', 'equityDays']) {
      assert.ok(key in item, `排行榜缺少 ${key}`);
    }
    assert.ok(!('userId' in item) && !('hash' in item));
  }, { count: 2 });
});

/* ---------------- 更新履历拆分 ---------------- */

test('更新履历：客户端拿简化版，后台拿完整明细；老版本按关键词自动过滤', async () => {
  const app = await startApp({ env: { ALLOW_REGISTER: '1' } });
  try {
    // 直接往实例的 data/ 写一份履历（真实仓库里那份不参与测试）
    writeFileSync(join(app.dataDir, 'changelog.json'), JSON.stringify([
      {
        version: '9.9.9',
        date: '2026-11-24',
        title: '测试版本',
        clientItems: ['用户能用的新功能 A', '界面优化 B'],
        items: ['server.js 里改了 paperTrade 的校验顺序', '新增单元测试 12 项', '部署到 NAS 时同步 changelog'],
      },
      {
        version: '9.9.8',
        date: '2026-11-20',
        title: '老版本',
        items: [
          '模拟交易新增「个股累计收益」面板：卖出后能看到累计金额与收益率',
          '服务端 paper-ledger.js 新增 realized 字段与回填逻辑',
          '测试：新增 15 项单元测试，npm test 331 项全过',
          '说明：版本号 2.11.0；只在本机 8090 验证，未推 NAS',
          '后台管理系统新增部署到 iMac 的入口与系统日志',
        ],
      },
      {
        version: '9.9.7',
        date: '2026-11-18',
        title: '纯后台更新',
        adminOnly: true,
        items: ['后台新增备份恢复入口', '部署脚本改为串行'],
      },
    ], null, 2));
    const c = app.client();
    await c.post('/api/auth/register', { username: 'cltest', password: 'cl-pw-111' });
    const r = await c.get('/api/changelog');
    assert.equal(r.status, 200);
    assert.equal(r.body.versions.length, 3);
    assert.equal(r.body.clientVersions.length, 2, 'adminOnly 版本不进客户端');

    // 手写 clientItems 的版本：原样使用
    assert.deepEqual(r.body.clientVersions[0].items, ['用户能用的新功能 A', '界面优化 B']);
    assert.equal(r.body.versions[0].clientItems.length, 2);

    // 老版本没有 clientItems：技术条目被过滤掉，只留用户能感知的那条
    const legacy = r.body.clientVersions[1];
    assert.equal(legacy.items.length, 1, '3 条技术细节应被过滤');
    assert.match(legacy.items[0], /个股累计收益/);
    // 后台明细仍然完整
    assert.equal(r.body.versions[1].items.length, 5);
    assert.equal(r.body.versions[2].adminOnly, true);
  } finally {
    await app.stop();
  }
});


/* ---------------- v2.18.0：交易时段规则 ---------------- */

test('v2.18.0 休市：市价买卖被服务端拒绝，限价可以挂但不开盘不成交', async () => {
  const closedAt = Date.parse('2026-11-24T20:00:00+08:00');
  const app = await startApp({
    env: { ALLOW_REGISTER: '1', GP_PAPER_HOURS_DISABLE: '0', GP_PAPER_CLOCK: String(closedAt) },
  });
  try {
    const c = app.client();
    const reg = await c.post('/api/auth/register', { username: 'hours1', password: 'hours-pw-100' });
    assert.ok([200, 201].includes(reg.status), JSON.stringify(reg.body));
    const quoteRes = await c.get('/api/quotes?secids=1.600519');
    const q = ((quoteRes.body || {}).items || [])[0];
    if (!q || !(Number(q.price) > 0)) return; // 取不到行情就跳过（不把网络当测试前提）

    const market = await c.post('/api/paper/trade', { secid: '1.600519', side: 'buy', shares: 100 });
    assert.equal(market.status, 400);
    assert.match(market.body.error, /休市/);
    assert.match(market.body.error, /限价/);

    const limit = await c.post('/api/paper/trade', {
      secid: '1.600519', side: 'buy', orderType: 'limit', limitPrice: Number(q.price), shares: 100,
    });
    assert.equal(limit.status, 200, JSON.stringify(limit.body));
    assert.equal(limit.body.order.status, 'pending', '休市时挂单不立即成交');
    assert.ok(!limit.body.trade);

    const paper = await c.get('/api/paper');
    assert.equal(paper.body.tradingSession.open, false);
    assert.match(paper.body.tradingSession.note, /只能挂限价/);

    // 撤单释放冻结
    const cancel = await c.post('/api/paper/order/cancel', { orderId: limit.body.order.id });
    assert.equal(cancel.status, 200);
  } finally {
    await app.stop();
  }
});

/* ---------------- v2.24.0：休市日清单 ---------------- */

test('v2.24.0 休市日：后台可保存 / 读回，非法日期被丢弃，交易时段状态随之变化', async (t) => {
  const tradingAt = Date.parse('2026-11-24T10:00:00+08:00'); // 周二上午
  const app = await startApp({
    env: { ALLOW_REGISTER: '1', GP_PAPER_HOURS_DISABLE: '0', GP_PAPER_CLOCK: String(tradingAt) },
  });
  try {
    const c = app.client();
    const reg = await c.post('/api/auth/register', { username: 'hol1', password: 'hol-pw-100' });
    assert.ok([200, 201].includes(reg.status), JSON.stringify(reg.body));

    // 未配置时：周二上午在交易时段
    const before = await c.get('/api/paper');
    assert.equal(before.body.tradingSession.open, true);
    assert.equal(before.body.tradingSession.holiday, false);

    const save = await c.post('/api/admin/paper/holidays', { days: ['2026-11-24', 'bad-date', '2026-11-24', '2026-10-01'] });
    assert.equal(save.status, 200);
    assert.deepEqual(save.body.days, ['2026-10-01', '2026-11-24'], '去重 + 丢弃非法值 + 排序');

    const read = await c.get('/api/admin/paper/holidays');
    assert.deepEqual(read.body.days, ['2026-10-01', '2026-11-24']);

    // 标成休市后：不再算交易中，并说明是节假日
    const after = await c.get('/api/paper');
    assert.equal(after.body.tradingSession.open, false);
    assert.equal(after.body.tradingSession.holiday, true);
    assert.match(after.body.tradingSession.label, /节假日/);
    assert.ok(after.body.tradingSession.nextOpenAt > tradingAt, '应给出下次开盘时间');

    // 清空后恢复
    await c.post('/api/admin/paper/holidays', { days: [] });
    assert.equal((await c.get('/api/paper')).body.tradingSession.open, true);
  } finally {
    await app.stop();
  }
});

/* ---------------- v2.24.0：CSV 导出 ---------------- */

test('v2.24.0 导出：成交 / 委托 / 条件单都能拿到带 BOM 的 CSV', async () => {
  await withUsers(async (c) => {
    const trades = await c.get('/api/paper/export?type=trades');
    assert.equal(trades.status, 200);
    assert.equal(trades.body.ok, true);
    assert.match(trades.body.filename, /\.csv$/);
    assert.ok(trades.body.csv.startsWith('\uFEFF'), 'Excel 需要 BOM 才不乱码');
    assert.match(trades.body.csv, /时间,代码,名称,方向/);
    assert.equal(typeof trades.body.count, 'number');

    for (const type of ['orders', 'conditions']) {
      const r = await c.get(`/api/paper/export?type=${type}`);
      assert.equal(r.status, 200, type);
      assert.ok(r.body.csv.startsWith('\uFEFF'));
    }
    // 非法 type 回落成成交
    const bad = await c.get('/api/paper/export?type=nope');
    assert.equal(bad.status, 200);
    assert.match(bad.body.filename, /成交/);
    // 未登录 401
    const anon = await c.get('/api/paper/export?type=trades', { cookie: '' });
    assert.equal(anon.status, 401);
  });
});

/* ---------------- v2.24.0：复盘基准 + 信号复盘 ---------------- */

test('v2.24.0 复盘：带指数基准字段与按评级分组的统计（没有成交时为空）', async () => {
  await withUsers(async (c) => {
    const r = await c.get('/api/paper/review');
    assert.equal(r.status, 200);
    assert.ok('basis' in r.body, '复盘要带指数基准字段');
    assert.ok(Array.isArray(r.body.signalStats), '要带按评级分组的统计');
    assert.equal(r.body.basis, null, '没有成交时不给基准（不编造区间）');
    assert.deepEqual(r.body.signalStats, []);
  });
});

/* ---------------- v2.24.0：识别「按评级复盘」字段；撮合 tick 必须落账（B1 集成回归） ---------------- */

test('撮合 tick 落账：使用确定的交易时段报价，核对持仓现金及成交流水', async () => {
  const clock = Date.parse('2026-12-17T10:00:00+08:00');
  const stub = `global.fetch=async url=>{
    if(!String(url).includes('/api/qt/ulist.np/get'))throw new Error('offline');
    return Response.json({data:{diff:[{f13:1,f12:'600519',f14:'样本',f2:100,f18:99,f5:30000,f6:300000000,f124:${clock / 1000}}]}});
  };`;
  const app = await startApp({ env: { ALLOW_REGISTER: '1', GP_PAPER_CLOCK:String(clock),
    NODE_OPTIONS:'--import=data:text/javascript;base64,'+Buffer.from(stub).toString('base64') } });
  try {
    const c = app.client();
    const reg = await c.post('/api/auth/register', { username: 'sweep1', password: 'sweep-pw-100' });
    assert.ok([200, 201].includes(reg.status), JSON.stringify(reg.body));
    const overview = await c.get('/api/admin/paper');
    const id = overview.body.users[0].id;
    const q = {price:100};

    // 造一个「已经到价、等着 tick 撮合」的限价买单（比现价高 1%，创建时直接撮合不到的场景用 sweep 覆盖）
    const limitPrice = Math.round(Number(q.price) * 1.01 * 100) / 100;
    const now = Date.now();
    const seed = {
      initial: 1000000,
      cash: 1000000,
      positions: {},
      trades: [],
      realized: {},
      capital: { injected: 0, events: [] },
      orders: [{
        id: 'o-tick-1',
        secid: '1.600519',
        code: '600519',
        name: '贵州茅台',
        side: 'buy',
        type: 'limit',
        limitPrice,
        shares: 100,
        filledShares: 0,
        status: 'pending',
        createdAt: now - 60000,
        updatedAt: now - 60000,
        expiresAt: now + 3600000,
        note: '',
        source: 'manual',
        fills: [],
      }],
    };
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(join(app.dataDir, 'userdata'), { recursive: true });
    writeFileSync(
      join(app.dataDir, 'userdata', `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.extras.json`),
      JSON.stringify({ paper: seed }, null, 2),
    );

    const sweep = await c.post('/api/paper/sweep', {});
    assert.equal(sweep.status, 200, JSON.stringify(sweep.body));
    const paper = await c.get('/api/paper');
    // B1 回归断言：委托已成交、持仓真的加了、现金真的扣了、成交流水有记录
    assert.equal(paper.body.orders.find((o) => o.id === 'o-tick-1').status, 'filled', '委托应已成交');
    const pos = paper.body.positions.find((p) => p.secid === '1.600519');
    assert.ok(pos && pos.shares === 100, 'tick 撮合后持仓必须加 100 股（幽灵成交会在这里失败）');
    assert.ok(paper.body.cash < 1000000, 'tick 撮合后现金必须扣掉');
    assert.ok(paper.body.trades.some((tr) => tr.orderId === 'o-tick-1'), '成交流水必须落账');
  } finally {
    await app.stop();
  }
});


test('模拟盘补记：已入账但缺少 orderId 的旧版市价成交不可再次扣款', async () => {
  await withUsers(async (admin, clients, app) => {
    const id = (await admin.get('/api/admin/paper')).body.users[0].id;
    const ts = Date.parse('2026-11-20T10:00:00+08:00');
    const trade = { id: 'existing', secid: '1.600001', side: 'buy', price: 10, shares: 100, ts, fee: 5, amount: 1000 };
    const order = { ...trade, id: 'o-old', type: 'market', status: 'filled', filledShares: 100, avgPrice: 10,
      fills: [{ ts, shares: 100, price: 10, fee: 5, tax: 0 }] };
    const { mkdirSync } = await import('node:fs');
    const dir = join(app.dataDir, 'userdata');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id + '.extras.json'), JSON.stringify({ paper: {
      initial: 100000, cash: 98995, positions: { '1.600001': { shares: 100, cost: 10.05 } },
      orders: [order], trades: [trade],
    } }));
    const r = await admin.post('/api/admin/paper/repair-fills', { id, dryRun: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.missing, 0);
  });
});

/* ---------------- v2.24.0：幽灵成交修复 ---------------- */
test('v2.24.0 修复幽灵成交：预演不写盘；有幽灵委托时能补记成交流水', async () => {
  await withUsers(async (admin, clients, app) => {
    const overview = await admin.get('/api/admin/paper');
    assert.equal(overview.status, 200);
    const id = (overview.body.users[0] || {}).id;
    assert.ok(id, '要能拿到自己的 userId');

    // 干净账户：没有需要修复的委托
    const clean = await admin.post('/api/admin/paper/repair-fills', { id, dryRun: true });
    assert.equal(clean.status, 200);
    assert.equal(clean.body.ok, true);
    assert.equal(clean.body.dryRun, true);
    assert.equal(clean.body.missing, 0);
    assert.deepEqual(clean.body.items, []);

    // 造一个「委托显示已成交、但没有成交流水」的账户数据
    const seed = {
      initial: 1000000,
      cash: 1000000,
      positions: {},
      trades: [],
      realized: {},
      capital: { injected: 0, events: [] },
      orders: [{
        id: 'o-ghost-1',
        secid: '1.600519',
        code: '600519',
        name: '贵州茅台',
        side: 'buy',
        type: 'limit',
        limitPrice: 10,
        shares: 100,
        filledShares: 100,
        avgPrice: 10,
        status: 'filled',
        createdAt: Date.parse('2026-11-20T10:00:00+08:00'),
        updatedAt: Date.parse('2026-11-20T10:00:00+08:00'),
        expiresAt: Date.parse('2026-11-20T15:00:00+08:00'),
        fills: [{ ts: Date.parse('2026-11-20T10:00:00+08:00'), shares: 100, price: 10, fee: 5, tax: 0 }],
      }],
    };
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    // 直接写隔离实例的 user_extras 文件（json 模式：data/userdata/<id>.extras.json = { paper: ... }）
    const safeId = String(id).replace(/[^a-zA-Z0-9_-]/g, '');
    mkdirSync(join(app.dataDir, 'userdata'), { recursive: true });
    writeFileSync(join(app.dataDir, 'userdata', `${safeId}.extras.json`), JSON.stringify({ paper: seed }, null, 2));

    const preview = await admin.post('/api/admin/paper/repair-fills', { id, dryRun: true });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.missing, 1, '识别出 1 笔幽灵成交');
    assert.equal(preview.body.fixed, 1, '预演也能算出补记方案');
    assert.equal(preview.body.items[0].shares, 100);
    // 预演不写盘
    assert.equal((await admin.get('/api/admin/paper')).body.users[0].positions.length, 0);

    const applied = await admin.post('/api/admin/paper/repair-fills', { id, dryRun: false });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.fixed, 1);
    const after = (await admin.get('/api/admin/paper')).body.users[0];
    assert.equal(after.positions.length, 1, '补记后持仓应有 1 只');
    assert.equal(after.positions[0].shares, 100);
    // 再跑一次不重复补记（流水里已有该 orderId）
    const again = await admin.post('/api/admin/paper/repair-fills', { id, dryRun: true });
    assert.equal(again.body.missing, 0, '同一条委托不会被补第二次');

    const missingUser = await admin.post('/api/admin/paper/repair-fills', { id: 'nope' });
    assert.equal(missingUser.status, 404, '用户不存在');
  });
});

/* ---------------- v2.26.0：标的白名单 / 过户费 ---------------- */

test('v2.26.0 标的白名单：港股 / 美股 / 非法 secid 一律拒绝，A 股与场内基金放行', async () => {
  await withUsers(async (c) => {
    for (const secid of ['105.AAPL', '116.00700', '1.6005199', 'xx']) {
      const r = await c.post('/api/paper/trade', { secid, side: 'buy', shares: 100 });
      assert.equal(r.status, 400, `${secid} 应被拒绝`);
      assert.match(String(JSON.stringify(r.body)), /A 股与场内基金/);
    }
    // 条件单 / 网格定投同样只认 A 股与场内基金
    const cond = await c.post('/api/paper/condition', {
      secid: '105.AAPL', kind: 'priceBelow', value: 100, side: 'buy',
    });
    assert.equal(cond.status, 400);
    assert.match(String(JSON.stringify(cond.body)), /A 股与场内基金/);
    const plan = await c.post('/api/paper/plan', {
      kind: 'dca', secid: '116.00700', amount: 5000, freq: 'daily',
    });
    assert.equal(plan.status, 400);
    assert.match(String(JSON.stringify(plan.body)), /A 股与场内基金/);
  });
});

test('v2.26.0 费率：过户费可配并夹取到 0~1%（默认 0，历史账目不变）', async () => {
  await withUsers(async (admin) => {
    const set = await admin.post('/api/admin/paper/config', { fees: { transferRate: 0.00002 } });
    assert.equal(set.status, 200);
    assert.equal(set.body.config.fees.transferRate, 0.00002);
    const clamp = await admin.post('/api/admin/paper/config', { fees: { transferRate: 9 } });
    assert.equal(clamp.body.config.fees.transferRate, 0.01);
    const paper = await admin.get('/api/paper');
    assert.equal(paper.status, 200);
    assert.ok('transferRate' in paper.body.rules.fees, '前端能读到过户费');
    // 归零后与历史口径一致
    const reset = await admin.post('/api/admin/paper/config', { fees: { transferRate: 0 } });
    assert.equal(reset.body.config.fees.transferRate, 0);
  });
});

/* ---------------- v2.27.0：仿真度开关 / 改单 / 资金流水 / 交割单 / 导出 ---------------- */

test('v2.27.0 仿真度开关：默认全关（行为与上一版一致），能开启并被夹取', async () => {
  await withUsers(async (admin) => {
    const paper0 = await admin.get('/api/paper');
    assert.equal(paper0.status, 200);
    const t0 = paper0.body.rules.trading;
    for (const key of ['priceCage', 'auction', 'volumeCap', 'limitQueue', 'slippageScale']) {
      assert.equal(t0[key], false, `${key} 默认关闭`);
    }
    assert.equal(t0.orderLimit, true, '单笔申报上限默认开（只收紧已有的 100 万股上限）');
    assert.equal(t0.volumeCapPct, 10);
    assert.equal(paper0.body.tradingSession.auctionOn, false);
    assert.ok(paper0.body.tradingSession.auction, '集合竞价阶段信息始终下发');

    const on = await admin.post('/api/admin/paper/config', {
      trading: { priceCage: true, auction: true, volumeCap: true, volumeCapPct: 25, limitQueue: true, slippageScale: true, orderLimit: false },
    });
    assert.equal(on.status, 200);
    assert.equal(on.body.config.trading.priceCage, true);
    assert.equal(on.body.config.trading.volumeCapPct, 25);
    assert.equal(on.body.config.trading.orderLimit, false);

    // 夹取：0 / 空值按默认 10，负数抬到 1，超上限压到 100
    const lo = await admin.post('/api/admin/paper/config', { trading: { volumeCapPct: 0 } });
    assert.equal(lo.body.config.trading.volumeCapPct, 10);
    const neg = await admin.post('/api/admin/paper/config', { trading: { volumeCapPct: -5 } });
    assert.equal(neg.body.config.trading.volumeCapPct, 1);
    const hi = await admin.post('/api/admin/paper/config', { trading: { volumeCapPct: 999 } });
    assert.equal(hi.body.config.trading.volumeCapPct, 100);
    // 关回去，避免影响同一实例的后续用例
    await admin.post('/api/admin/paper/config', {
      trading: { priceCage: false, auction: false, volumeCap: false, limitQueue: false, slippageScale: false, orderLimit: true },
    });
  });
});

test('v2.27.0 改单：限价委托改价改量走 /api/paper/order/replace，撤单后不能再改', async () => {
  await withUsers(async (admin) => {
    const q = await liveQuote(admin);
    if (!q) return; // 取不到实时价就跳过（不把网络当测试前提）
    // 挂一个远离现价的限价买单，保证不会被立即撮合
    const low = Math.max(0.01, Math.round(Number(q.price) * 0.5 * 100) / 100);
    const created = await admin.post('/api/paper/trade', {
      secid: q.secid, side: 'buy', orderType: 'limit', limitPrice: low, shares: 100, validDays: 1,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.order && created.body.order.id;
    assert.ok(id, '拿到委托 id');

    const rep = await admin.post('/api/paper/order/replace', { id, limitPrice: low + 0.01, shares: 200 });
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
    assert.equal(rep.body.order.id, id, '改单不换 id');
    assert.equal(rep.body.order.shares, 200);
    assert.ok(Math.abs(Number(rep.body.order.limitPrice) - (low + 0.01)) < 0.011);

    // 已成交股数不能被改小
    const bad = await admin.post('/api/paper/order/replace', { id, shares: 0 });
    assert.equal(bad.status, 400);

    const cancel = await admin.post('/api/paper/order/cancel', { orderId: id });
    assert.equal(cancel.status, 200);
    const after = await admin.post('/api/paper/order/replace', { id, shares: 100 });
    assert.equal(after.status, 400, '已结束的委托不能改单');
    assert.match(String(JSON.stringify(after.body)), /已结束/);
  });
});

test('v2.27.0 资金流水 / 交割单：口径自洽，未登录 401', async () => {
  await withUsers(async (admin, _clients, app) => {
    const anon = app.client();
    assert.equal((await anon.get('/api/paper/flow')).status, 401);
    assert.equal((await anon.get('/api/paper/statement')).status, 401);

    const flow = await admin.get('/api/paper/flow');
    assert.equal(flow.status, 200);
    assert.ok(Array.isArray(flow.body.rows));
    assert.ok(flow.body.summary && typeof flow.body.summary.inflow === 'number');
    assert.equal(flow.body.initial, 1000000, '默认初始资金');
    // 新账户没有任何流水，余额就等于初始资金
    assert.equal(flow.body.computedCash, flow.body.cashNow);
    assert.equal(flow.body.mismatch, 0);

    const stmt = await admin.get('/api/paper/statement');
    assert.equal(stmt.status, 200);
    assert.ok(Array.isArray(stmt.body.days));
    assert.equal(stmt.body.count, 0);
  });
});

test('v2.27.0 导出：新增持仓 / 资金流水 / 交割单 / 权益曲线四类', async () => {
  await withUsers(async (admin) => {
    const types = ['positions', 'flow', 'statement', 'equity'];
    for (const type of types) {
      const r = await admin.get(`/api/paper/export?type=${type}`);
      assert.equal(r.status, 200, `${type} 导出失败：${JSON.stringify(r.body)}`);
      assert.equal(r.body.ok, true);
      assert.ok(String(r.body.filename || '').endsWith('.csv'), `${type} 要给出文件名`);
      assert.equal(typeof r.body.csv, 'string');
      assert.equal(typeof r.body.count, 'number');
    }
    // 未知类型回退成成交导出，不会 500
    const fallback = await admin.get('/api/paper/export?type=nonsense');
    assert.equal(fallback.status, 200);
    assert.match(String(fallback.body.filename), /成交/);
  });
});

test('v2.27.0 持仓分析：/api/paper 下发仓位占比与行业分布', async () => {
  await withUsers(async (admin) => {
    const paper = await admin.get('/api/paper');
    assert.equal(paper.status, 200);
    const analysis = paper.body.analysis;
    assert.ok(analysis, '要有 analysis 字段');
    assert.ok(Array.isArray(analysis.positions));
    assert.ok(Array.isArray(analysis.industries));
    assert.ok(analysis.concentration && typeof analysis.concentration.top1 === 'number');
    assert.equal(analysis.positions.length, 0, '新账户没有持仓');
  });
});
