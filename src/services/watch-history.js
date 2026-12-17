'use strict';

// 每个交易决策只用当时已经保存的名单。收盘后的变更归入下一自然日的信号，
// 周末和休市日由调用方用真实交易日历向前查找。空名单也是重要事件。
const { createHash } = require('node:crypto');
const { isStock } = require('./paper-quant');
const { shanghaiDateKey } = require('./paper-ledger');
const { dateAddDays } = require('./paper-automation');
const KEY = 'paper_watch_history_v1';
const MAX_DATES = 600;

function signalDate(at) {
  const date = shanghaiDateKey(at);
  return at > Date.parse(date + 'T15:00:00+08:00') ? dateAddDays(date, 1) : date;
}

function itemsOf(list) {
  const seen = new Set();
  const items = [];
  for (const item of list || []) {
    const secid = String(item?.secid || '');
    if (!isStock(secid) || seen.has(secid)) continue;
    seen.add(secid);
    items.push({ secid, name: String(item.name || '').trim().slice(0,40) });
  }
  return items;
}

function compact(rows) {
  const daily = new Map();
  for (const r of rows) {
    if (!Number.isSafeInteger(r?.at) || r.at < 946684800000 || r.at > 4102444800000 || !Array.isArray(r.items)) continue;
    const date = signalDate(r.at);
    if (daily.get(date)?.at > r.at) continue;
    daily.set(date, { date, at: r.at, items: itemsOf(r.items) });
  }
  const kept = [];
  let last;
  for (const row of [...daily.values()].sort((a,b)=>a.at-b.at)) {
    const key = JSON.stringify(row.items);
    if (key !== last) kept.push(row);
    last = key;
  }
  return kept.slice(-MAX_DATES);
}

// 只允许服务器按账户导入旧快照。旧文件名曾取自数据库 mtime，不能作为时间证据。
function fromSnapshots(id, docs, now) {
  return compact(docs.filter(doc => doc?.user?.id === id && doc.savedAt <= now)
    .map(doc => ({at:doc.savedAt,items:doc.watchlist})));
}

function append(previous, list, at) {
  const next = {date:signalDate(at),at,items:itemsOf(list)};
  const tail = previous.at(-1);
  if (tail && tail.at <= at && JSON.stringify(tail.items) === JSON.stringify(next.items)) return previous;
  if (tail && tail.date >= next.date) return compact([...previous,next]);
  return [...previous,next].slice(-MAX_DATES);
}

function plan(rows, end, days, limitRatio) {
  // 预留停市日和周末。保留边界之前最后一个名单以便向前取值。
  const begin = dateAddDays(end, -Math.ceil(days*1.65)-35);
  const eligible = rows.filter(r=>r.date < end);
  const offset = eligible.findLastIndex(r=>r.date<=begin);
  const events = eligible.slice(Math.max(0,offset)).map(r=>({
    date:r.date, at:r.at, items:r.items.map(s=>({...s,ratio:limitRatio({code:s.secid.slice(2),name:s.name})})),
  }));
  const stocks = [...new Map(events.flatMap(r=>r.items.map(s=>[s.secid,s]))).values()];
  const digest = createHash('sha256').update(JSON.stringify(events)).digest('hex');
  return {stocks,events,digest};
}

function membership(events, signals) {
  let pos=0, latest=null;
  return signals.map(day=>{
    while (pos<events.length && events[pos].date<=day) {
      const event=events[pos++];
      latest={at:event.at,date:event.date,byId:new Map(event.items.map(s=>[s.secid,s]))};
    }
    return latest;
  });
}

module.exports = { KEY, signalDate, itemsOf, compact, fromSnapshots, append, plan, membership };
