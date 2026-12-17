'use strict';

const L = require('./paper-ledger');

// 以第一次完整估值为起点。追加资金按估值区间末流入处理，避免把加资误计为收益。
function observe(prev, equity, injected, threshold, at) {
  if (!Number.isFinite(equity) || equity < 0) return null;
  const valid = prev && prev.equity > 0 && Number.isFinite(prev.nav);
  const nav = valid ? Math.max(0, prev.nav * (equity - (injected - prev.injected)) / prev.equity) : 1;
  const peak = Math.max(prev?.peak || 1, nav);
  const current = 100 * (1 - nav / peak);
  const haltedAt = prev?.haltedAt || (current + 1e-9 >= threshold || equity === 0 ? at : null);
  return { equity, injected, nav, peak, current: L.round4(current),
    max: Math.max(prev?.max || 0, L.round4(current)), haltedAt, since: prev?.since || at, at };
}

function mark(account, quotes, now, threshold, prev, validPrice) {
  let equity = account.cash;
  for (const [id, pos] of Object.entries(account.positions)) {
    if (pos.shares <= 0) continue;
    const q = quotes.get(id);
    if (!validPrice(q)) return null;
    equity += pos.shares * q.price;
  }
  return observe(prev, L.round2(equity), account.capital?.injected || 0, threshold, now);
}

module.exports = { mark, observe };
