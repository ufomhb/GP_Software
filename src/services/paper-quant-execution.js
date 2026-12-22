'use strict';

// 唯一执行端是本地模拟账本。策略只产生方向和预算，该层根据执行时的余额、报价和约束生成委托。
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Strategy = require('./stock-strategy');

function exposureIssue(account, quotes, secid, shares, price, fees, rules) {
  if (rules.exposurePct === 100 && rules.industryPct === 100) return '';
  const sector = quotes.get(secid)?.industry;
  if (rules.industryPct < 100 && !sector) return '待核对行业，暂停买入';
  let held = 0, same = 0;
  for (const [key, pos] of Object.entries(account.positions)) {
    if (!pos.shares) continue;
    const q = quotes.get(key);
    if (!(q?.price > 0)) return '估值不完整';
    if (rules.industryPct < 100 && !q.industry) return '持仓行业缺失，暂停买入';
    const value = pos.shares * q.price;
    held += value;
    if (q.industry === sector) same += value;
  }
  const value = shares * quotes.get(secid).price;
  const equity = account.cash + held - L.buyCostOf(price * shares, fees, secid) + value;
  if (held + value > equity * rules.exposurePct / 100 + 0.005) return '超出总仓位上限';
  if (same + value > equity * rules.industryPct / 100 + 0.005) return '超出行业仓位上限';
  return '';
}

function slippageBps({ quote, amount, cfg }) {
  const base = Math.max(0, Number(cfg.fees.slippageBps) || 0);
  const turnover = Number(quote?.dollarVolume || quote?.amount) || 0;
  if (cfg.trading.slippageScale !== true || !(turnover > 0) || !(amount > 0)) return base;
  const impact = Math.min(50, Math.min(1, amount / turnover) * 500);
  return Math.min(200, Math.round((base + impact) * 100) / 100);
}

// 以同一中间价反向平仓，估算往返保本门槛。最低佣金和按最小价位取整均按实际股数计算。
function roundTripPct(id, mid, price, shares, fees) {
  const exit = L.roundToTick(L.slippagePrice(mid, 'sell', fees), id);
  const debit = L.buyCostOf(price * shares, fees, id);
  const proceeds = L.sellProceedsOf(exit * shares, fees, id);
  return (debit - proceeds) / (mid * shares) * 100;
}

// 补底仓只取达到目标所需的最小合法股数。整手、现金或上限阻止达标时，
// 取仍然合规的最大数量。持仓始终按现价估值，现金按滑点成交价和实际费用扣减。
function floorSize({ account, quotes, q, shares, price, fees, limits, topUp, min, step }) {
  const issue = n => exposureIssue(account, quotes, q.secid, n, price, fees, limits);
  const atLeast = n => {
    const cash = L.round2(account.cash - L.buyCostOf(n * price, fees, q.secid));
    const held = L.round2(topUp.value + n * q.price);
    return held + .005 >= (held + cash) * topUp.targetPct / 100;
  };
  let lo = 0, hi = Math.floor((shares - min) / step), best = 0;
  while (lo <= hi) {
    const k = Math.floor((lo + hi) / 2), n = min + k * step;
    if (issue(n)) hi = k - 1;
    else if (atLeast(n)) { best = n; hi = k - 1; }
    else { best = Math.max(best, n); lo = k + 1; }
  }
  return best || min; // 连一手都放不下时由下方统一返回实际的限制原因。
}

function plan({ account, quotes, q, side, budget, cfg, day, ratio, rules, prediction, cap, slippage = slippageBps, hold = false, topUp = null }) {
  const id = q.secid;
  const buy = side === 'buy';
  if (buy && !hold && Strategy.multi(rules) && Strategy.coarsePrice(q.price)) {
    return { reason: '一档价差超过 50 基点，暂停低价股开仓' };
  }
  if (!(ratio > 0) || Math.abs(q.price - q.prevClose) > q.prevClose * ratio + 0.0051) {
    return { reason: '价格超出模拟涨跌幅范围' };
  }
  const guard = A.tradeGuard({ quote: q, side, ctx: { limitRatio: ratio, tick: L.tickSizeOf(id) } });
  if (guard.blocked || guard.queued) return { reason: guard.message };
  const frozen = L.frozenOf(account, cfg.fees);
  const available = Math.max(0, Math.min(budget, account.cash - frozen.cash));
  const sellable = Math.max(0, L.availableShares(account, id, day) - (frozen.shares[id] || 0));
  const { min, step } = L.lotRuleOf(id);
  const fitting = buy && !hold && Strategy.trend(rules) && topUp?.gap > 0;
  const amount = fitting ? Math.min(available, q.price * Math.max(min, step * Math.ceil(topUp.gap / q.price / step)))
    : buy ? available : sellable * q.price;
  const bps = slippage({ quote: q, amount, cfg });
  const fees = { ...cfg.fees, slippageBps: bps };
  const price = L.roundToTick(L.slippagePrice(q.price, side, fees), id);
  if (price > guard.limitUp || price < guard.limitDown) return { reason: '滑点后超出涨跌幅范围' };
  let shares = buy ? L.maxBuyShares({ price, cash: available, fees: cfg.fees, lot: step, min, secid: id }).shares : sellable;
  if (!(shares > 0)) return { reason: buy ? '单股预算或可用现金不足' : 'T+1 或冻结，暂无可卖股数' };
  const max = Math.min(A.orderShareCapOf(id, 'market').max, cfg.trading.volumeCap
    ? A.volumeCapShares({ quote: q, pct: cfg.trading.volumeCapPct, lot: step }).shares : Infinity);
  if (fitting && shares > max) shares = Math.floor(max / step) * step;
  if (shares > max || (fitting && !(shares >= min))) return { reason: '超出单笔数量或成交量限制' };
  let costPct = null;
  if (!hold && buy) {
    const multi = Strategy.multi(rules);
    if (multi && (!Number.isFinite(cap) || !(cap > 0) || prediction?.version !== Strategy.version(rules))) {
      return { reason: '多周期风险预算或信号缺失' };
    }
    const limits = multi ? { ...rules, exposurePct: Math.min(cap, rules.exposurePct) } : rules;
    if (fitting) shares = floorSize({ account, quotes, q, shares, price, fees:cfg.fees, limits, topUp, min, step });
    const issue = exposureIssue(account, quotes, id, shares, price, cfg.fees, limits);
    if (issue) return { reason: issue };
    if (Strategy.adaptive(rules)) {
      costPct = roundTripPct(id, q.price, price, shares, fees);
      const edge = multi ? prediction.cycle?.room : prediction?.quality?.passed ? prediction.expected : null;
      if (!Number.isFinite(edge) || !(edge > costPct + rules.edgeBps / 100)) {
        return { reason: (multi ? '十日情景空间' : '预期收益') + '不足以覆盖往返成本和缓冲', costPct: L.round4(costPct) };
      }
    }
  }
  return { order: { venue: 'paper', secid: id, side, shares, price, day, bps },
    costPct: costPct == null ? null : L.round4(costPct) };
}

function submit(account, order, { quote, at, fees, signal, note, clientOrderId }) {
  if (order?.venue !== 'paper' || !['buy', 'sell'].includes(order.side) || order.secid !== quote?.secid) {
    throw new Error('仅允许匹配标的的模拟委托');
  }
  if (clientOrderId && account.trades.some(t => t.clientOrderId === clientOrderId)) {
    return { error: { message: '委托已成交，禁止重复入账' } };
  }
  return (order.side === 'buy' ? L.applyBuy : L.applySell)(account, {
    quote: { ...quote, price: order.price }, shares: order.shares, today: order.day,
    t1: true, at, fees, source: 'quant', signal, note, clientOrderId,
  });
}

module.exports = { exposureIssue, slippageBps, roundTripPct, plan, submit };
