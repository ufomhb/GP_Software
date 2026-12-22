'use strict';

// 只负责单次模拟决策。行情由调用方获取，结果与原模拟盘账户一起提交。
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Risk = require('./paper-risk');
const Model = require('../../lib/quant/stock-model');
const Strategy = require('./stock-strategy');
const Panel = require('./stock-breadth-panel');
const Execution = require('./paper-quant-execution');
const Exposure = require('./trend-exposure');
const { signalOf } = Strategy;
const { exposureIssue } = Execution;
const { intradayBar } = require('./ashare-history');
const { stockAdvice } = require('../../lib/engine');

const DEFAULTS = Object.freeze({
  buyScore: 75, sellScore: 40, stopLoss: 5, takeProfit: 12,
  budgetPct: 5, maxBuys: 3, lossPct: 2, drawdownPct: 10, exposurePct: 100, industryPct: 100,
});
const RANGES = {
  buyScore: [50, 100], sellScore: [0, 60], stopLoss: [1, 30], takeProfit: [1, 100],
  budgetPct: [1, 20], maxBuys: [1, 10], lossPct: [1, 10], drawdownPct: [1, 50], exposurePct: [1, 100], industryPct: [1, 100],
};

function settings(input) {
  const invalid = msg => Object.assign(new Error(msg), { status: 400 });
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || (input.engine !== undefined && !['rules', 'adaptive', 'multi', 'breadth', 'trend'].includes(input.engine))) {
    throw invalid('请选择技术评分、自适应量化或多周期量化');
  }
  const cfg = {};
  if (Strategy.adaptive(input)) {
    cfg.engine = input.engine;
    for (const [key, [min, max]] of Object.entries(Strategy.RANGES)) {
      const value = input[key] === undefined ? Strategy.DEFAULTS[key] : input[key];
      if (!Number.isInteger(value) || value < min || value > max) throw invalid('量化参数超出范围（' + key + '）');
      cfg[key] = value;
    }
  }
  const allowed = new Set([...Object.keys(RANGES), 'engine', ...Object.keys(cfg)]);
  if (Strategy.trend(input)) allowed.add('minExposurePct');
  if (Object.keys(input).some(k => !allowed.has(k))) throw invalid('不支持的策略参数');
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const v = ['drawdownPct','exposurePct','industryPct'].includes(key) && input?.[key] === undefined ? DEFAULTS[key] : input?.[key];
    if (!Number.isInteger(v) || v < min || v > max) {
      throw Object.assign(new Error('策略参数须为范围内的整数（' + key + '）'), { status: 400 });
    }
    cfg[key] = v;
  }
  if (cfg.sellScore >= cfg.buyScore) throw Object.assign(new Error('卖出分数必须低于买入分数'), { status: 400 });
  if (Strategy.trend(input)) {
    cfg.minExposurePct = Exposure.minimum(input);
    if (!Number.isInteger(cfg.minExposurePct) || cfg.minExposurePct < 0 || cfg.minExposurePct > cfg.exposurePct) {
      throw invalid('最低仓位须为 0 到总仓位上限之间的整数');
    }
  }
  return cfg;
}

function isStock(id) {
  // 只纳入可通过现有行情源确认市场的沪深普通 A 股。排除指数、ETF、转债、B 股。
  return /^(1\.(60[0135]|688)|0\.00[0123])\d{3}$/.test(id)
    || (typeof id === 'string' && id.startsWith('0.') && A.isChiNextCode(id.slice(2)));
}

function session(now, holidays) {
  const info = A.tradingSessionInfo(now, holidays);
  const auction = A.auctionInfo(now, holidays);
  return { open: info.open && !auction.inAuction, label: auction.inAuction ? auction.label : info.label, next: info.nextOpenLabel };
}

function quoteIssue(q, now, holidays, id) {
  if (!q) return '行情缺报';
  if (q.priceMode !== 'live' || q.stale || !(q.price > 0)) return '非实时成交价';
  if (!Number.isFinite(q.quoteAt) || q.quoteAt > now || now - q.quoteAt > 90000
      || !session(q.quoteAt, holidays).open || q.quoteDate !== L.shanghaiDateKey(now)) return '报价时间缺失或过期';
  if (!q.name || !q.secid || (id && id !== q.secid) || q.code !== q.secid.slice(2)
      || q.open < q.low || q.open > q.high || ![q.price, q.prevClose, q.open, q.high, q.low, q.volume, q.amount]
    .every(x => Number.isFinite(x) && x > 0) || q.price < q.low || q.price > q.high) return '行情字段缺失或异常';
  if (/^(N|C)|ST|退/i.test(q.name)) return '跳过新股、风险警示及退市股';
  return '';
}

// 日线只用已收盘部分，盘中当日 K 线用这次报价合成，避免缓存中的旧价或双算当天。
function scoreOf(q, history, day, previous) {
  if (!history || history.stale || !Array.isArray(history.candles)) return null;
  const bars = history.candles.filter(b => String(b.d).slice(0, 10) < day).slice(-119);
  if (bars.length < 60 || String(bars.at(-1).d).slice(0, 10) !== previous
      || Math.abs(bars.at(-1).c - q.prevClose) > 0.011
      || bars.some((b, i) => ![b.c, b.h, b.l, b.o].every(x => Number.isFinite(x) && x > 0)
        || (i && String(b.d) <= String(bars[i - 1].d)))) return null;
  bars.push(intradayBar(q, day, history.source));
  const score = stockAdvice(q, bars, { scoreOnly: true }).score;
  return Number.isFinite(score) ? score : null;
}

function activeConflict(account, id) {
  return account.orders?.some(o => o.secid === id && ['pending', 'partial'].includes(o.status))
    || account.conditions?.some(c => c.secid === id && c.status === 'active')
    || account.plans?.some(p => p.secid === id && p.status === 'active');
}

function daily(state, day) {
  return state?.daily?.day === day ? { ...state.daily } : { day, buys: 0, sells: 0, realized: 0, fees: 0, halted: false, traded: [] };
}

function evaluate({ account, watch, quotes, histories, models, now, holidays, cfg, limitRatio, slippage, corporate = [] }) {
  const state = account.adminAuto;
  if (!state?.enabled || !session(now, holidays).open) return { account, trades: [], rows: [] };
  const rules = settings(state.rules);
  const day = L.shanghaiDateKey(now);
  const previous = A.prevTradingDay(day, holidays);
  const today = daily(state, day);
  const validPrice = q => q?.priceMode === 'live' && !q.stale && Number.isFinite(q.price) && q.price > 0
    && q.quoteDate === day && Number.isFinite(q.quoteAt) && q.quoteAt <= now && now - q.quoteAt <= 90000
    && session(q.quoteAt, holidays).open;
  const mark = (acc, prev) => Risk.mark(acc, quotes, now, rules.drawdownPct, prev, validPrice);
  // 除权日先等撮合任务入账，避免用除权后价格和除权前股数计算虚假回撤。
  const pendingEvents = new Set();
  for (const e of corporate) {
    if (e.exDate > day || account.corporate?.[e.id + ':' + e.secid]) continue;
    if (e.exDate === day) pendingEvents.add(e.secid);
    else if (account.positions[e.secid]?.shares > 0) {
      const held = A.sharesHeldAt(account, e.secid, e.recordDate || A.prevTradingDay(e.exDate, holidays));
      if (held.truncated || held.shares > 0) pendingEvents.add(e.secid);
    }
  }
  const corporatePending = [...pendingEvents].some(id => account.positions[id]?.shares > 0);
  let risk = corporatePending ? null : mark(account, state.risk);
  const principal = account.initial + (account.capital?.injected || 0);
  const adaptive = Strategy.adaptive(rules);
  const enhanced = Strategy.enhanced(rules);
  const trend = Strategy.trend(rules);
  const market = adaptive ? quotes.get(Model.INDEX) : null;
  const marketIssue = adaptive ? quoteIssue(market, now, holidays, Model.INDEX) : '';
  const traded = new Set(today.traded);
  const midnight = Date.parse(day + 'T00:00:00+08:00');
  for (const t of account.trades) if (t.ts >= midnight) traded.add(t.secid);
  const rows = [];
  const trades = [];
  const candidates = [];
  const seen = new Set();
  for (const { secid, name } of watch) {
    if (seen.has(secid)) continue;
    seen.add(secid);
    const q = quotes.get(secid);
    const row = { secid, name: q?.name || name, score: null, action: 'skip', price: null,
      quoteAt: q?.quoteAt || null, provider: q?.quoteSource || '', reason: '' };
    rows.push(row);
    row.reason = isStock(secid) ? quoteIssue(q, now, holidays, secid) : '仅支持沪深普通 A 股';
    if (row.reason) continue;
    row.price = q.price;
    const history = histories.get(secid);
    row.score = scoreOf(q, history, day, previous);
    if (adaptive && row.score != null) {
      const context = models?.get(secid);
      const args = { quote:q, market, marketIssue, day, previous, source:history.source };
      row.prediction = Strategy.live({ ...args, context: Strategy.multi(rules) ? context?.multi : context });
      if (enhanced) {
        Panel.stage(row, row.prediction, context?.multi, null, q, market, day, history.source, trend);
      } else if (Strategy.multi(rules) && row.prediction.ready) {
        const previousModel = Strategy.live({ ...args, context });
        if (previousModel.ready) row.previousUp = previousModel.up;
      }
    }
  }
  // 先收齐同一批信号。持仓、当日是否已成交和是否挂单均不参与广度计算。
  if (enhanced) Panel.live(rows.filter(r => isStock(r.secid)), models, day, previous, trend);
  const floor = Exposure.create({ rules, quotes, day, cfg, marketIssue, slippage,
    read: () => ({ account, risk, today }) });
  for (const row of rows) {
    if (row.reason) continue;
    const { secid } = row;
    const q = quotes.get(secid), history = histories.get(secid);
    const pos = account.positions[secid];
    const held = pos?.shares > 0;
    if (activeConflict(account, secid)) row.reason = '已有挂单、条件单或交易计划';
    else if (traded.has(secid)) row.reason = '当日已有成交，不重复操作';
    else if (pendingEvents.has(secid)) {
      row.reason = '等待分红除权核对';
    } else if (row.score == null) row.reason = history ? '日线不足、过期或昨收不符' : '日线加载中或暂缺';
    if (row.reason) continue;
    const change = held && pos.cost > 0 ? (q.price / pos.cost - 1) * 100 : null;
    if (held && change == null) { row.reason = '持仓成本缺失'; continue; }
    const decision = Strategy.decide({ held, change, score: row.score, rules, prediction: row.prediction, risk });
    if (floor) floor.consider({ row, q, held, score:row.score, prediction:row.prediction, ratio:limitRatio(q) });
    row.reason = decision.reason;
    if (adaptive) {
      row.intent = decision.side || '';
      row.budgetPct = !held && decision.budgetPct ? L.round4(decision.budgetPct) : null;
      if (decision.cap != null) row.cap = L.round4(decision.cap);
    }
    if (!decision.side) { row.action = decision.blocked ? 'skip' : 'hold'; continue; }
    candidates.push({ row, q, prediction:row.prediction, ...decision });
  }

  // 先卖再买。每笔都根据上一笔入账后的余额重算。
  candidates.sort(Strategy.compare);
  let realized = state.realized || 0;
  for (const item of floor ? floor.orders(candidates) : candidates) {
    const { row, q, side, budgetPct, cap, topUp } = item;
    const id = row.secid;
    const buy = side === 'buy';
    if (topUp) Object.assign(row, { reason:item.reason, intent:'buy', budgetPct:L.round4(budgetPct),
      cap:L.round4(cap), topUp:true });
    if (buy && !risk) { row.reason = '全户估值不完整，暂停买入'; continue; }
    if (buy && risk.haltedAt) { row.reason = '全户回撤触线，暂停买入'; continue; }
    if (buy && today.halted) { row.reason = '自动卖出日亏损触线，暂停买入'; continue; }
    if (buy && today.buys >= rules.maxBuys) { row.reason = '今日开仓次数已满'; continue; }
    const plan = item.plan || Execution.plan({ account, quotes, q, side, cfg, day, ratio: limitRatio(q), rules,
      budget: principal * (budgetPct || rules.budgetPct) / 100, prediction: row.prediction, slippage, cap });
    if (plan.costPct != null) row.costPct = plan.costPct;
    if (plan.reason) { row.reason = plan.reason; continue; }
    if (!buy && floor?.retain(item, plan.order)) {
      Object.assign(row, { action:'hold', intent:'', retained:true,
        reason:'整笔卖出将低于最低仓位 ' + rules.minExposurePct + '%，保留持仓 · ' + row.reason });
      continue;
    }
    const { shares } = plan.order;
    const signal = { stockScore: row.score, quoteAt: q.quoteAt, quoteSource: row.provider, version: state.version, rules };
    if (topUp) signal.topUp = true;
    if (adaptive) Object.assign(signal, { prediction: row.prediction, costPct: plan.costPct, budgetPct: row.budgetPct });
    if (row.cap != null) signal.cap = row.cap;
    const fill = Execution.submit(account, plan.order, { quote: q, at: now, fees: cfg.fees, signal,
      note: trend ? '多周期量化趋势版 · ' + row.reason : enhanced ? '多周期量化增强版 · ' + row.reason : Strategy.multi(rules) ? '多周期量化 · ' + row.reason
        : adaptive ? '自适应量化 · ' + row.reason : '自选量化 · ' + row.reason + ' · ' + row.score + ' 分',
      clientOrderId: 'quant-' + day + '-' + id,
    });
    if (fill.error) { row.reason = fill.error.message; continue; }
    account = fill.account;
    if (risk) risk = mark(account, risk);
    const trade = fill.trade;
    const order = A.orderFromTrade(trade, { source: 'quant', at: now });
    // 补记工具按 orderId 对账，必须能识别这笔已入账的委托。
    order.id = 'oq-' + day + '-' + id;
    order.clientOrderId = trade.clientOrderId;
    trade.orderId = order.id;
    account.orders = A.pushOrder(account.orders, order);
    trades.push(trade);
    row.action = side;
    row.shares = shares;
    today.traded = [...today.traded, id];
    today.fees = L.round2((today.fees || 0) + trade.fee);
    if (buy) today.buys++;
    else {
      today.sells++;
      today.realized = L.round2(today.realized + trade.realized);
      realized = L.round2(realized + trade.realized);
      if (today.realized <= -principal * rules.lossPct / 100) today.halted = true;
    }
  }
  if (trades.length) {
    // 原模拟盘逐笔记录有截断上限，另外按成交日存汇总，避免截断后少算。
    const days = (state.days || []).filter(d => d.day !== day).slice(-249);
    days.push({ day, buys: today.buys, sells: today.sells, fees: today.fees, realized: today.realized, halted: today.halted });
    account.adminAuto = { ...state, realized, daily: today, days, count: (state.count || 0) + trades.length };
  }
  const riskChanged = risk && (!state.risk || risk.equity !== state.risk.equity
    || risk.injected !== state.risk.injected || risk.haltedAt !== state.risk.haltedAt
    || risk.peak !== state.risk.peak || risk.max !== state.risk.max);
  if (riskChanged) account = { ...account, adminAuto: { ...account.adminAuto, risk } };
  return { account, rows, trades, riskChanged: Boolean(riskChanged), incomplete: !risk,
    ...(floor ? { exposureFloor:floor.summary(state.observeOnly) } : {}),
    marketIssue: marketIssue ? '沪深 300 ' + marketIssue + '，暂停模型交易' : '' };
}

module.exports = { DEFAULTS, exposureIssue, settings, isStock, session, daily, evaluate, scoreOf, quoteIssue, signalOf };
