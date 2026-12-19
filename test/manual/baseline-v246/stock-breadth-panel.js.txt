'use strict';

// 同一账户的广度只由自己的名单计算，不把它放入跨账户共享的单股模型缓存。
const B = require('../../lib/quant/stock-breadth');
const Strategy = require('./stock-strategy');
const { intradayBar } = require('./ashare-history');

function replay({ stocks, index, from, events, snapshots, intraday, isStock }) {
  const start = index.findIndex(b => b.d >= from);
  const days = index.slice(Math.max(0, start - B.WARMUP)).map(b => b.d);
  const dated = snapshots ? require('./watch-history').membership(snapshots, days) : null;
  const eligible = item => isStock(item.secid) && item.ratio && item.name && !/^(N|C)|ST|退/i.test(item.name);
  const ids = items => new Set(items.filter(eligible).map(item => item.secid));
  const members = dated ? dated.map(m => m ? ids([...m.byId.values()]) : null) : Array(days.length).fill(ids(stocks));
  const histories = new Map();
  for (const stock of stocks) {
    const secid = stock.secid;
    const first = dated ? dated.find(m => m?.byId.has(secid))?.byId.get(secid) : stock;
    if (!first) continue;
    const actions = events.filter(e => e.secid === secid && e.exDate <= days.at(-1));
    histories.set(secid, B.history({ index, bars:stock.bars, from, events:actions,
      limit:stock.boardLimit ?? first.ratio, intraday }));
  }
  const panels = B.timeline(histories, days, from, members);
  const studies = new Map();
  for (const [id, history] of histories) {
    const signals = new Map(), contexts = new Map();
    for (const [day, panel] of panels) {
      const check = panel.checks.get(id);
      if (intraday) {
        const ctx = history.contexts.get(day);
        if (ctx) contexts.set(day, { ...ctx, breadthCheck:check });
      } else {
        signals.set(day, B.forecast(history.signals.get(day), history.inputs.get(day), panel.group, check));
      }
    }
    studies.set(id, { current:{ signals, contexts },
      study:{ signals:history.signals, outcomes:history.outcomes, contexts:history.contexts } });
  }
  return studies;
}

function stage(point, previous, context, check, quote, market, day, source) {
  point.previousPrediction = previous;
  point.check = check;
  point.input = previous?.ready
    ? B.single(previous, context, Strategy.snapshot(quote, day, source), intradayBar(market, day)) : null;
}

function minutes(series, sizes, times, rules, referenceUp) {
  for (let i = 0; i < sizes.length; i++) {
    const samples = series.map(s => s.samples[i]);
    for (let j = 0; j < times.length; j++) {
      const points = samples.map(s => s.points?.[j]).filter(p => p?.check);
      B.combine(points, sizes[i]);
    }
    for (const s of samples) {
      if (!s.active || !s.points) continue;
      const first = s.points.find(p => p?.prediction?.ready);
      s.prediction = first?.prediction;
      s.previousPrediction = first?.previousPrediction;
      s.referenceUp = referenceUp(first?.score, rules);
    }
  }
  for (const s of series) {
    if (!s.preview) continue;
    const points = s.samples.at(-1).points;
    const last = points?.findLastIndex(p => !!p?.prediction) ?? -1;
    s.preview.prediction = last < 0 ? B.invalid('当日分时数据不足') : points[last].prediction;
  }
}

function live(rows, models, day, previous) {
  const ids = new Set(rows.map(r => r.secid));
  const histories = new Map();
  let days;
  for (const id of ids) {
    const data = models?.get(id)?.breadth;
    if (data?.days?.at(-1) !== previous) continue;
    if (!days) days = [...data.days, day];
    histories.set(id, data);
  }
  const panel = days ? B.timeline(histories, days, day, days.map(() => ids)).get(day) : null;
  const points = rows.filter(r => r.previousPrediction);
  for (const r of points) r.check = panel?.checks.get(r.secid);
  B.combine(points, ids.size);
  for (const r of points) {
    if (r.previousPrediction.ready) r.previousUp = r.previousPrediction.up;
    delete r.previousPrediction;
  }
}

module.exports = { replay, stage, minutes, live };
