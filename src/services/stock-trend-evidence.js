'use strict';

// 趋势版前瞻核对。用原有证据簿登记、到期和排除，只附记首个有效信号的环境。
// 不从后续行情重建旧记录的标签，不重复保存待核对清单或逐笔明细。
const E = require('./stock-evidence');
const { VERSION } = require('../../lib/quant/stock-trend');
const origins=['watch','selected','carry'];

function advance(prior, context) {
  const old = prior?.version === VERSION ? prior : {};
  const next = E.advance(old, context);
  const { day, rows } = context;
  const first = new Map();
  const seen = new Set(old.pending?.find(b => b.day === day)?.items.map(r => r.secid));
  for (const { secid, prediction:p, origin, selection } of rows) {
    if (seen.has(secid) || !p?.ready || p.day !== day || p.version !== VERSION) continue;
    seen.add(secid);
    const fields={};
    if (typeof p.trend?.rising === 'boolean') fields.rising=p.trend.rising;
    if (origins.includes(origin)) {
      fields.origin=origin;
      if(origin==='selected'&&Number.isInteger(selection?.rank))fields.selectionRank=selection.rank;
    }
    first.set(secid,fields);
  }
  const today = next.pending.find(b => b.day === day);
  if (today) today.items = today.items.map(r => first.has(r.secid) ? { ...r, ...first.get(r.secid) } : r);

  // 同一个交易日可能分批到期。只在待核对数减少时按原流程重算该批，
  // 历史缺失而仍在等待的项目不会被重复计入。两类统计和总表保留相同的 60 日范围。
  const remaining = new Map(next.pending.map(b => [b.day,b.items.length]));
  const changed = (old.pending || []).filter(b => b.day !== day && b.items.length > (remaining.get(b.day) || 0));
  const keep = new Set(next.settled.map(b => b.day));
  function partition(table,key,field,value) {
    const settled = (old[table]?.[key] || []).filter(b => keep.has(b.day));
    if (!changed.length) return settled;
    const pending = changed.filter(b => keep.has(b.day)).map(b => ({
      day:b.day, items:b.items.filter(r => r[field] === value)
    })).filter(b => b.items.length);
    if (!pending.length) return settled;
    const split = E.advance({ version:VERSION, settled, pending }, { ...context, rows:[] });
    return split.settled.map(({day,end,excluded,panel}) => ({day,end,excluded,panel}));
  }
  next.phases = { rising:partition('phases','rising','rising',true), other:partition('phases','other','rising',false) };
  // 名单随日轮换。只用首条信号当时的归属，不依据新名单给历史信号补标签。
  if(old.origins || today?.items.some(r=>r.origin)) {
    next.origins=Object.fromEntries(origins.map(k=>[k,partition('origins',k,'origin',k)]));
  }
  return next;
}

function summary(state) {
  const all = E.summary(state,VERSION);
  if (!all || !state.phases) return all;
  function group(table,key,field,value) {
    const days = state[table][key] || [];
    const counts = E.panel([]);
    for (const {panel} of days) {
      for (const [name,tally] of Object.entries(counts)) {
        for (const field of Object.keys(tally)) tally[field] += panel[name][field];
      }
    }
    const pending = state.pending.reduce((n,b) => n + b.items.filter(r => r[field] === value).length,0);
    return { ...E.rates(counts), days:days.length, pending, excluded:days.reduce((n,d) => n + d.excluded,0) };
  }
  const rising = group('phases','rising','rising',true), other = group('phases','other','rising',false);
  const unclassified = all.panel.commonModel.n - rising.commonModel.n - other.commonModel.n;
  const sources=state.origins && Object.fromEntries(origins.map(k=>[k,group('origins',k,'origin',k)]));
  return { ...all, regimes:{ rising, other, unclassified }, ...(sources?{origins:sources}:{}) };
}

module.exports = { advance, summary };
