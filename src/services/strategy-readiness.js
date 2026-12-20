'use strict';

const { isTradingDay, prevTradingDay } = require('./paper-automation');
const { verifiedHistory } = require('./strategy-estimates');

// 正式训练至少切 4 段，walkForward 要求每段不少于 8 个决策日。
const MIN_DAYS = 4 * 8;
const EVENING = 20 * 60 + 30;
const FALLBACK = 22 * 60 + 30;

function readiness(history, bands) {
  // 与正式训练保持同一组数据和标签。历史预训练、事后重建均不得补足缺口。
  if (history?.quantOnly !== true || history.quality?.reconstructed > 0) throw new Error('样本检查必须使用正式训练的留存记录');
  const { buildDataset, QUANT_GATES, CLASS_ORDER } = require('./strategy-quant');
  const ds = buildDataset(verifiedHistory(history), { bands });
  const rows = ds.samples.length, days = ds.dates.length;
  const ready = rows >= QUANT_GATES.minSamples && days >= MIN_DAYS
    && CLASS_ORDER.every(c => ds.counts[c] >= QUANT_GATES.minPerClass);
  return { rows, days, counts:ds.counts, ready, minDays:MIN_DAYS };
}

// 已完成的午后周训无法覆盖晚间才公布的净值。只比较最近一个晚间检查时段，
// 不因跨午夜、重启或同一批净值重复到达而重新训练。
function eveningCheckDue({ today, clock, checkedAt, records = [], holidays }) {
  if (!isTradingDay(today,holidays)) return false;
  const catchUp = clock >= 6 * 60 && clock < 8 * 60 + 30;
  if (!catchUp && clock < EVENING) return false;
  const date = catchUp ? prevTradingDay(today,holidays) : today;
  if (Number(checkedAt) >= Date.parse(date + 'T20:30:00+08:00')) return false;
  if (catchUp || clock >= FALLBACK) return true;
  return records.some(r => r && !r.backfill && r.source !== 'backfill' && r.date < today
    && [r.eval?.items,r.eval?.forecasts].some(list => list?.some(i =>
      i.evalDate === today && Number.isFinite(i.evalPct))));
}

module.exports = { MIN_DAYS, readiness, eveningCheckDue };
