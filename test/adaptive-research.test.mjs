import test from 'node:test';
import assert from 'node:assert/strict';
import BT from '../src/services/paper-backtest.js';
import Research from '../src/services/paper-research.js';
import Minute from '../src/services/paper-intraday.js';
import Q from '../src/services/paper-quant.js';
import M from '../lib/quant/stock-model.js';
import L from '../src/services/paper-ledger.js';
import { at, security, sample, minuteBars, rules, id, cfg } from './helpers/adaptive-stock.mjs';

function intraday() {
  const data = sample();
  data.days = 10;
  data.interval = '5m';
  data.minutes = minuteBars(data.index);
  data.stocks[0].minutes = minuteBars(data.stocks[0].bars);
  return data;
}

test('逐日回放与原策略同资金、同成本，技术分只影响对照组和对照曲线', () => {
  const input = sample();
  const before = structuredClone(input);
  const report = BT.run(input);
  assert.deepEqual(input, before);
  const control = BT.run({ ...input, rules: Q.DEFAULTS });
  assert.deepEqual(report.control, control.strategy);
  assert.deepEqual(report.curve.map(d => d.control), control.curve.map(d => d.pct));
  assert.deepEqual(report.equal, control.equal);
  assert.equal(report.validation.windows.length, 3);
  assert.equal(report.validation.adaptive, true);
  assert.equal(report.tuning, null);
  assert.equal(report.model.all.n, 119);
  assert.ok(report.model.uncertainty.all.days >= 30);
  const matched = report.model.comparison.all;
  assert.ok(Math.abs(report.model.uncertainty.all.delta - (matched.modelHits - matched.ruleHits) / matched.n) < 1e-6);
  assert.ok(Number.isFinite(report.model.uncertainty.all.low));
  assert.ok(report.strategy.averageExposurePct > 0 && report.strategy.averageExposurePct < 10);
  assert.ok(report.strategy.investedDays > 0 && report.strategy.investedDays < report.days);
  assert.equal(report.equal.investedDays, report.days);
  assert.ok(report.equal.averageExposurePct > 99 && report.equal.averageExposurePct <= 100);
  assert.equal(report.model.pending, 1);
  assert.equal(report.model.preview[0].day, input.end);
  assert.ok(report.model.passed.n && report.strategy.buys && report.strategy.sells);
  for (const f of report.fills) {
    assert.ok(f.signalDay < f.day);
    assert.ok(f.prediction.quality.through < f.signalDay && f.prediction.calibration.through < f.signalDay);
    assert.equal(f.prediction.day, f.signalDay);
    if (f.side === 'buy') {
      assert.ok(f.prediction.expected > f.costPct + rules.edgeBps / 100);
      assert.ok(f.budgetPct <= rules.budgetPct && f.budgetPct > 0);
    }
  }
  const alt = BT.run({ ...input, rules: { ...rules, buyScore: 100, sellScore: 0 } });
  assert.deepEqual(report.fills, alt.fills);
  assert.deepEqual(report.strategy, alt.strategy);
  assert.notDeepEqual(report.control, alt.control);
  assert.throws(() => BT.run({ ...input, optimize: true }), /不参与/);
  assert.throws(() => BT.run({ ...input, index: [] }), /沪深 300/);
});

test('两种滑点压力情景都重新计算意向、整手与账户，阻止成交的原因可核对', () => {
  const input = sample();
  const r = BT.run(input);
  assert.deepEqual(r.stress.map(x => x.extra), [5, 10]);
  assert.ok(r.strategy.blocked > 0);
  assert.equal(r.strategy.blockedBy.reduce((s, b) => s + b.count, 0), r.strategy.blocked);
  assert.ok(r.strategy.blockedBy.some(b => b.reason.includes('往返成本')));
  for (const row of r.stress) {
    const d = BT.prepare({ ...input, cfg: { ...cfg, fees: { ...cfg.fees, slippageBps: cfg.fees.slippageBps + row.extra } } });
    assert.deepEqual(row.strategy, BT.simulate(d, rules, 0, d.dates.length));
    assert.deepEqual(row.control, BT.simulate(d, Q.DEFAULTS, 0, d.dates.length));
  }
  const small = BT.run({ ...input, rules: { ...rules, riskBps: 1 } });
  assert.ok(small.fills[0].shares < r.fills[0].shares);
  const cash = BT.run({ ...input, principal: 10000 });
  assert.equal(cash.strategy.buys, 0);
  assert.equal(cash.strategy.averageExposurePct, 0);
  assert.equal(cash.strategy.investedDays, 0);
  assert.ok(cash.strategy.blockedBy.some(b => b.reason.includes('现金不足')));
});

test('日线未来收盘、名单变更及未来除权事件不会重写早期成交或验证窗口', () => {
  const data = sample();
  const first = data.index.at(-121).d;
  const snapshots = [{ date: first, at: at(first), items: [security] }];
  const r = BT.run({ ...data, snapshots });
  const early = r.validation.windows[0];
  const future = data.index.at(-20).d;
  const bars = data.stocks[0].bars;
  for (const b of bars.filter(b => b.d >= future)) Object.assign(b, { c: 32, o: 32, h: 33, l: 31, v: 100 });
  snapshots.push({ date: future, at: at(future), items: [] });
  const alt = BT.run({ ...data, snapshots, events: [{ id: 'late', secid: id, exDate: future, cashPer10: 1 }] });
  assert.deepEqual(alt.validation.windows[0], early);
  assert.deepEqual(alt.fills.filter(f => f.day < future), r.fills.filter(f => f.day < future));
  assert.ok(alt.fills.every(f => f.signalDay < future));
  assert.equal(alt.model.preview.length, 0);
});

test('停牌前已知的判断仍可审计，重复日线不能伪造成交或指数交易日', () => {
  const data = sample();
  const original = BT.prepare(data);
  const at = 42, day = original.dates[at];
  const stock = data.stocks[0];
  const bar = stock.bars.find(b => b.d === day);
  stock.bars.push({ ...bar, o: bar.c });
  const changed = BT.prepare(data);
  assert.deepEqual(changed.series[0].samples[at].prediction, original.series[0].samples[at].prediction);
  assert.equal(changed.series[0].samples[at].score, null);
  const report = BT.run(data);
  assert.ok(report.model.excluded >= 2);
  assert.equal(report.fills.some(f => f.day === day), false);
  data.index.push(data.index.at(-5));
  assert.throws(() => BT.run(data), /沪深 300/);
});

test('后来发生的股票更名与风险警示不会重定早先样本的涨跌幅范围', () => {
  const data = sample();
  const stock = data.stocks[0];
  const start = data.index.at(-121).d;
  const future = data.index.at(-20).d;
  data.snapshots = [{ date: start, at: at(start), items: [security] }];
  const initial = BT.run(data);
  // 历史快照合并出的股票条目使用末次名称。模型不应把末次限制前移。
  Object.assign(stock, { name: 'ST周期样本', ratio: .01 });
  data.snapshots.push({ date: future, at: at(future), items: [stock] });
  const after = BT.run(data);
  assert.deepEqual(after.fills, initial.fills.filter(f => f.signalDay < future));
  assert.ok(after.fills.length > 0);
});

test('5 分钟回放只在下一根成交，不越午休或尾盘，不用收盘结果决定早盘信号', () => {
  const data = intraday();
  const r = BT.run(data);
  assert.deepEqual(r.interval, { period: '5m', marketGaps: 0, available: 470, expected: 470 });
  assert.equal(r.model.all.n, 8);
  assert.equal(r.model.pending, 2);
  assert.equal(r.validation.windows.length, 0);
  assert.equal(r.model.preview[0].day, data.end + ' 14:55');
  assert.equal(r.fills[0].day, data.index.at(-10).d);
  assert.equal(r.fills[0].signalTime, '09:35');
  assert.equal(r.fills[0].fillTime, '09:40');
  assert.ok(r.strategy.buys && r.strategy.sells);
  assert.equal(new Set(r.fills.map(f => f.day + f.secid)).size, r.fills.length);
  for (const f of r.fills) {
    assert.equal(f.day, f.signalDay);
    assert.equal(at(f.day, f.fillTime) - at(f.day, f.signalTime), 300000);
    assert.ok(!['15:00', '13:05', '09:35'].includes(f.fillTime));
    assert.ok(f.prediction.through < f.day);
  }
  const stock = data.stocks[0];
  const absent = structuredClone(data);
  absent.stocks[0].bars.splice(-10, 1);
  const first = BT.prepare(absent).series[0].samples[0];
  assert.equal(first.prediction.ready, true);
  assert.equal(first.outcome.knownBy, data.index.at(-8).d);
  const daily = stock.bars.at(-10);
  Object.assign(daily, { c: daily.c + 1, h: daily.h + 1, v: daily.v * 5 });
  data.index.at(-10).c -= 5;
  for (const bar of stock.minutes.slice(3)) Object.assign(bar, { c: bar.o, v: 100, a: 1200 });
  assert.deepEqual(BT.run(data).fills[0], r.fills[0]);
});

test('分时缺报、重复时戳和异常成交量不前填，不用日线代替分时数据', () => {
  const data = intraday(), stock = data.stocks[0];
  const firstDay = data.index.at(-10).d;
  assert.throws(() => BT.run({ ...data, minutes: [] }), /沪深 300 分钟线/);
  assert.throws(() => BT.run({ ...data, rules: Q.DEFAULTS }), /自适应量化/);
  assert.throws(() => BT.run({ ...data, days: 120 }), /近 10 日/);
  const quotes = bars => Minute.snapshots({ ...security, day: firstDay, prevClose: 10, grouped: Minute.group(bars) });
  assert.equal(quotes(stock.minutes).length, 47);
  assert.equal(quotes(stock.minutes)[0].volume, stock.minutes[0].v / 100);
  assert.equal(quotes(stock.minutes.filter((_, i) => i !== 7)).length, 7);
  assert.equal(quotes([...stock.minutes, stock.minutes[4]]).length, 4);
  assert.equal(Minute.tradable(24), false);
  data.minutes.splice(20, 1);
  stock.minutes[1].v = -1;
  const r = BT.run(data);
  assert.equal(r.interval.marketGaps, 27);
  assert.equal(r.interval.available, 9 * 47 + 1);
  assert.ok(!r.fills.some(f => f.day === firstDay));
  stock.minutes = [];
  assert.throws(() => BT.run(data), /未取得.*5 分钟线/);
});

test('历史自选按上一交易日收盘留档，盘中加入和移出从下一交易日开始生效', () => {
  const d = intraday();
  const [initial, changed, next] = d.index.slice(-10);
  d.snapshots = [
    { date: initial.d, at: at(initial.d), items: [security] },
    { date: changed.d, at: at(changed.d), items: [] },
    { date: next.d, at: at(next.d), items: [security] },
  ];
  const report = BT.run(d);
  assert.equal(report.days, 9);
  assert.equal(report.coverage.missing, 1);
  assert.equal(report.coverage.emptyDays, 1);
  assert.equal(report.interval.expected, 8 * 47);
  assert.equal(report.curve[0].day, changed.d);
  assert.ok(report.fills.every(f => f.day > initial.d && f.day !== next.d));
});

test('独立工作线程通过接口所用数据源回放、存档、版本检查，日线或分时过期时明确失败', async () => {
  const user = { role: 'admin', id: 'quant' };
  const d = intraday();
  const account = L.normalizeAccount(null);
  const rows = new Map([[M.INDEX, d.index], [id, d.stocks[0].bars]]);
  let saved, stale = false, akshare = false;
  const lengths = [];
  const service = Research.createResearch({
    users: () => [user], isAdmin: u => u.role === 'admin', portfolio: () => ({ watchlist: [security] }),
    accountOf: () => account, save: () => assert.fail('手动回测不能更新账户'), lock: async f => f(),
    config: () => cfg, holidaysOf: () => [], corporateOf: () => [], limitRatio: () => .1, writable: () => true,
    historyFor: async (k, length) => {
      lengths.push(length);
      return { source: akshare ? 'akshare' : 'sohu', stale: stale === 'daily', candles: rows.get(k).slice(-length) };
    },
    intradayFor: async k => ({ source: akshare ? 'akshare' : 'sina',
      akshareInterface: akshare ? 'stock_zh_a_hist_min_sina' : undefined,
      stale: stale === '5m', candles: minuteBars(rows.get(k)) }),
    clock: () => at(d.end, '16:00'), loadReport: () => saved, saveReport: (_id, report) => { saved = report; },
  });
  const cmd = { days: 10, rules, interval: '5m', optimize: false };
  assert.equal(service.start(user, cmd).total, 4);
  await service.idle();
  const result = service.status(user);
  assert.equal(result.phase, 'done', result.error);
  assert.equal(result.changed, false);
  assert.equal(result.history[0].engine, 'adaptive');
  assert.equal(result.history[0].intraday, true);
  assert.equal(result.report.interval.available, 470);
  assert.equal(result.report.model.all.n, 8);
  assert.deepEqual(lengths, [10 + M.HISTORY, 10 + M.HISTORY]);
  saved.report.model.version = 'earlier';
  assert.equal(service.status(user).changed, true);
  akshare = true;
  service.start(user, cmd);
  await service.idle();
  const fallback = service.status(user);
  assert.equal(fallback.phase, 'done', fallback.error);
  assert.equal(fallback.report.sources[0].source, 'akshare');
  assert.deepEqual(fallback.report.interval, result.report.interval);
  assert.deepEqual(fallback.report.fills, result.report.fills);
  for (stale of ['5m', 'daily']) {
    service.start(user, cmd);
    await service.idle();
    assert.equal(service.status(user).phase, 'failed');
    assert.match(service.status(user).error, /沪深 300|历史交易日/);
    assert.equal(service.status(user, result.runId).phase, 'done');
  }
});
