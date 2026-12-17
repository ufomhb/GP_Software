'use strict';

// 只负责单次模拟决策。行情由调用方获取，结果与原模拟盘账户一起提交。
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Risk = require('./paper-risk');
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
  const cfg = {};
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const v = ['drawdownPct','exposurePct','industryPct'].includes(key) && input?.[key] === undefined ? DEFAULTS[key] : input?.[key];
    if (!Number.isInteger(v) || v < min || v > max) {
      throw Object.assign(new Error('策略参数须为范围内的整数（' + key + '）'), { status: 400 });
    }
    cfg[key] = v;
  }
  if (cfg.sellScore >= cfg.buyScore) throw Object.assign(new Error('卖出分数必须低于买入分数'), { status: 400 });
  return cfg;
}

function isStock(id) {
  // 只纳入可通过现有行情源确认市场的沪深普通 A 股。排除指数、ETF、转债、B 股。
  return /^(1\.(60[0135]|688)|0\.(00[0123]|30[01]))\d{3}$/.test(id);
}

function session(now, holidays) {
  const info = A.tradingSessionInfo(now, holidays);
  const auction = A.auctionInfo(now, holidays);
  return { open: info.open && !auction.inAuction, label: auction.inAuction ? auction.label : info.label, next: info.nextOpenLabel };
}

function quoteIssue(q, now, holidays) {
  if (!q) return '行情缺报';
  if (q.priceMode !== 'live' || q.stale || !(q.price > 0)) return '非实时成交价';
  if (!Number.isFinite(q.quoteAt) || q.quoteAt > now || now - q.quoteAt > 90000
      || !session(q.quoteAt, holidays).open || q.quoteDate !== L.shanghaiDateKey(now)) return '报价时间缺失或过期';
  if (!q.name || q.code !== q.secid.slice(2) || ![q.price, q.prevClose, q.open, q.high, q.low, q.volume, q.amount]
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
  // 新浪日线成交量为股，快照统一为手。其余日线来源为手。
  bars.push({ d: day, o: q.open, c: q.price, h: q.high, l: q.low, a: q.amount,
    v: q.volume * (history.source === 'sina' ? 100 : 1), pct: (q.price / q.prevClose - 1) * 100 });
  const score = stockAdvice(q, bars).score;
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

// 把账户现有全部持仓计入上限。行业限额启用时，无法分类的仓位不能被忽略。
function exposureIssue(account, quotes, secid, shares, price, fees, rules) {
  if (rules.exposurePct===100 && rules.industryPct===100) return '';
  const sector = quotes.get(secid)?.industry;
  if (rules.industryPct<100 && !sector) return '待核对行业，暂停买入';
  let held=0, same=0;
  for (const [key,pos] of Object.entries(account.positions)) {
    if (!pos.shares) continue;
    const q=quotes.get(key);
    if (!(q?.price>0)) return '估值不完整';
    if (rules.industryPct<100 && !q.industry) return '持仓行业缺失，暂停买入';
    const value=pos.shares*q.price;
    held+=value;
    if (q.industry===sector) same+=value;
  }
  const value=shares*quotes.get(secid).price;
  const equity=account.cash+held-L.buyCostOf(price*shares,fees,secid)+value;
  if (held+value>equity*rules.exposurePct/100+0.005) return '超出总仓位上限';
  if (same+value>equity*rules.industryPct/100+0.005) return '超出行业仓位上限';
  return '';
}

function signalOf(held, change, score, rules) {
  if (held && change <= -rules.stopLoss) return '触发止损';
  if (held && change >= rules.takeProfit) return '触发止盈';
  if (held && score <= rules.sellScore) return '评分走弱';
  if (!held && score >= rules.buyScore) return '评分达到买入线';
  return '';
}

function evaluate({ account, watch, quotes, histories, now, holidays, cfg, limitRatio, slippage, corporate = [] }) {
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
  const budget = principal * rules.budgetPct / 100;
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
    row.reason = isStock(secid) ? quoteIssue(q, now, holidays) : '仅支持沪深普通 A 股';
    if (row.reason) continue;
    row.price = q.price;
    const pos = account.positions[secid];
    const held = pos?.shares > 0;
    const history = histories.get(secid);
    row.score = scoreOf(q, history, day, previous);
    if (activeConflict(account, secid)) row.reason = '已有挂单、条件单或交易计划';
    else if (traded.has(secid)) row.reason = '当日已有成交，不重复操作';
    else if (pendingEvents.has(secid)) {
      row.reason = '等待分红除权核对';
    } else if (row.score == null) row.reason = history ? '日线不足、过期或昨收不符' : '日线加载中或暂缺';
    if (row.reason) continue;
    const change = held && pos.cost > 0 ? (q.price / pos.cost - 1) * 100 : null;
    if (held && change == null) { row.reason = '持仓成本缺失'; continue; }
    row.reason = signalOf(held, change, row.score, rules);
    if (!row.reason) { row.action = 'hold'; row.reason = held ? '继续持有' : '未达买入线'; continue; }
    candidates.push({ row, q, side: held ? 'sell' : 'buy' });
  }

  // 先卖再买；同方向优先处理低分持仓或高分候选。每笔都根据上一笔入账后的余额重算。
  candidates.sort((a, b) => a.side !== b.side ? (a.side === 'sell' ? -1 : 1)
    : a.side === 'sell' ? a.row.score - b.row.score : b.row.score - a.row.score);
  let realized = state.realized || 0;
  for (const { row, q, side } of candidates) {
    const id = row.secid;
    const buy = side === 'buy';
    if (buy && !risk) { row.reason = '全户估值不完整，暂停买入'; continue; }
    if (buy && risk.haltedAt) { row.reason = '全户回撤触线，暂停买入'; continue; }
    if (buy && today.halted) { row.reason = '自动卖出日亏损触线，暂停买入'; continue; }
    if (buy && today.buys >= rules.maxBuys) { row.reason = '今日开仓次数已满'; continue; }
    const ratio = limitRatio(q);
    if (!(ratio > 0) || Math.abs(q.price - q.prevClose) > q.prevClose * ratio + 0.0051) {
      row.reason = '价格超出模拟涨跌幅范围'; continue;
    }
    const guard = A.tradeGuard({ quote: q, side, ctx: { limitRatio: ratio, tick: L.tickSizeOf(id) } });
    if (guard.blocked || guard.queued) { row.reason = guard.message; continue; }
    const frozen = L.frozenOf(account, cfg.fees);
    const available = Math.max(0, Math.min(budget, account.cash - frozen.cash));
    const sellable = Math.max(0, L.availableShares(account, id, day) - (frozen.shares[id] || 0));
    const amount = buy ? available : sellable * q.price;
    const bps = slippage({ quote: q, amount, cfg });
    const price = L.roundToTick(L.slippagePrice(q.price, side, { ...cfg.fees, slippageBps: bps }), id);
    if (price > guard.limitUp || price < guard.limitDown) { row.reason = '滑点后超出涨跌幅范围'; continue; }
    const { min, step } = L.lotRuleOf(id);
    const shares = buy ? L.maxBuyShares({ price, cash: available, fees: cfg.fees, lot: step, min, secid: id }).shares : sellable;
    if (!(shares > 0)) { row.reason = buy ? '单股预算或可用现金不足' : 'T+1 或冻结，暂无可卖股数'; continue; }
    if (shares > A.orderShareCapOf(id, 'market').max || (cfg.trading.volumeCap &&
        shares > A.volumeCapShares({ quote: q, pct: cfg.trading.volumeCapPct, lot: step }).shares)) {
      row.reason = '超出单笔数量或成交量限制'; continue;
    }
    if (buy) {
      const issue = exposureIssue(account,quotes,id,shares,price,cfg.fees,rules);
      if (issue) {row.reason=issue;continue;}
    }
    const fill = (buy ? L.applyBuy : L.applySell)(account, {
      quote: { ...q, price }, shares, today: day, t1: true, at: now, fees: cfg.fees,
      source: 'quant', note: '自选量化 · ' + row.reason + ' · ' + row.score + ' 分',
      clientOrderId: 'quant-' + day + '-' + id,
      signal: { stockScore: row.score, quoteAt: q.quoteAt, quoteSource: row.provider, version:state.version, rules },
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
  return { account, rows, trades, riskChanged: Boolean(riskChanged), incomplete: !risk };
}

module.exports = { DEFAULTS, exposureIssue, settings, isStock, session, daily, evaluate, scoreOf, quoteIssue, signalOf };
