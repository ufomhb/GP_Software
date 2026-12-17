'use strict';
/**
 * 量化模型（v2.23.0，2026-12-05）：多项逻辑回归（softmax）+ 评估指标 + 滚动验证
 *
 * 为什么是 softmax 回归而不是"更高级"的模型：
 * 1) 零依赖：纯 JS 全批量梯度下降，不引第三方库；
 * 2) 可解释：每个因子的系数可读、可落库、可回滚、能解释给用户；
 * 3) 确定性：初值全 0、不用随机数、样本顺序固定 → 同一份数据必然得到同一组系数，
 *    单测可以断言「两次训练结果完全相等」；
 * 4) 抗过拟合：L2 正则 + 时间顺序早停 + walk-forward 样本外评估；样本少时比树模型稳。
 *
 * 标签三类：up（次日涨过 addBand）/ flat（中间）/ down（跌过 cutBand），
 * 与既有 judge() 的判定口径一致，概率可直接映射到「加/减/不变」的置信度。
 */

const EPS = 1e-12;
const round6 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1e6) / 1e6 : null);

function meanStd(X) {
  const n = X.length;
  const f = n ? X[0].length : 0;
  const mean = new Array(f).fill(0);
  const std = new Array(f).fill(1);
  // 每列分别统计有效样本。缺失量比等因子在标准化时填训练均值，不参与分布估计。
  for (let j = 0; j < f; j += 1) {
    let count = 0;
    let sumSquares = 0;
    for (const row of X) {
      if (row[j] == null || row[j] === '') continue;
      const v = Number(row[j]);
      if (!Number.isFinite(v)) continue;
      const delta = v - mean[j];
      mean[j] += delta / ++count;
      sumSquares += delta * (v - mean[j]);
    }
    const sd = count > 1 ? Math.sqrt(sumSquares / (count - 1)) : 0;
    if (sd > 1e-8) std[j] = sd;
  }
  return { mean, std };
}

/** 标准化：缺失（null/''/NaN）按训练均值填充 → z=0；z 截断 ±3 防止极端值主导 */
function standardize(row, stats) {
  const f = stats.mean.length;
  const z = new Array(f);
  for (let j = 0; j < f; j += 1) {
    const raw = row && row[j] !== null && row[j] !== undefined && row[j] !== '' ? Number(row[j]) : NaN;
    const v = Number.isFinite(raw) ? raw : stats.mean[j];
    let x = (v - stats.mean[j]) / stats.std[j];
    if (!Number.isFinite(x)) x = 0;
    z[j] = Math.max(-3, Math.min(3, x));
  }
  return z;
}

function softmax(logits) {
  const max = Math.max(...logits);
  const ex = logits.map((v) => Math.exp(v - max));
  const sum = ex.reduce((s, v) => s + v, 0) || 1;
  return ex.map((v) => v / sum);
}

function logitsOf(model, z, k) {
  const f = z.length;
  const out = new Array(k);
  for (let c = 0; c < k; c += 1) {
    let s = Number(model.b[c]) || 0;
    for (let j = 0; j < f; j += 1) s += (Number(model.W[c][j]) || 0) * z[j];
    out[c] = s;
  }
  return out;
}

function crossEntropy(model, Z, Y, k, l2 = 0) {
  let total = 0;
  for (let i = 0; i < Z.length; i += 1) {
    const p = softmax(logitsOf(model, Z[i], k));
    total += -Math.log(Math.max(EPS, p[Y[i]] || 0));
  }
  let reg = 0;
  for (let c = 0; c < k; c += 1) {
    for (let j = 0; j < model.W[c].length; j += 1) reg += model.W[c][j] * model.W[c][j];
  }
  return (total / Math.max(1, Z.length)) + (l2 / 2) * reg;
}

/**
 * 全批量梯度下降（初值全 0 → 确定性）。
 * 传入 Zval/Yval 时每 probeStep 轮测一次验证损失，保留最优权重（时间顺序早停）。
 */
function fit({ Z, Y, k, l2 = 0.01, lr = 0.35, iterations = 400, Zval = null, Yval = null, probeStep = 10, patience = 30 }) {
  const n = Z.length;
  const f = n ? Z[0].length : 0;
  const W = Array.from({ length: k }, () => new Array(f).fill(0));
  const b = new Array(k).fill(0);
  const model = { W, b };
  if (!n) return { model, loss: null, iterations: 0, bestIter: 0, valLoss: null };

  let loss = null;
  let best = null;
  let bestIter = 0;
  let bestVal = Infinity;
  let wait = 0;
  const step10 = Math.max(5, Math.trunc(probeStep));
  for (let it = 1; it <= iterations; it += 1) {
    const gW = Array.from({ length: k }, () => new Array(f).fill(0));
    const gb = new Array(k).fill(0);
    let total = 0;
    const step = lr / (1 + it * 0.01);
    for (let i = 0; i < n; i += 1) {
      const z = Z[i];
      const p = softmax(logitsOf(model, z, k));
      const yi = Y[i];
      total += -Math.log(Math.max(EPS, p[yi] || 0));
      for (let c = 0; c < k; c += 1) {
        const g = p[c] - (c === yi ? 1 : 0);
        if (g === 0) continue;
        gb[c] += g;
        const row = gW[c];
        for (let j = 0; j < f; j += 1) row[j] += g * z[j];
      }
    }
    for (let c = 0; c < k; c += 1) {
      b[c] -= step * (gb[c] / n);
      for (let j = 0; j < f; j += 1) {
        W[c][j] -= step * ((gW[c][j] / n) + l2 * W[c][j]);
      }
    }
    loss = total / n;

    if (Zval && Zval.length && it % step10 === 0) {
      const v = crossEntropy(model, Zval, Yval, k, l2);
      if (v < bestVal - 1e-6) {
        bestVal = v;
        bestIter = it;
        best = { W: W.map((row) => row.slice()), b: b.slice() };
        wait = 0;
      } else {
        wait += 1;
        if (wait * step10 >= patience) break;
      }
    }
  }
  if (best) return { model: best, loss, iterations, bestIter, valLoss: round6(bestVal) };
  return { model, loss, iterations, bestIter, valLoss: null };
}

/**
 * 训练 softmax 回归。
 * @param {object} input
 * @param {Array<Array<number>>} input.X 原始特征（缺失用 null）
 * @param {Array<number>} input.y        类别下标（0..k-1）
 * @param {object} [input.opts] { k, l2, lr, maxIter, patience, valRatio }
 * @returns {object|null} model（含 W/b/mean/std/k），样本不可训练时返回 null
 */
function trainSoftmax({ X = [], y = [], opts = {} } = {}) {
  const k = Math.max(2, Math.trunc(Number(opts.k) || 3));
  const n = X.length;
  if (n < 10 || y.length !== n) return null;
  const classes = new Set(y);
  if (classes.size < 2) return null;
  if ([...classes].some((c) => !Number.isInteger(c) || c < 0 || c >= k)) return null;

  const { mean, std } = meanStd(X);
  const stats = { mean, std };
  const Z = X.map((row) => standardize(row, stats));
  const l2 = Number.isFinite(Number(opts.l2)) ? Number(opts.l2) : 0.01;
  const lr = Number.isFinite(Number(opts.lr)) ? Number(opts.lr) : 0.35;
  const maxIter = Math.min(1500, Math.max(50, Math.trunc(Number(opts.maxIter) || 400)));
  const patience = Math.min(300, Math.max(5, Math.trunc(Number(opts.patience) || 30)));
  const valRatio = Math.min(0.4, Math.max(0.1, Number(opts.valRatio) || 0.15));

  // 时间顺序切出验证段做早停（不随机切分，避免时序泄漏）
  let cut = Math.max(5, Math.floor(n * (1 - valRatio)));
  // 早停也按日期分组，并清除跨边界标签。不能让同一交易日的不同持仓分到两边。
  if (opts.dates?.length===n) while (cut>0 && opts.dates[cut-1]===opts.dates[cut]) cut--;
  const indices = X.slice(0,cut).map((_,i)=>i).filter(i=>!opts.labelDates?.[i] || !opts.dates?.[cut] || opts.labelDates[i]<opts.dates[cut]);
  const hasVal = n-cut>=5 && indices.length>=5;
  const probeStats = hasVal ? meanStd(indices.map(i=>X[i])) : stats;
  const probeZ = X.map((row) => standardize(row, probeStats));
  const probe = fit({
    Z: hasVal ? indices.map(i=>probeZ[i]) : Z,
    Y: hasVal ? indices.map(i=>y[i]) : y,
    k,
    l2,
    lr,
    iterations: maxIter,
    Zval: hasVal ? probeZ.slice(cut) : null,
    Yval: hasVal ? y.slice(cut) : null,
    probeStep: 10,
    patience,
  });
  const bestIter = probe.bestIter || probe.iterations || maxIter;

  // 用早停得到的轮数在全量样本上重训一次（拿到最终系数）
  const final = fit({ Z, Y: y, k, l2, lr, iterations: bestIter });
  return {
    k,
    mean: mean.map(round6),
    std: std.map(round6),
    W: final.model.W.map((row) => row.map(round6)),
    b: final.model.b.map(round6),
    iterations: bestIter,
    trainLoss: round6(final.loss),
    valLoss: probe.valLoss,
    samples: n,
  };
}

/** 单条预测 → 概率数组（长度 = model.k） */
function predictOne(model, row) {
  if (!model || !Array.isArray(model.W) || !Array.isArray(model.mean)) return null;
  const z = standardize(row, { mean: model.mean, std: model.std });
  const k = Number(model.k) || model.W.length;
  return softmax(logitsOf(model, z, k));
}

/* ---------------- 评估指标 ---------------- */

/** ROC AUC（Mann-Whitney，含并列处理）；单一类别返回 null */
function auc(scores, labels) {
  const pairs = [];
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < scores.length; i += 1) {
    const s = Number(scores[i]);
    if (!Number.isFinite(s)) continue;
    const y = Number(labels[i]) ? 1 : 0;
    pairs.push({ s, y });
    if (y) pos += 1; else neg += 1;
  }
  if (!pos || !neg) return null;
  pairs.sort((a, b) => a.s - b.s);
  let rankSumPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].s === pairs[i].s) j += 1;
    const avgRank = (i + j + 2) / 2; // 秩从 1 开始
    for (let m = i; m <= j; m += 1) if (pairs[m].y) rankSumPos += avgRank;
    i = j + 1;
  }
  const u = rankSumPos - (pos * (pos + 1)) / 2;
  return round6(u / (pos * neg));
}

/** Brier 分数：概率越接近结果越好（0 最好） */
function brier(probs, labels) {
  let n = 0;
  let sum = 0;
  for (let i = 0; i < probs.length; i += 1) {
    const p = Number(probs[i]);
    if (!Number.isFinite(p)) continue;
    const y = Number(labels[i]) ? 1 : 0;
    sum += (p - y) ** 2;
    n += 1;
  }
  return n ? round6(sum / n) : null;
}

/** 期望校准误差（ECE）+ 分桶明细：判断「说 60% 真的准 60% 吗」 */
function ece(probs, labels, bins = 5) {
  const b = Math.max(2, Math.trunc(bins));
  const acc = Array.from({ length: b }, (_, i) => ({ n: 0, p: 0, y: 0, lo: i / b, hi: (i + 1) / b }));
  let n = 0;
  for (let i = 0; i < probs.length; i += 1) {
    const p = Number(probs[i]);
    if (!Number.isFinite(p)) continue;
    const idx = Math.min(b - 1, Math.max(0, Math.floor(p * b)));
    acc[idx].n += 1;
    acc[idx].p += p;
    acc[idx].y += Number(labels[i]) ? 1 : 0;
    n += 1;
  }
  if (!n) return { ece: null, buckets: [] };
  let sum = 0;
  const buckets = acc.map((x, i) => {
    const avgP = x.n ? x.p / x.n : null;
    const avgY = x.n ? x.y / x.n : null;
    if (x.n) sum += (x.n / n) * Math.abs((avgP || 0) - (avgY || 0));
    return {
      index: i,
      lo: round6(acc[i].lo),
      hi: round6(acc[i].hi),
      n: x.n,
      avgPred: round6(avgP),
      actual: round6(avgY),
    };
  });
  return { ece: round6(sum), buckets };
}

/** 秩相关（Spearman）：因子值与次日收益的 RankIC */
function spearman(xs, ys) {
  const pairs = [];
  for (let i = 0; i < xs.length; i += 1) {
    if (xs[i] == null || xs[i] === '' || ys[i] == null || ys[i] === '') continue;
    const x = Number(xs[i]);
    const y = Number(ys[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    pairs.push({ x, y });
  }
  if (pairs.length < 8) return null;
  const rankOf = (arr, key) => {
    const idx = arr.map((_, i) => i).sort((a, b) => arr[a][key] - arr[b][key]);
    const ranks = new Array(arr.length);
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && arr[idx[j + 1]][key] === arr[idx[i]][key]) j += 1;
      const avg = (i + j + 2) / 2;
      for (let m = i; m <= j; m += 1) ranks[idx[m]] = avg;
      i = j + 1;
    }
    return ranks;
  };
  const rx = rankOf(pairs, 'x');
  const ry = rankOf(pairs, 'y');
  const n = pairs.length;
  const mx = rx.reduce((s, v) => s + v, 0) / n;
  const my = ry.reduce((s, v) => s + v, 0) / n;
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = rx[i] - mx;
    const dy = ry[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (vx <= 0 || vy <= 0) return null;
  return round6(cov / Math.sqrt(vx * vy));
}

function accuracy(probsList, labels) {
  let n = 0;
  let hit = 0;
  for (let i = 0; i < probsList.length; i += 1) {
    const p = probsList[i];
    if (!Array.isArray(p) || !p.length) continue;
    let best = 0;
    for (let c = 1; c < p.length; c += 1) if (p[c] > p[best]) best = c;
    if (best === labels[i]) hit += 1;
    n += 1;
  }
  return n ? round6(hit / n) : null;
}

/** 按日分组的 RankIC：先算每天截面的 IC，再给均值/标准差（ICIR = 均值/标准差） */
function factorStats(rows, yKey = 'ret') {
  const byDate = new Map();
  for (const r of rows) {
    if (!r || !r.date || !r.values) continue;
    const y = Number(r[yKey]);
    if (!Number.isFinite(y)) continue;
    const d = String(r.date);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(r);
  }
  const daily = new Map();
  for (const [d, list] of byDate) {
    for (const key of Object.keys(list[0].values)) {
      const ic = spearman(list.map((r) => r.values[key]), list.map((r) => Number(r[yKey])));
      if (ic === null) continue;
      if (!daily.has(key)) daily.set(key, []);
      daily.get(key).push(ic);
    }
  }
  const out = {};
  for (const [key, list] of daily) {
    const n = list.length;
    const mean = list.reduce((s, v) => s + v, 0) / n;
    const variance = n > 1 ? list.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1) : 0;
    const sd = Math.sqrt(Math.max(0, variance));
    out[key] = { ic: round6(mean), icir: sd > 1e-9 ? round6(mean / sd) : null, days: n };
  }
  return out;
}

/**
 * 滚动（walk-forward）样本外预测：按日期切段，第 i 段永远只用前面所有段训练。
 * 这样得到的预测才配叫「样本外」，也是页面「量化 vs 规则」对比的依据。
 * @param {Array} samples [{ date, x, y }]（按日期升序）
 * @param {object} [opts] 同 trainSoftmax.opts + folds
 */
function walkForward(samples, opts = {}) {
  const rows = (samples || []).filter((s) => s && s.date && Array.isArray(s.x));
  const dates = [...new Set(rows.map((s) => String(s.date)))].sort();
  const k = Math.max(2, Math.trunc(Number(opts.k) || 3));
  const folds = Math.min(
    8,
    Math.max(2, Math.trunc(Number(opts.folds) || Math.max(3, Math.floor(dates.length / 40)))),
  );
  if (dates.length < folds * 8) return { predictions: [], folds: 0, reason: 'not-enough-dates' };
  const byDate = new Map();
  for (const s of rows) {
    const d = String(s.date);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(s);
  }
  const chunk = Math.floor(dates.length / folds);
  const predictions = [];
  let trained = 0;
  let purged = 0;
  for (let f = 1; f < folds; f += 1) {
    const start = f * chunk;
    const end = f === folds - 1 ? dates.length : (f + 1) * chunk;
    const trainDates = dates.slice(0, start);
    const predDates = dates.slice(start, end);
    if (!trainDates.length || !predDates.length) continue;
    const trainRows = [];
    // 即使决策日期在训练段，次日净值可能到验证段才出现。
    for (const d of trainDates) {
      for (const row of byDate.get(d) || []) {
        if (row.nextDate && row.nextDate >= predDates[0]) { purged += 1; continue; }
        trainRows.push(row);
      }
    }
    if (trainRows.length < 20) continue;
    const model = opts.fitFold ? opts.fitFold(trainRows) : trainSoftmax({
      X: trainRows.map((s) => s.x),
      y: trainRows.map((s) => s.y),
      opts: { ...opts, k, dates:trainRows.map(s=>s.date),labelDates:trainRows.map(s=>s.nextDate) },
    });
    if (!model) continue;
    trained += 1;
    const context = opts.foldContext?.(trainRows);
    const trainEnd=trainRows[trainRows.length-1].date;
    const knownBy=trainRows.reduce((day,row)=>row.nextDate>day?row.nextDate:day,trainEnd);
    for (const d of predDates) {
      for (const s of byDate.get(d) || []) {
        const result = opts.predictFold ? opts.predictFold(model,s.x,s.code) : {p:predictOne(model,s.x)};
        predictions.push({ date:d, code:s.code, context, x:s.x, y:s.y, ...result,
          fold:trained, trainEnd, knownBy, training:trainRows.length, meta:s.meta || null });
      }
    }
  }
  return { predictions, folds: trained, purged, reason: trained ? '' : 'train-failed' };
}

module.exports = {
  meanStd,
  standardize,
  softmax,
  fit,
  trainSoftmax,
  predictOne,
  auc,
  brier,
  ece,
  spearman,
  accuracy,
  factorStats,
  walkForward,
};
