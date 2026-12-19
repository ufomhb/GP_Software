'use strict';

// 趋势版前瞻核对。用原有证据簿登记、到期和排除，只附记首个有效信号的环境。
// 不从后续行情重建旧记录的标签，不重复保存待核对清单或逐笔明细。
const E = require('./stock-evidence');
const { VERSION } = require('../../lib/quant/stock-trend');

function advance(prior, context) {
  const old = prior?.version === VERSION ? prior : {};
  const next = E.advance(old, context);
  const { day, rows } = context;
  const first = new Map();
  const seen = new Set(old.pending?.find(b => b.day === day)?.items.map(r => r.secid));
  for (const { secid, prediction:p } of rows) {
    if (seen.has(secid) || !p?.ready || p.day !== day || p.version !== VERSION) continue;
    seen.add(secid);
    if (typeof p.trend?.rising === 'boolean') first.set(secid,p.trend.rising);
  }
  const today = next.pending.find(b => b.day === day);
  if (today) today.items = today.items.map(r => first.has(r.secid) ? { ...r, rising:first.get(r.secid) } : r);

  // 同一个交易日可能分批到期。只在待核对数减少时按原流程重算该批，
  // 历史缺失而仍在等待的项目不会被重复计入。两类统计和总表保留相同的 60 日范围。
  const remaining = new Map(next.pending.map(b => [b.day,b.items.length]));
  const changed = (old.pending || []).filter(b => b.day !== day && b.items.length > (remaining.get(b.day) || 0));
  const keep = new Set(next.settled.map(b => b.day));
  function partition(key, rising) {
    const settled = (old.phases?.[key] || []).filter(b => keep.has(b.day));
    if (!changed.length) return settled;
    const pending = changed.filter(b => keep.has(b.day)).map(b => ({
      day:b.day, items:b.items.filter(r => r.rising === rising)
    })).filter(b => b.items.length);
    if (!pending.length) return settled;
    const split = E.advance({ version:VERSION, settled, pending }, { ...context, rows:[] });
    return split.settled.map(({day,end,excluded,panel}) => ({day,end,excluded,panel}));
  }
  next.phases = { rising:partition('rising',true), other:partition('other',false) };
  return next;
}

function summary(state) {
  const all = E.summary(state,VERSION);
  if (!all || !state.phases) return all;
  function group(key,rising) {
    const days = state.phases[key] || [];
    const counts = E.panel([]);
    for (const {panel} of days) {
      for (const [name,tally] of Object.entries(counts)) {
        for (const field of Object.keys(tally)) tally[field] += panel[name][field];
      }
    }
    const pending = state.pending.reduce((n,b) => n + b.items.filter(r => r.rising === rising).length,0);
    return { ...E.rates(counts), days:days.length, pending, excluded:days.reduce((n,d) => n + d.excluded,0) };
  }
  const rising = group('rising',true), other = group('other',false);
  const unclassified = all.panel.commonModel.n - rising.commonModel.n - other.commonModel.n;
  return { ...all, regimes:{ rising, other, unclassified } };
}

module.exports = { advance, summary };
