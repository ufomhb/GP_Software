'use strict';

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

module.exports = { symbolsOf, quoteBatch, runOwners, rotate };
