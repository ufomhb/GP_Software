'use strict';

// 各历史引擎保留原来的实现和参数。趋势版沿用增强版的中期排序、风险上限和止损止盈。
const Prior = require('./stock-strategy-breadth');
const Trend = require('../../lib/quant/stock-trend');
const B = require('../../lib/quant/stock-breadth');

const trend = rules => rules?.engine === 'trend';
const enhanced = rules => trend(rules) || Prior.enhanced(rules);
const multi = rules => trend(rules) || Prior.multi(rules);
const adaptive = rules => trend(rules) || Prior.adaptive(rules);
const version = rules => trend(rules) ? Trend.VERSION : Prior.version(rules);
function previousRules(rules) {
  if (!trend(rules)) return Prior.previousRules(rules);
  const { minExposurePct, ...previous } = rules;
  return { ...previous, engine:'breadth' };
}
const allocation = (rules,risk) => Prior.allocation(trend(rules) ? previousRules(rules) : rules,risk);
const block = reason => ({ side:'', blocked:true, reason });

function trendInput(p) {
  if (!p?.ready) return null;
  const t=p.trend, mode=Prior.regime(p);
  if (p.version!==Trend.VERSION || !mode || !t || !p.cycle || !p.quality
      || typeof t.rising!=='boolean' || typeof t.passed!=='boolean'
      || ![t.r20,t.relative,t.effect,t.anchor,t.tilt,p.up,p.market.ma20,p.market.volPct].every(Number.isFinite)
      || t.relative<0 || t.relative>12 || !(p.market.volPct>0) || Math.abs(t.effect)>.08
      || (!t.rising && t.effect!==0) || (t.rising && (t.r20<0 || p.market.ma20<0))
      || t.anchor<0 || t.anchor>1 || p.up<0 || p.up>1 || Math.abs(t.tilt)>2) return null;
  return mode;
}

function decide(args) {
  const { rules, prediction:p, held, change, risk } = args;
  if (!trend(rules)) return Prior.decide(args);
  const previous = previousRules(rules);
  if (held && (change <= -rules.stopLoss || change >= rules.takeProfit)) {
    return Prior.decide({ ...args, rules:previous, prediction:null });
  }
  if (!p?.ready) return block(p?.reason || '趋势版尚未就绪');
  const t=p.trend, mode=trendInput(p);
  if (!mode) return block('趋势或验证数据不完整');
  // 先用原有方向信号筛选中期机会，避免因短期回调预测一次性扩大组合风险。
  const rebound = !held && !mode.full && t.rising && p.breadth.rising>=5 && t.anchor<B.PRIOR && p.up>.5;
  const anchor = { ...p, version:B.VERSION, up:rebound ? p.up : t.anchor, cycle:{ ...p.cycle, tilt:t.tilt },
    quality:{ ...p.quality, passed:t.passed } };
  const d=Prior.decide({ ...args, rules:previous, prediction:anchor });
  if (d.blocked) return d;
  // 轻微跌破均线时不额外退出。偏离超过一个日波动幅度且短期支持不足才收紧。
  if (!mode.full && p.market.ma20 < -Math.max(.5,p.market.volPct) && p.up<B.PRIOR) {
    const reason='谨慎档下指数跌离二十日均线超过一个日波动幅度，短期方向不足';
    return held ? { ...d, side:'sell', reason } : block(reason);
  }
  if (held) {
    // 不放宽中期高位转弱、急跌、硬止损或防守档退出。
    if (d.side==='sell' && change>0 && p.cycle.r5>0 && !p.market.stress && Number.isFinite(risk?.current)
        && !risk.haltedAt && !allocation(rules,risk).defensive) {
      return { ...d, side:'', reason:'持仓盈利且五日动量仍为正，暂缓市场信号退出' };
    }
    return d;
  }
  if (d.side==='buy' && mode.full && t.r20<=0) {
    return { ...d, budgetPct:.25*d.budgetPct, reason:'指数二十日尚未转正，按四分之一预算开仓' };
  }
  if (d.side==='buy' && rebound) return { ...d, reason:'上升趋势中回调信号转强，按四分之一预算试仓' };
  return d;
}

module.exports={ ...Prior, trend, enhanced, multi, adaptive, version, previousRules, allocation, decide, trendInput };
