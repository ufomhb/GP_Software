'use strict';

// 多周期信号把一天的方向判断与组合的持有期分开。短期概率仅在通过逐日检验后调整排序。
// 中期行情、交易成本和账户风险另行判断，预测模块不读取账户。
const M = require('./stock-model');
const VERSION = 'stock-multi-2';
const HORIZON = 10;
const LONG = 120;
const WINDOW = 60;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = v => Math.round(1e6 * v) / 1e6;
const invalid = reason => ({ ready: false, version: VERSION, reason });
const scale = v => Math.max(.5, v);
const z = v => clamp(v, -2, 2);
const signals = ['指数日内位置', '指数当日波动', '个股五日日内涨跌', '相对指数六十日涨幅', '短期波动变化'];

function profile(bars, stock, actions, limit) {
  if (bars.length < WINDOW + 1) return null;
  const last = bars.at(-1);
  let energy = 0, e20 = 0, e10 = 0, intraday = 0, avg20 = 0, avg60 = 0;
  const length = stock ? Math.min(LONG, bars.length - 1) : WINDOW;
  let longValid = length === LONG;
  for (let age = 0; age <= length; age++) {
    const b = bars.at(-age - 1);
    if (!M.validBar(b) || (stock && (!Number.isFinite(b.v) || b.v <= 0))) {
      if (age <= WINDOW) return null;
      longValid = false;
      break;
    }
    if (age === length) break;
    const prev = bars.at(-age - 2);
    if (!prev || !(prev.c > 0) || (stock && (actions.has(b.d) || Math.abs(b.c - prev.c) > limit * prev.c + .0051))) {
      if (age < WINDOW) return null;
      longValid = false;
      break;
    }
    if (age >= WINDOW) continue;
    const square = (100 * (b.c / prev.c - 1)) ** 2;
    energy += square;
    avg60 += b.c;
    if (age < 20) { e20 += square; avg20 += b.c; }
    if (age < 10) e10 += square;
    if (age < 5) intraday += 100 * (b.c / b.o - 1);
  }
  const ret = days => 100 * (last.c / bars.at(-days - 1).c - 1);
  return {
    r5: ret(5), r20: ret(20), r60: ret(60), r120: longValid ? ret(LONG) : null,
    a20: 100 * (last.c / (avg20 / 20) - 1), a60: 100 * (last.c / (avg60 / 60) - 1),
    v10: Math.sqrt(e10 / 10), v20: Math.sqrt(e20 / 20), v60: Math.sqrt(energy / 60),
    day5: intraday / 5, r1: ret(1),
    position: last.h === last.l ? 0 : (2 * last.c - last.l - last.h) / (last.h - last.l),
  };
}

function factors(bars, index, actions, limit) {
  // 过去 22 日须连续。更早的停牌留在交易日坐标中，个股收益使用其自身交易日。
  for (let j = 1; j <= M.LOOKBACK; j++) if (!bars.at(-j) || bars.at(-j).d !== index.at(-j)?.d) return null;
  const f = profile(bars, true, actions, limit);
  const m = profile(index, false);
  if (!(f?.v20 > 0 && f.v10 > 0 && f.v60 > 0 && m?.v20 > 0)) return null;
  const parts = [-m.position, -.5 * z(m.r1 / scale(m.v20)), -.5 * z(f.day5 * Math.sqrt(5) / scale(f.v20)),
    -.3 * z((f.r60 - m.r60) / (Math.sqrt(60) * scale(f.v60))), .4 * z(2 * Math.log(f.v10 / f.v60))];
  if (!parts.every(Number.isFinite)) return null;
  return { f, m, day: bars.at(-1).d, price: bars.at(-1).c, parts, score: parts.reduce((s,v) => s + v, 0) };
}

// 以弱正相关为先验的一维岭回归。截距向中性概率收缩，限制小样本的过度自信。
// 收益以当时的波动为单位，独立拟合，不用次日收益估算十日盈亏。
function fit(rows) {
  const n = rows.length;
  if (n < M.MIN_TRAIN) return null;
  let hits = 0, avg = 0, normalized = 0;
  for (const r of rows) { hits += Number(r.ret > 0); avg += r.x; normalized += r.y; }
  if (!hits || hits === n) return null;
  const base = hits / n;
  avg /= n;
  normalized /= n;
  let xx = 0, xy = 0, xr = 0;
  for (const r of rows) {
    const x = r.x - avg;
    xx += x * x;
    xy += x * (Number(r.ret > 0) - base);
    xr += x * (r.y - normalized);
  }
  const penalty = 4 * n;
  return { n, base, center: avg / 2, mean: normalized / 4,
    slope: clamp((xy + penalty * .025) / (xx + penalty), 0, .05),
    returns: clamp(xr / (xx + penalty), -.1, .1), through: rows.at(-1).knownBy };
}

function estimate(model, input) {
  const x = input.score - model.center;
  return {
    up: round(clamp((model.base + .5) / 2 + x * model.slope, .01, .99)),
    expected: round((model.mean + model.returns * x) * scale(input.f.v20)), base: round(model.base),
  };
}

function validate(rows) {
  const q = M.metrics(rows);
  const reason = q.n < M.MIN_TEST ? '短期样本外验证不足'
    : q.brier >= Math.min(.25, q.baseBrier) ? '短期概率误差未优于中性和历史频率'
    : q.accuracy < Math.max(.5, q.baseline) ? '短期方向命中率不足' : '';
  return { ...q, through: rows.at(-1)?.knownBy || null, passed: !reason, reason };
}

function forecast(context, input) {
  if (!input) return invalid('近期量价、指数或交易日期异常，或跨登记除权');
  const { model, quality } = context;
  if (!model || quality.n < M.MIN_TEST) return invalid('训练或样本外核对次数不足');
  const { f, m, day } = input;
  if (model.through >= day || quality.through >= day) return invalid('训练或验证时间越界');
  const p = estimate(model, input);
  // 用近 20 / 60 日指数趋势与个股相对落后幅度估计十日情景空间。
  // 这是成本筛选用的假设情景，不是概率模型的预期收益。限制在一倍十日波动内。
  const trend = Math.max(0, m.a20 * HORIZON / 20, m.a60 * HORIZON / 60);
  const catchUp = Math.max(0, (m.r60 - f.r60) * HORIZON / (2 * WINDOW));
  const room = Math.min(trend + catchUp, Math.sqrt(HORIZON) * f.v20);
  const rank = -(f.r60 + .5 * (f.r120 ?? f.r60)) / scale(f.v60);
  const tilt = quality.passed ? clamp((p.up - .5) * 20, -2, 2) : 0;
  const market = { pct: round(m.r1), ma20: round(m.a20), ma60: round(m.a60), volPct: round(m.v20),
    stress: m.a20 < 0 && m.r1 < -1.5 * scale(m.v20), active: m.a20 > 0 || m.a60 > 0 };
  const cycle = { price: input.price, r5: round(f.r5), r20: round(f.r20), r60: round(f.r60), r120: f.r120 == null ? null : round(f.r120),
    ma20: round(f.a20), vol60: round(f.v60), trend: round(trend), catchUp: round(catchUp),
    room: round(room), horizon: HORIZON, rank: round(rank), tilt: round(tilt) };
  const drivers = input.parts.map((v,i) => ({ name:signals[i], effect:round(100 * v * model.slope) }))
    .sort((a,b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0,3);
  return { ready:true, version:VERSION, day, ...p, quality, samples:model.n, through:model.through,
    volPct:round(f.v20), drivers, market, cycle };
}

// 除权日收盘后才把特征窗口中的旧价格换算到新基准。不改行情、原有信号或已缓存的
// 分时上下文。只处理单一、可核对的现金分红和无偿送转，配股、停牌和冲突记录保持隔离。
function rebase(history, previous, event, limit) {
  const today = history.at(-1), last = history.at(-2);
  if (!event || !M.validBar(today) || !M.validBar(last) || !(today.v > 0 && last.v > 0)
      || previous !== last.d || today.d !== event.exDate || (event.recordDate && event.recordDate !== previous)) return false;
  const cash = event.cashPerShare ?? 0, bonus = event.shareRatio ?? 0;
  if (![cash,bonus].every(v => Number.isFinite(v) && v >= 0) || !(cash + bonus > 0) || cash >= last.c) return false;
  const reference = (last.c - cash) / (1 + bonus / 10);
  if (!(reference > 0) || today.h > reference * (1 + limit) + .011 || today.l < reference * (1 - limit) - .011) return false;
  const factor = reference / last.c;
  for (let i = Math.max(0,history.length - LONG - 1); i < history.length - 1; i++) {
    const b = history[i];
    history[i] = { ...b, c:b.c * factor, o:b.o * factor, h:b.h * factor, l:b.l * factor };
  }
  return true;
}

// 信号日 i 的最后可用标签来自 i-3，入场在 i-2 的开盘，兑现于 i-1 的开盘。
// 盘中与日线回放共用此函数。盘中只缓存昨日及更早的历史，实时快照由 update 补入。
function walk({ bars, index: market, exDates = [], events = [], limit = .1, from = '', live = false, intraday = false }) {
  const { index, aligned } = M.align(bars, market);
  const byDay = new Map();
  for (const e of events) byDay.set(e.exDate, byDay.has(e.exDate) ? null : e);
  const actions = new Set([...exDates,...byDay.keys()]);
  const unresolved = new Set(actions);
  let interrupted = false;
  const rows = [], tested = [], history = [], signals = new Map(), contexts = new Map();
  const past = (arr, i, n) => arr.slice(Math.max(0, i - 2 - n), Math.max(0, i - 2)).filter(Boolean);
  const context = (i, model) => ({
    version: VERSION, model, quality: validate(past(tested, i, M.TEST)), limit, exDates:[...unresolved],
    previous:index[i - 1]?.d, bars:history.slice(-LONG), index:index.slice(Math.max(0, i - WINDOW), i),
  });
  for (let i = 0; i < index.length; i++) {
    const day = index[i].d;
    const model = i >= WINDOW + M.MIN_TRAIN + 2 ? fit(past(rows, i, M.TRAIN)) : null;
    if (intraday && day >= from) contexts.set(day, context(i, model));
    if (aligned[i]) {
      if (interrupted) unresolved.add(day);
      interrupted = false;
      history.push(aligned[i]);
    } else if (actions.has(day)) interrupted = true;
    // 当天信号及横跨除权日的训练标签始终不用。衔接仅对下一交易日起的特征生效。
    if (actions.has(day)) {
      if (aligned[i] && rebase(history,index[i-1]?.d,byDay.get(day),limit)) unresolved.delete(day);
      if (!live && !intraday && day >= from) signals.set(day,invalid('登记除权日，暂停模型信号'));
      continue;
    }
    if (i < WINDOW) continue;
    const input = factors(history, index.slice(i - WINDOW, i + 1), unresolved, limit);
    if (!live && !intraday && day >= from) {
      signals.set(day, forecast({ model, quality:validate(past(tested, i, M.TEST)) }, input));
    }
    const a = aligned[i + 1], b = aligned[i + 2];
    if (!input || !M.validBar(a) || !M.validBar(b) || !(a.v > 0 && b.v > 0) || actions.has(a.d) || actions.has(b.d)
        || !M.validBar(index[i + 1]) || !M.validBar(index[i + 2])) continue;
    const ret = 100 * (b.o / a.o - 1);
    if (!Number.isFinite(ret)) continue;
    rows[i] = { x:input.score, y:clamp(ret / scale(input.f.v20), -3, 3), ret, knownBy:b.d };
    if (model) tested[i] = { ...estimate(model, input), ret, knownBy:b.d };
  }
  return live ? context(index.length, fit(past(rows, index.length, M.TRAIN))) : { signals, contexts };
}

function update(context, bar, market) {
  if (context?.version !== VERSION || !bar || !market || !(context.previous < bar.d) || bar.d !== market.d) {
    return invalid('行情或多周期模型尚未就绪');
  }
  return forecast(context, factors([...context.bars, bar], [...context.index, market], new Set(context.exDates), context.limit));
}

module.exports = { VERSION, HORIZON, walk, update };
