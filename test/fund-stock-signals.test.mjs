import test from 'node:test';
import assert from 'node:assert/strict';
import { stockSignals } from '../src/services/fund-stock-signals.js';
import Q from '../src/services/paper-quant.js';
import Execution from '../src/services/paper-quant-execution.js';
import Training from '../src/services/stock-training.js';
import Model from '../lib/quant/stock-model.js';
import { sample, market, id, at } from './helpers/adaptive-stock.mjs';

// 确定性的周期样本只验证数据流。十只股票使用相同的量价，复用一次真实预热。
function fixture(day) {
  const data = sample(285);
  for (const [i, bar] of data.index.entries()) {
    const low = Math.cos((i + 2) / 4) > 0;
    bar.o = bar.c;
    bar.l = bar.c - (low ? 0 : 15);
    bar.h = bar.c + (low ? 15 : 0);
  }
  const { quotes, histories } = market(data, day);
  const models = Training.train({ day, market: histories.get(Model.INDEX), holidays: [], corporate: [],
    stocks: [{ secid: id, history: histories.get(id), limit: .1, multi: true, enhanced: true }] });
  const ids = Array.from({ length: 10 }, (_, i) => '1.' + (600001 + i));
  for (const secid of ids) {
    quotes.set(secid, { ...quotes.get(id), secid, code: secid.slice(2) });
    histories.set(secid, histories.get(id));
    models.set(secid, models.get(id));
  }
  return { ids, quotes, histories, models, now: at(day), holidays: [], corporate: [] };
}

const day = '2026-12-01';
const base = fixture(day);
const expected = { rules: -1, adaptive: 1, multi: 1, breadth: -1, trend: -1 };
const technical = { rules: -1, adaptive: 0, multi: 0, breadth: 0, trend: 0 };

test('重仓股同批计算五个方向，保留分歧，既不调用交易也不写入行情和模型', t => {
  const guards = [[Q, 'evaluate'], [Execution, 'submit'], [globalThis, 'fetch']].map(([obj, key]) =>
    t.mock.method(obj, key, () => assert.fail('意外调用 ' + key)));
  const before = structuredClone(base);
  const signals = stockSignals(base);
  assert.equal(signals.size, 10);
  for (const row of signals.values()) assert.deepEqual(row, expected);
  assert.deepEqual(base, before);
  assert.deepEqual(stockSignals(fixture('2026-12-15')).get(id),
    { rules: 1, adaptive: -1, multi: -1, breadth: -1, trend: -1 });
  assert.equal(stockSignals(fixture('2026-12-10')).get(id).rules, 0);
  for (const guard of guards) assert.equal(guard.mock.callCount(), 0);
});

test('指数过期和模型缺失保留技术评分，各引擎独立检查样本外验证与时间', () => {
  const x = structuredClone(base);
  x.quotes.get(Model.INDEX).quoteAt -= 90001;
  assert.deepEqual(stockSignals(x).get(id), technical);
  assert.deepEqual(stockSignals({ ...base, models: null }).get(id), technical);
  const bad = structuredClone(base);
  const context = bad.models.get(id);
  context.quality.passed = false;
  context.multi.quality.passed = false;
  context.breadth.trend.inputs.clear();
  assert.deepEqual(stockSignals(bad).get(id), { ...technical, breadth: -1 });
  const future = structuredClone(base);
  future.models.get(id).quality.through = day;
  future.models.get(id).multi.previous = day;
  assert.deepEqual(stockSignals(future).get(id), technical);
});

test('广度分母去重，在场股票不足十只或不足一半时两个广度方向都不参与', () => {
  const noBreadth = { ...expected, breadth: 0, trend: 0 };
  const ids = [...base.ids.slice(0, 9), id];
  const small = stockSignals({ ...base, ids });
  assert.equal(small.size, 9);
  assert.deepEqual(small.get(id), noBreadth);
  const missing = Array.from({ length: 11 }, (_, i) => '1.' + (600021 + i));
  assert.deepEqual(stockSignals({ ...base, ids: base.ids.concat(missing) }).get(id), noBreadth);
  assert.deepEqual(stockSignals({ ...base, ids: base.ids.concat(missing.slice(1)) }).get(id), expected);
  const ex = stockSignals({ ...base, corporate: [{ secid: base.ids[1], exDate: day }] });
  assert.equal(ex.has(base.ids[1]), false);
  assert.deepEqual(ex.get(id), noBreadth);
});

test('跳过非交易时段、异常报价、非普通 A 股和缺损日线，忽略盘中当日 K 线', () => {
  assert.equal(stockSignals({ ...base, holidays: [day] }).size, 0);
  assert.equal(stockSignals({ ...base, now: at(day, '14:58') }).size, 0);
  const x = structuredClone(base);
  for (const [i, patch] of [{ stale: true }, { quoteAt: base.now + 1 }, { volume: 0 },
    { name: '*ST测试' }, { prevClose: 1 }, { quoteAt: base.now - 90001 }].entries()) {
    Object.assign(x.quotes.get(x.ids[i]), patch);
  }
  x.histories.set(x.ids[6], { candles: [null] });
  x.histories.set(x.ids[7], { ...x.histories.get(id), stale: true });
  x.histories.get(id).candles.at(-1).c *= 2;
  const etf = '1.510300';
  x.ids.push(etf);
  x.quotes.set(etf, { ...x.quotes.get(x.ids[8]), secid: etf, code: etf.slice(2) });
  x.histories.set(etf, x.histories.get(id));
  const rows = stockSignals(x);
  assert.deepEqual([...rows.keys()], x.ids.slice(8, 10));
  assert.deepEqual(rows.get(x.ids[8]), { ...expected, breadth: 0, trend: 0 });
});
