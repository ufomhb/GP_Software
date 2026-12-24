'use strict';

const Ledger = require('./paper-ledger');

// 交易指令优先，持仓补齐用于估值。接口批量大小不限制账户可处理的证券数。
function symbolsOf(account) {
  const ids = new Set();
  for (const o of account.orders || []) if (['pending', 'partial'].includes(o.status)) ids.add(o.secid);
  for (const item of [...(account.conditions || []), ...(account.plans || [])]) {
    if (item.status === 'active') ids.add(item.secid);
  }
  for (const [id, pos] of Object.entries(account.positions || {})) if (pos.shares > 0) ids.add(id);
  return [...ids].filter(Boolean);
}

// 最后一轮量化扫描在收盘集合竞价之前。日终全户权益只能使用 15:00 起的同日报价。
// 复用原撮合轮询。已有快照在行情落定后再核对一次，进程重启也能核对当天的旧值。
function createCloseReview() {
  const checks = new Map();
  let checkedDay;
  const closeTime = day => Date.parse(day + 'T15:00:00+08:00');
  function due(id, account, day, now) {
    const close = closeTime(day);
    if (!(now >= close) || Ledger.shanghaiDateKey(now) !== day) return false;
    if (checkedDay !== day) {
      checks.clear();
      checkedDay = day;
    }
    const existing = account.equity?.[day];
    const last = checks.get(id);
    if (existing !== undefined) {
      if (now < close + 120000 || last?.confirmed === existing) return false;
      if (!Object.values(account.positions || {}).some(p => p.shares > 0)) return false;
    }
    // 盘后成交会改变持仓，不能用后来持有的股数重算收盘。入金单独扣除。
    return !(account.trades || []).some(t => t.ts > close);
  }
  function evaluate(id, account, day, quotes, now) {
    if (!due(id, account, day, now)) return null;
    const close = closeTime(day);
    for (const [secid, pos] of Object.entries(account.positions || {})) {
      if (!(pos.shares > 0)) continue;
      const q = quotes.get(secid);
      if (!q || q.secid !== secid || !Number.isFinite(q.price) || q.price <= 0 || q.priceMode !== 'live'
          || q.stale || q.quoteDate !== day || !Number.isSafeInteger(q.quoteAt)
          || q.quoteAt < close || q.quoteAt > now) {
        checks.delete(id);
        return null;
      }
    }
    const events = account.capital?.events || [];
    if (events.length >= 50 && events.every(e => e.at > close)) return null;
    const deposits = events.filter(e => e.at > close).reduce((sum, e) => sum + e.amount, 0);
    const total = Ledger.round2(Ledger.accountTotals(account, quotes).total - deposits);
    if (!Number.isFinite(total) || total <= 0) return null;
    const existing = account.equity?.[day];
    if (existing === undefined) return total;
    if (existing === total) {
      checks.set(id, { confirmed: total });
      return null;
    }
    // 已有值与收盘报价冲突时，须由另一轮独立取价确认。失败或未落盘可在下次重试。
    const last = checks.get(id);
    if (last?.previous !== existing || last.candidate !== total) {
      checks.set(id, { previous: existing, candidate: total, at: now });
      return null;
    }
    return now - last.at >= 30000 ? total : null;
  }
  return { due, evaluate };
}

// 同一轮的多个账户合并取价，复用正在请求或刚返回的行情。失败只影响该批，下一轮重新取。
function quoteBatch(fetch, stats = {}, clock = Date.now) {
  const cache = new Map();
  const queue = [];
  let pending = 0;
  let scheduled = false;
  Object.assign(stats, { requested: 0, received: 0, batches: 0, errors: 0 });
  function pump() {
    scheduled = false;
    while (queue.length && pending < 3) {
      const part = queue.splice(0, 50);
      pending++;
      stats.batches++;
      Promise.resolve().then(() => fetch(part.map(item => item.id)))
        .then(rows => new Map(rows.map(q => [q.secid, q])))
        .catch(() => { stats.errors++; return new Map(); })
        .then(rows => {
          const at = clock();
          for (const item of part) {
            const q = rows.get(item.id);
            if (q) stats.received++;
            item.expires = at + 10000;
            item.resolve(q);
          }
          pending--;
          pump();
        });
    }
  }
  return async ids => {
    const results = ids.map(id => {
      const hit = cache.get(id);
      if (hit && hit.expires > clock()) return hit.promise;
      const item = { id, expires: Infinity };
      item.promise = new Promise(resolve => { item.resolve = resolve; });
      cache.set(id, item);
      stats.requested++;
      queue.push(item);
      return item.promise;
    });
    if (queue.length && !scheduled) { scheduled = true; setImmediate(pump); }
    return (await Promise.all(results)).filter(Boolean);
  };
}

function rotate(list, offset) {
  const i = list.length ? offset % list.length : 0;
  return list.slice(i).concat(list.slice(0, i));
}

async function runOwners({ owners, byId, offset = 0, fetch, sweep, stats = {} }) {
  const list = rotate(owners, offset);
  const getQuotes = quoteBatch(fetch, stats);
  Object.assign(stats, { owners: list.length, checked: 0, skipped: 0, failed: 0, trades: 0 });
  let cursor = 0;
  async function next() {
    while (cursor < list.length) {
      const user = byId.get(String(list[cursor++]));
      if (!user) { stats.skipped++; continue; }
      try {
        const result = await sweep(user, { getQuotes });
        if (result.skipped || result.throttled) stats.skipped++;
        else stats.checked++;
        stats.trades += result.trades || 0;
      } catch { stats.failed++; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(list.length, 8) }, next));
  return stats;
}

module.exports = { symbolsOf, quoteBatch, runOwners, rotate, createCloseReview };
