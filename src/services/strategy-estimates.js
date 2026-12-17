'use strict';

// 以「当天留存」和「事后推算」两条路径管理场外基金估值。缺证据的日期可供查看，
// 不能用于拟合参数、验证候选或启用模型。0% 是有效观测，空值和非法价格不是。
const sources = new Set(['holdings', 'etf', 'official', 'estimate']);
function estimateOf(raw, date) {
  const pct = raw?.pct;
  if (typeof pct !== 'number' && typeof pct !== 'string') return null;
  if (!String(pct).trim() || !Number.isFinite(Number(pct)) || Number(pct) <= -100) return null;
  const kind = raw.kind || raw.pctKind || 'estimate';
  if (!sources.has(kind)) return null;
  // 旧冻结文件没有 capturedAt，按文件中的当日键读取。有采集时间则要求收盘至当晚。
  if (raw.capturedAt !== undefined) {
    const start = Date.parse(date + 'T15:00:00+08:00');
    if (!Number.isFinite(raw.capturedAt) || !Number.isFinite(start)
      || raw.capturedAt < start || raw.capturedAt >= start + 9 * 3600000) return null;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw.at) && !raw.at.startsWith(date)) return null;
  return { pct: Number(pct), kind };
}

// 归档只追加已经冻结的收盘快照，不能改写推送出去的原始建议和估值。
function closingEstimates(port, date, capturedAt) {
  const rows = [];
  for (const r of port?.heldRows || port?.rows || []) {
    if (!r.held || r.pctStale || r.estimateFrozen !== true || !r.code) continue;
    const pct = r.decisionPct === undefined ? r.pct : r.decisionPct;
    const kind = r.decisionKind ?? r.pctKind;
    if (!sources.has(kind)) continue;
    const observed = estimateOf({ pct, kind, capturedAt }, date);
    if (observed) rows.push({ code: String(r.code), ...observed, capturedAt });
  }
  return rows;
}

async function historicalEstimates({ funds, dates, records, frozen, reconstruct }) {
  const values = new Map(funds.map(f => [f.code, new Map()]));
  const excludedDates = new Set();
  const estimatedDates = new Set();
  const quality = { openFunds: values.size, observed: 0, reconstructed: 0, missing: 0,
    totalDays: dates.length, excludedDays: 0, usableDays: dates.length };
  const live = new Map();
  for (const rec of records) {
    if (!rec || rec.source === 'backfill' || rec.backfill) continue;
    const day = new Map();
    for (const item of rec.items || []) {
      if (item.estimateFrozen !== true || !Number.isFinite(rec.createdAt)) continue;
      const obs = estimateOf({ ...item, capturedAt: rec.createdAt }, rec.date);
      if (obs) day.set(String(item.code), obs);
    }
    for (const item of rec.closingEstimates || []) {
      if (!Number.isFinite(item.capturedAt)) continue;
      const obs = estimateOf(item, rec.date);
      if (obs) day.set(String(item.code), obs);
    }
    live.set(rec.date, day);
  }
  for (const [code, byDate] of values) {
    for (const date of dates) {
      const obs = estimateOf(frozen(date, code), date) || live.get(date)?.get(code);
      if (obs) {
        byDate.set(date, { ...obs, observed: true });
        quality.observed++;
      } else {
        excludedDates.add(date);
        quality.missing++;
      }
    }
  }
  quality.excludedDays = excludedDates.size;
  quality.usableDays -= excludedDates.size;
  if (reconstruct && excludedDates.size) {
    const gaps = dates.filter(d => excludedDates.has(d));
    const incomplete = funds.filter(f => values.get(f.code).size < dates.length);
    const replay = await reconstruct({ funds: incomplete, dates: gaps });
    for (const [code, byDate] of values) {
      for (const date of gaps) {
        if (byDate.has(date)) continue;
        const est = estimateOf(replay?.get(code)?.get(date), date);
        if (!est) continue;
        byDate.set(date, { ...est, observed: false });
        estimatedDates.add(date);
        quality.reconstructed++;
        quality.missing--;
      }
    }
  }
  return { values, quality, excludedDates, estimatedDates };
}

function verifiedHistory(history) {
  if (!history.excludedDates?.size) return history;
  const dates = history.dates.filter(d => !history.excludedDates.has(d));
  // 净值索引仍保留完整日历，用以查找次日真实标签。不能跨过被剔除的决策日取收益。
  const factorsByDate = new Map(dates.map(d => [d, history.factorsByDate.get(d)]));
  return { ...history, dates, factorsByDate, from: dates[0] || '', to: dates.at(-1) || '' };
}

module.exports = { closingEstimates, historicalEstimates, verifiedHistory };
