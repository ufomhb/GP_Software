import test from 'node:test';
import assert from 'node:assert/strict';
import M from '../lib/quant/stock-model.js';
import Training from '../src/services/stock-training.js';
import { stockAdvice } from '../lib/engine.js';
import Strategy from '../src/services/stock-strategy.js';
import Execution from '../src/services/paper-quant-execution.js';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import { sample, security, quote, market, at, id, rules, cfg } from './helpers/adaptive-stock.mjs';

const data = sample();
const day = '2026-12-01';
const series = data.stocks[0].bars;
const prior = series.findLast(b => b.d < day).d;
const point = series.findIndex(b => b.d === day);
function input(day) {
  const { histories } = market(data, day);
  return { market: histories.get(M.INDEX), stocks: [{ secid: id, history: histories.get(id), limit: .1 }],
    day, holidays: [], corporate: [] };
}

test('逐日训练和验证只读取当时已经完成的标签，实时预热与日线截面一致', async () => {
  const historical = M.walk({ bars: series, index: data.index, from: day }).signals.get(day);
  assert.ok(historical.ready && historical.quality.passed);
  assert.equal(historical.samples, M.TRAIN);
  assert.equal(historical.quality.n, M.TEST);
  assert.equal(historical.calibration.n, M.CALIBRATE);
  assert.equal(historical.calibration.through, prior);
  for (const key of ['direction', 'returns']) assert.ok(historical.calibration[key] >= 0 && historical.calibration[key] <= 1);
  assert.equal(historical.through, prior);
  assert.equal(historical.quality.through, prior);
  const stream = (await Training.compute(input(day))).get(id);
  const live = M.update(stream, series[point], data.index[point]);
  assert.deepEqual(live, historical);
  const truncated = M.walk({ bars: series.slice(0, point + 1), index: data.index.slice(0, point + 1), from: day });
  assert.deepEqual(truncated.signals.get(day), historical);
  const newer = structuredClone(series);
  for (const b of newer.slice(point + 1)) Object.assign(b, { o: 23, h: 23, c: 23, l: 23, v: 1 });
  assert.deepEqual(M.walk({ bars: newer, index: data.index, from: day }).signals.get(day), live);
  assert.deepEqual(Training.train(input(day)).get(id), stream);
  assert.ok(live.drivers.length && live.drivers.every(d => Number.isFinite(d.effect)));
});

test('指数日线漏报不会错配交易日、压缩特征窗口或引入截点之后的个股数据', () => {
  const full = M.walk({ bars: series, index: data.index, from: day });
  const cut = M.walk({ bars: series, index: data.index.slice(0, point + 1), from: day });
  assert.equal(cut.signals.size, 1);
  assert.deepEqual(cut.signals.get(day), full.signals.get(day));
  for (const missing of ['2026-12-02', '2026-12-03']) {
    const incomplete = M.walk({ bars: series, index: data.index.filter(b => b.d !== missing), from: day });
    assert.equal(incomplete.outcomes.has(day), false);
    assert.deepEqual(incomplete.signals.get(day), full.signals.get(day));
    assert.equal(incomplete.signals.get('2026-12-04').ready, false);
    const params = input('2026-12-04');
    params.market.candles = params.market.candles.filter(b => b.d !== missing);
    const context = Training.train(params).get(id);
    const i = series.findIndex(b => b.d === '2026-12-04');
    assert.equal(M.update(context, series[i], data.index[i]).ready, false);
  }
});

test('校准只向历史频率和零收益收缩，校准不足、时间越界或没有正向增益不能下单', () => {
  const context = Training.train(input(day)).get(id);
  const get = calibration => M.update({ ...context, model: { ...context.model, calibration } },
    series[point], data.index[point]);
  const original = { ...context.model.calibration, direction: 1, returns: 1 };
  const p = get(original);
  const half = get({ ...original, direction: .5, returns: .5 });
  assert.ok(Math.abs(half.expected - p.expected / 2) < 1e-6);
  assert.ok(Math.abs(half.up - (p.up + p.base) / 2) < 1e-6);
  const none = get({ ...original, direction: 0, returns: 0 });
  assert.equal(none.expected, 0);
  assert.equal(none.up, p.base);
  assert.equal(none.quality.passed, false);
  assert.equal(get({ ...original, through: day }).ready, false);
  assert.equal(get(null).ready, false);
});

test('扫描用的精简评分与完整技术分析在不同价格走势和资金流条件下完全相同', () => {
  for (let i = 120; i < series.length; i += 12) {
    const rows = series.slice(i - 120, i);
    for (const mainPct of [null, 6, -20]) {
      const q = { price: rows.at(-1).c, name: '测试', mainPct, pct: i % 24 ? 9.91 : -3.1 };
      assert.deepEqual(stockAdvice(q, rows, { scoreOnly: true }), { score: stockAdvice(q, rows).score });
    }
  }
});

test('同一组历史权重下，个股实时价量和指数变化各会改变输出，模型未看缓存当天日线', () => {
  const params = structuredClone(input(day));
  const context = Training.train(params).get(id);
  params.stocks[0].history.candles.at(-1).c = 999;
  assert.deepEqual(Training.train(params).get(id), context);
  const q = quote(data, id, day), market = quote(data, M.INDEX, day);
  const live = (stock, index) => Strategy.live({ context, quote: stock, market: index, previous: prior, day });
  const p = live(q, market);
  assert.equal(p.ready, true);
  assert.notEqual(live({ ...q, volume: q.volume * 1.8 }, market).expected, p.expected);
  assert.notEqual(live({ ...q, price: q.low }, market).up, p.up);
  const price = market.prevClose * .955;
  const stress = live(q, { ...market, price, low: price });
  assert.equal(stress.market.stress, true);
  assert.notEqual(stress.expected, p.expected);
  const down = Strategy.decide({ held: false, rules, score: 99, prediction: stress });
  assert.equal(down.side, '');
  assert.match(down.reason, /急跌/);
  assert.equal(live(q, { ...market, prevClose: market.prevClose + 1 }).ready, false);
  assert.equal(live({ ...q, prevClose: q.prevClose + 1 }, market).ready, false);
});

test('盘中量比按实际交易进度折算，午休不增加交易分钟，成交上限使用未放大量', () => {
  const q = quote(data, id, day);
  const volume = time => Strategy.snapshot({ ...q, quoteAt: at(day, time), volume: 500 }, day, 'sohu').v;
  assert.equal(volume('11:30'), 1000);
  assert.equal(volume('13:00'), 1000);
  assert.equal(volume('10:30'), 2000);
  assert.equal(Strategy.snapshot(q, day, 'sina').v, series[point].v * 100);
  assert.equal(q.volume, series[point].v * 11 / 12);
});

test('异常窗口、除权、量价缺失、样本不足或单一方向不得伪造有效预测', () => {
  const context = Training.train(input(day)).get(id);
  for (const change of [{ v: 0 }, { l: 99 }, { d: prior }, { v: NaN }]) {
    assert.equal(M.update(context, { ...series[point], ...change }, data.index[point]).ready, false);
  }
  for (const changed of [{ exDates: [day] }, { model: { ...context.model, through: day } },
    { quality: { ...context.quality, through: day } }]) {
    assert.equal(M.update({ ...context, ...changed }, series[point], data.index[point]).ready, false);
  }
  const missing = structuredClone(context);
  missing.index.splice(1, 1);
  assert.equal(M.update(missing, series[point], data.index[point]).ready, false);
  const constant = series.map(b => ({ ...b, o: 12, h: 14, l: 9 }));
  const noLabels = M.walk({ bars: constant, index: data.index, from: day });
  assert.equal(noLabels.signals.get(day).ready, false);
  const p = input(day);
  p.stocks[0].history.candles = p.stocks[0].history.candles.slice(-70);
  assert.equal(Training.train(p).get(id).model, null);
  p.market.stale = true;
  assert.equal(Training.train(p).size, 0);
  assert.deepEqual(M.metrics([]), { n: 0, accuracy: null, baseline: null, brier: null, baseBrier: null, mae: null });
});

test('方向误差以配对历史频率为基准，零涨幅计作未涨', () => {
  assert.deepEqual(M.metrics([{ up: .8, expected: .5, base: .25, ret: 1 },
    { up: .4, expected: -.2, base: .25, ret: 0 }]),
  { n: 2, accuracy: 1, baseline: .5, brier: .1, baseBrier: .3125, mae: .35 });
});

test('自适应参数白名单和上下限，不接纳注入模型、真实账户或交易指令', () => {
  assert.deepEqual(Q.settings({ ...Q.DEFAULTS, engine: 'adaptive' }), rules);
  assert.deepEqual(Q.settings({ ...Q.DEFAULTS, engine: 'rules' }), Q.DEFAULTS);
  for (const invalid of [{ engine: 'live' }, { riskBps: 0 }, { riskBps: 101 }, { edgeBps: null },
    { edgeBps: 201 }, { edgeBps: .1 }, { riskBps: '1' }, { prediction: {} }, { venue: 'live' }]) {
    assert.throws(() => Q.settings({ ...rules, ...invalid }), e => e.status === 400);
  }
  assert.throws(() => Q.settings({ ...Q.DEFAULTS, edgeBps: 1 }));
  assert.throws(() => Execution.submit({}, { venue: 'live', side: 'buy', secid: id }, { quote: security }), /模拟委托/);
});

test('量化与评分独立，保留保护性退出，波动上升压低预算且不会高于单股上限', () => {
  const base = { ready: true, quality: { passed: true }, up: .65, expected: 1, volPct: 1, market: {} };
  const decide = (p, held = false, change = 0) => Strategy.decide({ rules, held, change, score: held ? 95 : 12, prediction: p });
  assert.equal(decide(base).side, 'buy');
  assert.equal(decide(base).budgetPct, rules.budgetPct);
  assert.equal(decide({ ...base, volPct: 5 }).budgetPct, 2);
  assert.equal(decide({ ...base, up: .3, expected: -1 }, true).side, 'sell');
  for (const p of [null, { ...base, quality: { passed: false } }, { ...base, volPct: NaN }]) {
    assert.equal(decide(p).side, '');
    assert.equal(decide(p, true).side, '');
    assert.equal(decide(p, true, -6).side, 'sell');
    assert.equal(decide(p, true, 13).side, 'sell');
  }
  assert.equal(Strategy.decide({ held: false, score: 99, rules, prediction: null }).side, '');
});

test('按委托整手数量估算佣金下限、卖出税与双边滑点，扣费后没有净优势就拒绝', () => {
  const q = { ...security, priceMode: 'live', code: '600001', price: 10, prevClose: 10, amount: 10000000 };
  const account = L.normalizeAccount(null);
  const args = { account, q, quotes: new Map([[id, q]]), side: 'buy', budget: 1100, day,
    ratio: .1, rules, cfg: { ...cfg, fees: L.normalizeFees({ slippageBps: 10 }) } };
  const prediction = { quality: { passed: true }, expected: .7 };
  const small = Execution.plan({ ...args, prediction });
  assert.ok(!small.order && small.costPct > 1.2);
  assert.match(small.reason, /往返成本/);
  const big = Execution.plan({ ...args, prediction, budget: 50000 });
  assert.ok(big.order.shares % 100 === 0 && big.costPct < .4);
  assert.equal(big.order.price, 10.01);
  const fill = Execution.submit(account, big.order, { quote: q, at: at(day), fees: cfg.fees, clientOrderId: 'same' });
  assert.equal(fill.trade.source, 'quant');
  assert.match(Execution.submit(fill.account, big.order, { quote: q, clientOrderId: 'same' }).error.message, /重复/);
});
