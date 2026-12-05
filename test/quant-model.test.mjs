/**
 * 量化模型单测（v2.23.0）
 * 覆盖：可学习性、确定性、AUC/Brier/ECE、walk-forward 样本外、异常输入健壮性。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const {
  trainSoftmax, predictOne, auc, brier, ece, spearman, accuracy, walkForward, standardize,
} = require(join(ROOT, 'lib/quant/model.js'));

/** 可分的三分类样本：x0 大 → up(0)，x0 小 → down(2)，中间 → flat(1) */
function separable(n = 240) {
  const X = [];
  const y = [];
  for (let i = 0; i < n; i += 1) {
    const x0 = (i % 12) - 6; // -6..5
    const x1 = ((i * 7) % 11) - 5;
    X.push([x0, x1, Math.sin(i)]);
    y.push(x0 >= 3 ? 0 : x0 <= -3 ? 2 : 1);
  }
  return { X, y };
}

test('模型：可分样本上训练后准确率明显高于随机', () => {
  const { X, y } = separable();
  const model = trainSoftmax({ X, y, opts: { k: 3 } });
  assert.ok(model, '应训练出模型');
  assert.equal(model.k, 3);
  assert.ok(Array.isArray(model.W) && model.W.length === 3);
  const preds = X.map((row) => predictOne(model, row));
  const acc = accuracy(preds, y);
  assert.ok(acc >= 0.85, `准确率应 ≥ 0.85，实际 ${acc}`);
});

test('模型：同一份数据两次训练结果完全一致（确定性）', () => {
  const { X, y } = separable(180);
  const a = trainSoftmax({ X, y, opts: { k: 3 } });
  const b = trainSoftmax({ X, y, opts: { k: 3 } });
  assert.deepEqual(a.W, b.W);
  assert.deepEqual(a.b, b.b);
  assert.deepEqual(a.mean, b.mean);
  assert.deepEqual(a.std, b.std);
});

test('模型：样本不足 / 单一类别返回 null 而不是抛错', () => {
  assert.equal(trainSoftmax({ X: [[1], [2]], y: [0, 1] }), null);
  const X = Array.from({ length: 30 }, (_, i) => [i % 5]);
  assert.equal(trainSoftmax({ X, y: X.map(() => 1) }), null);
  assert.equal(trainSoftmax({}), null);
});

test('模型：概率和为 1，且对 NaN / null / 极端值不产生 NaN', () => {
  const { X, y } = separable(120);
  const model = trainSoftmax({ X, y });
  for (const row of [[null, '', NaN], [1e9, -1e9, 5], [0, 0, 0]]) {
    const p = predictOne(model, row);
    assert.equal(p.length, 3);
    const sum = p.reduce((s, v) => s + v, 0);
    assert.ok(Number.isFinite(sum));
    assert.ok(Math.abs(sum - 1) < 1e-9, `概率和应为 1，实际 ${sum}`);
    for (const v of p) assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  }
  // 标准化把极端值截断在 ±3
  const z = standardize([1e9, -1e9, 0], { mean: [0, 0, 0], std: [1, 1, 1] });
  assert.deepEqual(z, [3, -3, 0]);
});

test('评估指标：AUC / Brier / ECE / Spearman 数值正确', () => {
  // 完美排序
  assert.equal(auc([0.9, 0.8, 0.2, 0.1], [1, 1, 0, 0]), 1);
  // 完全反向
  assert.equal(auc([0.1, 0.2, 0.8, 0.9], [1, 1, 0, 0]), 0);
  // 单一类别 → null
  assert.equal(auc([0.4, 0.6], [1, 1]), null);

  assert.equal(brier([1, 0], [1, 1]), 0.5);
  assert.equal(brier([0.5], [1]), 0.25);

  // 完美校准：预测 1 且全对
  assert.equal(ece([1, 1, 1, 1], [1, 1, 1, 1]).ece, 0);
  // 预测 0.9 但全错 → 0.9 的差距
  assert.ok(Math.abs(ece([0.9, 0.9, 0.9, 0.9], [0, 0, 0, 0]).ece - 0.9) < 0.01);

  assert.equal(spearman([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6, 7, 8]), 1);
  assert.equal(spearman([1, 2, 3, 4, 5, 6, 7, 8], [8, 7, 6, 5, 4, 3, 2, 1]), -1);
  assert.equal(spearman([1, 2], [1, 2]), null, '样本不足返回 null');
});

test('walk-forward：样本外预测按时间推进，且只用过去数据', () => {
  // 90 个交易日、每天 3 只，规则稳定可学
  const samples = [];
  const day = (i) => `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`;
  for (let d = 0; d < 90; d += 1) {
    for (let k = 0; k < 3; k += 1) {
      const x0 = ((d + k * 3) % 11) - 5;
      const x1 = ((d * 2 + k) % 7) - 3;
      samples.push({ date: day(d), code: `C${k}`, x: [x0, x1], y: x0 >= 2 ? 0 : x0 <= -2 ? 2 : 1 });
    }
  }
  const wf = walkForward(samples, { k: 3 });
  assert.ok(wf.folds >= 2, `应至少训练 2 折，实际 ${wf.folds}`);
  assert.ok(wf.predictions.length >= 30, `样本外预测应 ≥ 30 条，实际 ${wf.predictions.length}`);
  // 第一折之前没有训练数据，不能出现在样本外预测里
  const firstDate = [...new Set(samples.map((s) => s.date))].sort()[0];
  assert.ok(!wf.predictions.some((p) => p.date === firstDate), '第一天不应有样本外预测');
  // 每条预测概率都合法
  for (const p of wf.predictions) {
    assert.equal(p.p.length, 3);
    assert.ok(Math.abs(p.p.reduce((s, v) => s + v, 0) - 1) < 1e-9);
  }
  // 明显可学的关系应体现在 AUC 上
  const upScores = wf.predictions.map((p) => p.p[0]);
  const upLabels = wf.predictions.map((p) => (p.y === 0 ? 1 : 0));
  const a = auc(upScores, upLabels);
  assert.ok(Number.isFinite(a) && a > 0.6, `样本外 AUC 应 > 0.6，实际 ${a}`);
});

test('walk-forward：日期太少时返回空结果而不是抛错', () => {
  const wf = walkForward([{ date: '2026-01-01', x: [1], y: 0 }], { k: 3 });
  assert.deepEqual(wf.predictions, []);
  assert.equal(wf.folds, 0);
  assert.equal(wf.reason, 'not-enough-dates');
});
