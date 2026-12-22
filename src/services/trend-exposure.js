'use strict';

// 仅管理趋势版模拟账户。基金投票和股票预测只看原信号，不把资金配置当成看涨证据。
const L = require('./paper-ledger');
const Execution = require('./paper-quant-execution');
const Strategy = require('./stock-strategy');
const Model = require('../../lib/quant/stock-model');

const DEFAULT_MIN = 20;
function minimum(rules) {
  if (!Strategy.trend(rules)) return 0;
  // 旧账号可能配置过低于 20% 的硬上限，升级不能抬高它。
  return rules.minExposurePct === undefined ? Math.min(DEFAULT_MIN, rules.exposurePct ?? 100) : rules.minExposurePct;
}

function measure(account, risk, targetPct) {
  const equity = risk?.equity;
  if (!(equity > 0) || !Number.isFinite(equity) || !Number.isFinite(account.cash)) return null;
  const value = L.round2(equity - account.cash);
  if (value < 0) return null;
  return { targetPct, equity, value, currentPct:L.round4(value / equity * 100),
    gap:Math.max(0, L.round2(equity * targetPct / 100 - value)) };
}

// 不要求普通买点、站上指数均线或达到通常的上涨概率。短期验证、完整的历史、
// 防守档、追涨限制和交易成本仍适用。按当前模型的方向概率排序，中期排名用于同分。
function eligible(p, score) {
  const c = p?.cycle;
  return Number.isFinite(score) && p?.ready === true && p.quality?.passed === true
    && Number.isSafeInteger(p.quality.n) && p.quality.n >= Model.MIN_TEST
    && Number.isSafeInteger(p.samples) && p.samples >= Model.MIN_TRAIN && Strategy.trendInput(p) && !p.market.stress
    && [p.volPct,c.price,c.rank,c.tilt,c.ma20,c.room,c.r5,c.r20,c.r60].every(Number.isFinite)
    && p.volPct > 0 && c.price > 0 && !Strategy.coarsePrice(c.price) && c.r20 < 10 && c.r60 < 10;
}

// 日内名额不够逐只试买时，在仍能补足的可成交方案中先选模型方向最强的股票。
// 如果所有组合都不足，优先用尽合规容量。每成交一笔就重算现金、风险和行业余量。
function choose(options, slots, gap, regular) {
  const priority = (a,b) => b.prediction.up - a.prediction.up
    || b.prediction.cycle.rank - a.prediction.cycle.rank || b.score - a.score
    || a.q.secid.localeCompare(b.q.secid);
  const bySize = options.slice().sort((a,b) => b.cover - a.cover || priority(a,b));
  const largest = bySize.slice(0, slots);
  const sum = largest.reduce((s,r) => s + r.cover, 0);
  // 允许普通买单先行，但不能把它本身又算作一个未来可补仓的名额。
  if (regular) {
    const rest = bySize.filter(o => o.q.secid !== regular.q.secid).slice(0, slots-1);
    if (rest.reduce((s,r) => s + r.cover, regular.cover) + .005 >= Math.min(gap,sum)) return regular;
  }
  if (sum + .005 < gap) return largest.sort(priority)[0];
  const rest = largest.length < slots ? sum : sum - largest.at(-1).cover;
  return options.sort(priority).find(o => largest.includes(o) || o.cover + rest + .005 >= gap);
}

function create({ rules, day, quotes, cfg, read, marketIssue = '', slippage, limitRatio }) {
  const target = minimum(rules);
  if (!target) return null;
  const pool = [], attempted = new Set();
  let stress = false, retained = 0, reason = '', filled = 0;
  const before = read();
  const initial = measure(before.account, before.risk, target);

  function consider(item) {
    if (item.prediction?.market?.stress) stress = true;
    if (!item.held && eligible(item.prediction, item.score)) pool.push(item);
  }

  // 保留每股每天一次的约束。普通整笔卖出会穿底时留仓，仍可在后续扫描触发硬退出。
  function retain(item, order) {
    const { account, risk, today } = read();
    if (order.side !== 'sell' || item.rank === -Infinity || stress || !risk || risk.haltedAt || today.halted) return false;
    const a = Strategy.allocation(rules, risk);
    if (a.defensive && item.prediction?.cycle?.ma20 < 0) return false;
    const mark = measure(account, risk, target);
    if (!mark || mark.currentPct > a.cap && a.cap < target) return false;
    const left = L.round2(mark.value - order.shares * item.q.price);
    const cash = L.round2(account.cash + L.sellProceedsOf(order.shares * order.price, cfg.fees, order.secid));
    if (left + .005 >= (left + cash) * target / 100) return false;
    retained++;
    return true;
  }

  function propose(item,account,budgetPct,cap,mark) {
    const { q, prediction } = item;
    const budget = (account.initial + (account.capital?.injected || 0)) * budgetPct / 100;
    const plan = Execution.plan({ account, quotes, q, side:'buy', cfg, day, rules, ratio:item.ratio ?? limitRatio?.(q),
      budget, prediction, cap, slippage, topUp:mark });
    if (plan.reason) return { ...item, plan };
    const { price, shares } = plan.order;
    const value = shares * q.price, debit = L.buyCostOf(price * shares, cfg.fees, q.secid);
    return { ...item, plan, cap, budgetPct, cover:value + (debit - value) * target / 100 };
  }

  function *orders(ordinary) {
    const buys = [];
    for (const item of ordinary) {
      if (item.side === 'sell') yield item;
      else buys.push(item);
    }
    for (;;) {
      const { account, risk, today } = read();
      const mark = measure(account, risk, target);
      if (!mark) { reason = '全户估值不完整，暂停补仓'; break; }
      if (mark.gap <= 0) { reason = ''; break; }
      const slots = rules.maxBuys - today.buys;
      const allocation = Strategy.allocation(rules, risk);
      reason = risk.haltedAt ? '全户回撤触线，暂停补仓'
        : today.halted ? '自动卖出日亏损触线，暂停补仓'
        : marketIssue ? '指数行情不完整，暂停补仓'
        : stress ? '沪深 300 急跌，暂停补仓'
        : slots <= 0 ? '今日开仓次数已满'
        : mark.currentPct >= allocation.cap ? '达到当前风控仓位上限' : '';
      if (reason) break;
      const first = buys[0];
      const regular = first && propose(first,account,first.budgetPct,first.cap,null);
      // 拦截原因仍按原路径记录。单笔已能覆盖平均缺口时不改变普通下单顺序。
      if (regular && (regular.plan.reason || regular.cover * slots >= mark.gap)) {
        buys.shift();
        yield regular;
        continue;
      }
      const options = [];
      let blocked = '';
      for (const item of pool) {
        const { q, prediction:p } = item;
        if (attempted.has(q.secid) || account.positions[q.secid]?.shares > 0) continue;
        if (allocation.defensive && p.cycle.ma20 < 0) { blocked ||= '防守档暂停买入弱势股'; continue; }
        const budgetPct = allocation.factor * Math.min(rules.budgetPct, rules.riskBps / p.volPct);
        const option = propose(item,account,budgetPct,allocation.cap,mark);
        if (option.plan.reason) { blocked ||= option.plan.reason; continue; }
        options.push({ ...option,
          side:'buy', topUp:true, reason:'最低仓位补仓 · 目标 ' + target + '%，趋势模型检验通过' });
      }
      if (!options.length && !regular) { reason = blocked || '暂无通过检验且可交易的补仓标的'; break; }
      const candidate = choose(options, slots, mark.gap, regular);
      if (candidate === regular) {
        buys.shift();
        yield regular;
        continue;
      }
      attempted.add(candidate.q.secid);
      yield candidate;
      if (read().account.positions[candidate.q.secid]?.shares > 0) {
        filled++;
        const i = buys.findIndex(b => b.q.secid === candidate.q.secid);
        if (i >= 0) buys.splice(i,1);
      }
    }
    yield* buys;
  }

  function summary(observeOnly) {
    const { account, risk } = read(), end = measure(account,risk,target);
    return { targetPct:target, ...(observeOnly ? initial : end), retained, filled, reason,
      ...(observeOnly ? { simulated:true, plannedPct:end?.currentPct ?? null } : {}) };
  }
  return { consider, retain, orders, summary };
}

module.exports = { DEFAULT_MIN, minimum, measure, create };
