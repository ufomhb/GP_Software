'use strict';

const { createHash } = require('node:crypto');
const { predictPretraining, bearish } = require('./fund-pretraining');
const { pretrainInWorker } = require('./strategy-quant');
const { compareQuantAdds } = require('./fund-add-history');
const { addEvidence } = require('./fund-paper-review');

const HISTORY = 360;
// 旧版没有留出概率分布，无法由最终全量权重还原。已通过的复核只在下次正式重训时更新。
function needsDiagnostics(p) {
  return !!(p?.summary?.ready && !p.summary.dip?.risk && !p.validation?.passed && !p.transient);
}
function eligibilityKey({ history, rules, bands }) {
  return createHash('sha256').update(JSON.stringify([history.holdingKey, history.separate,
    history.days, rules, bands])).digest('hex');
}

// 只传给研究线程。旧估值、实盘建议、当日持仓份额、推算的净值涨跌都不进入拟合。
async function prepareCandidate({ history, key, rules, bands, strategySeries, getKline, previous, refresh }) {
  const before = history.dates[0] || history.asOf;
  const codes = history.codes.filter(c => !history.etfSet.includes(c));
  if (!codes.length) return null;
  if (previous?.key === key && !previous.transient && !needsDiagnostics(previous) && previous.summary?.before <= before
    && (!refresh || (previous.model && previous.summary.before === before))) return previous;
  const failure = () => ({ key, transient:true, trainedAt:Date.now(), model:null, summary:{ ready:false, before,
    reason:'预训练历史数据暂不完整，正式训练不受影响' } });
  try {
    const [series, index] = await Promise.all([
      strategySeries(codes,HISTORY), getKline('1.000001',101,HISTORY),
    ]);
    if (index?.stale || !index?.candles?.length) return failure();
    const marketBars = index.candles.filter(p => p.d < before).map(p => ({d:p.d,c:Number(p.c)}));
    const navByCode = new Map();
    for (const item of series.items || []) {
      const code = String(item.code);
      if (!codes.includes(code) || item.stale || item.type === 'etf') continue;
      const nav = new Map();
      for (const p of item.points || []) {
        if (!(p.d < before)) continue;
        if (nav.has(p.d)) { nav.set(p.d,null); continue; }
        nav.set(p.d, {nav:p.c, pct:p.pct, knownDate:p.knownDate, reported:p.reported, verified:p.verified});
      }
      if (nav.size) navByCode.set(code,nav);
    }
    if (navByCode.size !== codes.length) return failure();
    const result = await pretrainInWorker({navByCode,marketBars,before,bands,addDip:rules.addDip});
    return {key,trainedAt:Date.now(),...result};
  } catch { return failure(); }
}

// 预训练参数早于全部正式决策。逐日预测只能读当时已经披露到的净值和当时已有的交易日历。
function reviewPredictions(history, predictions, model) {
  const output = new Map();
  for (const date of history.dates) {
    const entries = new Map();
    const rows = history.rowsByDate.get(date) || [];
    const marketBars = history.reviewMarket.filter(p => p.d <= date);
    for (const [code,pred] of predictions.get(date) || []) {
      const through = rows.find(r => r.code === code)?.navDate;
      const bars = history.reviewBars.get(code)?.filter(p => p.d <= through && p.d < date);
      const probs = bars && predictPretraining({model,code,bars,marketBars,date});
      entries.set(code,probs ? {...pred,addRisk:bearish(probs)} : pred);
    }
    output.set(date,entries);
  }
  return output;
}

function validateAdds({ original, filtered, preds, summary, comparison, formalPassed }) {
  const actual = new Set(filtered.flatMap(r => r.items.filter(i => i.action === 'add')
    .map(i => r.date + '/' + i.code)));
  const days = original.map(r => ({
    date:r.date, eligible:r.eligible,
    items:r.eval.items.filter(i => i.action === 'add' && ['right','wrong'].includes(i.verdict)).map(i => {
      const risk = preds.get(r.date)?.get(i.code)?.addRisk;
      return {action:'add',right:i.verdict === 'right',covered:typeof risk === 'boolean',
        conflict:risk === true && !actual.has(r.date + '/' + i.code)};
    }),
  }));
  const test = addEvidence(days);
  const pair = compareQuantAdds(original,filtered);
  const {holdout,dip} = summary;
  const reason = !formalPassed ? '正式基金模型尚未通过原有验证'
    : !(holdout?.brier < holdout?.baselineBrier) ? '历史留出段概率误差未优于频率基准'
    : !dip?.filteredDecided || dip.filteredRight/dip.filteredDecided <= dip.hitRate
      ? '历史回调留出段未改善'
    : !test.passed ? test.reason
    : !pair.passed ? pair.reason
    : !comparison.add.passed || !Number.isFinite(comparison.objectiveDelta) || comparison.objectiveDelta < 0
      ? '加入复核后未通过原有的规则对照' : '';
  return {passed:!reason,reason:reason || '独立复核通过',base:pair.base,filtered:pair.quant,
    avoided:test.avoided,missed:test.missed};
}

module.exports = { eligibilityKey, prepareCandidate, reviewPredictions, validateAdds, needsDiagnostics };
