'use strict';

// 按证券逐日重估的双目标岭回归。所有日期均为交易所日期。
// d 收盘的因子，预测 d+1 开盘到 d+2 开盘的收益和上涨指示量。
// 日内用最新快照替代 d 的收盘，模型和样本外检验只读 d 以前已兑现的标签。
const { buildFactors } = require('./factors');
const { meanStd, standardize } = require('./model');

const VERSION = 'stock-ridge-1';
const INDEX = '1.000300';
const HISTORY = 240; // 含因子预热、训练、验证和标签间隔，保留余量
const LOOKBACK = 22;
const TRAIN = 120;
const CALIBRATE = 40;
const MIN_CALIBRATE = 20;
const TEST = 50;
const MIN_TRAIN = 80;
const MIN_TEST = 30;
const LAG = 2;
const LABEL = '下一交易日开盘至再下一交易日开盘';
const NAMES = ['距均线', '五日动量', '当日冲击', '相对沪深 300', '成交量变化', '趋势效率',
  '波动变化', '日内位置', '指数距均线', '指数涨跌'];
const round = n => Math.round(n * 1e6) / 1e6;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const unavailable = reason => ({ version: VERSION, ready: false, reason });

function validBar(b) {
  return b && [b.o, b.c, b.h, b.l].every(v => Number.isFinite(v) && v > 0)
    && b.h >= Math.max(b.o, b.c) && b.l <= Math.min(b.o, b.c);
}

function features(bars, index, exDates, limit) {
  if (bars.length !== LOOKBACK || index.length !== LOOKBACK) return null;
  let stockEnergy = 0, indexEnergy = 0;
  for (let i = 0; i < LOOKBACK; i++) {
    const b = bars[i], m = index[i];
    if (!validBar(b) || !validBar(m) || !Number.isFinite(b.v) || b.v <= 0 || m.d !== b.d) return null;
    if (!i) continue;
    // 不复权数据遇到登记除权或异常跳变时不将价差当成动量。
    if (exDates.has(b.d) || Math.abs(b.c - bars[i - 1].c) > bars[i - 1].c * limit + 0.0051) return null;
    if (i > 1) stockEnergy += (100 * (b.c / bars[i - 1].c - 1)) ** 2;
    if (i < LOOKBACK - 1) indexEnergy += (100 * (m.c / index[i - 1].c - 1)) ** 2;
  }
  // 上游 pct 有时按除权参考价计算，统一用截点内相邻收盘价，避免混用口径。
  const raw = b => ({ d: b.d, o: b.o, c: b.c, h: b.h, l: b.l, v: b.v });
  const { values: f } = buildFactors({ bars: bars.map(raw), marketBars: index.map(raw) });
  const last = bars.at(-1);
  const position = last.h === last.l ? 0 : (2 * last.c - last.h - last.l) / (last.h - last.l);
  const x = [f.ma20Dist, f.ret5, f.shock, f.rel20, Math.log(f.volRatio), f.eff10 ?? 0,
    f.volShift, position, f.mktMa20Dist, f.mktRet1];
  if (!x.every(Number.isFinite) || !(stockEnergy > 0)) return null;
  const marketVol = Math.sqrt(indexEnergy / 20);
  return { x, day: last.d, volPct: Math.sqrt(stockEnergy / 20),
    market: { pct: f.mktRet1, ma20: f.mktMa20Dist, volPct: round(marketVol),
      stress: f.mktMa20Dist < 0 && f.mktRet1 < -1.5 * Math.max(0.5, marketVol) } };
}

// 训练集均值和标准差只在当前窗口内估计。两个目标共用正定矩阵，
// 同时解 (Z'Z + λI)B = Z'Y。截距不惩罚，标准化后截尾到 ±3。
function fit(rows) {
  const n = rows.length;
  if (n < MIN_TRAIN) return null;
  const k = NAMES.length;
  const stats = meanStd(rows.map(r => r.x));
  const base = rows.reduce((s, r) => s + Number(r.ret > 0), 0) / n;
  if (base === 0 || base === 1) return null;
  const mean = rows.reduce((s, r) => s + clamp(r.ret, -10, 10), 0) / n;
  const matrix = Array.from({ length: k }, () => new Float64Array(k + 2));
  const center = new Float64Array(k);
  for (const r of rows) {
    const z = standardize(r.x, stats);
    for (let j = 0; j < k; j++) {
      const a = matrix[j];
      center[j] += z[j] / n;
      for (let l = 0; l < k; l++) a[l] += z[j] * z[l];
      a[k] += z[j] * (Number(r.ret > 0) - base);
      a[k + 1] += z[j] * (clamp(r.ret, -10, 10) - mean);
    }
  }
  for (let j = 0; j < k; j++) {
    for (let l = 0; l < k; l++) matrix[j][l] -= n * center[j] * center[l];
    matrix[j][j] += 0.35 * n;
  }
  for (let j = 0; j < k; j++) {
    const pivot = matrix[j][j];
    if (!(pivot > 0)) return null;
    for (let l = j; l < k + 2; l++) matrix[j][l] /= pivot;
    for (let a = 0; a < k; a++) {
      if (a === j) continue;
      const scale = matrix[a][j];
      for (let l = j; l < k + 2; l++) matrix[a][l] -= matrix[j][l] * scale;
    }
  }
  return { stats, center, base, mean, n, through: rows.at(-1).knownBy,
    direction: matrix.map(a => a[k]), returns: matrix.map(a => a[k + 1]) };
}

// 只用当时真实可得的早期样本外预测做一元收缩，限制线性概率和预期收益的过度自信。
// 方向向同一训练窗的历史频率收缩，收益向零收缩。分母分别加一个伯努利最大方差、
// 一个标准化收益方差的惩罚。相关性为负时停用该分量，不反向交易。
function calibration(rows) {
  if (rows.length < MIN_CALIBRATE) return null;
  let pxy = 0, pxx = 0.25, rxy = 0, rxx = 1;
  for (const r of rows) {
    const p = r.up - r.base;
    const scale = Math.max(0.5, r.volPct);
    const x = clamp(r.expected / scale, -3, 3);
    pxy += p * (Number(r.ret > 0) - r.base);
    pxx += p * p;
    rxy += x * clamp(r.ret / scale, -3, 3);
    rxx += x * x;
  }
  return { n: rows.length, through: rows.at(-1).knownBy,
    direction: round(clamp(pxy / pxx, 0, 1)), returns: round(clamp(rxy / rxx, 0, 1)) };
}

function shrink(prediction, weights) {
  const { up, base, expected, drivers } = prediction;
  return { ...prediction, calibration: weights, up: round(base + weights.direction * (up - base)),
    expected: round(expected * weights.returns),
    ...(drivers ? { drivers: drivers.map(d => ({ name: d.name, effect: round(d.effect * weights.returns) })) } : {}) };
}

function predict(model, f, explain) {
  const z = standardize(f.x, model.stats).map((v, j) => v - model.center[j]);
  const up = round(clamp(model.base + dot(z, model.direction), 0.01, 0.99));
  const expected = round(model.mean + dot(z, model.returns));
  const out = { up, expected, base: round(model.base), samples: model.n, through: model.through };
  if (explain) {
    out.drivers = z.map((v, j) => ({ name: NAMES[j], effect: round(v * model.returns[j]) }))
      .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0, 3);
  }
  return out;
}

// 与各预测当时训练窗的上涨频率做配对比较。未成熟、停牌、除权样本不补成下跌。
function metrics(rows, rounded = true) {
  const n = rows.length;
  if (!n) return { n: 0, accuracy: null, baseline: null, brier: null, baseBrier: null, mae: null };
  let hits = 0, baseHits = 0, loss = 0, ref = 0, absolute = 0;
  for (const { up, base, expected, ret } of rows) {
    const y = Number(ret > 0);
    hits += Number((up > 0.5) === Boolean(y));
    baseHits += Number((base > 0.5) === Boolean(y));
    loss += (up - y) ** 2;
    ref += (base - y) ** 2;
    absolute += Math.abs(expected - ret);
  }
  const mean = sum => rounded ? round(sum / n) : sum / n;
  return { n, accuracy: mean(hits), baseline: mean(baseHits), brier: mean(loss), baseBrier: mean(ref), mae: mean(absolute) };
}

function check(rows) {
  const m = metrics(rows);
  const reason = m.n < MIN_TEST ? '样本外验证不足 ' + MIN_TEST + ' 次'
    : m.brier >= m.baseBrier ? '样本外概率误差未优于历史频率'
    : m.accuracy < Math.max(0.5, m.baseline) ? '样本外方向命中率不足' : '';
  return { ...m, passed: !reason, reason, through: rows.at(-1)?.knownBy || null };
}

function forecast(model, quality, f, explain) {
  if (!f) return unavailable('近 22 日量价或指数缺失、异常或跨除权');
  if (!model) return unavailable('训练样本不足或方向单一');
  if (!model.calibration) return unavailable('校准样本不足 ' + MIN_CALIBRATE + ' 次');
  if (model.through >= f.day || model.calibration.through >= f.day || quality.through >= f.day) {
    return unavailable('训练或验证时间越界');
  }
  const p = shrink(predict(model, f, explain), model.calibration);
  if (quality.passed && (!p.calibration.direction || !p.calibration.returns)) {
    quality = { ...quality, passed: false, reason: '近期方向或收益预测未显示增益' };
  }
  if (![p.up, p.expected, f.volPct].every(Number.isFinite)) return unavailable('模型输出异常');
  return { ready: true, version: VERSION, day: f.day, ...p, quality,
    volPct: round(f.volPct), market: f.market };
}

// 量化模型共用的行情日期对齐。个股停牌时留空。
function align(bars, index) {
  const byDay = new Map(bars.map(b => [b.d, b]));
  // 有个股成交但指数漏了一日时留出空位。压缩交易日会错配开盘标签，
  // 也会把跨过缺口的 22 日窗口误当成有效窗口。截点外的个股日线不得扩展时间轴。
  if (index.length) {
    const dates = new Set(index.map(b => b.d));
    const gaps = [];
    for (const [d, bar] of byDay) {
      if (d > index[0].d && d < index.at(-1).d && !dates.has(d) && validBar(bar) && bar.v > 0) gaps.push({ d });
    }
    if (gaps.length) index = [...index, ...gaps].sort((a, b) => a.d.localeCompare(b.d));
  }
  return { index, aligned: index.map(b => byDay.get(b.d)) };
}

// 单独计算事后标签。盘中预测可能早于当日日线缺报，核对只需要随后两次开盘。
function outcomeAt(aligned, index, actions, i) {
  const entry = aligned[i + 1], exit = aligned[i + LAG];
  if (!validBar(entry) || !validBar(exit) || !validBar(index[i + 1]) || !validBar(index[i + LAG])
      || !(entry.v > 0 && exit.v > 0) || actions.has(entry.d) || actions.has(exit.d)) return null;
  const ret = (exit.o / entry.o - 1) * 100;
  return Number.isFinite(ret) ? { ret, knownBy: exit.d } : null;
}

// 即使一次传入完整序列，时点 i 也只能使用 i-3（标签在 i-1 开盘兑现）及更早的训练和验证行。
function walk({ bars, index: market, exDates = [], limit = 0.1, from = '', live = false, intraday = false }) {
  const actions = new Set(exDates);
  const { index, aligned } = align(bars, market);
  const rows = [], raw = [], verified = [], signals = new Map(), outcomes = new Map(), contexts = new Map();
  const n = index.length;
  const matured = (list, i, count) => {
    const end = Math.max(0, i - LAG);
    return list.slice(Math.max(0, end - count), end).filter(Boolean);
  };
  const fitAt = i => {
    const model = fit(matured(rows, i, TRAIN));
    if (model) model.calibration = calibration(matured(raw, i, CALIBRATE));
    return model;
  };
  const contextAt = (i, model) => ({ model, quality: check(matured(verified, i, TEST)),
    bars: aligned.slice(Math.max(0, i + 1 - LOOKBACK), i), index: index.slice(Math.max(0, i + 1 - LOOKBACK), i),
    exDates: [...actions], limit, previous: index[i - 1]?.d });
  for (let i = LOOKBACK - 1; i < n; i++) {
    const day = index[i].d;
    const f = features(aligned.slice(i + 1 - LOOKBACK, i + 1), index.slice(i + 1 - LOOKBACK, i + 1), actions, limit);
    const outcome = outcomeAt(aligned, index, actions, i);
    if (outcome) {
      if (f) rows[i] = { x: f.x, ...outcome };
      outcomes.set(day, outcome);
    }
    // 只回放预测范围及其所需的校准、验证窗口。训练、校准、验证分别应用标签成熟间隔。
    if (live && i < n - TEST - CALIBRATE - 2 * LAG) continue;
    const model = f || (intraday && day >= from) ? fitAt(i) : null;
    if (intraday && day >= from) contexts.set(day, contextAt(i, model));
    else if (!live && day >= from) signals.set(day, forecast(model, check(matured(verified, i, TEST)), f, true));
    if (rows[i] && model) {
      raw[i] = { ...predict(model, f, false), ret: rows[i].ret, knownBy: rows[i].knownBy, volPct: f.volPct };
      if (model.calibration) verified[i] = shrink(raw[i], model.calibration);
    }
  }
  if (!live) return { signals, outcomes, contexts };
  return contextAt(n, fitAt(n));
}

function update(context, bar, market) {
  if (!context || !bar || !market || !(context.previous < bar.d) || market.d !== bar.d) {
    return unavailable('行情或模型尚未就绪');
  }
  const f = features([...context.bars, bar], [...context.index, market], new Set(context.exDates), context.limit);
  return forecast(context.model, context.quality, f, true);
}

module.exports = { VERSION, INDEX, HISTORY, LABEL, LOOKBACK, TRAIN, CALIBRATE, TEST, LAG, MIN_TRAIN, MIN_CALIBRATE, MIN_TEST,
  walk, update, metrics, unavailable, validBar, align, outcomeAt };
