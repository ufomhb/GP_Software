/**
 * 模拟盘自动化纯逻辑测试（v2.12.0）
 * ---------------------------------------------------------------
 * 覆盖：委托（部分成交/到期/撤单）、T+1 锁仓、涨跌停与停牌校验、
 * 条件单判定、网格档位、定投排期、分红除权入账、日终权益快照、
 * 周期收益与最大回撤、复盘指标、跟单取整。
 *
 * 全部不碰网络：行情用固定 quote 对象，日期用固定字符串。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const A = require('../src/services/paper-automation.js');
const L = require('../src/services/paper-ledger.js');

const NOW_AM = Date.parse('2026-11-24T10:00:00+08:00'); // 周二上午（交易中）
const TODAY = '2026-11-24';

function quote(secid, price, extra = {}) {
  return { secid, code: secid.split('.')[1], name: '测试股', price, prevClose: price, priceMode: 'live', ...extra };
}

function emptyAcc(cash = 1000000) {
  return L.normalizeAccount({ initial: cash, cash }, { globalInitial: cash });
}

/* ---------------- 涨跌停 / 停牌 ---------------- */

test('校验：涨停不能买、跌停不能卖，涨停可以卖、跌停可以买', () => {
  const up = { price: 11, prevClose: 10, code: '600519', name: '贵州茅台', priceMode: 'live' };
  const down = { price: 9, prevClose: 10, code: '600519', name: '贵州茅台', priceMode: 'live' };
  const ctx = { limitCheck: true, limitRatio: 0.1, suspend: true };
  assert.equal(A.tradeGuard({ quote: up, side: 'buy', ctx }).code, 'limitUp');
  assert.equal(A.tradeGuard({ quote: up, side: 'sell', ctx }).blocked, false);
  assert.equal(A.tradeGuard({ quote: down, side: 'sell', ctx }).code, 'limitDown');
  assert.equal(A.tradeGuard({ quote: down, side: 'buy', ctx }).blocked, false);
  // 关掉校验就都放过
  assert.equal(A.tradeGuard({ quote: up, side: 'buy', ctx: { ...ctx, limitCheck: false } }).blocked, false);
});

test('校验：没有实时成交价（停牌 / 未开盘）不成交，关掉开关则放过', () => {
  const q = { price: 10, prevClose: 10, code: '600519', priceMode: 'prevClose' };
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { suspend: true } }).code, 'suspended');
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { suspend: false } }).blocked, false);
  assert.equal(A.tradeGuard({ quote: { price: 0 }, side: 'buy', ctx: {} }).code, 'noPrice');
});

test('校验：创业板 20% / ST 5% 的涨停价按昨收 + 比例算', () => {
  const q = { price: 12, prevClose: 10, code: '300750', name: '宁德时代', priceMode: 'live' };
  const r = A.tradeGuard({ quote: q, side: 'buy', ctx: { limitCheck: true, limitRatio: 0.2 } });
  assert.equal(r.limitUp, 12);
  assert.equal(r.code, 'limitUp');
  const st = { price: 10.5, prevClose: 10, code: '600001', name: '*ST测试', priceMode: 'live' };
  assert.equal(A.tradeGuard({ quote: st, side: 'buy', ctx: { limitCheck: true, limitRatio: 0.05 } }).code, 'limitUp');
});

/* ---------------- T+1 锁仓 ---------------- */

test('T+1：当日买入锁定，隔日解锁；t1 关闭时不校验', () => {
  let acc = emptyAcc();
  const b = L.applyBuy(acc, { quote: quote('0.000001', 10), shares: 100, today: TODAY });
  assert.ok(!b.error);
  assert.equal(b.account.positions['0.000001'].lockedShares, 100);
  assert.equal(b.account.positions['0.000001'].lockedDate, TODAY);
  assert.equal(L.availableShares(b.account, '0.000001', TODAY), 0);
  assert.equal(L.availableShares(b.account, '0.000001', '2026-11-25'), 100);
  const blocked = L.applySell(b.account, { quote: quote('0.000001', 11), shares: 100, t1: true, today: TODAY });
  assert.match(blocked.error.message, /T\+1/);
  const okNoT1 = L.applySell(b.account, { quote: quote('0.000001', 11), shares: 100, t1: false, today: TODAY });
  assert.ok(!okNoT1.error, '关掉 T+1 后当日可卖');
});

test('T+1：隔日再买会重置锁定日期，只锁当天新买的那部分', () => {
  let acc = emptyAcc();
  acc = L.applyBuy(acc, { quote: quote('0.000001', 10), shares: 100, today: '2026-11-24' }).account;
  acc = L.applyBuy(acc, { quote: quote('0.000001', 11), shares: 100, today: '2026-11-25' }).account;
  assert.equal(L.availableShares(acc, '0.000001', '2026-11-25'), 100);
  assert.equal(acc.positions['0.000001'].lockedShares, 100);
  assert.equal(acc.positions['0.000001'].lockedDate, '2026-11-25');
});

/* ---------------- 委托：撮合 / 部分成交 / 到期 / 撤单 ---------------- */

test('委托：限价没触及时保持挂单，触及后按现价成交', () => {
  const acc = emptyAcc(100000);
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM });
  let r = A.matchOrder({ account: acc, order, quote: quote('1.600519', 16), ctx: { now: NOW_AM, todayKey: TODAY, fees: {} } });
  assert.equal(r.blocked, 'priceNotTouched');
  assert.equal(r.order.status, 'pending');
  r = A.matchOrder({ account: acc, order, quote: quote('1.600519', 14.5), ctx: { now: NOW_AM, todayKey: TODAY, fees: {} } });
  assert.ok(r.trade, '到价应成交');
  assert.equal(r.order.status, 'filled');
  assert.equal(r.trade.price, 14.5, '按现价成交，不是按限价');
});

test('委托：资金不够时部分成交，剩余继续挂单，状态为 partial', () => {
  // 现价 100 元，每手 100 股 = 10000 元；只给 15000 元只能买 100 股
  const acc = emptyAcc(15000);
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 100, shares: 200, todayKey: TODAY, at: NOW_AM });
  const r = A.matchOrder({ account: acc, order, quote: quote('1.600519', 100), ctx: { now: NOW_AM, todayKey: TODAY, fees: {} } });
  assert.equal(r.trade.shares, 100);
  assert.equal(r.order.status, 'partial');
  assert.equal(r.order.filledShares, 100);
  const view = A.orderView(r.order, { todayKey: TODAY });
  assert.equal(view.remainingShares, 100);
  assert.equal(view.canCancel, true);
  // 又追加了资金（增量资金）→ 剩下的也能成交
  const topped = { ...r.account, cash: r.account.cash + 20000 };
  const r2 = A.matchOrder({ account: topped, order: r.order, quote: quote('1.600519', 100), ctx: { now: NOW_AM + 60000, todayKey: TODAY, fees: {} } });
  assert.equal(r2.order.status, 'filled');
  assert.equal(r2.order.filledShares, 200);
  // 成交均价 = 两笔都是 100 元
  assert.equal(r2.order.avgPrice, 100);
});

test('委托：到期自动失效；撤单只能撤未结委托', () => {
  const acc = emptyAcc();
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 1, shares: 100, todayKey: TODAY, at: NOW_AM, validDays: 1 });
  const expired = A.matchOrder({ account: acc, order, quote: quote('1.600519', 100), ctx: { now: order.expiresAt + 1000, todayKey: TODAY, fees: {} } });
  assert.equal(expired.order.status, 'expired');
  const c1 = A.cancelOrder([order], order.id, { at: NOW_AM });
  assert.equal(c1.order.status, 'cancelled');
  const c2 = A.cancelOrder([c1.order], order.id, { at: NOW_AM });
  assert.equal(c2.error.status, 400, '已结束的委托不能再撤');
  assert.equal(A.cancelOrder([order], 'nope').error.status, 404);
});

test('委托：收盘后下的单顺延到下一个交易日 15:00', () => {
  const at = Date.parse('2026-11-24T22:00:00+08:00'); // 周二晚上（收盘后）
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100, todayKey: '2026-11-24', at, validDays: 1 });
  assert.equal(L.shanghaiDateKey(order.expiresAt), '2026-11-25');
});

test('委托：非法数据被丢弃，已有未结全部保留且不被历史挤掉，已结保留 60 条', () => {
  assert.equal(A.sanitizeOrder({ secid: 'bad', shares: 100 }), null);
  assert.equal(A.sanitizeOrder({ secid: '1.600519', shares: 0 }), null);
  const many = [];
  for (let i = 0; i < 40; i += 1) {
    many.push({ id: `o${i}`, secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100, status: 'pending', createdAt: i });
  }
  for (let i = 0; i < 405; i += 1) {
    many.push({ id: `f${i}`, secid: '1.600519', side: 'buy', type: 'market', shares: 100, status: 'filled', createdAt: i });
  }
  const list = A.sanitizeOrders(many);
  const activeList = list.filter((o) => o.status === 'pending');
  const doneList = list.filter((o) => o.status !== 'pending');
  assert.equal(activeList.length, 40);
  assert.equal(activeList[0].id, 'o0');
  assert.equal(A.PAPER_ORDER_ACTIVE_MAX, 30);
  assert.equal(doneList.length, 60);
});

/* ---------------- 条件单 ---------------- */

test('条件单：止盈止损按持仓收益率判定，没持仓不触发', () => {
  const pos = { shares: 100, cost: 10 };
  assert.equal(A.evalCondition({ cond: { kind: 'takeProfit', value: 8, status: 'active' }, quote: { price: 11 }, pos }).hit, true);
  assert.equal(A.evalCondition({ cond: { kind: 'takeProfit', value: 8, status: 'active' }, quote: { price: 10.5 }, pos }).hit, false);
  assert.equal(A.evalCondition({ cond: { kind: 'stopLoss', value: 5, status: 'active' }, quote: { price: 9.4 }, pos }).hit, true);
  assert.equal(A.evalCondition({ cond: { kind: 'takeProfit', value: 8, status: 'active' }, quote: { price: 11 }, pos: null }).hit, false);
  assert.equal(A.evalCondition({ cond: { kind: 'priceAbove', value: 11, status: 'active' }, quote: { price: 12 }, pos: null }).hit, true);
  assert.equal(A.evalCondition({ cond: { kind: 'priceBelow', value: 9, status: 'active' }, quote: { price: 8.5 }, pos: null }).hit, true);
});

test('条件单：股数 0 表示可用全部；买入按可用资金', () => {
  const acc = emptyAcc(100000);
  acc.positions['1.600519'] = { shares: 500, cost: 10, code: '600519', name: 'x' };
  const cond = { secid: '1.600519', side: 'sell', shares: 0, kind: 'takeProfit', value: 5, status: 'active' };
  assert.equal(A.conditionShares({ cond, quote: quote('1.600519', 20), account: acc, todayKey: TODAY, fees: {}, t1: false }), 500);
  const buyCond = { secid: '1.600519', side: 'buy', shares: 0, kind: 'priceBelow', value: 9, status: 'active' };
  assert.ok(A.conditionShares({ cond: buyCond, quote: quote('1.600519', 10), account: acc, todayKey: TODAY, fees: {}, t1: true }) > 0);
});

/* ---------------- 网格 / 定投 ---------------- */

test('网格：价位等分、初始化只记位置、跌破买一格、涨过卖一格', () => {
  const plan = { secid: '1.600519', lower: 10, upper: 20, grids: 5, sharesPerGrid: 100, gridIndex: null };
  assert.deepEqual(A.gridLevels(plan), [10, 12, 14, 16, 18, 20]);
  assert.equal(A.gridIndexFor(plan, 14.5), 2);
  assert.equal(A.gridIndexFor(plan, 9), -1);
  assert.equal(A.gridIndexFor(plan, 25), 5);
  const init = A.gridAction({ plan, price: 15, cash: 100000, pos: null });
  assert.equal(init.action, 'init');
  const buy = A.gridAction({ plan: { ...plan, gridIndex: 3 }, price: 14, cash: 100000, pos: null, fees: {} });
  assert.equal(buy.action, 'buy');
  assert.equal(buy.newIndex, 2);
  const sell = A.gridAction({ plan: { ...plan, gridIndex: 2 }, price: 16.5, pos: { shares: 300, cost: 10 }, available: 300, fees: {} });
  assert.equal(sell.action, 'sell');
  assert.equal(sell.newIndex, 3);
  // T+1 锁住时卖不出：不动
  const locked = A.gridAction({ plan: { ...plan, gridIndex: 2 }, price: 16.5, pos: { shares: 300, cost: 10 }, available: 0, fees: {} });
  assert.equal(locked.action, 'hold');
  // 资金不足买不了：不动
  const noCash = A.gridAction({ plan: { ...plan, gridIndex: 3 }, price: 14, cash: 100, pos: null, fees: {} });
  assert.equal(noCash.action, 'hold');
});

test('定投：排期只走交易日，周末跳过；到期判断按日期字符串', () => {
  // 2026-11-27 是周五；从周四开始排「每周一」
  assert.equal(A.dcaNextDate({ freq: 'weekly', weekday: 1, fromKey: '2026-11-26' }), '2026-11-30');
  assert.equal(A.dcaNextDate({ freq: 'daily', fromKey: '2026-11-27' }), '2026-11-30', '周五之后是下周一');
  assert.equal(A.dcaNextDate({ freq: 'monthly', dayOfMonth: 12, fromKey: '2026-11-24' }), '2026-12-14', '12-12 是周六 → 顺延到周一');
  assert.equal(A.dcaDue({ plan: { kind: 'dca', status: 'active', nextDateKey: '2026-11-24' }, todayKey: '2026-11-24' }), true);
  assert.equal(A.dcaDue({ plan: { kind: 'dca', status: 'active', nextDateKey: '2026-11-21' }, todayKey: '2026-11-21' }), false, '周六不执行');
  assert.equal(A.dcaDue({ plan: { kind: 'dca', status: 'paused', nextDateKey: '2026-11-24' }, todayKey: '2026-11-24' }), false);
});

test('计划归一化：网格必须下界 < 上界、定投每期 ≥ 1000 元', () => {
  assert.equal(A.sanitizePlan({ kind: 'grid', secid: '1.600519', lower: 20, upper: 10, grids: 5, sharesPerGrid: 100 }), null);
  assert.equal(A.sanitizePlan({ kind: 'dca', secid: '1.600519', amount: 500, freq: 'weekly' }), null);
  const ok = A.sanitizePlan({ kind: 'dca', secid: '1.600519', amount: 5000, freq: 'weekly', weekday: 9 });
  assert.equal(ok.weekday, 5, '周几被夹到 1~5');
});

/* ---------------- 分红除权 ---------------- */

test('分红除权：现金分红进现金、成本摊薄、送转股增加股数、重复入账幂等', () => {
  const acc = emptyAcc(10000);
  acc.positions['1.600519'] = { shares: 100, cost: 20, code: '600519', name: '茅台', lockedShares: 100, lockedDate: TODAY };
  const events = [{ id: 'div-1', secid: '1.600519', exDate: '2026-11-20', cashPerShare: 2, shareRatio: 1 }];
  const r1 = A.applyCorporateActions({ account: acc, events, todayKey: TODAY, at: NOW_AM });
  assert.equal(r1.applied.length, 1);
  assert.equal(acc.cash, 10200, '100 股 × 2 元 = 200 元现金');
  assert.equal(acc.positions['1.600519'].shares, 110, '10 送 1');
  // 总成本 2000 - 现金 200 = 1800，除以 110 股 ≈ 16.3636
  assert.equal(acc.positions['1.600519'].cost, 16.3636);
  const r2 = A.applyCorporateActions({ account: acc, events, todayKey: TODAY, at: NOW_AM });
  assert.equal(r2.applied.length, 0, '同一天再跑不会重复入账');
  // 除权日还没到：不入账
  const acc2 = emptyAcc(10000);
  acc2.positions['1.600519'] = { shares: 100, cost: 20 };
  const r3 = A.applyCorporateActions({ account: acc2, events, todayKey: '2026-11-19', at: NOW_AM });
  assert.equal(r3.applied.length, 0);
  // 没持仓：不入账
  const acc3 = emptyAcc(10000);
  assert.equal(A.applyCorporateActions({ account: acc3, events, todayKey: TODAY }).applied.length, 0);
});

test('分红除权：逐日盈亏重建会在除权日补上现金分红', () => {
  const acc = {
    initial: 10000, cash: 2000, positions: { '1.600519': { shares: 100, cost: 20, code: '600519', name: '茅台' } },
    trades: [
      { id: 't1', ts: Date.parse('2026-11-19T10:00:00+08:00'), secid: '1.600519', code: '600519', name: '茅台', side: 'buy', price: 20, shares: 100, amount: 2000, fee: 5 },
    ],
    realized: {}, capital: { injected: 0, events: [] },
  };
  const bars = { '1.600519': [{ d: '2026-11-19', c: 20 }, { d: '2026-11-20', c: 18.2 }, { d: '2026-11-23', c: 18.5 }] };
  const noDiv = L.reconstructDailyPnl({ account: acc, barsBySecid: bars, today: '2026-11-23' });
  const withDiv = L.reconstructDailyPnl({
    account: acc, barsBySecid: bars, today: '2026-11-23',
    dividends: [{ secid: '1.600519', exDate: '2026-11-20', cashPerShare: 2, shareRatio: 0 }],
  });
  // 除权日：价格从 20 掉到 18.2（-180 元），但拿回 200 元现金分红 → 当日应为正
  const rowNo = noDiv.rows.find((r) => r.d === '2026-11-20');
  const rowDiv = withDiv.rows.find((r) => r.d === '2026-11-20');
  assert.ok(rowNo.pnl < -170, '不算分红时除权日是大额浮亏');
  assert.ok(rowDiv.pnl > 0, '算上分红后除权日不再是浮亏');
});

/* ---------------- 权益快照 / 周期收益 / 回撤 ---------------- */

test('周期收益：按日终快照算今日 / 本周 / 本月 / 今年，入金不算收益', () => {
  const acc = {
    initial: 100000, cash: 100000, positions: {}, trades: [], realized: {},
    capital: { injected: 0, events: [] },
    equity: {
      '2026-11-20': 100000, // 上周五
      '2026-11-23': 102000, // 本周一
      '2026-11-24': 103000,
    },
  };
  const s = A.periodStats({ account: acc, totalNow: 103000, todayKey: '2026-11-24' });
  // 今日：基准是昨天收盘 102000 → +0.98%
  assert.equal(s.todayPct, 0.98);
  // 本周：上周五收盘 100000 → +3%
  assert.equal(s.weekPct, 3);
  assert.equal(s.monthPct, 3);
  assert.equal(s.yearPct, 3);
  assert.equal(s.totalPct, 3);
  // 今天加 1000 元：收益率不该被抬高
  const withInjection = {
    ...acc,
    capital: { injected: 1000, events: [{ at: Date.parse('2026-11-24T09:00:00+08:00'), amount: 1000 }] },
  };
  const s2 = A.periodStats({ account: withInjection, totalNow: 104000, todayKey: '2026-11-24' });
  // v2.15.4：分母摊入当日增量资金（102000 + 1000），收益率口径与「本金」一致
  assert.equal(s2.todayPct, 0.97, '剔除入金、并把入金摊进分母后今日收益率不变（0.97%）');
  assert.equal(s2.totalPct, 2.97, '本金变成 101000，收益率 2.97%');
});

test('周期收益：区间中途统一加 200 万时，分母要摊入增量资金（不能按旧本金虚高）', () => {
  // 真实数据复现（线上 11/28）：初始 100 万，11-23 夜统一追加 200 万，
  // 11-28 总资产 3,396,721.65；11-27 那一笔是「晚一天」的坏快照（旧逻辑 00:00 写入）。
  const acc = {
    initial: 1000000, cash: 1000000, positions: {}, trades: [], realized: {},
    capital: { injected: 2000000, events: [{ at: Date.parse('2026-11-23T23:18:00+08:00'), amount: 2000000 }] },
    equity: {
      '2026-11-19': 1004111.78,
      '2026-11-20': 993935.9,
      '2026-11-23': 3031649.27,
      '2026-11-24': 2929767.91,
      '2026-11-25': 2951484.65,
      '2026-11-26': 2892446.65,
      '2026-11-27': 2971737.65,
      '2026-11-28': 3396721.65,
    },
  };
  const s = A.periodStats({ account: acc, totalNow: 3396721.65, todayKey: '2026-11-28' });
  // 本周：(3396721.65 − 2000000 − 993935.9) / (993935.9 + 2000000) = 13.45%
  // 旧口径只把入金从分子剔掉、分母仍是 993935.9 → 40.52%（线上就是这个数）
  assert.equal(s.weekPct, 13.45);
  // 本月 / 今年：期初没有快照，取第一笔 11-19 的 1,004,111.78 → (…)/3,004,111.78 = 13.07%
  assert.equal(s.monthPct, 13.07);
  assert.equal(s.yearPct, 13.07);
  assert.equal(s.totalPct, 13.22, '累计收益率仍按「初始 100 万 + 追加 200 万」的本金');
  // 回撤按「剔除入金后」的净值曲线：峰值 11-23 的 103.16 万 → 谷底 11-26 的 89.24 万
  assert.equal(s.mdd, 13.49);
  assert.equal(s.mddFrom, '2026-11-23');
  assert.equal(s.mddTo, '2026-11-26');
});

test('最大回撤：按剔除入金后的净值曲线算峰谷与日期', () => {
  const acc = {
    initial: 100000, cash: 100000, positions: {}, trades: [], realized: {},
    capital: { injected: 0, events: [] },
    equity: {
      '2026-11-02': 100000,
      '2026-11-03': 110000,
      '2026-11-04': 99000,
      '2026-11-05': 105000,
    },
  };
  const s = A.periodStats({ account: acc, totalNow: 105000, todayKey: '2026-11-05' });
  // 峰值 110000 → 谷底 99000，回撤 10%
  assert.equal(s.mdd, 10);
  assert.equal(s.mddFrom, '2026-11-03');
  assert.equal(s.mddTo, '2026-11-04');
  assert.equal(s.equityDays, 4);
});

test('最大回撤：谷底之后又创新高时，起点仍是产生回撤的那次峰顶（不能出现起点晚于终点）', () => {
  const acc = {
    initial: 100000, cash: 100000, positions: {}, trades: [], realized: {},
    capital: { injected: 0, events: [] },
    equity: {
      '2026-11-02': 100000,
      '2026-11-03': 110000,
      '2026-11-04': 99000,
      '2026-11-05': 120000,
      '2026-11-06': 118000,
    },
  };
  const s = A.periodStats({ account: acc, totalNow: 118000, todayKey: '2026-11-06' });
  assert.equal(s.mdd, 10);
  assert.equal(s.mddFrom, '2026-11-03', '起点必须是 11-03 的峰顶，而不是之后的 11-05 新高');
  assert.equal(s.mddTo, '2026-11-04');
  assert.ok(s.mddFrom < s.mddTo, '起点日期必须早于终点');
});

test('最大回撤：一路新高（无回撤）时不返回峰谷日期', () => {
  const acc = {
    initial: 100000, cash: 100000, positions: {}, trades: [], realized: {},
    capital: { injected: 0, events: [] },
    equity: { '2026-11-02': 100000, '2026-11-03': 102000, '2026-11-04': 105000 },
  };
  const s = A.periodStats({ account: acc, totalNow: 105000, todayKey: '2026-11-04' });
  assert.equal(s.mdd, 0);
  assert.equal(s.mddFrom, '');
  assert.equal(s.mddTo, '');
});

test('权益快照：同一天覆盖、最多保留 1500 天、非法值不入库', () => {
  let acc = emptyAcc();
  acc = A.recordEquity(acc, '2026-11-24', 100000);
  acc = A.recordEquity(acc, '2026-11-24', 101000);
  assert.equal(acc.equity['2026-11-24'], 101000);
  assert.equal(A.recordEquity(acc, '2026-11-24', 0).equity['2026-11-24'], 101000, '0 不入库');
  const many = {};
  for (let i = 0; i < 1600; i += 1) {
    const d = new Date(Date.UTC(2020, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    many[d] = 100000;
  }
  const trimmed = A.sanitizeEquity(many);
  assert.equal(Object.keys(trimmed).length, 1500);
});

/* ---------------- 复盘指标 ---------------- */

test('复盘：胜率 / 盈亏比 / 利润因子 / 集中度 / 平均持有天数', () => {
  const day = 86400000;
  const trades = [
    { ts: NOW_AM - 10 * day, secid: '1.600519', side: 'buy', shares: 100, price: 10, realized: null },
    { ts: NOW_AM - 8 * day, secid: '1.600519', side: 'sell', shares: 100, price: 12, realized: 195 },
    { ts: NOW_AM - 6 * day, secid: '0.000001', side: 'buy', shares: 100, price: 10, realized: null },
    { ts: NOW_AM - 3 * day, secid: '0.000001', side: 'sell', shares: 100, price: 9, realized: -105 },
  ];
  const acc = {
    initial: 100000, cash: 50000, positions: {}, trades, realized: {}, capital: { injected: 0, events: [] },
    equity: { '2026-11-23': 100000, '2026-11-24': 100500 },
  };
  const r = A.reviewMetrics({
    account: acc, totalNow: 100500, todayKey: TODAY,
    positions: [{ name: '茅台', marketValue: 40000 }, { name: '平安', marketValue: 10500 }],
  });
  assert.equal(r.sells, 2);
  assert.equal(r.winCount, 1);
  assert.equal(r.winRate, 50);
  assert.equal(r.avgWin, 195);
  assert.equal(r.avgLoss, -105);
  assert.equal(r.payoffRatio, 1.86);
  assert.equal(r.profitFactor, 1.86);
  assert.equal(r.realizedTotal, 90);
  // 最大持仓 40000 / 100500 = 39.8%
  assert.equal(r.topWeight, 39.8);
  // 两个卖出的持有天数分别 2 天、3 天 → 平均 2.5
  assert.equal(r.avgHoldDays, 2.5);
});

test('复盘：没有卖出时胜率为空，不编造 0%', () => {
  const acc = { initial: 100000, cash: 100000, positions: {}, trades: [], realized: {}, capital: { injected: 0, events: [] } };
  const r = A.reviewMetrics({ account: acc, totalNow: 100000, todayKey: TODAY, positions: [] });
  assert.equal(r.winRate, null);
  assert.equal(r.realizedTotal, 0);
  // v2.16.0：纯现金没有回撤，给 0 而不是 --（排行榜 / 复盘都不再整列缺数）
  assert.equal(r.mdd, 0);
});

/* ---------------- 跟单 ---------------- */

test('跟单：按比例取整手，资金 / 持仓 / 上限都会夹住', () => {
  const trade = { side: 'buy', shares: 1000 };
  assert.equal(A.followShares({ trade, ratio: 0.5, lot: 100, cash: 1e9, price: 10, fees: {} }), 500);
  assert.equal(A.followShares({ trade, ratio: 0.25, lot: 100, cash: 1e9, price: 10, fees: {} }), 200, '250 股向下取整到 200');
  assert.equal(A.followShares({ trade, ratio: 1, lot: 100, cash: 1e9, price: 10, fees: {}, maxShares: 300 }), 300);
  const sellTrade = { side: 'sell', shares: 1000 };
  assert.equal(A.followShares({ trade: sellTrade, ratio: 1, lot: 100, held: 400 }), 400, '卖出不能超过持仓');
  // 资金不够一手
  assert.equal(A.followShares({ trade, ratio: 1, lot: 100, cash: 500, price: 10, fees: {} }), 0);
});

test('跟单：订阅归一化去重、最多 5 个', () => {
  const list = A.sanitizeFollows([
    { target: 'A', ratio: 0.5 }, { target: 'a', ratio: 0.5 }, { target: 'B', ratio: 2 },
    { target: '', ratio: 1 }, { target: 'C' }, { target: 'D' }, { target: 'E' }, { target: 'F' },
  ]);
  assert.equal(list.length, 5);
  assert.equal(list[0].ratio, 0.5);
  assert.equal(list.find((x) => x.target === 'B').ratio, 0.5, '比例超范围回退到 0.5');
});

/* ---------------- 日期工具 ---------------- */

test('日期工具：加减日 / 工作日 / 到期时间', () => {
  assert.equal(A.dateAddDays('2026-11-30', 1), '2026-12-01');
  assert.equal(A.weekdayOf('2026-11-24'), 2, '周二');
  assert.equal(A.isWorkday('2026-11-28'), false, '周六');
  assert.equal(A.nextWorkday('2026-11-28'), '2026-11-30');
  assert.equal(L.shanghaiDateKey(Date.parse('2026-11-24T15:00:00+08:00')), '2026-11-24');
});

/* ---------------- v2.16.0：只有现金 / 只入金未成交的账户 ---------------- */

test('v2.16.0：没有成交与持仓、只有现金时周期收益显示 0.00%（不再整列 --）', () => {
  const acc = emptyAcc(1000000);
  acc.capital = { injected: 2000000, events: [{ at: Date.parse('2026-11-23T21:00:00+08:00'), amount: 2000000 }] };
  const s = A.periodStats({ account: acc, totalNow: 3000000, todayKey: '2026-11-30' });
  assert.equal(s.todayPct, 0);
  assert.equal(s.weekPct, 0);
  assert.equal(s.monthPct, 0);
  assert.equal(s.yearPct, 0);
  assert.equal(s.totalPct, 0, '本金 300 万、总资产 300 万，累计 0%');
  assert.equal(s.mdd, 0, '纯现金账户没有回撤，显示 0.00% 而不是 --');
  assert.equal(s.equityDays, 1);
});

test('v2.16.0：已有权益历史的账户即使没有成交，仍按快照算周期收益（不能被 0.00% 兜底覆盖）', () => {
  const acc = {
    initial: 1000000, cash: 1000000, positions: {}, trades: [], realized: {},
    capital: { injected: 2000000, events: [{ at: Date.parse('2026-11-23T23:18:00+08:00'), amount: 2000000 }] },
    equity: {
      '2026-11-20': 993935.9,
      '2026-11-23': 3031649.27,
      '2026-11-27': 2971737.65,
      '2026-11-28': 3396721.65,
    },
  };
  const s = A.periodStats({ account: acc, totalNow: 3396721.65, todayKey: '2026-11-28' });
  assert.equal(s.weekPct, 13.45);
  assert.ok(s.mdd > 0, '有历史快照时回撤按快照算，不能走现金兜底');
});


/* ---------------- 交易时段（v2.18.0） ---------------- */

test('交易时段：工作日 09:30–11:30 / 13:00–15:00 开市，午休 / 收盘 / 周末休市', () => {
  const at = (s) => Date.parse(s);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T09:29:59+08:00')).open, false);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T09:30:00+08:00')).open, true);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T11:30:00+08:00')).open, true);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T11:30:01+08:00')).open, false, '11:30 后午休');
  assert.equal(A.tradingSessionInfo(at('2026-11-24T12:00:00+08:00')).open, false);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T13:00:00+08:00')).open, true);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T15:00:00+08:00')).open, true);
  assert.equal(A.tradingSessionInfo(at('2026-11-24T15:00:01+08:00')).open, false);
  assert.equal(A.tradingSessionInfo(at('2026-11-28T10:00:00+08:00')).open, false, '周六休市');
  // 下次开盘：午休 → 当天 13:00；周五收盘后 → 下周一 09:30
  assert.equal(A.tradingSessionInfo(at('2026-11-24T12:00:00+08:00')).nextOpenAt, at('2026-11-24T13:00:00+08:00'));
  assert.equal(A.tradingSessionInfo(at('2026-11-27T16:00:00+08:00')).nextOpenAt, at('2026-11-30T09:30:00+08:00'));
  assert.match(A.tradingSessionInfo(at('2026-11-24T12:00:00+08:00')).note, /只能挂限价/);
});

test('交易时段：休市时限价单挂着不成交，开盘后同一张单才成交', () => {
  const acc = emptyAcc(100000);
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM });
  const closed = A.matchOrder({
    account: acc,
    order,
    quote: quote('1.600519', 14.5),
    ctx: { now: Date.parse('2026-11-24T12:00:00+08:00'), todayKey: TODAY, fees: {}, sessionOpen: false, hoursCheck: true },
  });
  assert.equal(closed.blocked, 'closed');
  assert.equal(closed.order.status, 'pending');
  assert.ok(!closed.trade, '休市不能成交');
  const opened = A.matchOrder({
    account: acc,
    order,
    quote: quote('1.600519', 14.5),
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, sessionOpen: true, hoursCheck: true },
  });
  assert.ok(opened.trade, '开盘后到价应成交');
  assert.equal(opened.order.status, 'filled');
});

test('交易时段：休市时 tradeGuard 拦住直接成交，关掉 hoursCheck 则放过', () => {
  const q = quote('1.600519', 10);
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { sessionOpen: false, hoursCheck: true, suspend: true } }).code, 'closed');
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { sessionOpen: false, hoursCheck: false, suspend: true } }).blocked, false);
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { sessionOpen: true, hoursCheck: true, suspend: true } }).blocked, false);
});

/* ---------------- v2.24.0：批量撮合必须落账（回归 B1） ---------------- */

test('matchOrders：服务端 tick 撮合后，现金 / 持仓 / 流水 / 已实现都要落到账户上', () => {
  const acc = emptyAcc(100000);
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM });
  const qmap = new Map([['1.600519', quote('1.600519', 14.5)]]);
  const r = A.matchOrders({
    account: { ...acc, orders: [order] },
    orders: [order],
    quoteMap: qmap,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, sessionOpen: true },
  });
  assert.equal(r.trades.length, 1, '应有一笔成交');
  assert.equal(r.orders[0].status, 'filled', '委托状态要变成已成交');
  // 关键回归：账户真的被改了
  assert.equal(r.account.positions['1.600519'].shares, 100, '持仓要加 100 股');
  assert.equal(r.account.trades.length, 1, '成交流水要落账');
  assert.ok(r.account.cash < 100000, '现金要被扣掉');
  const spent = 100000 - r.account.cash;
  assert.equal(Math.round(spent * 100) / 100, Math.round((14.5 * 100 + 5) * 100) / 100, '成交额 + 最低佣金 5 元');
  assert.equal(r.lastCheckOnly, false, '有成交时不是软变化');
});

test('matchOrders：同一 tick 两笔限价单依次成交，钱按顺序扣（不会互相覆盖）', () => {
  const acc = emptyAcc(100000);
  const o1 = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM });
  const o2 = A.newOrder({ secid: '0.000001', side: 'buy', type: 'limit', limitPrice: 10, shares: 100, todayKey: TODAY, at: NOW_AM });
  const qmap = new Map([
    ['1.600519', quote('1.600519', 14.5)],
    ['0.000001', quote('0.000001', 9.5)],
  ]);
  const r = A.matchOrders({
    account: { ...acc, orders: [o1, o2] },
    orders: [o1, o2],
    quoteMap: qmap,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, sessionOpen: true },
  });
  assert.equal(r.trades.length, 2, '两笔都应成交');
  assert.equal(r.account.positions['1.600519'].shares, 100);
  assert.equal(r.account.positions['0.000001'].shares, 100);
  assert.equal(r.account.trades.length, 2);
  const spent = Math.round((100000 - r.account.cash) * 100) / 100;
  assert.equal(spent, Math.round((1450 + 5 + 950 + 5) * 100) / 100, '两笔的成交额与佣金都要扣');
});

test('matchOrders：买入撮合要扣掉其它未结委托的冻结（不能把别人预留的钱花光）', () => {
  // 现金 1900，B 的限价单已冻结 5×100+5 = 505 → A 只剩 1395 能用（不够 100 股 @14.5 的 1455）
  const acc = emptyAcc(1900);
  const a = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM });
  const b = A.newOrder({ secid: '0.000001', side: 'buy', type: 'limit', limitPrice: 5, shares: 100, todayKey: TODAY, at: NOW_AM });
  const qmap = new Map([
    ['1.600519', quote('1.600519', 14.5)],
    ['0.000001', quote('0.000001', 5)],
  ]);
  // 资金只够一笔大额成交：A 若吃掉全部现金，B 的预留就落空
  const r = A.matchOrders({
    account: { ...acc, orders: [a, b] },
    orders: [a, b],
    quoteMap: qmap,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, sessionOpen: true },
  });
  assert.equal(r.trades.length, 0, 'A 需要 1455 元，但扣掉 B 的 505 冻结后只剩 1395 → 不能成交');
  assert.equal(r.orders.find((o) => o.secid === '1.600519').status, 'pending');
  assert.ok(r.account.cash >= 0, '不会出现负现金');
  // 放宽资金后两笔都能成交
  const rich = A.matchOrders({
    account: { ...emptyAcc(3000), orders: [a, b] },
    orders: [a, b],
    quoteMap: qmap,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, sessionOpen: true },
  });
  assert.equal(rich.trades.length, 2, '资金充足时两笔依次成交');
  assert.equal(rich.account.positions['1.600519'].shares, 100);
  assert.equal(rich.account.positions['0.000001'].shares, 100);
});

/* ---------------- v2.24.0：网格补格 / 建底仓 ---------------- */

test('网格：跳空跨多格时按 catchUp 补格（默认 2 格）', () => {
  const plan = { secid: '1.600519', lower: 10, upper: 20, grids: 5, sharesPerGrid: 100, gridIndex: 4 };
  const one = A.gridAction({ plan, price: 11.5, cash: 100000, pos: null, fees: {} });
  assert.equal(one.action, 'buy');
  assert.equal(one.shares, 100, '不补格时只买一格');
  const two = A.gridAction({ plan, price: 11.5, cash: 100000, pos: null, fees: {}, catchUp: 2 });
  assert.equal(two.shares, 200, 'catchUp=2 补两格');
  assert.equal(two.newIndex, 2, '位置前移两格');
  const three = A.gridAction({ plan, price: 11.5, cash: 100000, pos: null, fees: {}, catchUp: 10 });
  assert.equal(three.shares, 400, '11.5 落在第 0 格，4→0 共 4 格');
});

test('网格：建底仓按「每格股数 × 份数」买入，资金不够只买能买的', () => {
  const plan = {
    id: 'p1', secid: '1.600519', kind: 'grid', status: 'active',
    lower: 10, upper: 20, grids: 5, sharesPerGrid: 100, baseLots: 2, gridIndex: null,
  };
  const acc = emptyAcc(100000);
  const r = A.gridTick({ plan, account: acc, quote: quote('1.600519', 15), ctx: { now: NOW_AM, todayKey: TODAY, fees: {} }, at: NOW_AM });
  assert.equal(r.trades.length, 1, '建底仓应成交');
  assert.equal(r.account.positions['1.600519'].shares, 200, '2 份 × 100 股');
  assert.equal(r.plan.gridIndex, 2, '位置记为当前格');
  assert.equal(r.plan.lastAction, '建底仓买入 200 股');
  assert.equal(r.trades[0].planId, 'p1', '成交要带计划 id（网格统计用）');
  // 资金不足：只买得起的部分
  const poor = emptyAcc(1600);
  const r2 = A.gridTick({ plan, account: poor, quote: quote('1.600519', 15), ctx: { now: NOW_AM, todayKey: TODAY, fees: {} }, at: NOW_AM });
  assert.equal(r2.account.positions['1.600519'].shares, 100, '1600 元只够一手');
});

test('网格：没有底仓时初始化只记位置，不成交', () => {
  const plan = { secid: '1.600519', kind: 'grid', lower: 10, upper: 20, grids: 5, sharesPerGrid: 100, gridIndex: null };
  const acc = emptyAcc(100000);
  const r = A.gridTick({ plan, account: acc, quote: quote('1.600519', 15), ctx: { todayKey: TODAY, fees: {} }, at: NOW_AM });
  assert.equal(r.trades.length, 0);
  assert.equal(r.plan.gridIndex, 2);
  assert.equal(r.account.cash, 100000, '不动资金');
});

/* ---------------- v2.24.0：定投每日限一期 ---------------- */

test('定投：同一交易日只买一期，第二次调用不再成交', () => {
  const plan = {
    id: 'd1', secid: '1.600519', kind: 'dca', status: 'active', amount: 5000,
    freq: 'daily', weekday: 1, dayOfMonth: 1, nextDateKey: TODAY,
  };
  const acc = emptyAcc(100000);
  const q = quote('1.600519', 10);
  const first = A.dcaTick({ plan, account: acc, quote: q, ctx: { todayKey: TODAY, fees: {} }, at: NOW_AM });
  assert.equal(first.trades.length, 1, '第一期应成交');
  assert.equal(first.plan.todayRuns, 1);
  assert.equal(first.plan.todayKey, TODAY);
  const second = A.dcaTick({ plan: first.plan, account: first.account, quote: q, ctx: { todayKey: TODAY, fees: {} }, at: NOW_AM + 60000 });
  assert.equal(second.trades.length, 0, '同一天不再买第二期');
});

test('定投：买不到一手时跳到下一期并把错误记在计划上', () => {
  const plan = {
    id: 'd1', secid: '1.600519', kind: 'dca', status: 'active', amount: 1000,
    freq: 'weekly', weekday: 1, dayOfMonth: 1, nextDateKey: TODAY,
  };
  const acc = emptyAcc(1000000);
  // 现价 15 元，每手 1500 元 > 1000 元预算
  const r = A.dcaTick({ plan, account: acc, quote: quote('1.600519', 15), ctx: { todayKey: TODAY, fees: {} }, at: NOW_AM });
  assert.equal(r.trades.length, 0);
  assert.match(r.plan.lastError, /买不到一手/);
  assert.ok(r.plan.nextDateKey > TODAY, '顺延到下一期');
});

/* ---------------- v2.24.0：移动止损 ---------------- */

test('移动止损：按峰值回撤判定，峰值取持仓 peakPrice', () => {
  const cond = { kind: 'trailingStop', value: 8, status: 'active', secid: '1.600519' };
  // 峰值 20，现价 18.5 → 回撤 -7.5%，未触发
  assert.equal(A.evalCondition({ cond, quote: { price: 18.5 }, pos: { shares: 100, cost: 15, peakPrice: 20 } }).hit, false);
  // 现价 18.4 → -8% 触发
  assert.equal(A.evalCondition({ cond, quote: { price: 18.4 }, pos: { shares: 100, cost: 15, peakPrice: 20 } }).hit, true);
  // 没有 peakPrice 时回退成本价
  assert.equal(A.evalCondition({ cond, quote: { price: 13.8 }, pos: { shares: 100, cost: 15 } }).hit, true);
  // 没有持仓永不触发
  assert.equal(A.evalCondition({ cond, quote: { price: 1 }, pos: null }).hit, false);
  assert.match(A.conditionLabel(cond), /移动止损/);
});

test('移动止损：加仓只抬峰值不降，清仓后重新建仓重新计峰', () => {
  const acc = emptyAcc(100000);
  let a = L.applyBuy(acc, { quote: quote('1.600519', 10), shares: 100, today: TODAY }).account;
  assert.equal(a.positions['1.600519'].peakPrice, 10);
  a = L.applyBuy(a, { quote: quote('1.600519', 20), shares: 100, today: TODAY }).account;
  assert.equal(a.positions['1.600519'].peakPrice, 20, '加仓价高于峰值 → 抬到 20');
  a = L.applyBuy(a, { quote: quote('1.600519', 15), shares: 100, today: TODAY }).account;
  assert.equal(a.positions['1.600519'].peakPrice, 20, '加仓价低于峰值 → 峰值不动');
});

/* ---------------- v2.24.0：节假日（休市日清单） ---------------- */

test('节假日：清单里的工作日算休市，下次开盘顺延到下一个交易日', () => {
  const at = (s) => Date.parse(s);
  // 2026-11-24 周二 10:00 本来在交易时段
  assert.equal(A.tradingSessionInfo(at('2026-11-24T10:00:00+08:00')).open, true);
  // 把这一天标成休市 → 不再算交易中，并给出「休市（节假日）」
  const info = A.tradingSessionInfo(at('2026-11-24T10:00:00+08:00'), ['2026-11-24']);
  assert.equal(info.open, false);
  assert.equal(info.holiday, true);
  assert.match(info.label, /节假日/);
  assert.match(info.note, /休市日/);
  // 下次开盘越过节假日
  assert.equal(info.nextOpenAt, at('2026-11-25T09:30:00+08:00'));
  // 只跳过清单里的那天：第二天照常
  assert.equal(A.tradingSessionInfo(at('2026-11-25T10:00:00+08:00'), ['2026-11-24']).open, true);
});

test('节假日：定投排期跳过休市日', () => {
  // 2026-11-24 周二标记休市 → 下一个「每日」执行日是 25 号
  assert.equal(A.dcaNextDate({ freq: 'daily', fromKey: '2026-11-23', holidays: ['2026-11-24'] }), '2026-11-25');
  // 每周一：2026-11-27 周五之后，下周一 11-30 若休市则顺延到 12-01
  assert.equal(A.dcaNextDate({ freq: 'weekly', weekday: 1, fromKey: '2026-11-27', holidays: ['2026-11-30'] }), '2026-12-01');
  // 休市日当天不执行
  assert.equal(A.dcaDue({ plan: { kind: 'dca', status: 'active', nextDateKey: '2026-11-24' }, todayKey: '2026-11-24', holidays: ['2026-11-24'] }), false);
  // 清单为空时行为与旧版一致
  assert.equal(A.dcaNextDate({ freq: 'daily', fromKey: '2026-11-27' }), '2026-11-30');
});

/* ---------------- v2.24.0：按大盘评级复盘 ---------------- */

test('复盘：按成交时的大盘评级分组统计笔数 / 已实现 / 胜率', () => {
  const acc = {
    initial: 100000, cash: 100000, positions: {}, realized: {}, capital: { injected: 0, events: [] },
    equity: {},
    trades: [
      { ts: 1, secid: '1.600519', side: 'buy', shares: 100, price: 10, realized: null, signal: { score: 80, rating: '偏多' } },
      { ts: 2, secid: '1.600519', side: 'sell', shares: 100, price: 11, realized: 100, signal: { score: 60, rating: '中性' } },
      { ts: 3, secid: '0.000001', side: 'sell', shares: 100, price: 9, realized: -50, signal: { score: 55, rating: '中性' } },
      { ts: 4, secid: '0.000001', side: 'buy', shares: 100, price: 9, realized: null },
    ],
  };
  const r = A.reviewMetrics({ account: acc, totalNow: 100000, positions: [], todayKey: TODAY });
  assert.ok(Array.isArray(r.signalStats));
  const neutral = r.signalStats.find((s) => s.rating === '中性');
  assert.equal(neutral.trades, 2);
  assert.equal(neutral.sells, 2);
  assert.equal(neutral.realized, 50, '100 + (-50)');
  assert.equal(neutral.winRate, 50, '1 胜 1 负');
  const bull = r.signalStats.find((s) => s.rating === '偏多');
  assert.equal(bull.trades, 1);
  assert.equal(bull.avgScore, 80);
  // 没有 signal 的老成交归到「未记录」
  assert.equal(r.signalStats.find((s) => s.rating === '未记录').trades, 1);
  // 按已实现从高到低排
  assert.equal(r.signalStats[0].realized >= r.signalStats[r.signalStats.length - 1].realized, true);
});

/* ---------------- v2.26.0：到期日按交易日 / 分红按登记日 / 申报数量 ---------------- */

test('v2.26.0 委托到期：周末挂的「当日有效」单落到下一个交易日 15:00（不再开盘前就失效）', () => {
  // 2026-11-28 是周六，2026-11-30 是周一
  const sat = Date.parse('2026-11-28T10:00:00+08:00');
  const o1 = A.newOrder({
    secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100,
    todayKey: '2026-11-28', at: sat, validDays: 1,
  });
  assert.equal(L.shanghaiDateKey(o1.expiresAt), '2026-11-30', '周六挂的当日单有效期到周一 15:00');
  assert.ok(o1.expiresAt > sat, '到期时间必须在挂单之后');
  // 周五挂「2 个交易日」：以前会算成周六 15:00（开盘前失效），现在应落到下周一
  const fri = Date.parse('2026-11-27T10:00:00+08:00');
  const o2 = A.newOrder({
    secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100,
    todayKey: '2026-11-27', at: fri, validDays: 2,
  });
  assert.equal(L.shanghaiDateKey(o2.expiresAt), '2026-11-30');
  // 休市清单里的工作日也要跳过
  const wed = Date.parse('2026-11-25T10:00:00+08:00');
  const o3 = A.newOrder({
    secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100,
    todayKey: '2026-11-25', at: wed, validDays: 1, holidays: ['2026-11-25'],
  });
  assert.equal(L.shanghaiDateKey(o3.expiresAt), '2026-11-26');
  // 原有口径不变：周二晚上挂的当日单顺延到周三
  const tueNight = Date.parse('2026-11-24T22:00:00+08:00');
  const o4 = A.newOrder({
    secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 10, shares: 100,
    todayKey: '2026-11-24', at: tueNight, validDays: 1,
  });
  assert.equal(L.shanghaiDateKey(o4.expiresAt), '2026-11-25');
});

test('v2.26.0 分红：按股权登记日持股算，除权日之后才买入的不再白拿分红', () => {
  const acc = emptyAcc(10000);
  // 除权日 11-20 当天才买入 100 股（登记日 11-19 是空仓）
  acc.trades = [{
    id: 't1', ts: Date.parse('2026-11-20T10:00:00+08:00'), secid: '1.600519',
    side: 'buy', price: 20, shares: 100, amount: 2000, fee: 5,
  }];
  acc.positions['1.600519'] = { shares: 100, cost: 20.05, code: '600519', name: '茅台' };
  const events = [{ id: 'div-a', secid: '1.600519', exDate: '2026-11-20', cashPerShare: 2, shareRatio: 0 }];
  const r = A.applyCorporateActions({ account: acc, events, todayKey: TODAY, at: NOW_AM });
  assert.equal(r.applied.length, 0, '除权日当天买入不该领分红');
  assert.equal(acc.cash, 10000);

  // 登记日持有、除权日卖出：只补现金分红，不补送转股
  const acc2 = emptyAcc(10000);
  acc2.trades = [
    { id: 't1', ts: Date.parse('2026-11-17T10:00:00+08:00'), secid: '1.600519', side: 'buy', price: 20, shares: 100, amount: 2000, fee: 5 },
    { id: 't2', ts: Date.parse('2026-11-20T10:00:00+08:00'), secid: '1.600519', side: 'sell', price: 18, shares: 100, amount: 1800, fee: 5 },
  ];
  acc2.positions['1.600519'] = { shares: 0, cost: 20.05, clearedDate: TODAY };
  const events2 = [{ id: 'div-b', secid: '1.600519', exDate: '2026-11-20', recordDate: '2026-11-19', cashPerShare: 2, shareRatio: 1 }];
  const r2 = A.applyCorporateActions({ account: acc2, events: events2, todayKey: TODAY, at: NOW_AM });
  assert.equal(r2.applied.length, 1);
  assert.equal(acc2.cash, 10200, '登记日 100 股 × 2 元');
  assert.equal(acc2.positions['1.600519'].shares, 0, '已清仓不再补送转股');

  // 登记日持股、除权日后仍持有：现金 + 送转股都入账
  const acc3 = emptyAcc(10000);
  acc3.trades = [{ id: 't1', ts: Date.parse('2026-11-17T10:00:00+08:00'), secid: '1.600519', side: 'buy', price: 20, shares: 100, amount: 2000, fee: 5 }];
  acc3.positions['1.600519'] = { shares: 100, cost: 20.05 };
  const r3 = A.applyCorporateActions({ account: acc3, events: events2, todayKey: TODAY, at: NOW_AM });
  assert.equal(r3.applied.length, 1);
  assert.equal(acc3.cash, 10200);
  assert.equal(acc3.positions['1.600519'].shares, 110, '10 送 1');
});

test('v2.26.0 申报数量：科创板 200 股起可按 1 股递增，主板仍 100 股整数倍', () => {
  const acc = emptyAcc(1000000);
  assert.match(L.applyBuy(acc, { quote: quote('1.688981', 10), shares: 100 }).error.message, /200/);
  const ok = L.applyBuy(acc, { quote: quote('1.688981', 10), shares: 250 });
  assert.ok(!ok.error, `科创板 250 股应合法：${ok.error && ok.error.message}`);
  assert.match(L.applyBuy(acc, { quote: quote('1.600519', 10), shares: 250 }).error.message, /100 股整数倍/);
});

test('v2.26.0 涨跌停：场内 ETF 涨跌停价按 0.001 取整（159/588 按 20%）', () => {
  const q = { price: 1.2, prevClose: 1, code: '159915', name: '创业板ETF', priceMode: 'live' };
  const r = A.tradeGuard({ quote: q, side: 'buy', ctx: { limitCheck: true, limitRatio: 0.2, tick: 0.001 } });
  assert.equal(r.limitUp, 1.2);
  assert.equal(r.code, 'limitUp');
  const q2 = { price: 0.8, prevClose: 1, code: '588000', name: '科创50ETF', priceMode: 'live' };
  assert.equal(A.tradeGuard({ quote: q2, side: 'sell', ctx: { limitCheck: true, limitRatio: 0.2, tick: 0.001 } }).code, 'limitDown');
});


/* =========================================================
   v2.27.0（P2-2 / P2-5）：改单、价格笼子、集合竞价、涨停排队、成交量上限、单笔上限
   ========================================================= */

test('v2.27.0 改单：限价单改价改量，沿用 id 与创建时间；市价单与已结束委托拒绝', () => {
  const orders = [
    A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 15, shares: 100, todayKey: TODAY, at: NOW_AM }),
  ];
  const id = orders[0].id;
  const createdAt = orders[0].createdAt;
  const res = A.replaceOrder(orders, id, { limitPrice: 14.2, shares: 300, at: NOW_AM + 60000, todayKey: TODAY });
  assert.ok(res.order, '改单成功');
  assert.equal(res.order.id, id, '委托 id 不变');
  assert.equal(res.order.createdAt, createdAt, '创建时间不变（不重新计时）');
  assert.equal(res.order.limitPrice, 14.2);
  assert.equal(res.order.shares, 300);
  assert.equal(res.order.status, 'pending');

  // 已成交 200 股后不能把股数改到 200 以下
  const partial = { ...res.order, filledShares: 200, status: 'partial' };
  assert.match(A.replaceOrder([partial], id, { shares: 150 }).error.message, /不能小于已成交/);
  // 市价单不能改
  const mkt = A.newOrder({ secid: '1.600519', side: 'buy', type: 'market', shares: 100, todayKey: TODAY, at: NOW_AM });
  assert.match(A.replaceOrder([mkt], mkt.id, { limitPrice: 10 }).error.message, /只有限价委托/);
  // 已撤单不能改
  const cancelled = { ...res.order, status: 'cancelled' };
  assert.match(A.replaceOrder([cancelled], id, { limitPrice: 10 }).error.message, /已结束/);
});

test('v2.27.0 价格笼子：创业板 / 科创 ±2%，北交所 ±5%，主板不设', () => {
  assert.equal(A.priceCageRatioOf('0.300750'), 0.02);
  assert.equal(A.priceCageRatioOf('1.688111'), 0.02);
  assert.equal(A.priceCageRatioOf('0.830799'), 0.05);
  assert.equal(A.priceCageRatioOf('1.600519'), 0, '主板不设价格笼子');

  const base = 10;
  const hi = A.priceCageCheck({ secid: '0.300750', side: 'buy', price: 10.3, base });
  assert.equal(hi.blocked, true, '高于基准 2% 的买单被拦');
  assert.equal(hi.upper, 10.2);
  const ok = A.priceCageCheck({ secid: '0.300750', side: 'buy', price: 10.2, base });
  assert.equal(ok.blocked, false, '刚好在上限内可以挂');
  const lo = A.priceCageCheck({ secid: '0.300750', side: 'sell', price: 9.7, base });
  assert.equal(lo.blocked, true, '低于基准 2% 的卖单被拦');
  assert.equal(lo.lower, 9.8);
  // 主板不拦
  assert.equal(A.priceCageCheck({ secid: '1.600519', side: 'buy', price: 12, base }).blocked, false);
});

test('v2.27.0 集合竞价：阶段与可撤单时间点', () => {
  const at = (hms) => Date.parse(`2026-11-24T${hms}+08:00`);
  const p1 = A.auctionInfo(at('09:16:00'));
  assert.equal(p1.phase, 'auctionOpen');
  assert.equal(p1.canCancel, true, '09:15–09:20 可以撤单');
  const p2 = A.auctionInfo(at('09:22:00'));
  assert.equal(p2.phase, 'auctionOpen');
  assert.equal(p2.canCancel, false, '09:20–09:25 不能撤单');
  assert.equal(A.auctionInfo(at('09:27:00')).phase, 'halt', '09:25–09:30 等待连续竞价');
  assert.equal(A.auctionInfo(at('10:00:00')).phase, 'none', '连续竞价不是竞价阶段');
  assert.equal(A.auctionInfo(at('14:58:00')).phase, 'auctionClose');
  assert.equal(A.auctionInfo(at('14:58:00')).canCancel, false);
  // 周末不认竞价阶段
  assert.equal(A.auctionInfo(Date.parse('2026-11-28T09:20:00+08:00')).phase, 'none');

  // 竞价阶段 tradeGuard 直接拦成交（打开 auction 才生效）
  const q = quote('1.600519', 10);
  const ctx = { auctionOn: true, auction: p2, sessionOpen: true, limitCheck: false };
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx }).code, 'auction');
  assert.equal(A.tradeGuard({ quote: q, side: 'buy', ctx: { ...ctx, auctionOn: false } }).blocked, false);
});

test('v2.27.0 涨停排队：打开后买单挂成排队（不成交），关掉仍然直接拒绝', () => {
  const up = { price: 11, prevClose: 10, code: '600519', name: '贵州茅台', priceMode: 'live' };
  const ctx = { limitCheck: true, limitRatio: 0.1, limitQueue: true };
  const queued = A.tradeGuard({ quote: up, side: 'buy', ctx });
  assert.equal(queued.blocked, false);
  assert.equal(queued.queued, true);
  assert.match(queued.message, /排队/);
  assert.equal(A.tradeGuard({ quote: up, side: 'buy', ctx: { ...ctx, limitQueue: false } }).code, 'limitUp');

  // 撮合时排队单保持 pending
  const acc = emptyAcc();
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 11, shares: 100, todayKey: TODAY, at: NOW_AM });
  const r = A.matchOrder({
    account: acc,
    order,
    quote: up,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, limitCheck: true, limitRatio: 0.1, limitQueue: true },
  });
  assert.equal(r.blocked, 'limitQueue');
  assert.equal(r.order.status, 'pending', '排队期间委托还在挂单中');
  assert.match(r.order.lastCheck.reason, /排队/);
});

test('v2.27.0 成交量上限：按成交额折算可成交股数，超出部分留到下一 tick', () => {
  const acc = emptyAcc();
  const order = A.newOrder({ secid: '1.600519', side: 'buy', type: 'limit', limitPrice: 12, shares: 20000, todayKey: TODAY, at: NOW_AM });
  const q = quote('1.600519', 10, { dollarVolume: 1000000 }); // 当日成交额 100 万元
  const r = A.matchOrder({
    account: acc,
    order,
    quote: q,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, volumeCap: true, volumeCapPct: 10 },
  });
  assert.ok(r.trade, '应该成交一部分');
  assert.equal(r.trade.shares, 10000, '10% × 100 万元 ÷ 10 元 = 10000 股');
  assert.equal(r.order.status, 'partial');
  assert.equal(r.order.filledShares, 10000);

  // 成交额太小、折算不足一手 → 本 tick 不成交
  const tiny = quote('1.600519', 10, { dollarVolume: 1000 });
  const r2 = A.matchOrder({
    account: emptyAcc(),
    order,
    quote: tiny,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {}, volumeCap: true, volumeCapPct: 10 },
  });
  assert.equal(r2.blocked, 'volumeCap');
  assert.equal(r2.order.status, 'pending');
  // 关掉开关就按全额成交
  const r3 = A.matchOrder({
    account: emptyAcc(),
    order,
    quote: tiny,
    ctx: { now: NOW_AM, todayKey: TODAY, fees: {} },
  });
  assert.equal(r3.trade.shares, 20000);
});

test('v2.27.0 单笔申报上限：科创板 10 万 / 市价 5 万，创业板 30 万 / 15 万，其余 100 万', () => {
  assert.deepEqual(A.orderShareCapOf('1.688111', 'limit'), { max: 100000, board: '科创板' });
  assert.deepEqual(A.orderShareCapOf('1.688111', 'market'), { max: 50000, board: '科创板' });
  assert.deepEqual(A.orderShareCapOf('0.300750', 'limit'), { max: 300000, board: '创业板' });
  assert.deepEqual(A.orderShareCapOf('0.300750', 'market'), { max: 150000, board: '创业板' });
  assert.deepEqual(A.orderShareCapOf('1.600519', 'limit'), { max: 1000000, board: '主板 / 场内基金' });
  assert.deepEqual(A.orderShareCapOf('0.830799', 'limit'), { max: 1000000, board: '北交所' });
});

test('v2.27.0 成交量上限的折算函数：按成交额 × 比例 ÷ 现价，再按整手取整', () => {
  // 成交额 100 万元、比例 10%、现价 10 元 → 10 万元 ÷ 10 元 = 10000 股（整手）
  const r = A.volumeCapShares({ quote: { price: 10, dollarVolume: 1000000 }, pct: 10, lot: 100 });
  assert.equal(r.capped, true);
  assert.equal(r.shares, 10000);
  assert.equal(r.turnover, 1000000);
  // 取不到成交额就不限制（宁可少拦，也不要因为字段缺失把所有单子卡死）
  assert.equal(A.volumeCapShares({ quote: { price: 10 }, pct: 10 }).capped, false);
  // 比例夹到 1~100（0 / 空值按默认 10 处理）
  assert.equal(A.volumeCapShares({ quote: { price: 10, dollarVolume: 1000000 }, pct: 0 }).pct, 10);
  assert.equal(A.volumeCapShares({ quote: { price: 10, dollarVolume: 1000000 }, pct: -5 }).pct, 1);
  assert.equal(A.volumeCapShares({ quote: { price: 10, dollarVolume: 1000000 }, pct: 999 }).pct, 100);
});
