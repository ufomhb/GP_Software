'use strict';

// 每只基金、每个目标独立拟合。单位为百分点，概率顺序始终是跌 / 平 / 涨。
// 估计已收盘但待披露的净值用脊回归与经验残差分布。预测未来用较强正则的
// 三个分类指示变量，向近期先验收缩。任何参数均只从当前决策前的训练段估计。
const MIN_TRAIN = 60;
const MAX_TRAIN = 150;
const MIN_EVAL = 75;
const round = n => Math.round(n * 1e6) / 1e6;
const clamp = (n, lim) => Math.max(-lim, Math.min(lim, n));
const bucket = (v, bands) => v >= bands.addBand ? 2 : v <= -bands.cutBand ? 0 : 1;
const choice = probs => probs.indexOf(Math.max(...probs));
const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);

function solve(a, b) {
  // 正则项保证正定。只在调用方传入的临时增广矩阵上消元。
  const n = a.length;
  const rows = a.map((row, i) => row.concat(b[i]));
  for (let k = 0; k < n; k++) {
    const pivot = rows[k][k];
    if (!(pivot > 1e-10)) throw new Error('QDII 回归输入退化');
    for (let j = k; j <= n; j++) rows[k][j] /= pivot;
    for (let i = 0; i < n; i++) {
      if (i === k) continue;
      const z = rows[i][k];
      for (let j = k; j <= n; j++) rows[i][j] -= z * rows[k][j];
    }
  }
  return rows.map(row => row[n]);
}

function fit(x, y, lambda) {
  const center = mean(y);
  const cols = x[0].map((_, j) => x.map(r => r[j]));
  const matrix = cols.map((c, i) => cols.map((v, j) => dot(c, v) + (i === j ? lambda : 0)));
  const beta = solve(matrix, cols.map(col => dot(col, y.map(v => v - center))));
  return { beta, value: row => center + dot(beta, row) };
}

function predict(history, input, kind, bands) {
  const train = history.slice(-MAX_TRAIN);
  if (train.length < MIN_TRAIN) return null;
  const center = input.x.map((_, i) => mean(train.map(r => r.x[i])));
  const sd = center.map((m, i) => Math.max(0.05, Math.sqrt(mean(train.map(r => (r.x[i] - m) ** 2)))));
  const norm = x => x.map((v, i) => clamp((v - center[i]) / sd[i], 6));
  const x = train.map(r => norm(r.x));
  const point = norm(input.x);
  const y = train.map(r => clamp(r.y, 15));
  const labels = train.map(r => bucket(r.y, bands));
  const prior = [0,1,2].map(k => (1 + labels.filter(l => l === k).length) / (labels.length + 3));
  const nowcast = kind === 'pendingNav';
  const model = fit(x, y, nowcast ? 4 : 2 * x.length);
  const expected = clamp(model.value(point), 15);
  const residual = y.map((v, i) => v - model.value(x[i])).sort((a, b) => a - b);
  const scale = Math.sqrt(x.length / (x.length - center.length - 1));
  let probs;
  if (nowcast) {
    const bins = prior.map(v => v * 6);
    for (const e of residual) bins[bucket(expected + scale * e, bands)]++;
    probs = bins.map(n => n / (x.length + 6));
  } else {
    const raw = prior.map((v, k) => {
      const score = fit(x, labels.map(l => Number(l === k)), 2 * x.length).value(point);
      return Math.max(0.01, 0.55 * v + 0.45 * score);
    });
    probs = raw.map(p => p / raw.reduce((sum, v) => sum + v, 0));
  }
  // 只取预测时已经取得标签的历史单步验证误差。不能以拟合残差冒充样本外覆盖。
  const errors = train.map(r => r.absoluteError).filter(Number.isFinite).slice(-60).sort((a,b) => a-b);
  const errorBand = errors.length >= 40 ? {
    n:errors.length, radius:round(errors[Math.ceil(0.8 * (errors.length + 1)) - 1]),
  } : null;
  return {
    errorBand,
    n: train.length, trainedThrough: train.at(-1).target, prior: prior.map(round),
    expected: round(expected), probs: probs.map(round), proxy: round(input.proxy),
    effects: model.beta.map((v, i) => round(v * point[i])),
  };
}

function loss(probs, label) {
  return probs.reduce((sum, p, i) => sum + (p - Number(i === label)) ** 2, 0);
}

function metrics(rows, kind) {
  if (!rows.length) return { n: 0 };
  const bands = rows.filter(r=>Number.isFinite(r.errorBand?.radius));
  return {
    ...(bands.length ? {errorBand:{
      n:bands.length, coverage:round(mean(bands.map(r=>Number(Math.abs(r.y-r.expected)<=r.errorBand.radius+1e-8)))),
      meanWidth:round(2*mean(bands.map(r=>r.errorBand.radius))),
    }} : {}),
    n: rows.length, from: rows[0].date, to: rows.at(-1).date,
    counts: [0,1,2].map(i => rows.filter(r => r.label === i).length),
    accuracy: round(mean(rows.map(r => Number(choice(r.probs) === r.label)))),
    baseline: round(mean(rows.map(r => Number(choice(r.prior) === r.label)))),
    brier: round(mean(rows.map(r => loss(r.probs, r.label)))),
    baselineBrier: round(mean(rows.map(r => loss(r.prior, r.label)))),
    mae: round(mean(rows.map(r => Math.abs(r.y - r.expected)))),
    ...(kind === 'pendingNav' ? {
      proxyMae: round(mean(rows.map(r => Math.abs(r.y - r.proxy)))),
      proxyAccuracy: round(mean(rows.map(r => Number(bucket(r.proxy, r.bands) === r.label)))),
    } : {}),
  };
}

function evaluate(rows, kind) {
  const total = metrics(rows, kind);
  const windows = Array.from({length:3}, (_, j) => metrics(
    rows.slice(Math.floor(j * rows.length / 3), Math.floor((j + 1) * rows.length / 3)), kind));
  const reasons = [];
  if (total.n < MIN_EVAL) reasons.push('验证不足 ' + MIN_EVAL + ' 次');
  else {
    if (Math.min(...total.counts) < 5) reasons.push('有类别少于 5 次');
    if (total.accuracy <= total.baseline || total.brier >= total.baselineBrier) reasons.push('未同时改善方向和概率误差');
    if (windows.filter(w => w.accuracy > w.baseline && w.brier < w.baselineBrier).length < 2) reasons.push('改善不足两个窗口');
    if (kind === 'pendingNav' && total.mae >= total.proxyMae) reasons.push('幅度误差未优于参考指数');
    if (kind === 'pendingNav' && total.accuracy <= total.proxyAccuracy) reasons.push('方向命中率未优于参考指数');
  }
  return { ...total, windows, passed: !reasons.length, reasons };
}

module.exports = { MIN_TRAIN, MIN_EVAL, bucket, predict, evaluate, metrics };
