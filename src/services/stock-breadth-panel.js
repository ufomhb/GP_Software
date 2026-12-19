'use strict';

// 同一账户的广度只由自己的名单计算，不把它放入跨账户共享的单股模型缓存。
const B = require('../../lib/quant/stock-breadth');
const Trend = require('../../lib/quant/stock-trend');
const Strategy = require('./stock-strategy');
const { intradayBar } = require('./ashare-history');

function replay({ stocks, index, from, events, snapshots, intraday, isStock, trend = false }) {
  const start = index.findIndex(b => b.d >= from);
  const days = index.slice(Math.max(0, start - B.WARMUP)).map(b => b.d);
  const dated = snapshots ? require('./watch-history').membership(snapshots, days) : null;
  const eligible = item => isStock(item.secid) && item.ratio && item.name && !/^(N|C)|ST|退/i.test(item.name);
  const ids = items => new Set(items.filter(eligible).map(item => item.secid));
  const members = dated ? dated.map(m => m ? ids([...m.byId.values()]) : null) : Array(days.length).fill(ids(stocks));
  const histories = new Map();
  const adjusted = new Map();
  for (const stock of stocks) {
    const secid = stock.secid;
    const first = dated ? dated.find(m => m?.byId.has(secid))?.byId.get(secid) : stock;
    if (!first) continue;
    const actions = events.filter(e => e.secid === secid && e.exDate <= days.at(-1));
    histories.set(secid, B.history({ index, bars:stock.bars, from, events:actions,
      limit:stock.boardLimit ?? first.ratio, intraday }));
    if (trend) adjusted.set(secid, Trend.history(histories.get(secid),stock.bars,index));
  }
  const panels = B.timeline(histories, days, from, members);
  const checks = trend ? B.timeline(adjusted,days,from,members) : null;
  const studies = new Map();
  for (const [id, history] of histories) {
    const signals = new Map(), contexts = new Map(), previous = new Map();
    for (const [day, panel] of panels) {
      const check = panel.checks.get(id);
      const trendCheck = checks?.get(day)?.checks.get(id);
      if (intraday) {
        const ctx = history.contexts.get(day);
        if (ctx) contexts.set(day, { ...ctx, breadthCheck:check, ...(trend ? {trendCheck} : {}) });
      } else {
        const multi = history.signals.get(day), input = history.inputs.get(day);
        const prior = B.forecast(multi,input,panel.group,check);
        if (trend) previous.set(day,prior);
        signals.set(day, trend ? Trend.forecast(multi,input,panel.group,trendCheck,adjusted.get(id).changes.get(day),prior) : prior);
      }
    }
    studies.set(id, { current:{ signals, contexts },
      study:{ signals:trend ? previous : history.signals, outcomes:history.outcomes, contexts:history.contexts },
      ...(trend ? {original:history.signals} : {}) });
  }
  return studies;
}

function stage(point, previous, context, check, quote, market, day, source, trend = !!context?.trendCheck) {
  point.previousPrediction = previous;
  point.check = check;
  const bar = previous?.ready ? Strategy.snapshot(quote,day,source) : null;
  const index = previous?.ready ? intradayBar(market,day) : null;
  point.input = previous?.ready ? B.single(previous,context,bar,index) : null;
  if (trend) {
    point.trendChange = Trend.snapshot(context,bar,index);
    point.trendCheck = context?.trendCheck;
  }
}

function combine(points,size,trend) {
  if (!trend) return B.combine(points,size);
  const group = B.breadth(points.map(p=>p.input).filter(Boolean),size);
  for (const p of points) {
    const multi = p.previousPrediction;
    const prior = B.forecast(multi,p.input,group,p.check);
    p.prediction = Trend.forecast(multi,p.input,group,p.trendCheck,p.trendChange,prior);
    p.originalPrediction = multi;
    p.previousPrediction = prior;
    delete p.check;
    delete p.input;
    delete p.trendChange;
    delete p.trendCheck;
  }
}

function minutes(series, sizes, times, rules, referenceUp) {
  for (let i = 0; i < sizes.length; i++) {
    const samples = series.map(s => s.samples[i]);
    for (let j = 0; j < times.length; j++) {
      const points = samples.map(s => s.points?.[j]).filter(p => p?.check);
      combine(points, sizes[i], Strategy.trend(rules));
    }
    for (const s of samples) {
      if (!s.active || !s.points) continue;
      const first = s.points.find(p => p?.prediction?.ready);
      s.prediction = first?.prediction;
      s.previousPrediction = first?.previousPrediction;
      if (Strategy.trend(rules)) s.originalPrediction = first?.originalPrediction;
      s.referenceUp = referenceUp(first?.score, rules);
    }
  }
  for (const s of series) {
    if (!s.preview) continue;
    const points = s.samples.at(-1).points;
    const last = points?.findLastIndex(p => !!p?.prediction) ?? -1;
    s.preview.prediction = last < 0 ? (Strategy.trend(rules) ? Trend : B).invalid('当日分时数据不足') : points[last].prediction;
  }
}

function live(rows, models, day, previous, trend = false) {
  const ids = new Set(rows.map(r => r.secid));
  const histories = new Map();
  const adjusted = new Map();
  let days;
  for (const id of ids) {
    const data = models?.get(id)?.breadth;
    if (data?.days?.at(-1) !== previous) continue;
    if (!days) days = [...data.days, day];
    histories.set(id, data);
    if (trend && data.trend) adjusted.set(id,data.trend);
  }
  const panel = days ? B.timeline(histories, days, day, days.map(() => ids)).get(day) : null;
  const checks = trend && days ? B.timeline(adjusted,days,day,days.map(()=>ids)).get(day) : null;
  const points = rows.filter(r => r.previousPrediction);
  for (const r of points) {
    r.check = panel?.checks.get(r.secid);
    if (trend) r.trendCheck = checks?.checks.get(r.secid);
  }
  combine(points, ids.size, trend);
  for (const r of points) {
    if (r.previousPrediction.ready) r.previousUp = r.previousPrediction.up;
    delete r.previousPrediction;
    delete r.originalPrediction;
  }
}

module.exports = { replay, stage, minutes, live };
