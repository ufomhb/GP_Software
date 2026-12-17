import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { buildFactors } = require('../lib/quant/factors.js');
const { meanStd, standardize, walkForward } = require('../lib/quant/model.js');
const quant = require('../src/services/strategy-quant.js');
const date = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

function isolatedModule(t, name) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-integrity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'lib'));
  mkdirSync(join(dir, 'data'));
  const path = join(dir, 'lib', name);
  copyFileSync(new URL('../lib/' + name, import.meta.url), path);
  if (name==='store.js') copyFileSync(new URL('../lib/paper-state.js',import.meta.url),join(dir,'lib','paper-state.js'));
  return require(path);
}

test('JSON 每日记录及次日评价不覆盖模型、调参和回放信息', (t) => {
  const store = isolatedModule(t, 'store.js');
  const meta = { quant: { model: { version: 'q2' } }, autoTune: { enabled: true }, backfill: { days: 100 } };
  store.saveStrategyMeta(meta);
  const before = store.loadStrategyMeta();
  store.saveStrategyRecord({ date: date(0), items: [] });
  store.saveStrategyRecord({ date: date(0), items: [], eval: { items: [] } });
  assert.deepEqual(store.loadStrategyMeta(), before);
  assert.equal(store.loadStrategyRecords().length, 1);
  store.close();
});

test('优先源断连、冷却、备用源空响应与手动选择来源的显示互相独立', async (t) => {
  const src = isolatedModule(t, 'source.js');
  let attempts = 0;
  let empty = false;
  src.register('quotes', {
    eastmoney: async () => {
      attempts++;
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
    },
    tencent: async () => {
      if (empty === 'error') throw new Error('连接超时');
      return empty ? [] : [{ price: 1 }];
    },
  });
  const status = () => src.status().capabilities.find((c) => c.key === 'quotes');
  await src.run('quotes', []);
  assert.equal(status().fallback, true);
  assert.equal(status().active, 'tencent');
  await src.run('quotes', []);
  assert.equal(attempts, 1);
  src.saveConfig({ mode: 'tencent', strict: true });
  await src.run('quotes', []);
  assert.equal(status().fallback, false);
  empty = true;
  await assert.rejects(src.run('quotes', []));
  // 单只无覆盖不能把全市场标记为不可用，连接故障才进入冷却。
  assert.equal(status().unavailable, false);
  empty = 'error';
  await assert.rejects(src.run('quotes', []));
  assert.equal(status().unavailable, true);
  assert.equal(attempts, 1);
});

test('缺失因子不计入列均值，市场因子不能看到决策日之后的指数', () => {
  const stats = meanStd([[2], [null], [''], [4]]);
  assert.deepEqual(stats.mean, [3]);
  assert.deepEqual(standardize([null], stats), [0]);
  const bars = Array.from({ length: 40 }, (_, i) => ({ d: date(i), c: 100 + i }));
  const past = buildFactors({ bars, marketBars: bars });
  assert.ok(past);
  assert.deepEqual(buildFactors({ bars, marketBars: [...bars, { d: date(40), c: 99999 }] }), past);
});

test('滚动验证剔除直到验证日才揭晓的标签，标签变化不能影响预测', () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({
    code: 'test', date: date(i), nextDate: date(i + 1), x: [i, i % 3], y: i % 3,
  }));
  const opts = { folds: 2, iterations: 40, foldContext: (train) => train.length };
  const res = walkForward(rows, opts);
  assert.equal(res.purged, 1);
  assert.equal(res.predictions.length, 30);
  assert.equal(res.predictions[0].context, 29);
  rows[29].y = 0;
  rows[29].x[0] = -10000;
  assert.deepEqual(walkForward(rows, opts).predictions[0].p, res.predictions[0].p);
});

test('长假后只认 15 日窗口内有效涨跌，实盘校准剔除回填与缺报', () => {
  const series = new Map([[date(1), { pct: null }], [date(15), { pct: 0 }], [date(16), { pct: 2 }]]);
  assert.deepEqual(quant.firstReturn(series, date(0)), { date: date(15), pct: 0 });
  series.delete(date(15));
  assert.equal(quant.firstReturn(series, date(0)), null);
  const rec = { bands: { addBand: 0.3 }, eval: { items: [
    { quant: { pUp: 1 }, evalPct: 0.7 }, { quant: { pUp: null }, evalPct: 0.1 },
  ] } };
  const cal = quant.liveCalibration([rec, { ...rec, source: 'backfill' }], { bands: { addBand: 1 } });
  assert.equal(cal.n, 1);
  assert.equal(cal.brier, 0);
  const legacy = quant.clampQuantConfig({ usable: true, model: { version: 'q1' } });
  assert.equal(legacy.usable, false);
  assert.equal(legacy.model, null);
});

test('报价交易日按数据源解析，缺日期不能拿系统当天替代', () => {
  const { quoteDay } = require('../lib/marketdata.js');
  assert.equal(quoteDay('20261216153000'), '2026-12-16');
  assert.equal(quoteDay('2026-12-16'), '2026-12-16');
  assert.equal(quoteDay(Date.parse('2026-12-15T16:01:00Z') / 1000), '2026-12-16');
  assert.equal(quoteDay(null), '');
});

test('ETF 次日评价只允许收盘后采集的日线，盘中快照跨过收盘时间仍不可用', () => {
  const day = '2026-12-16';
  assert.equal(quant.isFinalEtfBar(day, Date.parse(day + 'T14:59:59+08:00')), false);
  assert.equal(quant.isFinalEtfBar(day, Date.parse(day + 'T15:00:00+08:00')), true);
  assert.equal(quant.isFinalEtfBar(day, null), false);
  assert.equal(quant.isFinalEtfBar(day, Date.parse('2026-12-17T11:30:00+08:00')), true);
});
