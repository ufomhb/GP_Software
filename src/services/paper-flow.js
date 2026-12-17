'use strict';
/**
 * 模拟盘资金流水 / 交割单（v2.27.0）
 * ---------------------------------------------------------------
 * 纯逻辑、不做 I/O：从账户的「成交 + 分红入账 + 增量资金」还原每一笔现金变动，
 * 并给出逐笔余额、逐日交割单与合计。server.js 只负责取账户与拼装响应。
 *
 * 口径（和账本 paper-ledger 完全一致，任何一处改了都要同步这里）：
 * - 买入：现金流出 = 成交额 + 佣金 + 印花税（0）+ 过户费，即 trade.fee 的合计；
 * - 卖出：现金流入 = 成交额 − 费用合计；
 * - 分红入账：现金流入 = 分红金额（送转股只加股数、不动现金，所以不进流水金额）；
 * - 增量资金：现金流入；
 * - 余额：从账户初始资金开始按时间顺序累加，只反映「现金」，不含持仓市值变化。
 *
 * 为什么单独做模块：交割单要按日汇总、要能导出、还要能对账（逐笔余额最后一位
 * 必须等于账户里的现金），放在 server.js 里既不好测也容易和账本口径漂移。
 */

const L = require('./paper-ledger');

const { round2, round3, num } = L;

const SOURCE_LABEL = {
  manual: '手动',
  quant: '自选量化',
  batch: '批量操作',
  condition: '条件单',
  grid: '网格',
  dca: '定投',
  follow: '跟单',
  repair: '补记',
};

const KIND_LABEL = {
  buy: '买入',
  sell: '卖出',
  dividend: '分红入账',
  capital: '增量资金',
};

function shanghaiDateOf(ts) {
  return L.shanghaiDateKey(ts);
}

function shanghaiTimeOf(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).replace(/\//g, '-');
}

/** 一笔成交产生的现金变动（买入为负、卖出为正） */
function tradeCashOf(trade) {
  const t = trade || {};
  const amount = Math.abs(num(t.amount) || num(t.price) * num(t.shares));
  const fee = Math.abs(num(t.fee));
  const gross = t.side === 'sell' ? amount - fee : -(amount + fee);
  return { amount, fee, cash: round2(gross) };
}

/**
 * 逐笔资金流水。
 * @param {object} account 模拟账户（normalizeAccount 之后）
 * @param {{from?:string,to?:string,limit?:number}} opts 日期区间（含端点，YYYY-MM-DD）
 * @returns {{rows:Array, summary:object, cashNow:number, computedCash:number, mismatch:number}}
 */
function cashFlowRows(account, { from = '', to = '', limit = 0 } = {}) {
  const acc = account || {};
  const rows = [];
  const fromKey = /^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) ? String(from) : '';
  const toKey = /^\d{4}-\d{2}-\d{2}$/.test(String(to || '')) ? String(to) : '';

  for (const t of Array.isArray(acc.trades) ? acc.trades : []) {
    if (!t || !(num(t.ts) > 0)) continue;
    const side = t.side === 'sell' ? 'sell' : 'buy';
    const { amount, fee, cash } = tradeCashOf(t);
    rows.push({
      at: num(t.ts),
      date: shanghaiDateOf(t.ts),
      time: shanghaiTimeOf(t.ts),
      kind: side,
      kindLabel: KIND_LABEL[side],
      side,
      secid: String(t.secid || ''),
      code: String(t.code || ''),
      name: String(t.name || ''),
      shares: Math.floor(num(t.shares)),
      price: round3(t.price),
      amount: round2(amount),
      fee: round2(fee),
      commission: round2(num(t.commission)),
      tax: round2(num(t.tax)),
      transferFee: round2(num(t.transferFee)),
      cash,
      note: String(t.note || ''),
      source: String(t.source || 'unknown'),
      sourceLabel: Object.hasOwn(SOURCE_LABEL, t.source) ? SOURCE_LABEL[t.source] : '来源未记录',
      ref: String(t.orderId || ''),
    });
  }

  for (const [key, c] of Object.entries(acc.corporate || {})) {
    if (!c || !(num(c.cash) > 0) || !(num(c.at) > 0)) continue;
    rows.push({
      at: num(c.at),
      date: shanghaiDateOf(c.at),
      time: shanghaiTimeOf(c.at),
      kind: 'dividend',
      kindLabel: KIND_LABEL.dividend,
      side: 'in',
      secid: String(c.secid || ''),
      code: String(c.secid || '').split('.')[1] || '',
      name: '',
      shares: Math.floor(num(c.entitled)),
      price: 0,
      amount: round2(num(c.cash)),
      fee: 0,
      commission: 0,
      tax: 0,
      transferFee: 0,
      cash: round2(num(c.cash)),
      note: String(c.note || '') || `除权日 ${c.exDate || ''} 分红（登记日 ${c.recordDate || ''} 持股 ${Math.floor(num(c.entitled))} 股）`,
      source: 'corporate',
      sourceLabel: '分红',
      ref: String(c.eventId || key),
    });
  }

  const capitalEvents = (acc.capital && Array.isArray(acc.capital.events)) ? acc.capital.events : [];
  for (const ev of capitalEvents) {
    if (!ev || !(num(ev.amount) > 0) || !(num(ev.at) > 0)) continue;
    rows.push({
      at: num(ev.at),
      date: shanghaiDateOf(ev.at),
      time: shanghaiTimeOf(ev.at),
      kind: 'capital',
      kindLabel: KIND_LABEL.capital,
      side: 'in',
      secid: '',
      code: '',
      name: '',
      shares: 0,
      price: 0,
      amount: round2(num(ev.amount)),
      fee: 0,
      commission: 0,
      tax: 0,
      transferFee: 0,
      cash: round2(num(ev.amount)),
      note: String(ev.note || ''),
      source: 'capital',
      sourceLabel: '增量资金',
      ref: '',
    });
  }

  rows.sort((a, b) => (a.at - b.at) || (a.kind === 'capital' ? -1 : 1));

  // 逐笔余额：从初始资金起累加（区间过滤后仍按全量算，保证余额是真余额）
  let balance = round2(num(acc.initial));
  const all = [];
  for (const r of rows) {
    balance = round2(balance + r.cash);
    all.push({ ...r, balance });
  }

  const filtered = all.filter((r) => (!fromKey || r.date >= fromKey) && (!toKey || r.date <= toKey));
  const capped = Number(limit) > 0 ? filtered.slice(-Math.floor(Number(limit))) : filtered;

  const inflow = round2(filtered.filter((r) => r.cash > 0).reduce((s, r) => s + r.cash, 0));
  const outflow = round2(filtered.filter((r) => r.cash < 0).reduce((s, r) => s + Math.abs(r.cash), 0));
  const fees = round2(filtered.reduce((s, r) => s + (r.fee || 0), 0));
  const cashNow = round2(num(acc.cash));
  return {
    rows: capped,
    summary: {
      count: filtered.length,
      inflow,
      outflow,
      net: round2(inflow - outflow),
      fees,
      buyCount: filtered.filter((r) => r.kind === 'buy').length,
      sellCount: filtered.filter((r) => r.kind === 'sell').length,
      dividendCount: filtered.filter((r) => r.kind === 'dividend').length,
      capitalCount: filtered.filter((r) => r.kind === 'capital').length,
      from: fromKey,
      to: toKey,
    },
    initial: round2(num(acc.initial)),
    cashNow,
    // 对账：逐笔累加出来的现金应当等于账户现金（差额一般来自历史数据的费用口径变化）
    computedCash: balance,
    mismatch: round2(balance - cashNow),
  };
}

/**
 * 交割单：按交易日汇总（期初现金 → 逐笔 → 期末现金）。
 * 同花顺的「交割单」就是这种形态：一天一页，能看到当天的每笔成交与费用。
 */
function statementDays(account, opts = {}) {
  const { rows } = cashFlowRows(account, { from: opts.from, to: opts.to });
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  const days = [];
  for (const [date, list] of [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
    const first = list[0];
    const last = list[list.length - 1];
    days.push({
      date,
      openCash: round2(first.balance - first.cash),
      closeCash: last.balance,
      inflow: round2(list.filter((r) => r.cash > 0).reduce((s, r) => s + r.cash, 0)),
      outflow: round2(list.filter((r) => r.cash < 0).reduce((s, r) => s + Math.abs(r.cash), 0)),
      fee: round2(list.reduce((s, r) => s + (r.fee || 0), 0)),
      count: list.length,
      rows: list.slice().reverse(),
    });
  }
  return days;
}

/** 持仓分析：每只占总资产的比例 + 行业分布 + 集中度（v2.27.0） */
function positionMix(positions, total) {
  const list = (Array.isArray(positions) ? positions : [])
    .filter((p) => p && num(p.shares) > 0)
    .map((p) => ({
      secid: String(p.secid || ''),
      code: String(p.code || ''),
      name: String(p.name || ''),
      industry: String(p.industry || '') || '未分类',
      marketValue: round2(num(p.marketValue)),
      cost: round2(num(p.cost) * Math.floor(num(p.shares))),
      profit: round2(num(p.profit)),
      profitPct: Number.isFinite(Number(p.profitPct)) ? round2(p.profitPct) : null,
      shares: Math.floor(num(p.shares)),
    }))
    .sort((a, b) => b.marketValue - a.marketValue);
  const base = num(total) > 0 ? num(total) : list.reduce((s, p) => s + p.marketValue, 0);
  const withWeight = list.map((p) => ({
    ...p,
    weight: base > 0 ? round2((p.marketValue / base) * 100) : 0,
  }));
  const byIndustry = new Map();
  for (const p of withWeight) {
    const key = p.industry || '未分类';
    const cur = byIndustry.get(key) || { name: key, value: 0, count: 0, weight: 0 };
    cur.value = round2(cur.value + p.marketValue);
    cur.count += 1;
    byIndustry.set(key, cur);
  }
  const industries = [...byIndustry.values()]
    .map((x) => ({ ...x, weight: base > 0 ? round2((x.value / base) * 100) : 0 }))
    .sort((a, b) => b.value - a.value);
  const sumTop = (n) => round2(withWeight.slice(0, n).reduce((s, p) => s + p.weight, 0));
  return {
    total: round2(base),
    positions: withWeight,
    industries,
    concentration: {
      top1: sumTop(1),
      top3: sumTop(3),
      top5: sumTop(5),
      count: withWeight.length,
      industries: industries.length,
      // 单只超过 40% 视为过度集中（和策略建议里的 concentrationPct 口径一致）
      overWeight: withWeight.filter((p) => p.weight > 40).map((p) => ({ code: p.code, name: p.name, weight: p.weight })),
    },
  };
}

module.exports = {
  SOURCE_LABEL,
  KIND_LABEL,
  tradeCashOf,
  cashFlowRows,
  statementDays,
  positionMix,
  shanghaiTimeOf,
};
