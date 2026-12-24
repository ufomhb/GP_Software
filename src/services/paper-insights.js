'use strict';

const { round2, recordedTradeFee, shanghaiDateKey, PAPER_TRADES_KEEP, snapshotFromCalendar } = require('./paper-ledger');

// 仅核对已经结束的日期。回放缺价时保留金额供排查，但不当作确定的差错。
function auditEquity(account, pnl, today = shanghaiDateKey()) {
  const snapshots = account.equity || {};
  const rows = (pnl.rows || []).filter((r) => r.d < today);
  const dates = new Set(rows.map((r) => r.d));
  const details = [];
  let compared = 0;
  let missing = 0;
  let estimated = 0;
  let different = 0;
  for (const row of rows) {
    const saved = Number(snapshots[row.d]) || null;
    const replay = snapshotFromCalendar(account, row.d, row.mv);
    const delta = saved === null || replay === null ? null : round2(replay - saved);
    const fallback = row.fallback || [];
    if (saved === null) missing++;
    if (fallback.length || replay === null) estimated++;
    if (saved !== null && replay !== null && !fallback.length) {
      compared++;
      if (delta !== 0) different++;
    }
    if (saved === null || delta !== 0 || fallback.length) {
      details.push({ date: row.d, saved, replay, delta, fallback });
    }
  }
  const uncovered = Object.keys(snapshots).filter((d) => d < today && !dates.has(d)).sort();
  return {
    compared, different, missing, estimated, uncovered, details: details.reverse(),
    first: rows[0]?.d || null, last: rows.at(-1)?.d || null,
    limited: !!pnl.truncated || (account.trades || []).length >= PAPER_TRADES_KEEP,
    inferredFees: pnl.inferredFees || 0,
  };
}

function hasResult(t) {
  return t.side === 'sell' && t.realized != null && t.realized !== '' && Number.isFinite(Number(t.realized));
}

// 按卖出成交归因，费用已含在已实现盈亏内。没有结算数据的卖出不作为平手。
function reviewBreakdown(trades) {
  const symbols = new Map();
  const sources = new Map();
  const total = {};
  let streak = 0;
  let maxLossStreak = 0;
  let unknownFees = 0;
  const sorted = [...trades].sort((a, b) => a.ts - b.ts);
  for (const trade of sorted) {
    const source = trade.source || 'unknown';
    if (!sources.has(source)) sources.set(source, { source });
    if (!symbols.has(trade.secid)) symbols.set(trade.secid, {
      secid: trade.secid, name: trade.name || trade.code || trade.secid,
    });
    const result = hasResult(trade);
    const fee = recordedTradeFee(trade);
    if (fee === null) unknownFees++;
    if (trade.side === 'sell') {
      streak = result && trade.realized < 0 ? streak + 1 : 0;
      maxLossStreak = Math.max(maxLossStreak, streak);
    }
    for (const row of [total, sources.get(source), symbols.get(trade.secid)]) {
      row.trades = (row.trades || 0) + 1;
      row.sells = (row.sells || 0) + Number(result);
      row.unknown = (row.unknown || 0) + Number(trade.side === 'sell' && !result);
      row.wins = (row.wins || 0) + Number(result && trade.realized > 0);
      row.net = round2((row.net || 0) + (result ? Number(trade.realized) : 0));
      row.fees = round2((row.fees || 0) + (fee || 0));
      row.amount = (row.amount || 0) + (Number(trade.amount) || trade.price * trade.shares);
    }
  }
  const groups = (map) => [...map.values()].map((r) => ({
    ...r, amount: round2(r.amount), winRate: r.sells ? round2(100 * r.wins / r.sells) : null,
  })).sort((a, b) => Math.abs(b.net) - Math.abs(a.net) || b.trades - a.trades);
  return {
    bySource: groups(sources), bySymbol: groups(symbols), maxLossStreak,
    unknown: total.unknown || 0, unknownFees, fees: total.fees || 0,
    meanNet: total.sells ? round2(total.net / total.sells) : null,
    feePer10k: total.amount && !unknownFees ? round2(total.fees * 10000 / total.amount) : null,
    first: sorted.length ? shanghaiDateKey(sorted[0].ts) : null,
    last: sorted.length ? shanghaiDateKey(sorted.at(-1).ts) : null,
    limited: sorted.length >= PAPER_TRADES_KEEP,
  };
}

module.exports = { auditEquity, hasResult, reviewBreakdown };
