'use strict';

// 只读取披露的前十大重仓和公共行情。预热器没有模拟账户、交易或推送凭据。
const Q = require('./paper-quant');
const { shanghaiDateKey } = require('./paper-ledger');
const Training = require('./stock-training');
const Model = require('../../lib/quant/stock-model');
const { stockSignals } = require('./fund-stock-signals');
const { MIN_COVERED, MIN_TOTAL_WEIGHT } = require('./fund-estimate');
const { ENGINES, basketFeatures } = require('./fund-add-signal');
const { prevTradingDay } = require('./paper-automation');

const MAX_STOCKS = 80;

// 同一只股票的多周期、增强和趋势来自同一模型族。它们最多提供一个方向。
// 每个引擎先按披露权重汇总，弃权、缺价、未验证不进有效权重。
function aggregate(plan, signals) {
  const { code, stocks, total, proxy } = plan;
  const engines = {};
  for (const name of ENGINES) {
    let signed = 0, weight = 0, count = 0;
    for (const stock of stocks) {
      const side = signals.get(stock.secid)?.[name];
      if (side !== 1 && side !== -1) continue;
      count++;
      weight += stock.weight;
      signed += stock.weight * side;
    }
    // 同向权重至少占有效权重的 65%，有效部分还须覆盖披露权重的一半。
    if (count < MIN_COVERED || weight + 1e-9 < MIN_TOTAL_WEIGHT || weight * 2 + 1e-9 < total) continue;
    engines[name] = { count, weight:Math.round(weight * 100) / 100,
      side:Math.abs(signed) + 1e-9 >= .3 * weight ? Math.sign(signed) : 0 };
  }
  const directions = keys => keys.map(k => engines[k]?.side).filter(Boolean);
  const cycles = directions(['multi', 'breadth', 'trend']);
  const families = directions(['rules', 'adaptive']);
  const split = new Set(cycles).size > 1;
  if (cycles.length && !split) families.push(cycles[0]);
  const side = !split && families.length >= 2 && new Set(families).size === 1 ? families[0] : 0;
  return { code, proxy, engines, side };
}

async function limited(items, fn) {
  let next = 0;
  const results = [];
  async function run() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i]); } catch { results[i] = null; }
    }
  }
  await Promise.all(Array.from({length:3}, run));
  return results.filter(Boolean);
}

function createFundPaperData({ profileFor, routeFor, isQdii, historyFor, quotesFor, limitRatio,
  holidaysOf, corporateOf, clock = Date.now, compute = Training.compute, signalsFor = stockSignals,
  timeout = 3000 }) {
  let cache;
  async function planFor({code, name}) {
    let profile = await profileFor(code);
    if (profile?.stale || !Array.isArray(profile?.stocks)) return null;
    const stockWeight = profile.stocks.reduce((s,x) => s + x.weight, 0);
    const route = routeFor({ ...profile, stockWeight, name });
    if (!['holdings','etf'].includes(route)) return null;
    const proxy = route === 'etf' ? String(profile.etfCode) : '';
    if (route === 'etf') {
      if (!/^\d{6}$/.test(proxy) || proxy === code) return null;
      profile = await profileFor(proxy);
    }
    if (profile?.stale || !Array.isArray(profile?.stocks)) return null;
    const seen = new Set(), stocks = [];
    let total = 0;
    for (const s of profile.stocks.slice(0,10)) {
      if (!Number.isFinite(s.weight) || s.weight <= 0) return null;
      total += s.weight;
      const secid = s.market + '.' + s.code;
      if (!Q.isStock(secid)) continue;
      if (seen.has(secid)) return null;
      seen.add(secid);
      stocks.push({ secid, weight:s.weight });
    }
    if (stocks.length < MIN_COVERED || total + 1e-9 < MIN_TOTAL_WEIGHT || total > 100.1) return null;
    return { code, proxy, total, stocks:stocks.sort((a,b) => b.weight - a.weight) };
  }

  async function prepare(funds, day, holidays, corporate) {
    const plans = await limited(funds, planFor);
    // 每只基金轮流纳入权重最高的一只，避免前几只基金用完整批预算。
    const selected = new Set();
    for (let i = 0; i < 10; i++) for (const plan of plans) {
      if (plan.stocks[i] && selected.size < MAX_STOCKS) selected.add(plan.stocks[i].secid);
    }
    const ids = [...selected];
    if (!ids.length) return null;
    const histories = new Map(await limited([Model.INDEX, ...ids], async id => {
      const history = await historyFor(id, Model.HISTORY);
      if (history?.stale || !history?.candles?.length) return null;
      return [id, { candles:history.candles, source:history.source }];
    }));
    const stocks = ids.filter(id => histories.has(id)).map(secid => ({
      secid, history:histories.get(secid), limit:limitRatio({ code:secid.slice(2), name:'' }),
      multi:true, enhanced:true,
    }));
    const market = histories.get(Model.INDEX);
    if (!market || !stocks.length) return null;
    // 与模拟盘一样分批预热，慢主机上单批计算超时不丢掉其他批次。
    const models = new Map();
    for (let i = 0; i < stocks.length; i += 20) {
      try {
        const part = await compute({ stocks:stocks.slice(i,i+20), market, day, holidays, corporate });
        for (const [id,context] of part) models.set(id,context);
      } catch { /* 该批没有模型，保留其他批 */ }
    }
    if (!models.size) return null;
    return { plans, ids, histories, models, holidays, corporate };
  }

  function warm(rows, day, delayed = []) {
    const holidays = holidaysOf(), now = clock();
    if (shanghaiDateKey(now) !== day || !Q.session(now, holidays).open) return null;
    const funds = rows.filter(r => r.held && /^\d{6}$/.test(r.code) && !delayed.includes(r.code) && !isQdii(r.name))
      .map(r => ({ code:r.code, name:r.name || '' })).sort((a,b) => a.code.localeCompare(b.code));
    if (!funds.length) return null;
    const corporate = corporateOf();
    const signature = JSON.stringify([day, holidays, corporate]);
    const codes = new Set(funds.map(f => f.code));
    const key = JSON.stringify([signature, ...codes]);
    if (cache?.key === key && now < cache.until) return cache.promise;
    // 实时简称可能补识别出 QDII。只复用仍在范围内的个股历史，重新计算广度。
    if (cache?.signature === signature && now < cache.until && funds.every(f => cache.codes.has(f.code))) {
      return cache.promise.then(data => {
        if (!data) return null;
        const plans = data.plans.filter(p => codes.has(p.code));
        const active = new Set(plans.flatMap(p => p.stocks.map(s => s.secid)));
        const ids = data.ids.filter(id => active.has(id));
        return ids.length ? { ...data, plans, ids } : null;
      });
    }
    const entry = { key, signature, codes, until:now + 15 * 60000 };
    entry.promise = prepare(funds, day, holidays, corporate).catch(() => null).then(result => {
      if (!result) entry.until = clock() + 60000;
      return result;
    });
    cache = entry;
    return entry.promise;
  }

  async function scan(rows, day, delayed) {
    const start = clock();
    const data = await warm(rows, day, delayed);
    if (!data || clock() - start >= timeout) return null;
    const {plans, ids, histories, models, holidays, corporate} = data;
    const quotes = new Map();
    const list = [Model.INDEX, ...ids];
    for (let i = 0; i < list.length; i += 50) {
      if (clock() - start >= timeout) return null;
      for (const q of await quotesFor(list.slice(i,i+50))) quotes.set(q.secid,q);
    }
    const now = clock();
    if (shanghaiDateKey(now) !== day || !Q.session(now, holidays).open || now - start >= timeout) return null;
    const signals = signalsFor({ ids, quotes, histories, models, now, holidays, corporate });
    const market=quotes.get(Model.INDEX);
    const last=histories.get(Model.INDEX)?.candles?.findLast(b=>b.d<day);
    const validMarket=!Q.quoteIssue(market,now,holidays,Model.INDEX)
      && last?.d===prevTradingDay(day,holidays) && Math.abs(last.c-market.prevClose)<=.011;
    return { at:now, funds:plans.map(plan => {
      const fund=aggregate(plan,signals);
      if (validMarket) {
        const basket=basketFeatures({plan,signals,quotes,market,fund});
        if (basket) fund.basket=basket;
      }
      return fund;
    }) };
  }

  // 晚启动或上游超时不拖住推送。报价只在本次决策时获取，跨日绝不沿用。
  async function collect(rows, day, delayed = []) {
    let timer;
    try {
      return await Promise.race([scan(rows, day, delayed),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
    } catch { return null; } finally { clearTimeout(timer); }
  }
  return { warm, collect };
}

module.exports = { createFundPaperData, aggregate };
