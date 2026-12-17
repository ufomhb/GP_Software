/**
 * 量化因子库单测（v2.23.0）
 * 只测纯函数：构造已知 bar 序列断言因子方向与缺失语义，不打行情。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { buildFactors, FACTOR_KEYS, FACTOR_DEFS } = require(join(ROOT, 'lib/quant/factors.js'));

function dateOf(i, start = '2026-01-01') {
  const d = new Date(`${start}T12:00:00+08:00`);
  d.setUTCDate(d.getUTCDate() + i);
  return d.toISOString().slice(0, 10);
}

/** 生成 n 根日线：start 起每天按 stepPct 变化，v=量 */
function makeBars(n, { start = 2, stepPct = 0.6, v = 1000, amplitude = 0.004 } = {}) {
  const bars = [];
  let c = start;
  for (let i = 0; i < n; i += 1) {
    const prev = c;
    if (i > 0) c = prev * (1 + stepPct / 100);
    bars.push({
      d: dateOf(i),
      o: prev,
      h: Math.max(prev, c) * (1 + amplitude),
      l: Math.min(prev, c) * (1 - amplitude),
      c,
      v,
      pct: i === 0 ? null : ((c - prev) / prev) * 100,
    });
  }
  return bars;
}

test('因子：上升趋势的因子方向符合预期', () => {
  const bars = makeBars(60);
  const out = buildFactors({ bars });
  assert.equal(out.ready, true);
  assert.equal(out.bars, 60);
  const v = out.values;
  for (const key of FACTOR_KEYS) assert.ok(key in v, `缺少因子 ${key}`);
  assert.ok(v.ma20Dist > 0, `ma20Dist 应为正，实际 ${v.ma20Dist}`);
  assert.equal(v.trendAligned, 1);
  assert.ok(v.ma20Slope > 0);
  assert.ok(v.rsi14 > 55, `RSI 应偏强，实际 ${v.rsi14}`);
  assert.ok(v.ret5 > 0 && v.ret20 > 0);
  assert.ok(v.dd20 >= -0.5, `持续新高时距 20 日高应接近 0，实际 ${v.dd20}`);
  assert.ok(v.consec > 0 && v.consec <= 10, `连涨天数应为正且封顶 10，实际 ${v.consec}`);
  assert.ok(v.atrPct > 0);
  assert.ok(v.ret1Atr > 0);
  // 有大盘数据时才有跨市场因子
  assert.equal(v.mktMa20Dist, null);
  assert.equal(v.mktRet1, null);
  assert.equal(v.rel20, null);
});

test('因子：下降趋势与超跌', () => {
  const bars = makeBars(60, { start: 4, stepPct: -0.8 });
  const v = buildFactors({ bars }).values;
  assert.ok(v.ma20Dist < 0);
  assert.equal(v.trendAligned, -1);
  assert.ok(v.rsi14 < 45, `RSI 应偏弱，实际 ${v.rsi14}`);
  assert.ok(v.dd20 < -3, `距 20 日高应为明显负值，实际 ${v.dd20}`);
  assert.ok(v.consec < 0);
  assert.ok(v.ret5 < 0);
});

test('因子：场外基金无量 → 量比 null（不能当成缩量 0）', () => {
  const bars = makeBars(40).map((b) => ({ ...b, v: 0 }));
  const v = buildFactors({ bars }).values;
  assert.equal(v.volRatio, null);
});

test('因子：bar 太少 → ready=false，长窗口因子为 null，短窗口仍可算', () => {
  const out = buildFactors({ bars: makeBars(10) });
  assert.equal(out.ready, false);
  // 20 日以上窗口的因子拿不到
  for (const key of ['ma20Dist', 'ma20Slope', 'ret20', 'dd20', 'mktMa20Dist', 'rel20']) {
    assert.equal(out.values[key], null, `${key} 应为 null`);
  }
  // 短窗口（5 日）仍能算，但不代表 ready
  assert.ok(Number.isFinite(out.values.ret5));
});

test('因子：空输入不抛错', () => {
  const out = buildFactors({});
  assert.equal(out.ready, false);
  assert.equal(out.bars, 0);
  assert.equal(buildFactors({ bars: null }).ready, false);
});

test('因子：重复日期保留最后一根（当日估值覆盖收盘）', () => {
  const bars = makeBars(30);
  const last = bars[bars.length - 1];
  const withEst = [...bars, { d: last.d, o: last.c, h: last.c, l: last.c, c: last.c * 1.02, v: 0, pct: 2 }];
  const out = buildFactors({ bars: withEst });
  assert.equal(out.bars, 30, '同一天不应算成两根');
  assert.ok(out.values.ret1Atr > 0);
});

test('因子：有大盘序列时补齐跨市场因子', () => {
  const bars = makeBars(40, { stepPct: 1 });
  const marketBars = makeBars(40, { start: 3000, stepPct: 0.2 });
  const v = buildFactors({ bars, marketBars }).values;
  assert.ok(Number.isFinite(v.mktMa20Dist), '应有大盘距 MA20');
  assert.ok(Number.isFinite(v.mktRet1), '应有大盘当日涨跌');
  assert.ok(Number.isFinite(v.rel20), '应有相对强弱');
  assert.ok(v.rel20 > 0, `基金强于大盘时 rel20 应为正，实际 ${v.rel20}`);
});

test('因子：定义表与特征顺序一致（改动必须同步模型版本）', () => {
  assert.equal(FACTOR_DEFS.length, FACTOR_KEYS.length);
  assert.deepEqual(FACTOR_DEFS.map((f) => f.key), FACTOR_KEYS);
  assert.ok(FACTOR_KEYS.length >= 12);
  for (const f of FACTOR_DEFS) {
    assert.ok(f.label && f.desc, `因子 ${f.key} 缺中文说明`);
  }
});

test('缺失高低开和非法价格不让波动率出现虚假的零价跳空', () => {
  const { normalizeBars } = require(join(ROOT, 'lib/quant/factors.js'));
  const d = '2026-12-15';
  const bars = normalizeBars([{ d, c: 2, h: null, l: '', o: 0, pct: ' ' }, { d: '2026-12-16', c: Infinity }]);
  assert.deepEqual(bars, [{ d, o: 2, h: 2, l: 2, c: 2, pct: null, v: 0 }]);
});
