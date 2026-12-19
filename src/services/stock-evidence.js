'use strict';

// 盘中前瞻检验独立于日线回放。不管一天扫描多少次，每个证券每日只登记第一条有效预测。
// 后续交易日取得两次完整开盘价才核对。按日压缩已完成记录，避免每分钟重复写入整段历史。
const Model = require('../../lib/quant/stock-model');
const { completed } = require('./stock-training');
const A = require('./paper-automation');
const Strategy = require('./stock-strategy');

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

// 同日的股票共享市场波动。以连续 5 个核对日为一组进行配对循环区块重采样，
// 保留同日所有股票及各日实际样本数。固定随机序列，便于复核同一份报告。
function uncertainty(days) {
  const block = 5, repeats = 2000, minDays = 30;
  function estimate(group) {
    const pairs = days.map(d => d.comparison?.[group] || { n: 0, modelHits: 0, ruleHits: 0 });
    const active = pairs.filter(p => p.n > 0).length;
    const count = pairs.reduce((n, p) => n + p.n, 0);
    const diff = pairs.reduce((n, p) => n + p.modelHits - p.ruleHits, 0);
    const round = x => Math.round(1e6 * x) / 1e6;
    const value = { days: active, delta: count ? round(diff / count) : null, low: null, high: null };
    if (active < minDays) return value;
    let seed = 20261219;
    const draws = [];
    for (let i = 0; i < repeats; i++) {
      let n = 0, diff = 0;
      for (let k = 0; k < pairs.length; k += block) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const start = Math.floor(seed / 4294967296 * pairs.length);
        for (let j = 0; j < block && k + j < pairs.length; j++) {
          const p = pairs[(start + j) % pairs.length];
          n += p.n;
          diff += p.modelHits - p.ruleHits;
        }
      }
      if (n) draws.push(diff / n);
    }
    if (draws.length < repeats * .95) return value;
    draws.sort((a, b) => a - b);
    return { ...value, low: round(draws[Math.floor(draws.length * .025)]),
      high: round(draws[Math.ceil(draws.length * .975) - 1]) };
  }
  return { block, repeats, minDays, all: estimate('all'), passed: estimate('passed') };
}

function mergeComparison(comparisons) {
  const result = compare([]);
  for (const group of comparisons) if (group) {
    for (const key of ['all', 'passed']) for (const field of Object.keys(result[key])) {
      result[key][field] += group[key][field];
    }
  }
  return result;
}

// 用相同的标的、信号时间与兑现结果比较。三方对照排除技术评分没有方向的部分。
// 按实际涨 / 未涨分别计数，避免靠多数类掩盖另一方向的漏判。
function tally(rows, probability) {
  const v = { n:0, up:0, predictedUp:0, hitUp:0, hitOther:0, squared:0 };
  for (const row of rows) {
    const p = probability(row);
    const y = Number(row.ret > 0);
    v.n++;
    v.up += y;
    v.predictedUp += Number(p > .5);
    v.hitUp += Number(y && p > .5);
    v.hitOther += Number(!y && p <= .5);
    v.squared += (p - y) ** 2;
  }
  return v;
}

function panel(rows) {
  const pair = rows.filter(r => Number.isFinite(r.previousUp));
  const common = pair.filter(r => typeof r.referenceUp === 'boolean');
  const current = r => r.up, previous = r => r.previousUp;
  return {
    model:tally(pair, current), previous:tally(pair, previous),
    commonModel:tally(common, current), commonPrevious:tally(common, previous),
    commonScore:tally(common, r => Number(r.referenceUp)),
  };
}

function mergePanels(panels) {
  const out = panel([]);
  for (const item of panels) if (item) {
    for (const [key, counts] of Object.entries(out)) for (const k of Object.keys(counts)) counts[k] += item[key][k];
  }
  return out;
}

function panelIntervals(panels) {
  const hits = p => p.hitUp + p.hitOther;
  const compareTo = key => uncertainty(panels.filter(p => p?.model.n).map(p => ({
    comparison:{all:{ n:p.commonModel.n, modelHits:hits(p.commonModel), ruleHits:hits(p[key]) }},
  }))).all;
  return { previous:compareTo('commonPrevious'), control:compareTo('commonScore') };
}

function rates(panel) {
  const round = x => Math.round(1e6 * x) / 1e6;
  const out = {};
  for (const [k, { n, up, predictedUp, hitUp, hitOther, squared }] of Object.entries(panel)) {
    const other = n - up;
    out[k] = { n, up, predictedUp, hitUp, hitOther,
      accuracy:n ? round((hitUp + hitOther) / n) : null,
      balanced:up && other ? round((hitUp / up + hitOther / other) / 2) : null,
      brier:n && k !== 'commonScore' ? round(squared / n) : null };
  }
  return out;
}

function advance(prior, { day, rows, histories, corporate, holidays, rules }) {
  const version = Strategy.version(rules);
  const state = prior?.version === version ? prior : {};
  const settled = new Map((state.settled || []).map(batch => [batch.day, batch]));
  const pending = [], recent = [...(state.recent || [])];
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
    const mature = index.at(-1)?.d === previous && i >= 0 && Model.validBar(index[i + 1]) && Model.validBar(index[i + 2]);
    const expired = batch.day < A.dateAddDays(day, -21);
    if (!mature && !expired) { pending.push(batch); continue; }
    const observed = [], waiting = [];
    for (const record of batch.items) {
      const bars = mature ? barsFor(record.secid) : [];
      // 指数少报一日不能将个股开盘对照顺延。保留原记录等行情补齐，超期后单列。
      const displaced = bars.some(b => b.d > batch.day && b.d < end && b.d !== entry && b.v > 0 && Model.validBar(b));
      const ready = bars.at(-1)?.d === previous && !displaced;
      if (!ready && !expired) { waiting.push(record); continue; }
      const a = bars.find(b => b.d === entry), b = bars.find(b => b.d === end);
      const reason = displaced ? '指数交易日缺报超期' : !ready ? '历史缺报超期'
        : corporate.some(e => e.secid === record.secid && (e.exDate === entry || e.exDate === end)) ? '跨登记除权日'
        : !Model.validBar(a) || !Model.validBar(b) || !(a.v > 0 && b.v > 0) ? '停牌或开盘价缺失' : '';
      const ret = reason ? null : 100 * (b.o / a.o - 1);
      if (!reason) observed.push({ ...record, ret });
      recent.push({ ...record, day: batch.day, entry: mature && !displaced ? entry : null, end: mature && !displaced ? end : null,
        fromPrice: reason ? null : a.o, toPrice: reason ? null : b.o, ret, reason });
    }
    // 逐只核对，单只停牌、移出自选或还没预热不会拖住同日其他股票，也不重复计数。
    if (waiting.length) pending.push({ day: batch.day, items: waiting });
    if (waiting.length === batch.items.length) continue;
    const old = settled.get(batch.day);
    const merge = (prior, rows) => combine([prior, Model.metrics(rows, false)].filter(Boolean), false);
    settled.set(batch.day, { day: batch.day, end: old?.end || (mature ? end : null),
      excluded: (old?.excluded || 0) + batch.items.length - observed.length - waiting.length,
      ...(Strategy.multi(rules) ? { panel:mergePanels([old?.panel, panel(observed)]) } : {}),
      comparison: mergeComparison([old?.comparison, compare(observed)]),
      all: merge(old?.all, observed), passed: merge(old?.passed, observed.filter(r => r.passed)) });
  }
  const seen = new Set(today.map(r => r.secid));
  for (const { secid, name, prediction: p, quoteAt, score, previousUp } of rows) {
    if (seen.has(secid) || !p?.ready || p.version !== version || p.day !== day) continue;
    seen.add(secid);
    today.push({ secid, at: quoteAt, up: p.up, base: p.base, expected: p.expected, passed: p.quality.passed,
      ...(Number.isFinite(previousUp) ? { previousUp } : {}),
      name: name || '', referenceUp: referenceUp(score, rules) });
  }
  if (today.length) pending.push({ day, items: today });
  // 保留少量可逐笔复核的原始依据。明细截断不影响上面的按日汇总。
  recent.sort((a, b) => b.at - a.at || a.secid.localeCompare(b.secid));
  return { version, pending, recent: recent.slice(0, 60),
    settled: [...settled.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-60) };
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

function summary(state, version = Model.VERSION) {
  if (state?.version !== version) return null;
  const days = state.settled;
  return { version: state.version, days: days.length, from: days[0]?.day, to: days.at(-1)?.day,
    recent: state.recent || [],
    pending: state.pending.reduce((n, batch) => n + batch.items.length, 0),
    excluded: days.reduce((n, d) => n + d.excluded, 0),
    ...(version !== Model.VERSION ? { panel:rates(mergePanels(days.map(d => d.panel))),
      panelIntervals:panelIntervals(days.map(d => d.panel)) } : {}),
    comparison: mergeComparison(days.map(d => d.comparison)), uncertainty: uncertainty(days.filter(d => d.all.n)),
    all: combine(days.map(d => d.all)), passed: combine(days.map(d => d.passed)) };
}

module.exports = { advance, summary, compare, uncertainty, referenceUp, panel, rates, panelIntervals };
