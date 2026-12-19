'use strict';

// 同一账户内，先对每只股票做原多周期计算，再按同一信号时点合并市场广度。
// 行情与已兑现的标签分开存放。未成交、次日停牌的股票也可以贡献当日广度。
const M = require('./stock-model');
const Multi = require('./stock-multi');
const VERSION = 'stock-breadth-3';
const PRIOR = .475;
const MIN_STOCKS = 10;
const WARMUP = M.TEST + M.LAG;
const clip = n => Math.max(-2, Math.min(2, n));
const round = n => Math.round(n * 1e6) / 1e6;
const invalid = reason => ({ ready:false, version:VERSION, reason });

function single(p, context, bar, index) {
  if (!p?.ready || p.version !== Multi.VERSION || !M.validBar(bar) || !M.validBar(index)
      || p.day !== bar.d || p.day !== index.d || !(context?.previous < p.day)
      || !(context.bars?.length >= 60 && context.index?.length >= 60)) return null;
  const { bars, index:market } = context;
  let high = bar.h, intra = 0, rising = 0;
  for (let i = 0; i < 60; i++) {
    const b = i ? bars.at(-i) : bar;
    high = Math.max(high, b.h);
    if (i < 5) intra += 100 * (b.c / b.o - 1);
    if (i < 10 && (i ? market.at(-i) : index).c > market.at(-i - 1).c) rising++;
  }
  const location = b => b.h > b.l ? (2 * b.c - b.h - b.l) / (b.h - b.l) : 0;
  const span = b => 100 * (b.h - b.l) / b.c;
  const vol = Math.max(.5, p.volPct);
  const range = (span(index) + span(market.at(-1))) / 2;
  // 各项为上涨概率的增量，每项限幅。单股过去 120 日的上涨频率只给 10% 权重，
  // 其余向介于开发样本频率与 50% 之间的固定先验收缩。
  const parts = [
    ['指数日内位置', -.015 * location(index)],
    ['指数距当日高点', .015 * clip((100 * (1 - index.c / index.h) - .65) / .65)],
    ['指数两日振幅', .015 * clip((range - 1.35) / .65)],
    ['指数二十日波动', .015 * clip((p.market.volPct - 1) / .5)],
    ['个股距六十日高点', .0075 * clip((100 * (1 - bar.c / high) - 15) / 10)],
    ['个股五日日内涨跌', -.0075 * clip(intra / (vol * Math.sqrt(5)))],
    ['个股日内位置', -.0075 * location(bar)],
    ['个股二十日波动', .0075 * clip((p.volPct - 2.5) / 1.25)],
    ['历史上涨频率', .1 * (p.base - PRIOR)],
  ];
  const own = parts.reduce((v, [,x]) => v + x, PRIOR);
  if (!Number.isFinite(own)) return null;
  return { day:p.day, own, parts, rising, above:p.cycle.ma20 > 0, positive:p.cycle.r60 > 0,
    surge:100 * (bar.c / bars.at(-1).c - 1) > vol };
}

function breadth(rows, size) {
  let above = 0, positive = 0, surge = 0;
  for (const row of rows) {
    above += Number(row.above);
    positive += Number(row.positive);
    surge += Number(row.surge);
  }
  const n = rows.length;
  const sufficient = n >= MIN_STOCKS && n >= size / 2;
  const effect = sufficient ? .015 * clip((surge / n - .15) / .15) + .0075 * clip((.5 - positive / n) / .25) : 0;
  return { n, size, above, positive, surge, sufficient, effect };
}

const probability = (input, group) => round(Math.min(.99, Math.max(.01, input.own + group.effect)));

function validate(rows) {
  const q = M.metrics(rows);
  const reason = q.n < M.MIN_TEST ? '增强版已兑现的短期验证不足'
    : q.brier >= Math.min(.25, q.baseBrier) ? '概率误差未优于中性和历史频率'
    : q.accuracy < Math.max(.5, q.baseline) ? '短期方向命中率不足' : '';
  return { ...q, through:rows.at(-1)?.knownBy || null, passed:!reason, reason };
}

function forecast(previous, input, group, quality) {
  if (!previous?.ready || previous.version !== Multi.VERSION || !input || !group || !quality
      || previous.day !== input.day || previous.through >= input.day || quality.through >= input.day) {
    return invalid(previous?.reason || '增强版历史或同一时点行情不完整');
  }
  const up = probability(input, group);
  const { n, size, above, positive, surge, sufficient, effect } = group;
  const drivers = [...input.parts, ['自选股广度', effect]]
    .map(([name, v]) => ({ name, effect:round(v * 100) }))
    .sort((a,b) => Math.abs(b.effect) - Math.abs(a.effect)).slice(0,3);
  const tilt = quality.passed ? round(clip((up - .5) * 20)) : 0;
  // 一日收益估计与十日情景空间沿用原模型。只更换方向概率、排序和风险开关。
  return { ...previous, version:VERSION, up, drivers, quality, cycle:{ ...previous.cycle, tilt },
    breadth:{ n, size, above, positive, surge, sufficient, rising:input.rising, effect:round(effect) } };
}

// 为每个证券保存收盘时的输入。盘中只缓存昨日及以前的历史，不能混用收盘值。
// 这里取原模型当日开盘前的上下文，复用其逐日训练、除权衔接和缺报隔离。
function history({ bars, index:market, events = [], limit, from, intraday = false, live = false }) {
  const exDates = events.map(e => e.exDate);
  const { index, aligned } = M.align(bars, market);
  const start = live ? index.length : index.findIndex(b => b.d >= from);
  const first = Math.max(0, start - WARMUP);
  const { contexts } = Multi.walk({ bars, index, events, exDates, limit,
    from:index[first]?.d || '', intraday:true });
  const inputs = new Map(), outcomes = new Map(), signals = new Map();
  const actions = new Set(exDates);
  for (let i = first; i < index.length; i++) {
    const bar = aligned[i], m = index[i], day = m.d;
    const outcome = M.outcomeAt(aligned, index, actions, i);
    if (outcome) outcomes.set(day, outcome);
    const ctx = contexts.get(day);
    const p = actions.has(day) ? { ready:false, version:Multi.VERSION, reason:'登记除权日，暂停模型信号' }
      : Multi.update(ctx, bar, m);
    const raw = single(p, ctx, bar, m);
    if (raw) {
      const input = { ...raw, base:p.base, expected:p.expected };
      if (live || day < from) delete input.parts;
      inputs.set(day, input);
    }
    if (!live && day >= from) signals.set(day, p);
    if (!intraday || day < from) contexts.delete(day);
  }
  return { inputs, outcomes, signals, contexts };
}

// 所有证券共享交易日坐标。先在每个历史日按当日名单合并，再对每只证券滚动核对。
// 第 i 行最后一条可用判断是 i-3，它的实际收益至迟在 i-1 开盘兑现。
// 未来是否有开盘价、是否成交，均不能影响当日参与广度的证券集合。
function timeline(histories, days, from, members) {
  const panels = new Map();
  const tests = new Map(Array.from(histories.keys(), id => [id, []]));
  for (let i = 0; i < days.length; i++) {
    const day = days[i], active = members[i];
    const rows = [];
    if (active) for (const id of active) {
      const input = histories.get(id)?.inputs.get(day);
      if (input) rows.push(input);
    }
    const group = breadth(rows, active?.size || 0);
    if (day >= from) {
      const checks = new Map();
      const end = Math.max(0, i - M.LAG);
      for (const [id, observations] of tests) {
        const past = observations.slice(Math.max(0, end - M.TEST), end).filter(x => x && x.knownBy < day);
        checks.set(id, validate(past));
      }
      panels.set(day, { group, checks });
    }
    if (active) for (const id of active) {
      const record = histories.get(id), input = record?.inputs.get(day);
      const outcome = record?.outcomes.get(day);
      if (input && outcome) tests.get(id)[i] = { up:probability(input, group), base:input.base,
        expected:input.expected, ret:outcome.ret, knownBy:outcome.knownBy };
    }
  }
  return panels;
}

// 盘中实时扫描与分时回测先算单股，再对同一批快照合并。临时字段不进入成交或持久化。
function combine(points, size) {
  const group = breadth(points.map(p => p.input).filter(Boolean), size);
  for (const p of points) {
    p.prediction = forecast(p.previousPrediction, p.input, group, p.check);
    delete p.input;
    delete p.check;
  }
}

module.exports = { VERSION, PRIOR, MIN_STOCKS, WARMUP, single, breadth, history, timeline, forecast, combine, invalid };
