'use strict';

// 单一信号策略，盘中和回测共用。只返回意向，不能访问账户、券商或持久化层。
const Model = require('../../lib/quant/stock-model');
const Multi = require('../../lib/quant/stock-multi');
const { intradayBar } = require('./ashare-history');
const { shanghaiClock } = require('./paper-automation');

const DEFAULTS = Object.freeze({ edgeBps: 10, riskBps: 10 });
const RANGES = Object.freeze({ edgeBps: [0, 200], riskBps: [1, 100] });
const multi = rules => rules?.engine === 'multi';
const adaptive = rules => rules?.engine === 'adaptive' || multi(rules);
const version = rules => multi(rules) ? Multi.VERSION : Model.VERSION;
// 现有普通 A 股按 0.01 元一档，单个价位超过 50 基点时不新开仓。
const coarsePrice = price => !Number.isFinite(price) || price < 2;

function snapshot(q, day, source) {
  const bar = intradayBar(q, day, source);
  const { secondsOfDay } = shanghaiClock(q.quoteAt);
  // 上午和下午各计两小时。成交量按已交易时间线性折算，仅用于特征，成交上限始终用真实成交额。
  const elapsed = secondsOfDay <= 41400 ? secondsOfDay - 34200 : 7200 + secondsOfDay - 46800;
  const fraction = Math.min(1, Math.max(0.1, elapsed / 14400));
  return { ...bar, v: bar.v / fraction };
}

function live({ context, quote, market, marketIssue, day, previous, source }) {
  if (marketIssue || !market) return Model.unavailable('沪深 300 ' + (marketIssue || '缺报'));
  if (!context || context.previous !== previous) return Model.unavailable('等待历史日线与模型预热');
  const last = context.index.at(-1);
  if (!last || Math.abs(last.c - market.prevClose) > 0.011) return Model.unavailable('沪深 300 昨收不符');
  if (Math.abs((context.bars.at(-1)?.c || 0) - quote.prevClose) > 0.011) return Model.unavailable('模型日线与昨收不符');
  const model = context.version === Multi.VERSION ? Multi : Model;
  const result = model.update(context, snapshot(quote, day, source), intradayBar(market, day));
  return { ...result, marketAt: market.quoteAt, marketSource: market.quoteSource || '' };
}

function signalOf(held, change, score, rules) {
  if (held && change <= -rules.stopLoss) return '触发止损';
  if (held && change >= rules.takeProfit) return '触发止盈';
  if (held && score <= rules.sellScore) return '评分走弱';
  if (!held && score >= rules.buyScore) return '评分达到买入线';
  return '';
}

// 回撤占用上限的前 10% 不缩仓。之后同时收紧单股预算和全户新买入仓位上限。
// 已有全户停买开关优先。此处不清除回撤记录，也不主动处理自选之外的持仓。
function allocation(rules, risk) {
  const used = Math.max(0, Number(risk?.current) || 0) / rules.drawdownPct;
  const factor = Math.max(.1, 1 - 1.5 * Math.max(0, used - .1));
  return { factor, cap: Math.min(rules.exposurePct, factor * 100), defensive: used >= .5 };
}

function cycleDecision(held, rules, prediction, risk) {
  const { cycle: c, market: m, volPct, quality } = prediction;
  const block = reason => ({ side: '', blocked: true, reason });
  if (prediction.version !== Multi.VERSION || !(quality?.n >= Model.MIN_TEST) || !m || !c ||
      ![volPct, c.r5, c.r20, c.r60, c.ma20, c.room, c.rank, c.tilt, prediction.up].every(Number.isFinite)
      || !(volPct > 0) || typeof m.active !== 'boolean') return block('多周期数据不完整');
  const { factor, cap, defensive } = allocation(rules, risk);
  const rank = c.rank + (quality.passed ? c.tilt : 0);
  const weak = defensive && c.ma20 < 0;
  if (held) {
    const reason = weak ? '回撤已达上限一半，退出均线下方持仓'
      : !m.active ? '沪深 300 未站上 20 日或 60 日均线'
      : c.r60 > 10 && c.r5 < 0 ? '中期涨幅较大且五日动量转弱' : '';
    return reason ? { side: 'sell', reason, rank } : { side: '', reason: '继续持有', rank };
  }
  if (!risk) return block('全户估值不完整，暂停买入');
  if (risk.haltedAt) return block('全户回撤触线，暂停买入');
  if (coarsePrice(c.price)) return block('一档价差超过 50 基点，暂停低价股开仓');
  if (!m.active || m.stress) return block(m.stress ? '沪深 300 急跌，暂停新开仓' : '沪深 300 未站上 20 日或 60 日均线');
  if (weak) return block('回撤已达上限一半，暂停买入弱势股');
  const budgetPct = factor * Math.min(rules.budgetPct, rules.riskBps / volPct);
  const base = { side: '', rank, budgetPct, cap };
  if (c.r20 >= 10 || c.r60 >= 10) return { ...base, reason: '20 日或 60 日涨幅已达 10%，不追涨' };
  if (c.room <= rules.edgeBps / 100) return { ...base, reason: '十日情景空间不足' };
  return { ...base, side: 'buy', reason: '指数趋势允许，十日情景空间覆盖成本和缓冲' };
}

function decide({ held, change, score, rules, prediction, risk }) {
  const fallback = { side: '', reason: held ? '继续持有' : '未达买入线', rank: score, budgetPct: rules.budgetPct };
  const legacy = signalOf(held, change, score, rules);
  if (!adaptive(rules)) return legacy ? { ...fallback, side: held ? 'sell' : 'buy', reason: legacy } : fallback;

  // 保护性卖出不依赖指数或模型通过验证，不会退回按技术分开仓。
  if (held && (change <= -rules.stopLoss || change >= rules.takeProfit)) {
    return { ...fallback, side: 'sell', rank: -Infinity, reason: legacy };
  }
  const blocked = reason => ({ side: '', blocked: true, reason });
  if (!prediction?.ready) return blocked(prediction?.reason || '暂无模型信号');
  if (multi(rules)) return cycleDecision(held, rules, prediction, risk);
  if (!prediction.quality?.passed) return blocked(prediction.quality?.reason || '尚未通过样本外验证');
  const { up, expected, volPct, market } = prediction;
  if (![up, expected, volPct].every(Number.isFinite) || !(volPct > 0) || !market) return blocked('模型数据不完整');
  if (held) {
    if (up < 0.5 && expected < -rules.edgeBps / 100) {
      return { side: 'sell', reason: '模型转弱，预期跌幅超过缓冲', rank: expected / volPct };
    }
    return fallback;
  }
  if (market.stress) return blocked('沪深 300 低于均线且急跌，暂停新开仓');
  const budgetPct = Math.min(rules.budgetPct, rules.riskBps / volPct);
  const rank = expected / volPct;
  if (up <= 0.5 || expected <= rules.edgeBps / 100) {
    return { side: '', reason: '方向或预期收益不足', rank, budgetPct };
  }
  return { side: 'buy', reason: '模型看涨，预期覆盖往返成本和缓冲', rank, budgetPct };
}

// 先卖后买。同一方向内使用各自的模型优先级或原技术分。
function compare(a, b) {
  if (a.side !== b.side) return a.side === 'sell' ? -1 : 1;
  return a.side === 'sell' ? a.rank - b.rank : b.rank - a.rank;
}

module.exports = { DEFAULTS, RANGES, adaptive, multi, version, allocation, coarsePrice, snapshot, live, signalOf, decide, compare };
