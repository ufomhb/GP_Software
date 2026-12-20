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
  const navDate = String(raw.navDate || '').slice(0, 10);
  if (navDate && (!/^\d{4}-\d{2}-\d{2}$/.test(navDate) || navDate > date)) return null;
  return { pct: Number(pct), kind, ...(navDate ? { navDate } : {}) };
}

// 归档只追加已经冻结的收盘快照，不能改写推送出去的原始建议和估值。
function closingEstimates(port, date, capturedAt) {
  const rows = [];
  for (const r of port?.heldRows || port?.rows || []) {
    if (!r.held || r.pctStale || r.estimateFrozen !== true || !r.code) continue;
    const pct = r.decisionPct === undefined ? r.pct : r.decisionPct;
    const kind = r.decisionKind ?? r.pctKind;
    if (!sources.has(kind)) continue;
    const observed = estimateOf({ pct, kind, capturedAt, navDate: r.navDate }, date);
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
      const archived = live.get(date)?.get(code);
      const obs = estimateOf(frozen(date, code), date) || archived;
      if (obs && !obs.navDate && archived?.navDate && obs.pct === archived.pct) obs.navDate = archived.navDate;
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

// 旧冻结估值常常只保存涨跌幅。只从真实归档提取当时能看到的净值日期，
// 不拿历史回放、事后新增的 T-1 净值、回评涨跌幅替换当天决策输入。
// 收盘后创建的记录可证明次日起已披露，不能倒灌进当天的收盘样本。
function disclosureEvidence(records, observations) {
  const byCode = new Map();
  const note = (code, navDate, at, pending = false) => {
    if (!Number.isFinite(at) || at <= 0 || at > 8640000000000000 - 86400000
      || !/^\d{4}-\d{2}-\d{2}$/.test(navDate)) return;
    const day = new Date(at + 8 * 3600000).toISOString().slice(0, 10);
    if (navDate > day) return;
    const key = String(code);
    if (!byCode.has(key)) byCode.set(key, []);
    byCode.get(key).push({ at, day, navDate, pending });
  };
  for (const r of records) {
    if (!r || r.backfill || r.source === 'backfill') continue;
    const start = Date.parse(r.date + 'T00:00:00+08:00');
    if (r.createdAt >= start && r.createdAt < start + 86400000) {
      for (const i of [...(r.items || []), ...(r.observe || [])]) note(i.code, i.navDate, r.createdAt);
      for (const i of r.pending || []) note(i.code, i.navDate, r.createdAt, true);
    }
    for (const i of r.eval?.items || []) {
      if (i.evalDate > r.date && Number.isFinite(i.evalPct)) note(i.code, i.evalDate, r.eval.evaluatedAt);
    }
  }
  for (const [code, days] of observations) for (const [date, item] of days) {
    // 无采集时间的归档只可作为后续日期的证据。当前样本的原始 navDate 优先。
    if (item.observed && item.navDate) note(code, item.navDate, Date.parse(date + 'T23:59:59+08:00'));
  }
  for (const entries of byCode.values()) entries.sort((a, b) => a.at - b.at);
  return {
    at(code, date) {
      const cutoff = Date.parse(date + 'T15:00:00+08:00');
      let through = '', pending = false;
      for (const entry of byCode.get(code) || []) {
        if (entry.at > cutoff) break;
        if (entry.navDate >= date) continue;
        if (entry.navDate > through) through = entry.navDate;
        if (entry.day === date && entry.pending) pending = true;
      }
      return { through, pending };
    },
    // 滚动验证只使用训练截止日之前已披露的标签。最后尚无回评日志的净值在
    // 本次采集日已经可查，只可放入当前拟合，不能提前放入任何历史训练折。
    mark(code, series, today) {
      const entries = byCode.get(code) || [];
      for (const [date, row] of series) {
        const known = entries.find(e => e.navDate >= date);
        row.knownDate = known?.day || today;
      }
    },
  };
}

// 估值当时最新披露的净值可能只到 T-2。之后补入的 T-1 不得进入当时的特征。
// 三个入口（实时评分、实时量化、历史回放）共用相同的 80 根净值和决策估值。
function openDecisionBars(points, date, pct, through) {
  const barMap = new Map();
  for (const p of points) {
    const d = String(p.d || '').slice(0, 10);
    const c = Number(p.c);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d >= date || (through && d > through)
      || !Number.isFinite(c) || c <= 0) continue;
    const rate = p.pct != null && String(p.pct).trim() && Number.isFinite(Number(p.pct)) ? Number(p.pct) : null;
    barMap.set(d, { d, o: c, h: c, l: c, c, v: 0, pct: rate });
  }
  const bars = [...barMap.values()].sort((a, b) => a.d.localeCompare(b.d)).slice(-80);
  const last = bars.at(-1);
  if (!last || (through && through < date && through !== last.d)) return [];
  const estimate = estimateOf({ pct }, date);
  if (estimate) {
    const price = estimate.pct === 0 ? last.c : Math.round(last.c * (1 + estimate.pct / 100) * 10000) / 10000;
    if (!(price > 0) || !Number.isFinite(price)) return [];
    bars.push({ d: date, o: last.c, h: Math.max(last.c, price), l: Math.min(last.c, price),
      c: price, v: 0, pct: estimate.pct, est: true });
  }
  return bars;
}

// 日期是净值归属日，knownDate 才是该标签最早可用于跨窗口验证的保守日期。
// 当有当日留存证明净值还没公布时，等到后续首次确认。旧数据没有披露记录则不虚构时间。
function markDisclosures(series, observations, today) {
  const snapshots = [...observations].filter(([, v]) => v?.observed && v.navDate)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!snapshots.length) return;
  for (const [d, row] of series) {
    const first = snapshots.findIndex(([day]) => day >= d);
    if (first < 0 || snapshots[first][1].navDate >= d) continue;
    const disclosed = snapshots.find(([, v], i) => i > first && v.navDate >= d);
    row.knownDate = disclosed?.[0] || today;
  }
}

module.exports = { closingEstimates, historicalEstimates, verifiedHistory, openDecisionBars, markDisclosures, disclosureEvidence };
