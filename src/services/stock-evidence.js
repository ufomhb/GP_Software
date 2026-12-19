'use strict';

// 盘中前瞻检验独立于日线回放。不管一天扫描多少次，每个证券每日只登记第一条有效预测。
// 后续交易日取得两次完整开盘价才核对。按日压缩已完成记录，避免每分钟重复写入整段历史。
const Model = require('../../lib/quant/stock-model');
const { completed } = require('./stock-training');
const A = require('./paper-automation');

function advance(prior, { day, rows, histories, corporate, holidays }) {
  const state = prior?.version === Model.VERSION ? prior : {};
  const settled = [...(state.settled || [])];
  const pending = [];
  const off = new Set(holidays);
  const index = completed(histories.get(Model.INDEX), day, off);
  const previous = A.prevTradingDay(day, off);
  const today = [];
  for (const batch of state.pending || []) {
    if (batch.day === day) { today.push(...batch.items); continue; }
    const i = index.findIndex(b => b.d === batch.day);
    const entry = index[i + 1]?.d, end = index[i + 2]?.d;
    const mature = index.at(-1)?.d === previous && i >= 0 && !!end;
    const expired = batch.day < A.dateAddDays(day, -21);
    if (!mature && !expired) { pending.push(batch); continue; }
    const observed = [];
    let warming = false;
    if (mature) for (const record of batch.items) {
      const bars = completed(histories.get(record.secid), day, off);
      if (bars.at(-1)?.d !== previous) { warming = true; continue; }
      const a = bars.find(b => b.d === entry), b = bars.find(b => b.d === end);
      if (!Model.validBar(a) || !Model.validBar(b) || !(a.v > 0 && b.v > 0)
          || corporate.some(e => e.secid === record.secid && (e.exDate === entry || e.exDate === end))) continue;
      observed.push({ ...record, ret: 100 * (b.o / a.o - 1) });
    }
    // 一轮可能只预热了部分持仓。缺报时先等后续取数，最终明确列作未核对。
    if (warming && !expired) { pending.push(batch); continue; }
    settled.push({ day: batch.day, end: mature ? end : null, excluded: batch.items.length - observed.length,
      all: Model.metrics(observed), passed: Model.metrics(observed.filter(r => r.passed)) });
  }
  const seen = new Set(today.map(r => r.secid));
  for (const { secid, prediction: p, quoteAt } of rows) {
    if (seen.has(secid) || !p?.ready || p.version !== Model.VERSION || p.day !== day) continue;
    seen.add(secid);
    today.push({ secid, at: quoteAt, up: p.up, base: p.base, expected: p.expected, passed: p.quality.passed });
  }
  if (today.length) pending.push({ day, items: today });
  return { version: Model.VERSION, pending, settled: settled.sort((a, b) => a.day.localeCompare(b.day)).slice(-60) };
}

function combine(list) {
  const result = Model.metrics([]);
  result.n = list.reduce((s, v) => s + v.n, 0);
  if (result.n) for (const key of Object.keys(result)) {
    if (key !== 'n') result[key] = list.reduce((s, v) => s + v.n * v[key], 0) / result.n;
  }
  return result;
}

function summary(state) {
  if (state?.version !== Model.VERSION) return null;
  const days = state.settled;
  return { version: state.version, days: days.length, from: days[0]?.day, to: days.at(-1)?.day,
    pending: state.pending.reduce((n, batch) => n + batch.items.length, 0),
    excluded: days.reduce((n, d) => n + d.excluded, 0),
    all: combine(days.map(d => d.all)), passed: combine(days.map(d => d.passed)) };
}

module.exports = { advance, summary };
