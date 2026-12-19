'use strict';

// 诊断代码不参与排序和交易。按初始本金折算百分点，逐日记录开盘成交后与收盘持仓市值。
// 用昨日收盘持仓对应指数隔夜收益、今日开盘持仓对应指数日内收益。个股及执行为剩余项。
const L = require('./paper-ledger');

function canAttribute(data) {
  if (!data.multi || data.interval || !data.useIndex) return false;
  const ids = new Set(data.series.map(s => s.secid));
  return !data.events.some(e => ids.has(e.secid) && e.exDate >= data.dates[0] && e.exDate <= data.dates.at(-1));
}

function exposureTrace(principal) {
  let n = 0, previousValue = 0, previousClose = null;
  let overnight = 0, intraday = 0, gaps = 0, movements = 0, matched = 0;
  const pct = v => L.round4(100 * v / principal);
  return {
    record(index, opening, close) {
      n++;
      const gap = previousClose ? index.o / previousClose - 1 : 0;
      const move = index.c / index.o - 1;
      overnight += previousValue;
      intraday += opening;
      gaps += gap;
      movements += move;
      matched += previousValue * gap + opening * move;
      previousValue = close;
      previousClose = index.c;
    },
    result(report) {
      if (!n) return null;
      const constant = (overnight * gaps + intraday * movements) / n;
      return { exposure:pct(constant), timing:pct(matched - constant),
        stockAndExecution:pct(report.profit + report.fees - matched), fees:pct(-report.fees), net:report.pct };
    },
  };
}

// 旧模型的漏斗以股日为单位，独立于真实持仓、买入次数与委托限制。末项不代表可成交。
function priorFunnel(data, rules) {
  const r = { ready:0, validated:0, calm:0, up:0, edge:0, days:0 };
  const dates = new Set();
  for (const stock of data.series) for (const s of stock.samples) {
    const p = s.previousPrediction;
    if (!s.active || !p?.ready) continue;
    r.ready++;
    if (!p.quality.passed) continue;
    r.validated++;
    if (p.market.stress) continue;
    r.calm++;
    if (p.up <= .5) continue;
    r.up++;
    if (p.expected <= rules.edgeBps / 100) continue;
    r.edge++;
    dates.add(s.signalDay);
  }
  return { ...r, days:dates.size };
}

// 成交价已包含两层滑点。按相同股数拆开最小价位取整后的实际差额，
// 不在期末再次扣费。公司行动只统计登记日实际持有并已入账的权益。
function executionTrace(fees) {
  const costs = { cashDividend:0, bonusShares:0, distributions:0, slippage:0, impact:0 };
  const gaps = new Map();
  return {
    distribute(applied) {
      for (const ev of applied) {
        costs.cashDividend += ev.cash;
        costs.bonusShares += ev.sharesAfter - ev.sharesBefore;
        costs.distributions++;
      }
    },
    fill(order, mid) {
      const { side, secid, price, shares, bps } = order;
      const unit = (side === 'buy' ? 1 : -1) * shares;
      const base = L.roundToTick(L.slippagePrice(mid, side, fees), secid);
      const slippage = L.round2((base - mid) * unit);
      const impact = L.round2((price - base) * unit);
      costs.slippage += slippage;
      costs.impact += impact;
      return { mid, bps, slippage, impact };
    },
    missing(secid, day) {
      const item = gaps.get(secid) || { secid, first:day, days:0 };
      if (item.last !== day) item.days++;
      item.last = day;
      gaps.set(secid, item);
    },
    result() {
      const missingQuotes = [...gaps.values()].sort((a,b) => b.days - a.days).slice(0,10);
      return { costs:{ ...costs, slippage:L.round2(costs.slippage), impact:L.round2(costs.impact),
        cashDividend:L.round2(costs.cashDividend) }, missingQuotes, missingStocks:gaps.size };
    },
  };
}

// 一个窗口可同时存在多项原因，保留双方的成交与估值信息，不能让第一项遮掉其他原因。
function validationIssues(days, candidate, reference, paired) {
  const issues = [];
  if (days < 10) issues.push('交易日不足 10 日');
  if (candidate.sells < 2) issues.push('策略卖出少于 2 笔');
  if (paired && reference.sells < 2) issues.push('对照卖出少于 2 笔');
  for (const [name, r] of [['策略',candidate], ['对照',reference]]) {
    if (!r.missingDays) continue;
    const ids = r.missingQuotes?.slice(0,3).map(q => q.secid.slice(2)).join('、');
    issues.push(name + '持仓缺价 ' + r.missingDays + ' 日' + (ids ? '（' + ids + (r.missingStocks > 3 ? '等' : '') + '）' : ''));
  }
  if (candidate.haltedAt) issues.push('策略触发回撤停买');
  if (candidate.pct <= reference.pct) issues.push('收益未超过对照');
  if (paired && candidate.mdd > reference.mdd) issues.push('最大回撤高于对照');
  return issues;
}

module.exports = { canAttribute, exposureTrace, priorFunnel, executionTrace, validationIssues };
