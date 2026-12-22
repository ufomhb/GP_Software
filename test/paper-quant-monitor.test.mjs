import test from 'node:test';
import assert from 'node:assert/strict';
import L from '../src/services/paper-ledger.js';
import Monitor from '../src/services/paper-quant-monitor.js';

const day = '2026-12-22', previous = '2026-12-21';
const at = Date.parse(day + 'T09:31:00+08:00');
const version = 'stock-trend-4', first = '0.002407', second = '1.600664';
const fees = L.normalizeFees({ rate: .00025, min: 5, taxRate: .0005, transferRate: 0 });
function account() {
  const a = L.normalizeAccount(null, { globalInitial: 3000000 });
  a.cash = 2462353.94;
  a.adminAuto = { enabled: true, version };
  return a;
}
function scan(before, after, trades, prices, time = at) {
  const rows = Object.entries(prices).map(([secid, price]) => ({ secid, price }));
  const quotes = new Map(rows.map(q => [q.secid, q]));
  const equity = L.accountTotals(after, quotes).total;
  const track = Monitor.advance(before, after, { at: time, rows, version, equity }, trades, quotes, [], []);
  return { track, point: track.points.at(-1), equity };
}
function order(a, side, secid, price, shares, ts = at) {
  const fill = (side === 'buy' ? L.applyBuy : L.applySell)(a, {
    quote: { secid, price }, shares, fees, at: ts, source: 'quant', t1: true,
  });
  assert.ifError(fill.error);
  return fill;
}

test('盯盘以实际扣款计入半分佣金，逐笔显示费用及历史权益保持原值', () => {
  const a = account();
  a.equity = { [previous]: a.cash };
  const b = order(a, 'buy', first, 20.22, 3000);
  const prices = { [first]: 20.22 };
  const before = structuredClone(a), after = structuredClone(b.account);
  const { point, track, equity } = scan(a, b.account, [b.trade], prices);
  assert.equal(b.trade.amount, 60660);
  assert.equal(b.trade.fee, 15.17);
  assert.equal(L.round2(equity - a.cash), -15.16);
  assert.equal(point.pnl, -15.16);
  assert.deepEqual(a, before);
  assert.deepEqual(b.account, after);
  b.account.adminAuto.monitor = track;
  assert.equal(Monitor.view(b.account, version).equityChange.pnl, point.pnl);
  assert.equal(scan(b.account, b.account, [], { [first]: 20.23 }, at + 60000).point.pnl, 14.84);
});

test('同轮先卖后买按实际收付对账，原持仓只计盯盘期间变动，扫描间入金不计收益', () => {
  const start = order(account(), 'buy', first, 18.54, 3000, at - 86400000).account;
  const opening = scan(start, start, [], { [first]: 20.1 }, at - 60000);
  assert.equal(opening.point.pnl, 0);
  start.adminAuto.monitor = opening.track;
  const funded = L.applyCapitalInjection(start, { amount: 20000, at: at - 30000 }).account;
  const sold = order(funded, 'sell', first, 20.22, 3000);
  const bought = order(sold.account, 'buy', second, 5.05, 12000);
  const { point, equity } = scan(funded, bought.account, [sold.trade, bought.trade],
    { [first]: 20.23, [second]: 5.04 });
  assert.equal(point.buys, 1);
  assert.equal(point.sells, 1);
  assert.equal(point.pnl, L.round2(equity - opening.equity - 20000));
  assert.notEqual(point.pnl, sold.trade.realized);
});

test('跨多笔成交核对账户现金、滑点与曲线，观察模式不写收益', () => {
  const a = account();
  const t = order(a, 'buy', first, 20.22, 3000);
  const u = order(t.account, 'buy', second, 5.05, 12000);
  const prices = { [first]: 20.21, [second]: 5.04 };
  const { point, equity } = scan(a, u.account, [t.trade, u.trade], prices);
  assert.equal(point.pnl, L.round2(equity - a.cash));
  a.adminAuto.observeOnly = true;
  assert.equal(scan(a, a, [t.trade, u.trade], prices).point.pnl, null);
});

test('成交行缺报时保留断点，不将缺报标的的整笔扣款计入其他持仓', () => {
  const a = account();
  const t = order(a, 'buy', first, 20, 3000);
  const u = order(t.account, 'buy', second, 5, 12000);
  const missing = scan(a, u.account, [t.trade, u.trade], { [first]: 20, [second]: null });
  assert.equal(missing.point.pnl, null);
  assert.equal(missing.track.total, -t.trade.fee);
  u.account.adminAuto.monitor = missing.track;
  const resumed = scan(u.account, u.account, [], { [first]: 20.01, [second]: 5.02 }, at + 60000);
  assert.equal(resumed.point.pnl, L.round2(30 - t.trade.fee));
});
