'use strict';

// 盘中前瞻检验独立于日线回放。不管一天扫描多少次，每个证券每日只登记第一条有效预测。
// 后续交易日取得两次完整开盘价才核对。按日压缩已完成记录，避免每分钟重复写入整段历史。
const Model = require('../../lib/quant/stock-model');
const { completed } = require('./stock-training');
const A = require('./paper-automation');

// 评分线之间没有方向判断。只在同股、同时点、同一兑现区间比较，不把观望判成看跌。
function referenceUp(score, rules) {
  if (!rules || !Number.isFinite(score)) return null;
  if (score >= rules.buyScore) return true;
  if (score <= rules.sellScore) return false;
  return null;
}

function matched(rows) {
  const result = { n: 0, modelHits: 0, ruleHits: 0, modelOnly: 0, ruleOnly: 0 };
  for (const r of rows) {
    if (typeof r.referenceUp !== 'boolean' || !Number.isFinite(r.ret) || !Number.isFinite(r.up)) continue;
    const model = (r.up > .5) === (r.ret > 0);
    const rule = r.referenceUp === (r.ret > 0);
    result.n++;
    result.modelHits += Number(model);
    result.ruleHits += Number(rule);
    result.modelOnly += Number(model && !rule);
    result.ruleOnly += Number(!model && rule);
  }
  return result;
}

const compare = rows => ({ all: matched(rows), passed: matched(rows.filter(r => r.passed)) });

function mergeComparison(comparisons) {
  const result = compare([]);
  for (const group of comparisons) if (group) {
    for (const key of ['all', 'passed']) for (const field of Object.keys(result[key])) {
      result[key][field] += group[key][field];
    }
  }
  return result;
}

function advance(prior, { day, rows, histories, corporate, holidays, rules }) {
  const state = prior?.version === Model.VERSION ? prior : {};
  const settled = new Map((state.settled || []).map(batch => [batch.day, batch]));
  const pending = [];
  const off = new Set(holidays);
  const cache = new Map();
  const barsFor = id => {
    if (!cache.has(id)) cache.set(id, completed(histories.get(id), day, off));
    return cache.get(id);
  };
  const previous = A.prevTradingDay(day, off);
  const today = [];
  for (const batch of state.pending || []) {
    if (batch.day === day) { today.push(...batch.items); continue; }
    const index = barsFor(Model.INDEX);
    const i = index.findIndex(b => b.d === batch.day);
    const entry = index[i + 1]?.d, end = index[i + 2]?.d;
    const mature = index.at(-1)?.d === previous && i >= 0 && !!end;
    const expired = batch.day < A.dateAddDays(day, -21);
    if (!mature && !expired) { pending.push(batch); continue; }
    const observed = [], waiting = [];
    if (mature) for (const record of batch.items) {
      const bars = barsFor(record.secid);
      if (bars.at(-1)?.d !== previous) {
        if (!expired) waiting.push(record);
        continue;
      }
      const a = bars.find(b => b.d === entry), b = bars.find(b => b.d === end);
      if (!Model.validBar(a) || !Model.validBar(b) || !(a.v > 0 && b.v > 0)
          || corporate.some(e => e.secid === record.secid && (e.exDate === entry || e.exDate === end))) continue;
      observed.push({ ...record, ret: 100 * (b.o / a.o - 1) });
    }
    // 逐只核对，单只停牌、移出自选或还没预热不会拖住同日其他股票，也不重复计数。
    if (waiting.length) pending.push({ day: batch.day, items: waiting });
    if (waiting.length === batch.items.length) continue;
    const old = settled.get(batch.day);
    const merge = (prior, rows) => combine([prior, Model.metrics(rows, false)].filter(Boolean), false);
    settled.set(batch.day, { day: batch.day, end: old?.end || (mature ? end : null),
      excluded: (old?.excluded || 0) + batch.items.length - observed.length - waiting.length,
      comparison: mergeComparison([old?.comparison, compare(observed)]),
      all: merge(old?.all, observed), passed: merge(old?.passed, observed.filter(r => r.passed)) });
  }
  const seen = new Set(today.map(r => r.secid));
  for (const { secid, prediction: p, quoteAt, score } of rows) {
    if (seen.has(secid) || !p?.ready || p.version !== Model.VERSION || p.day !== day) continue;
    seen.add(secid);
    today.push({ secid, at: quoteAt, up: p.up, base: p.base, expected: p.expected, passed: p.quality.passed,
      referenceUp: referenceUp(score, rules) });
  }
  if (today.length) pending.push({ day, items: today });
  return { version: Model.VERSION, pending, settled: [...settled.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-60) };
}

function combine(list, rounded = true) {
  const result = Model.metrics([]);
  result.n = list.reduce((s, v) => s + v.n, 0);
  if (result.n) for (const key of Object.keys(result)) {
    if (key === 'n') continue;
    const avg = list.reduce((s, v) => s + v.n * v[key], 0) / result.n;
    result[key] = rounded ? Math.round(avg * 1e6) / 1e6 : avg;
  }
  return result;
}

function summary(state) {
  if (state?.version !== Model.VERSION) return null;
  const days = state.settled;
  return { version: state.version, days: days.length, from: days[0]?.day, to: days.at(-1)?.day,
    pending: state.pending.reduce((n, batch) => n + batch.items.length, 0),
    excluded: days.reduce((n, d) => n + d.excluded, 0),
    comparison: mergeComparison(days.map(d => d.comparison)),
    all: combine(days.map(d => d.all)), passed: combine(days.map(d => d.passed)) };
}

module.exports = { advance, summary, compare, referenceUp };
