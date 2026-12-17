'use strict';

// 日线回放。信号只读前一交易日及更早的数据，成交只用下一交易日开盘价。
// 所有候选都在独立空仓账本中运行。预先计算评分，搜索时不重复计算指标。
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Q = require('./paper-quant');
const { observe } = require('./paper-risk');
const { stockAdvice } = require('../../lib/engine');

function barsOf(rows, end) {
  const byDay = new Map();
  for (const bar of rows || []) {
    const d = String(bar.d).slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(d) || d > end || !A.isWorkday(d)) continue;
    if (![bar.o, bar.c, bar.h, bar.l].every(v => Number.isFinite(v) && v > 0)
      || bar.l > Math.min(bar.o, bar.c) || bar.h < Math.max(bar.o, bar.c)) continue;
    byDay.set(d, { ...bar, d });
  }
  return [...byDay.values()].sort((a, b) => a.d.localeCompare(b.d));
}

function prepare({ stocks, index, end, days, cfg, principal, events = [] }) {
  const indexBars = barsOf(index, end);
  const raw = stocks.map(s => ({ ...s, bars: barsOf(s.bars, end) }));
  const universe = [...new Set(raw.flatMap(s => s.bars.map(b => b.d)))].sort();
  const indexMap = new Map(indexBars.map(b => [b.d, b]));
  const useIndex = indexBars.length >= days + 1 && indexBars.at(-1).d >= (universe.at(-1) || '')
    && universe.every(d => d < indexBars.at(-days - 1).d || indexMap.has(d));
  const calendar = (useIndex ? indexBars.map(b => b.d) : universe).slice(-days - 1);
  if (calendar.length < days + 1) throw new Error('历史交易日不足，请缩短回测周期或稍后重试');
  const dates = calendar.slice(1);
  const omitted = [];
  const series = [];
  let gaps = 0;
  for (const stock of raw) {
    const { secid, name, bars, ratio } = stock;
    const lookup = new Map(bars.map((b, i) => [b.d, i]));
    if (!Q.isStock(secid) || !ratio || /^(N|C)|ST|退/i.test(name || '') || !name
      || !lookup.has(calendar[0]) || lookup.get(calendar[0]) < 60) {
      omitted.push({ secid, name, reason: stock.error || '首日历史不足或标的不适用' });
      continue;
    }
    const samples = dates.map((d, t) => {
      const i = lookup.get(calendar[t]);
      const bar = bars[lookup.get(d)];
      if (i == null || !bar || !(bar.v > 0) || !(bars[i].v > 0)) {
        gaps++;
        return { bar, score: null };
      }
      const last = bars[i];
      const pct = (last.c / bars[i - 1].c - 1) * 100;
      const score = stockAdvice({ name, code: secid.slice(2), pct, price: last.c }, bars.slice(Math.max(0, i - 119), i + 1)).score;
      const turnover = last.a > 0 ? last.a * (stock.source === 'sohu' ? 10000 : 1)
        : last.c * last.v * (stock.source === 'sina' ? 1 : 100);
      return { bar, signalDay: last.d, prev: last.c, turnover, score };
    });
    series.push({ secid, name, ratio, industry:stock.industry, samples });
  }
  if (!series.length) throw new Error('没有满足起始日历史要求的自选股票，需至少 60 个预热交易日和完整回测区间');
  if (gaps === series.length * days) throw new Error('所有交易日均缺少可用行情，无法回测');
  return { dates, series, indexMap, useIndex, omitted, gaps, cfg, principal, events };
}

function simulate(data, rules, start, end, { hold = false, details = false } = {}) {
  const { principal, cfg, dates, events, series } = data;
  let account = L.normalizeAccount(null, { globalInitial: principal });
  let risk = null, fees = 0, turnover = 0, bought = 0, sold = 0, wins = 0, blocked = 0;
  const curve = [], fills = [], marks = new Map();
  const byId = new Map(series.map(s => [s.secid, s]));
  for (let i = start; i < end; i++) {
    const day = dates[i];
    const at = Date.parse(day + 'T09:30:00+08:00');
    const actions = events.filter(e => e.exDate === day && byId.has(e.secid));
    if (actions.length) A.applyCorporateActions({ account, events: actions, todayKey: day, at });
    let buys = 0, loss = 0, stop = false;
    const intents = [];
    const open = new Map();
    let missing = false;
    for (const stock of series) {
      const { secid } = stock;
      const sample = stock.samples[i];
      const pos = account.positions[secid];
      const held = pos?.shares > 0;
      if (sample.bar) open.set(secid, { price: sample.bar.o, industry:stock.industry });
      else if (held) missing = true;
      if (sample.score == null || (hold && i !== start)) continue;
      const change = held ? (sample.prev / pos.cost - 1) * 100 : null;
      const reason = hold ? '期初等额买入' : Q.signalOf(held, change, sample.score, rules);
      if (reason) intents.push({ stock, sample, held, reason });
    }
    const markOpen = () => {
      if (missing) return;
      risk = observe(risk, L.accountTotals(account, open).total, 0, hold ? 101 : rules.drawdownPct, at);
    };
    markOpen();
    intents.sort((a, b) => a.held !== b.held ? (a.held ? -1 : 1)
      : a.held ? a.sample.score - b.sample.score : b.sample.score - a.sample.score);
    for (const { stock, sample, held, reason } of intents) {
      const { secid, name, ratio } = stock;
      const side = held ? 'sell' : 'buy';
      if (!held && !hold && (stop || missing || risk?.haltedAt || buys >= rules.maxBuys)) { blocked++; continue; }
      const q = { secid, code: secid.slice(2), name, priceMode: 'live', price: sample.bar.o, prevClose: sample.prev, amount: sample.turnover };
      const guard = A.tradeGuard({ quote: q, side, ctx: { limitRatio: ratio, tick: L.tickSizeOf(secid) } });
      if (guard.blocked || guard.queued || q.price > guard.limitUp || q.price < guard.limitDown) { blocked++; continue; }
      const budget = Math.min(account.cash, principal * (hold ? 1 / series.length : rules.budgetPct / 100));
      const sellable = L.availableShares(account, secid, day);
      const amount = held ? q.price * sellable : budget;
      const bps = cfg.trading.slippageScale && q.amount > 0
        ? Math.min(200, L.round2(cfg.fees.slippageBps + Math.min(50, 500 * amount / q.amount))) : cfg.fees.slippageBps;
      const price = L.roundToTick(L.slippagePrice(q.price, side, { ...cfg.fees, slippageBps: bps }), secid);
      const { min, step } = L.lotRuleOf(secid);
      const shares = held ? sellable : L.maxBuyShares({ price, cash: budget, fees: cfg.fees, lot: step, min, secid }).shares;
      if (!shares || price > guard.limitUp || price < guard.limitDown || shares > A.orderShareCapOf(secid, 'market').max
        || (cfg.trading.volumeCap && shares > A.volumeCapShares({ quote: q, pct: cfg.trading.volumeCapPct, lot: step }).shares)) {
        blocked++; continue;
      }
      if (!hold && !held && Q.exposureIssue(account,open,secid,shares,price,cfg.fees,rules)) { blocked++; continue; }
      const fill = (held ? L.applySell : L.applyBuy)(account, { quote: { ...q, price }, shares, today: day, t1: true, at, fees: cfg.fees });
      if (fill.error) { blocked++; continue; }
      account = fill.account;
      const t = fill.trade;
      fees += t.fee;
      turnover += t.amount;
      if (held) {
        sold++;
        if (t.realized > 0) wins++;
        loss = L.round2(loss + t.realized);
        if (loss <= -principal * rules.lossPct / 100) stop = true;
      } else { bought++; buys++; }
      markOpen();
      if (details) fills.push({ day, signalDay: sample.signalDay, secid, name, side, price, shares, reason,
        score: sample.score, fee: t.fee, realized: t.realized });
    }
    for (const s of series) {
      const bar = s.samples[i].bar;
      if (bar) marks.set(s.secid, { price: bar.c });
    }
    const equity = L.accountTotals(account, marks).total;
    risk = observe(risk, equity, 0, hold ? 101 : rules.drawdownPct, Date.parse(day + 'T15:00:00+08:00'));
    if (details) curve.push({ day, equity, pct: L.round4((equity / principal - 1) * 100), drawdown: risk.current });
  }
  return { from: dates[start], to: dates[end - 1], equity: risk.equity, profit: L.round2(risk.equity - principal),
    pct: L.round4((risk.equity / principal - 1) * 100), mdd: risk.max, haltedAt: risk.haltedAt,
    buys: bought, sells: sold, winPct: sold ? L.round2(wins / sold * 100) : null,
    fees: L.round2(fees), turnoverPct: L.round2(turnover / principal * 100), blocked,
    ...(details ? { curve, fills } : {}) };
}

function candidates(base) {
  const out = new Map();
  for (const buy of [0, -5, 5]) for (const sell of [0, -5, 5]) {
    for (const target of [0, -3, 3]) {
      const buyScore = Math.max(50, Math.min(100, base.buyScore + buy));
      const sellScore = Math.max(0, Math.min(60, base.sellScore + sell));
      const takeProfit = Math.max(1, Math.min(100, base.takeProfit + target));
      if (buyScore <= sellScore) continue;
      out.set([buyScore, sellScore, takeProfit].join('/'), { ...base, buyScore, sellScore, takeProfit });
    }
  }
  return [...out.values()];
}

const objective = s => s.pct - s.mdd;
function optimize(data, rules, end) {
  const split = Math.floor(end * 0.7);
  const grid = candidates(rules);
  const train = simulate(data, rules, 0, split);
  let best = train, selected = rules;
  for (const candidate of grid.slice(1)) {
    const r = simulate(data, candidate, 0, split);
    if (r.sells >= 3 && !r.haltedAt && objective(r) > objective(best)) {
      best = r;
      selected = candidate;
    }
  }
  // 只检验在训练段选出的一个组合，禁止按验证段成绩重新排序。
  const validation = simulate(data, rules, split, end);
  const tested = simulate(data, selected, split, end);
  const reasons = [];
  if (selected === rules) reasons.push('训练期没有更优组合');
  if (end - split < 30 || tested.sells < 3 || validation.sells < 3) reasons.push('验证期不足 30 天或双方卖出少于 3 笔');
  if (tested.haltedAt || tested.mdd > validation.mdd) reasons.push('验证回撤触线或高于原策略');
  if (tested.pct <= 0 || tested.pct - validation.pct < 0.5) reasons.push('验证收益未转正或改善不足 0.5 个百分点');
  if (rules.industryPct<100 && data.series.some(s=>!s.industry)) reasons.push('部分行业未确认');
  if (data.gaps || data.omitted.length || !data.useIndex || data.dates.at(-1) !== data.end) reasons.push('行情、交易日或名单覆盖不完整');
  return { grid: grid.length, selected, train, best, validation, tested, reasons, accepted: !reasons.length };
}

function run(input) {
  const rules = Q.settings(input.rules);
  const data = prepare(input);
  const { dates, indexMap, useIndex, omitted, gaps } = data;
  data.end = input.end;
  const n = dates.length;
  const strategy = simulate(data, rules, 0, n, { details: true });
  const equal = simulate(data, rules, 0, n, { hold: true, details: true });
  const indexOpen = useIndex ? indexMap.get(dates[0]).o : null;
  let indexRisk = null;
  const curve = strategy.curve.map((point, i) => {
    const index = indexOpen ? L.round4((indexMap.get(point.day).c / indexOpen - 1) * 100) : null;
    if (index != null) {
      const bar = indexMap.get(point.day);
      indexRisk = observe(indexRisk, bar.o / indexOpen * 100, 0, 101, point.day);
      indexRisk = observe(indexRisk, bar.c / indexOpen * 100, 0, 101, point.day);
    }
    return { ...point, equal: equal.curve[i].pct, index };
  });
  const fills = strategy.fills;
  delete strategy.curve; delete strategy.fills; delete equal.curve; delete equal.fills;
  const index = useIndex ? { pct: curve.at(-1).index, mdd: indexRisk.max } : null;
  return { rules, days: n, principal: input.principal, fees: input.cfg.fees, strategy, equal, index,
    excess: L.round4(strategy.pct - equal.pct), excessIndex: index ? L.round4(strategy.pct - index.pct) : null,
    universe: input.stocks.length, included: data.series.length, omitted, gaps, curve, fills,
    names: data.series.map(s => s.secid), staleEnd: dates.at(-1) !== input.end,
    tuning: input.optimize ? optimize(data, rules, n) : null };
}

module.exports = { run, prepare, simulate, candidates };
