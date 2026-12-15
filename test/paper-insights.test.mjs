import test from 'node:test';
import assert from 'node:assert/strict';
import L from '../src/services/paper-ledger.js';
import { auditEquity } from '../src/services/paper-insights.js';
import A from '../src/services/paper-automation.js';

const secid = '0.000001';
const stamp = (d) => Date.parse(d + 'T13:00:00+08:00');

test('核对不改账本，忽略今日，缺价与缺快照单列', () => {
  const account = { equity: { '2026-12-09': 400, '2026-12-10': 400, '2026-12-11': 500, '2026-12-14': 99, '2026-12-15': 100 } };
  const original = structuredClone(account);
  const result = auditEquity(account, { rows: [
    { d: '2026-12-08', mv: 380 }, { d: '2026-12-10', mv: 400 },
    { d: '2026-12-11', mv: 440 }, { d: '2026-12-14', mv: 300, fallback: [secid] },
    { d: '2026-12-15', mv: 98 },
  ] }, '2026-12-15');
  assert.deepEqual(account, original);
  assert.equal(result.compared, 2);
  assert.equal(result.different, 1);
  assert.equal(result.estimated, 1);
  assert.equal(result.missing, 1);
  assert.deepEqual(result.uncovered, ['2026-12-09']);
  assert.deepEqual(result.details.map((d) => d.delta), [201, -60, null]);
});

test('回放优先使用成交费用，零费用有效，卖出税费不重复扣除，缺失才估算', () => {
  const dates = ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
  const account = L.normalizeAccount({ initial: 10000, trades:
    [{ fee: 0 }, { fee: 2 }, { fee: 3, commission: 2, tax: 1 }, {}].map((x, i) =>
      ({ ts: stamp(dates[i]), side: i < 2 ? 'buy' : 'sell', secid, price: 10, shares: 100, ...x })) });
  const out = L.reconstructDailyPnl({ account, barsBySecid: { [secid]: dates.map((d) => ({ d, c: 10 })) },
    fees: { min: 8, rate: 0, taxRate: 0 }, today: '2026-12-12' });
  assert.deepEqual(out.rows.map((r) => r.mv), [10000, 9998, 9995, 9987]);
  assert.equal(out.inferredFees, 1);
});

test('回放范围缩短时，早期入金仍然计入本金', () => {
  const dates = Array.from({ length: 80 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
  const account = L.normalizeAccount({ initial: 10000, capital: { events: [{ at: stamp(dates[3]), amount: 3000 }] },
    trades: [{ ts: stamp(dates[0]), side: 'buy', secid, price: 10, shares: 100, fee: 5 }] });
  const out = L.reconstructDailyPnl({ account, barsBySecid: { [secid]: dates.map((d) => ({ d, c: 10 })) }, days: 60, today: dates.at(-1) });
  assert.equal(out.rows.length, 60);
  assert.equal(out.rows[0].mv, 12995);
  assert.equal(out.rows[0].pnl, 0);
});

test('复盘按股票与来源归因，缺失的结算不当作平手，买入不打断连亏', () => {
  const trades = [-20, 'buy', -10, 60, 0, null].map((v, i) => ({
    secid: i === 3 ? '1.600000' : secid, source: i === 3 ? 'grid' : 'manual', side: v === 'buy' ? 'buy' : 'sell',
    ts: stamp('2026-12-10') + i, realized: v, shares: 100, price: 10, fee: 5,
  }));
  const r = A.reviewMetrics({ account: { initial: 10000, trades }, totalNow: 10030, todayKey: '2026-12-11' });
  assert.equal(r.winRate, 25);
  assert.equal(r.breakdown.unknown, 1);
  assert.equal(r.breakdown.maxLossStreak, 2);
  assert.equal(r.breakdown.meanNet, 7.5);
  assert.equal(r.breakdown.feePer10k, 50);
  for (const rows of [r.breakdown.bySymbol, r.breakdown.bySource]) {
    assert.deepEqual(rows.map((x) => x.net), [60, -30]);
    assert.equal(rows.reduce((s, x) => s + x.net, 0), r.realizedTotal);
  }
});
