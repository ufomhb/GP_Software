/**
 * 组合体检单测（v2.24.0）
 * 纯计算：集中度 / 相关性 / 最大回撤与归因，不联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { computeHealth, returnsOf, pearson, categoryOf } = require(join(ROOT, 'src/services/portfolio-health.js'));

/** 生成 n 天的净值序列：每天按 dailyPcts 循环 */
function series(n, dailyPcts, start = 1) {
  const out = [];
  let nav = start;
  const base = new Date('2025-01-01T12:00:00+08:00');
  for (let i = 0; i < n; i += 1) {
    const d = new Date(base.getTime());
    d.setUTCDate(d.getUTCDate() + i);
    if (i > 0) nav *= 1 + dailyPcts[i % dailyPcts.length] / 100;
    out.push({ d: d.toISOString().slice(0, 10), c: Math.round(nav * 10000) / 10000 });
  }
  return out;
}

function holdings(list) {
  const total = list.reduce((s, x) => s + x.marketValue, 0);
  return list.map((x) => ({ ...x, weight: (x.marketValue / total) * 100 }));
}

test('体检：空持仓 / 无净值历史都给出可读结论', () => {
  const empty = computeHealth({ holdings: [], seriesByCode: new Map() });
  assert.equal(empty.empty, true);
  assert.ok(empty.reason);

  const noSeries = computeHealth({
    holdings: holdings([{ code: 'A1', name: '样本', shares: 100, marketValue: 1000 }]),
    seriesByCode: new Map(),
  });
  assert.equal(noSeries.notEnough, true);
  assert.match(noSeries.reason, /净值历史不足/);
});

test('体检：集中度、回撤、波动与相关性都算得出来', () => {
  const n = 80;
  // A/B 同涨同跌（高度相关），C 反向（负相关）
  const a = series(n, [1.2, -0.6, 0.8, -0.4]);
  const b = series(n, [1.1, -0.55, 0.75, -0.35]);
  const c = series(n, [-1.2, 0.6, -0.8, 0.4]);
  const hs = holdings([
    { code: 'A', name: '宽基A', shares: 1000, marketValue: 6000 },
    { code: 'B', name: '宽基B', shares: 1000, marketValue: 3000 },
    { code: 'C', name: '债券C', shares: 1000, marketValue: 1000 },
  ]);
  const out = computeHealth({ holdings: hs, seriesByCode: new Map([['A', a], ['B', b], ['C', c]]), days: 60 });
  assert.equal(out.empty, false);
  assert.equal(out.notEnough, false);
  assert.equal(out.totals.count, 3);
  assert.equal(out.totals.top1Weight, 60);
  assert.equal(out.totals.top3Weight, 100);
  assert.ok(out.totals.effectiveN > 1 && out.totals.effectiveN < 3);
  assert.ok(out.portfolio.vol > 0, '年化波动应为正');
  assert.ok(out.pairs.length >= 3, '三只基金应有三对相关性');
  const ab = out.pairs.find((p) => (p.a === 'A' && p.b === 'B') || (p.a === 'B' && p.b === 'A'));
  assert.ok(ab && ab.corr > 0.9, `A/B 应高度相关，实际 ${ab && ab.corr}`);
  assert.ok(out.pairs.some((p) => p.corr < 0), 'C 应与 A/B 负相关');
  // 权重合计 100
  const sum = out.holdings.reduce((s, h) => s + h.weight, 0);
  assert.ok(Math.abs(sum - 100) < 0.01, `权重合计应为 100，实际 ${sum}`);
  // 集中度提示
  assert.ok(out.warnings.some((w) => /单一持仓占比/.test(w.text)));
});

test('体检：回撤为负且归因份额加起来接近 1', () => {
  // 先涨后跌，必然出现回撤
  const n = 60;
  const up = new Array(30).fill(0).map((_, i) => (i % 2 ? 0.9 : 1.1));
  const down = new Array(30).fill(0).map((_, i) => (i % 2 ? -1.4 : -1.1));
  const a = series(n, [...up, ...down]);
  const b = series(n, [...up.map((x) => x * 0.8), ...down.map((x) => x * 0.9)]);
  const hs = holdings([
    { code: 'A', name: '权益A', shares: 100, marketValue: 7000 },
    { code: 'B', name: '权益B', shares: 100, marketValue: 3000 },
  ]);
  const out = computeHealth({ holdings: hs, seriesByCode: new Map([['A', a], ['B', b]]), days: 60 });
  assert.ok(out.portfolio.mdd < 0, `应出现负回撤，实际 ${out.portfolio.mdd}`);
  assert.ok(out.portfolio.mddFrom && out.portfolio.mddTo, '应给出回撤起止日期');
  const shareSum = out.holdings.reduce((s, h) => s + (h.mddShare || 0), 0);
  assert.ok(shareSum > 0.5 && shareSum <= 1.05, `归因份额合计应接近 1，实际 ${shareSum}`);
  assert.ok(out.holdings.some((h) => h.contribPct < 0), '回撤期应有负贡献');
});

test('体检：单只持仓也算得出来（不出相关性）', () => {
  const out = computeHealth({
    holdings: holdings([{ code: 'A', name: '单只', shares: 100, marketValue: 1000 }]),
    seriesByCode: new Map([['A', series(50, [1, -1])]]),
  });
  assert.equal(out.totals.count, 1);
  assert.deepEqual(out.pairs, []);
  assert.equal(out.portfolio.avgCorr, null);
});

test('体检：工具函数口径', () => {
  assert.equal(returnsOf([]).length, 0);
  const r = returnsOf([{ d: '2025-01-01', c: 1 }, { d: '2025-01-02', c: 1.1 }]);
  assert.equal(r.length, 1);
  assert.ok(Math.abs(r[0].pct - 10) < 1e-9);
  assert.equal(pearson([1, 2], [1, 2]), null, '样本不足返回 null');
  assert.equal(pearson([1, 2, 3, 4], [2, 4, 6, 8]), 1);
  assert.equal(categoryOf('易方达中债新综合债券'), '债/货币');
  assert.equal(categoryOf('华夏纳斯达克100ETF联接'), '海外');
  assert.equal(categoryOf('沪深300ETF联接'), '宽基');
  assert.equal(categoryOf('某某新能源混合'), '行业');
});
