'use strict';

// 原技术评分、自适应、原多周期保留同一实现及回放指纹。增强版只产生模拟意向。
const Classic = require('./stock-strategy-classic');
const M = require('../../lib/quant/stock-model');
const Breadth = require('../../lib/quant/stock-breadth');

const enhanced = rules => rules?.engine === 'breadth';
const multi = rules => enhanced(rules) || Classic.multi(rules);
const adaptive = rules => enhanced(rules) || Classic.adaptive(rules);
const version = rules => enhanced(rules) ? Breadth.VERSION : Classic.version(rules);
const previousRules = rules => ({ ...rules, engine:enhanced(rules) ? 'multi' : 'adaptive' });

// 增强版在回撤用掉限额的 20% 后开始线性缩仓。用掉一半时仅剩四成预算，
// 继续回撤时收紧速度高于旧版。全户停买和手工仓位上限始终优先。
function allocation(rules, risk) {
  if (!enhanced(rules)) return Classic.allocation(rules, risk);
  const used = Math.max(0, Number(risk?.current) || 0) / rules.drawdownPct;
  const factor = Math.max(.1, 1 - 2 * Math.max(0, used - .2));
  return { factor, cap:Math.min(rules.exposurePct, 100 * factor), defensive:used >= .5 };
}

function regime(p) {
  const b = p.breadth, m = p.market;
  if (!b || !m || typeof m.active !== 'boolean' || typeof m.stress !== 'boolean'
      || ![b.n, b.size, b.above, b.rising].every(Number.isSafeInteger)
      || b.n < 1 || b.size < b.n || b.above < 0 || b.above > b.n || b.rising < 0 || b.rising > 10
      || b.sufficient !== (b.n >= Breadth.MIN_STOCKS && b.n >= b.size / 2)) return null;
  const confirm = b.sufficient && b.above * 2 >= b.n;
  // 仅在指数和自选均有支撑时，允许在两条指数均线下方提前参与修复。
  const recovering = b.rising >= 5 && confirm;
  const retreat = b.rising < 5 && !confirm;
  const exit = retreat || (!m.active && !recovering);
  const full = b.sufficient && 5 * b.above >= 2 * b.n && b.rising >= 6;
  return { full, exit, retreat };
}

function decide(args) {
  const { rules, held, change, score, prediction:p, risk } = args;
  if (!enhanced(rules)) return Classic.decide(args);
  // 即使缺少行情广度或尚未通过短期检验，原止损、止盈仍优先。
  if (held && (change <= -rules.stopLoss || change >= rules.takeProfit)) {
    return { side:'sell', reason:Classic.signalOf(true, change, score, rules), rank:-Infinity };
  }
  const block = reason => ({ side:'', blocked:true, reason });
  if (!p?.ready) return block(p?.reason || '等待增强版量价与指数历史');
  const mode = regime(p), c = p.cycle;
  if (p.version !== Breadth.VERSION || !c || !mode || !(p.volPct > 0)
      || ![p.up,p.volPct,c.price,c.rank,c.tilt,c.ma20,c.room,c.r5,c.r20,c.r60].every(Number.isFinite)
      || p.up < 0 || p.up > 1 || !(p.samples >= M.MIN_TRAIN)) return block('增强版多周期数据不完整');
  const { factor, cap, defensive } = allocation(rules, risk);
  const weak = defensive && c.ma20 < 0;
  if (held) {
    const reason = weak ? '回撤已达上限一半，退出弱势持仓'
      : mode.retreat ? '指数近十日上涨不足五天，自选股缺乏同步支撑'
      : mode.exit ? '指数跌破两条均线，自选股未确认修复'
      : c.r60 > 10 && c.r5 < 0 ? '中期涨幅较大且五日动量转弱' : '';
    return { side:reason ? 'sell' : '', rank:c.rank, reason:reason || '继续持有' };
  }
  if (!risk || !Number.isFinite(risk.current)) return block('全户估值不完整，暂停买入');
  if (risk.haltedAt) return block('全户回撤触线，暂停买入');
  if (Classic.coarsePrice(c.price)) return block('一档价差超过 50 基点，暂停低价股开仓');
  if (weak) return block('回撤已达上限一半，暂停买入弱势股');
  if (mode.exit || p.market.stress) return block('指数急跌或市场支撑不足，暂停新开仓');
  if (!(p.quality?.n >= M.MIN_TEST)) return block('增强版已兑现的短期验证不足');
  if (!mode.full && (!Number.isFinite(score) || p.up < Breadth.PRIOR)) return block('谨慎仓位下短期方向支持不足');
  if (c.r20 >= 10 || c.r60 >= 10) return block('20 日或 60 日涨幅已达 10%，不追涨');
  if (c.room <= rules.edgeBps / 100) return block('十日情景空间不足');

  // 广度不足或信号分歧时，同时收紧单股预算和组合上限。技术分只用于谨慎档内排序。
  const scale = mode.full ? 1 : .25;
  const tilt = p.quality.passed ? c.tilt : 0;
  const rank = mode.full ? c.rank : score + 5 * tilt;
  const budgetPct = scale * factor * Math.min(rules.budgetPct, rules.riskBps / p.volPct);
  return { side:'buy', rank, budgetPct, cap:Math.min(cap, 100 * factor * scale),
    reason:mode.full ? '指数与自选股走势确认，按波动预算开仓'
      : '趋势或自选股广度待确认，按四分之一预算试仓' };
}

module.exports = { ...Classic, enhanced, multi, adaptive, version, previousRules, regime, allocation, decide };
