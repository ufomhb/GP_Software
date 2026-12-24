'use strict';
/**
 * 模拟交易账本（v2.11.0，从 server.js 抽出的纯逻辑）
 * ---------------------------------------------------------
 * 这里不做 I/O、不取行情、不读文件，server.js 负责取价/存取，
 * 这样账本规则（费用、整手、已实现、增量资金、逐日盈亏）可以直接单测。
 *
 * 口径（全项目唯一）：
 * - 买入：现金 −(成交额 + 佣金)，佣金摊进每股成本（保留 4 位）；
 * - 卖出：现金 +(成交额 − 佣金 − 印花税)，已实现 = 卖出净额 − 卖出股数 × 每股成本；
 * - 个股累计收益率 = 累计已实现 / 累计已卖出成本（清仓后账本仍保留，重买继续累计）；
 * - 本金 = initial + 累计追加资金；累计盈亏 = 总资产 − 本金；
 * - 逐日盈亏 = 当日收盘总资产 − 上一可用日总资产 − 当日入金（入金不算收益）。
 */

// v2.26.0：新增 transferRate（过户费，默认 0 = 不模拟，后台可开）
const FEES = Object.freeze({ rate: 0.00025, min: 5, taxRate: 0.0005, slippageBps: 0, transferRate: 0 });
const PAPER_TRADES_KEEP = 1000;
const PAPER_DAYS_MIN = 60;
const PAPER_DAYS_MAX = 1500;
const CASH_EPS = 0.005;
const MAX_SHARES_PER_ORDER = 1000000;

/* ---------------- 基础数字工具 ---------------- */

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  // 去掉 -0（JSON / 页面会显示成 "-0.00"）
  return Math.round(n * 100) / 100 || 0;
}

function round3(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0;
}

function roundPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100 || 0;
}

/** 上海时区 YYYY-MM-DD（与 lib/engine.shanghaiToday 同口径） */
function shanghaiDateKey(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (k) => (parts.find((p) => p.type === k) || {}).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/* ---------------- 费用 / 整手 / 最大可买 ---------------- */

function normalizeFees(fees) {
  const src = fees && typeof fees === 'object' ? fees : {};
  const bps = Number(src.slippageBps);
  const transfer = Number(src.transferRate);
  return {
    rate: Number.isFinite(Number(src.rate)) && Number(src.rate) >= 0 ? Number(src.rate) : FEES.rate,
    min: Number.isFinite(Number(src.min)) && Number(src.min) >= 0 ? Number(src.min) : FEES.min,
    taxRate: Number.isFinite(Number(src.taxRate)) && Number(src.taxRate) >= 0 ? Number(src.taxRate) : FEES.taxRate,
    // v2.12.0：滑点（万分之 N，买卖各让一点价），0 = 不模拟滑点
    slippageBps: Number.isFinite(bps) && bps >= 0 && bps <= 500 ? bps : 0,
    // v2.26.0：过户费（万分之 N，双边），0 = 不模拟（默认，保持历史账目不变）
    transferRate: Number.isFinite(transfer) && transfer >= 0 && transfer <= 100 ? transfer : 0,
  };
}

/** 市价成交的滑点价：买入往上让、卖出往下让（限价单不滑点，价格由委托价兜住） */
function slippagePrice(price, side, fees) {
  const p = num(price);
  const bps = normalizeFees(fees).slippageBps;
  if (!(p > 0)) return p;
  if (!bps) return p;
  const delta = p * bps / 10000;
  return side === 'sell' ? Math.max(0.01, p - delta) : p + delta;
}

/** 代码部分（去掉 0./1. 市场前缀） */
function codeOf(secid) {
  const s = String(secid || '');
  const i = s.indexOf('.');
  return i >= 0 ? s.slice(i + 1) : s;
}

/**
 * 印花税免征品种（v2.26.0）：ETF / LOF / 场内基金 / 可转债卖出不收印花税，
 * 只有 A 股股票按 taxRate 征收。
 */
function taxExempt(secid) {
  const code = codeOf(secid);
  if (!/^\d{6}$/.test(code)) return false;
  if (/^(1[568]|5[01268])\d{4}$/.test(code)) return true; // 15/16/18 开头与 50~58 开头：ETF / LOF / 场内基金 / REITs
  if (/^(11|12)\d{4}$/.test(code)) return true;           // 可转债 / 可交换债
  return false;
}

/** 过户费（双边，只对 A 股股票；默认 0 = 不模拟） */
function transferOf(amount, fees, secid) {
  const f = normalizeFees(fees);
  if (!(f.transferRate > 0)) return 0;
  const code = codeOf(secid);
  // 场内基金 / 可转债不收过户费
  if (taxExempt(secid)) return 0;
  if (!/^\d{6}$/.test(code)) return 0;
  return num(amount) * f.transferRate;
}

/**
 * 申报数量规则（v2.26.0）：返回 { min, step }。
 * - 科创板（688/689）：200 股起，之后可按 1 股递增；
 * - 北交所（4/8/920 开头）：100 股起，之后可按 1 股递增；
 * - 沪深主板 / 创业板 / 场内基金：100 股整数倍；
 * - 其它（非 6 位代码，如美股）：1 股起、1 股递增。
 */
function lotRuleOf(secid) {
  const code = codeOf(secid);
  if (!/^\d{6}$/.test(code)) return { min: 1, step: 1 };
  // 可转债 / 可交换债：10 张（1 手）起，按 10 张整数倍申报
  if (/^(11|12)\d{4}$/.test(code)) return { min: 10, step: 10 };
  if (/^68/.test(code)) return { min: 200, step: 1 };
  if (/^(4|8|920)/.test(code)) return { min: 100, step: 1 };
  return { min: 100, step: 100 };
}

/** A 股 / 场内 ETF 按 100 股整手；其它标的 1 股起（v2.26.0 起改为 lotRuleOf 的 step） */
function lotOf(secid) {
  return lotRuleOf(secid).step;
}

/** 最小变动价位（v2.26.0）：场内基金 / ETF / 可转债 0.001 元，其余 A 股 0.01 元 */
function tickSizeOf(secid) {
  const code = codeOf(secid);
  if (!/^\d{6}$/.test(code)) return 0.01;
  if (/^(1[568]|5[01268])\d{4}$/.test(code)) return 0.001;
  if (/^(11|12)\d{4}$/.test(code)) return 0.001;
  return 0.01;
}

/** 按最小变动价位取整（涨跌停价 / 限价用） */
function roundToTick(price, secid) {
  const t = tickSizeOf(secid);
  const v = Math.round(num(price) / t) * t;
  return t === 0.001 ? round3(v) : round2(v);
}

/** 佣金：万 2.5，最低 5 元 */
function feeOf(amount, fees) {
  const f = normalizeFees(fees);
  return Math.max(f.min, num(amount) * f.rate);
}

/** 印花税：卖出万 5，只对 A 股股票（ETF / 场内基金 / 可转债免征） */
function taxOf(amount, fees, secid) {
  if (secid !== undefined && taxExempt(secid)) return 0;
  return num(amount) * normalizeFees(fees).taxRate;
}

/** 买入总成本（成交额 + 佣金 + 过户费） */
function buyCostOf(amount, fees, secid) {
  return num(amount) + feeOf(amount, fees) + transferOf(amount, fees, secid);
}

/** 卖出净收入（成交额 − 佣金 − 印花税 − 过户费） */
function sellProceedsOf(amount, fees, secid) {
  return num(amount) - feeOf(amount, fees) - taxOf(amount, fees, secid) - transferOf(amount, fees, secid);
}

/**
 * 当前资金最多能买多少股（含佣金 / 过户费预留，按整手向下取整）。
 * 前端 app.js 的 paperMaxBuyShares 必须与这里同口径（有两处同值断言）。
 * 返回 { shares, amount, fee, cost }；资金不足一手时 shares=0。
 * min 可选：不足最小申报数量时直接返回 0（科创板 200 股）。
 */
function maxBuyShares({ price, cash, lot = 100, min = 0, fees, secid = '' } = {}) {
  const p = num(price);
  const c = Math.max(0, num(cash));
  const step = Number.isFinite(Number(lot)) && Number(lot) > 0 ? Number(lot) : 1;
  const floorShares = Math.max(0, Math.floor(num(min)));
  const f = normalizeFees(fees);
  if (!(p > 0) || !(c > 0)) return { shares: 0, amount: 0, fee: 0, cost: 0 };
  let shares = Math.floor(c / (p * (1 + f.rate + f.transferRate)) / step) * step;
  if (!Number.isFinite(shares) || shares < 0) shares = 0;
  if (shares > 0 && shares < floorShares) shares = 0;
  const costOf = (n) => p * n + Math.max(f.min, p * n * f.rate) + transferOf(p * n, f, secid);
  // 逐手回退：最低佣金 5 元对低价 / 小资金更敏感，只算一次可能仍然差几毛
  let guard = 0;
  while (shares > 0 && costOf(shares) > c + CASH_EPS && guard < 100000) {
    shares -= step;
    guard += 1;
  }
  if (shares < 0) shares = 0;
  // 回退到最小申报数量以下：这笔根本下不了（科创板 200 股起）
  if (shares > 0 && shares < floorShares) shares = 0;
  if (shares === 0) return { shares: 0, amount: 0, fee: 0, cost: 0 };
  const amount = p * shares;
  const fee = feeOf(amount, f);
  return {
    shares,
    amount: round2(amount),
    fee: round2(fee),
    cost: round2(amount + fee + transferOf(amount, f, secid)),
  };
}

/* ---------------- 账户归一化 / 已实现回填 ---------------- */

function emptyAccount(globalInitial) {
  const initial = Number.isFinite(Number(globalInitial)) && Number(globalInitial) > 0
    ? Number(globalInitial) : 1000000;
  return {
    initial,
    cash: initial,
    positions: {},
    trades: [],
    realized: {},
    capital: { injected: 0, events: [] },
    updatedAt: null,
  };
}

function sanitizePositions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const todayKey = shanghaiDateKey();
  for (const [secid, p] of Object.entries(raw)) {
    if (!p || typeof p !== 'object') continue;
    const shares = Math.floor(num(p.shares));
    const clearedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(p.clearedDate || '')) ? String(p.clearedDate) : '';
    // v2.17.0：当天清仓的持仓保留一条「0 股」记录，方便在持仓一览里直接再买；
    // 隔日加载时自动丢弃（同一只股票重新买入时 applyBuy 会清掉 clearedDate）。
    if (!(shares > 0)) {
      if (!(shares === 0 && clearedDate && clearedDate === todayKey)) continue;
      out[secid] = {
        code: String(p.code || secid.split('.')[1] || '').slice(0, 16),
        name: String(p.name || '').slice(0, 40),
        shares: 0,
        cost: Math.max(0, round4(p.cost)),
        lockedShares: 0,
        lockedDate: '',
        clearedDate,
        peakPrice: 0,
      };
      continue;
    }
    out[secid] = {
      code: String(p.code || secid.split('.')[1] || '').slice(0, 16),
      name: String(p.name || '').slice(0, 40),
      shares,
      cost: Math.max(0, round4(p.cost)),
      // v2.12.0 T+1：当日买入的股数记在 lockedShares（lockedDate 是锁定那天的上海日期），
      // 隔日自动解锁 —— 不改历史数据，老持仓没有这两个字段时视为全部可卖。
      lockedShares: Math.min(shares, Math.max(0, Math.floor(num(p.lockedShares)))),
      lockedDate: /^\d{4}-\d{2}-\d{2}$/.test(String(p.lockedDate || '')) ? String(p.lockedDate) : '',
      // v2.24.0：持仓峰值价（移动止损用），老数据没有时为 0（判定时回退成本价）
      peakPrice: Math.max(0, round3(p.peakPrice)),
    };
  }
  return out;
}

/** T+1 可卖股数：当日买入的部分不能当日卖出（t1 关闭时调用方直接用 shares） */
function availableShares(account, secid, todayKey) {
  const pos = account && account.positions ? account.positions[secid] : null;
  if (!pos) return 0;
  const total = Math.max(0, Math.floor(num(pos.shares)));
  const lockedDate = String(pos.lockedDate || '');
  if (!lockedDate || lockedDate !== String(todayKey || '')) return total;
  return Math.max(0, total - Math.max(0, Math.floor(num(pos.lockedShares))));
}

function sanitizeCapital(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const injected = Math.max(0, round2(src.injected));
  const events = (Array.isArray(src.events) ? src.events : [])
    .map((e) => ({
      at: Number(e && e.at) || 0,
      amount: Math.max(0, round2(e && e.amount)),
      ...(e?.batchId ? { batchId: String(e.batchId).slice(0,64) } : {}),
      note: String((e && e.note) || '').slice(0, 60),
      by: String((e && e.by) || '').slice(0, 40),
    }))
    .filter((e) => e.amount > 0 && e.at > 0)
    .slice(-50);
  return { injected, events };
}

function sanitizeLedgerEntry(secid, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const sellShares = Math.floor(num(src.sellShares));
  return {
    secid,
    code: String(src.code || secid.split('.')[1] || '').slice(0, 16),
    name: String(src.name || '').slice(0, 40),
    sellShares: sellShares > 0 ? sellShares : 0,
    sellAmount: Math.max(0, round2(src.sellAmount)),
    costBasis: Math.max(0, round2(src.costBasis)),
    realized: round2(src.realized),
    lastAt: Number(src.lastAt) || 0,
    rounds: Math.max(1, Math.floor(num(src.rounds, 1))),
    incomplete: src.incomplete === true,
  };
}

function sanitizeTrades(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => t && typeof t === 'object' && String(t.secid || '') && (t.side === 'buy' || t.side === 'sell'))
    .slice(-PAPER_TRADES_KEEP)
    .map((t) => ({
      ...t,
      ts: Number(t.ts) || 0,
      price: num(t.price),
      shares: Math.floor(num(t.shares)),
      amount: round2(t.amount),
      fee: t.fee == null || t.fee === '' || !Number.isFinite(Number(t.fee)) ? null : round2(t.fee),
    }));
}

/**
 * 老账户没有 realized 字段时，用成交流水按同一成本算法回填。
 * 卖出股数超过回放可用买入（老版本只保留 200 笔、更早的买入丢了）的标的，
 * 标 incomplete 并**不给数字**（返回前从账本里删掉），避免展示假收益。
 */
function backfillRealized(trades) {
  const list = (Array.isArray(trades) ? trades : [])
    .filter((t) => t && t.ts > 0 && t.price > 0 && t.shares > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts);
  const replay = {};
  const ledger = {};
  const incomplete = new Set();
  for (const t of list) {
    const secid = String(t.secid);
    const shares = Math.floor(num(t.shares));
    const amount = num(t.price) * shares;
    const fee = num(t.fee) >= 0 && t.fee !== undefined && t.fee !== null
      ? num(t.fee)
      : feeOf(amount);
    if (t.side === 'buy') {
      const pos = replay[secid];
      if (pos) {
        const newShares = pos.shares + shares;
        const newCost = (pos.cost * pos.shares + amount + fee) / newShares;
        replay[secid] = { shares: newShares, cost: round4(newCost) };
      } else {
        replay[secid] = { shares, cost: round4((amount + fee) / shares) };
      }
      continue;
    }
    const pos = replay[secid];
    if (!pos || pos.shares < shares) { incomplete.add(secid); continue; }
    const costBasis = round2(pos.cost * shares);
    const realized = round2((amount - fee) - costBasis);
    const cur = ledger[secid] || {
      secid, code: String(t.code || ''), name: String(t.name || ''),
      sellShares: 0, sellAmount: 0, costBasis: 0, realized: 0, lastAt: 0, rounds: 1, incomplete: false,
    };
    cur.sellShares += shares;
    cur.sellAmount = round2(cur.sellAmount + amount);
    cur.costBasis = round2(cur.costBasis + costBasis);
    cur.realized = round2(cur.realized + realized);
    cur.lastAt = t.ts;
    cur.code = String(t.code || cur.code || '');
    cur.name = String(t.name || cur.name || '');
    ledger[secid] = cur;
    const remain = pos.shares - shares;
    if (remain <= 0) delete replay[secid];
    else replay[secid] = { ...pos, shares: remain };
  }
  for (const secid of incomplete) {
    delete ledger[secid];
  }
  return { ledger, incomplete: [...incomplete] };
}

/**
 * 账户归一化（读取即兼容）：
 * - 缺 initial / cash / positions / trades / capital 的老账户回退到安全默认；
 * - realized 字段不存在时按成交流水回填；
 * - 成交保留最近 PAPER_TRADES_KEEP 笔（展示仍只给最近 50 笔）。
 */
function normalizeAccount(raw, { globalInitial = 1000000 } = {}) {
  const base = emptyAccount(globalInitial);
  if (!raw || typeof raw !== 'object') return base;
  const initial = Number.isFinite(Number(raw.initial)) && Number(raw.initial) > 0
    ? Number(raw.initial) : base.initial;
  const cash = Number.isFinite(Number(raw.cash)) ? Number(raw.cash) : initial;
  const positions = sanitizePositions(raw.positions);
  const trades = sanitizeTrades(raw.trades);
  const capital = sanitizeCapital(raw.capital);
  let realized = {};
  let incomplete = [];
  if (raw.realized && typeof raw.realized === 'object' && !Array.isArray(raw.realized)) {
    for (const [secid, entry] of Object.entries(raw.realized)) {
      if (!entry || typeof entry !== 'object') continue;
      const row = sanitizeLedgerEntry(secid, entry);
      // 只保留「有卖出记录」或「已不止一轮」的账本，空壳不进数据
      if (row.sellShares > 0 || row.rounds > 1) realized[secid] = row;
    }
  } else {
    const back = backfillRealized(trades);
    realized = back.ledger;
    incomplete = back.incomplete;
  }
  return {
    initial,
    cash,
    positions,
    trades,
    realized,
    capital,
    updatedAt: Number(raw.updatedAt) || null,
    realizedIncomplete: incomplete,
  };
}

function cloneAccount(account) {
  const src = account || {};
  // v2.16.0：成交 / 增量资金都会先 clone 再改，旧实现只保留账本核心字段，
  // 把 equity（日终权益快照）、orders / conditions / plans / corporate / following
  // 等扩展字段一起丢掉。savePaperAccount 随后按 account.equity 落盘，
  // 于是「一成交 / 一加钱，权益快照就被清空成 1 天」，排行榜周期收益与复盘曲线全部消失。
  // 这里先按字段类型做一层浅拷贝，再单独深拷账本核心字段，任何后续新增的账户扩展字段都不会被误删。
  const out = { ...src };
  for (const [key, value] of Object.entries(src)) {
    if (Array.isArray(value)) out[key] = value.slice();
    else if (value && typeof value === 'object') out[key] = { ...value };
  }
  out.initial = src.initial;
  out.cash = src.cash;
  out.positions = { ...(src.positions || {}) };
  out.trades = [...(src.trades || [])];
  out.realized = { ...(src.realized || {}) };
  out.capital = {
    injected: num((src.capital || {}).injected),
    events: [...(((src.capital || {}).events) || [])],
  };
  out.updatedAt = src.updatedAt || null;
  out.realizedIncomplete = [...(src.realizedIncomplete || [])];
  return out;
}

/* ---------------- 成交 ---------------- */

function makeTradeId(ts = Date.now()) {
  return `t-${ts}-${Math.floor(Math.random() * 9999)}`;
}

function newLedgerEntry(secid, code, name, rounds = 1) {
  return {
    secid,
    code: String(code || secid.split('.')[1] || ''),
    name: String(name || ''),
    sellShares: 0,
    sellAmount: 0,
    costBasis: 0,
    realized: 0,
    lastAt: 0,
    rounds: Math.max(1, rounds),
    incomplete: false,
  };
}

/**
 * 买入（调用方已取到 live 报价并校验过 lot / shares）。
 * 资金不足返回 { error }，绝不修改入参账户。
 */
function applyBuy(account, { quote, shares: rawShares, note = '', signal = null, ratio, clientOrderId, fees, at, orderId, source, today, planId } = {}) {
  const acc = cloneAccount(account);
  const secid = String((quote && quote.secid) || '');
  const price = num(quote && quote.price);
  const shares = Math.floor(num(rawShares));
  if (!secid || !(price > 0)) return { error: { status: 400, message: '取不到最新价，稍后再试' } };
  if (!(shares > 0)) return { error: { status: 400, message: '股数必须是正整数' } };
  if (shares > MAX_SHARES_PER_ORDER) return { error: { status: 400, message: '单笔股数过大' } };
  const f = normalizeFees(fees);
  const rule = lotRuleOf(secid);
  const lot = rule.step;
  // v2.26.0：按板块校验最小申报数量与递增步长（主板 100 股整数倍 / 科创板 200 股起 / 北交所 100 股起 / 可转债 10 张起）
  const lotText = rule.step === rule.min
    ? `买入需 ${rule.min} 股整数倍`
    : `买入需至少 ${rule.min} 股，之后可按 ${rule.step} 股递增`;
  if (shares < rule.min) {
    return { error: { status: 400, message: lotText } };
  }
  if ((shares - rule.min) % rule.step !== 0) {
    return { error: { status: 400, message: lotText } };
  }
  const ts = Number(at) || Date.now();
  const amount = price * shares;
  const commission = feeOf(amount, f);
  const transfer = transferOf(amount, f, secid);
  const cost = amount + commission + transfer;
  if (cost > acc.cash + CASH_EPS) {
    const max = maxBuyShares({ price, cash: acc.cash, lot, min: rule.min, fees: f, secid });
    return {
      error: {
        status: 400,
        message: max.shares > 0
          ? `可用资金不足（需要 ${round2(cost).toFixed(2)} 元，现有 ${round2(acc.cash).toFixed(2)} 元），最多可买 ${max.shares} 股`
          : `可用资金不足一手（现价 ${round3(price)} 元，每手约 ${round2(price * lot).toFixed(0)} 元）`,
      },
    };
  }
  acc.cash = Math.max(0, round2(acc.cash - cost));
  const code = String((quote && quote.code) || secid.split('.')[1] || '');
  const name = String((quote && quote.name) || '');
  const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(today || '')) ? String(today) : shanghaiDateKey(ts);
  const pos = acc.positions[secid];
  if (pos && num(pos.shares) > 0) {
    const newShares = pos.shares + shares;
    const newCost = (pos.cost * pos.shares + amount + commission + transfer) / newShares;
    // T+1：当日买入累加到 lockedShares；跨日买入则重新开始锁今天这笔
    const lockedShares = String(pos.lockedDate || '') === todayKey
      ? Math.max(0, num(pos.lockedShares)) + shares
      : shares;
    acc.positions[secid] = {
      ...pos, code: code || pos.code, name: name || pos.name, shares: newShares, cost: round4(newCost),
      lockedShares: Math.min(newShares, lockedShares), lockedDate: todayKey,
      // v2.24.0：持仓峰值价（移动止损用）：加仓只抬不降
      peakPrice: round3(Math.max(num(pos.peakPrice) || 0, price)),
    };
  } else {
    // 新仓，或「当天清仓后 0 股残留行」重新建仓：都按一轮新仓记成本
    acc.positions[secid] = {
      code: code || (pos && pos.code) || '',
      name: name || (pos && pos.name) || '',
      shares,
      cost: round4((amount + commission + transfer) / shares),
      lockedShares: shares,
      lockedDate: todayKey,
      clearedDate: '',
      peakPrice: round3(price),
    };
    // 重新建仓：保留历史已实现账本（累计收益跨轮次累计），只把轮次 +1
    const ledger = acc.realized[secid];
    if (ledger) {
      acc.realized[secid] = {
        ...ledger,
        code: code || ledger.code,
        name: name || ledger.name,
        rounds: Math.max(1, num(ledger.rounds, 1) + 1),
      };
    } else {
      acc.realized[secid] = newLedgerEntry(secid, code, name, 1);
    }
  }
  const trade = {
    id: makeTradeId(ts),
    ts,
    secid,
    code,
    name,
    side: 'buy',
    price: round3(price),
    shares,
    amount: round2(amount),
    fee: round2(commission + transfer),
    commission: round2(commission),
    transferFee: round2(transfer),
    tax: 0,
    costBasis: null,
    realized: null,
    realizedPct: null,
    note: String(note || '').slice(0, 80),
    ...(ratio ? { ratio: Number(ratio) } : {}),
    ...(clientOrderId ? { clientOrderId: String(clientOrderId).slice(0, 64) } : {}),
    ...(orderId ? { orderId: String(orderId).slice(0, 64) } : {}),
    ...(source ? { source: String(source).slice(0, 20) } : {}),
    ...(planId ? { planId: String(planId).slice(0, 64) } : {}),
    signal: signal && typeof signal === 'object' ? signal : null,
  };
  acc.trades = [...acc.trades, trade].slice(-PAPER_TRADES_KEEP);
  acc.updatedAt = ts;
  return { account: acc, trade };
}

/**
 * 卖出（调用方已校验持仓与整手规则）。
 * 已实现写进成交记录 + 按标的累计账本；清仓保留账本，重买继续累计。
 */
function applySell(account, { quote, shares: rawShares, note = '', signal = null, ratio, clientOrderId, fees, at, t1 = false, today, orderId, source, planId } = {}) {
  const acc = cloneAccount(account);
  const secid = String((quote && quote.secid) || '');
  const price = num(quote && quote.price);
  const shares = Math.floor(num(rawShares));
  if (!secid || !(price > 0)) return { error: { status: 400, message: '取不到最新价，稍后再试' } };
  if (!(shares > 0)) return { error: { status: 400, message: '股数必须是正整数' } };
  const pos = acc.positions[secid];
  if (!pos || pos.shares < shares) return { error: { status: 400, message: '持仓不足，无法卖出' } };
  const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(today || '')) ? String(today) : shanghaiDateKey(Number(at) || Date.now());
  if (t1) {
    const available = availableShares(acc, secid, todayKey);
    if (available < shares) {
      return {
        error: {
          status: 400,
          message: available > 0
            ? `T+1：当日买入的 ${pos.shares - available} 股不能当日卖出，今天最多可卖 ${available} 股`
            : 'T+1：当日买入的股数不能当日卖出（隔日开盘后可卖）',
        },
      };
    }
  }
  const f = normalizeFees(fees);
  const ts = Number(at) || Date.now();
  const amount = price * shares;
  const commission = feeOf(amount, f);
  // v2.26.0：ETF / 场内基金 / 可转债免征印花税；过户费默认 0（后台可开）
  const tax = taxOf(amount, f, secid);
  const transfer = transferOf(amount, f, secid);
  const proceeds = amount - commission - tax - transfer;
  const costBasis = round2(pos.cost * shares);
  const realized = round2(proceeds - costBasis);
  const realizedPct = costBasis > 0 ? roundPct((realized / costBasis) * 100) : null;
  acc.cash = Math.max(0, round2(acc.cash + proceeds));
  const code = String((quote && quote.code) || pos.code || '');
  const name = String((quote && quote.name) || pos.name || '');
  const remain = pos.shares - shares;
  if (remain <= 0) {
    // v2.17.0：当天清仓后保留 0 股记录（同花顺式「清仓后当天仍在持仓列表」），
    // 隔日由 sanitizePositions 自动清掉；重新买入会清空 clearedDate。
    acc.positions[secid] = {
      ...pos,
      code: code || pos.code,
      name: name || pos.name,
      shares: 0,
      lockedShares: 0,
      lockedDate: '',
      clearedDate: todayKey,
    };
  } else {
    acc.positions[secid] = { ...pos, shares: remain };
  }
  const cur = acc.realized[secid] || newLedgerEntry(secid, code, name, 1);
  acc.realized[secid] = {
    ...cur,
    secid,
    code: code || cur.code,
    name: name || cur.name,
    sellShares: cur.sellShares + shares,
    sellAmount: round2(cur.sellAmount + amount),
    costBasis: round2(cur.costBasis + costBasis),
    realized: round2(cur.realized + realized),
    lastAt: ts,
  };
  const trade = {
    id: makeTradeId(ts),
    ts,
    secid,
    code,
    name,
    side: 'sell',
    price: round3(price),
    shares,
    amount: round2(amount),
    fee: round2(commission + tax + transfer),
    commission: round2(commission),
    transferFee: round2(transfer),
    tax: round2(tax),
    costBasis,
    realized,
    realizedPct,
    note: String(note || '').slice(0, 80),
    ...(ratio ? { ratio: Number(ratio) } : {}),
    ...(clientOrderId ? { clientOrderId: String(clientOrderId).slice(0, 64) } : {}),
    ...(orderId ? { orderId: String(orderId).slice(0, 64) } : {}),
    ...(source ? { source: String(source).slice(0, 20) } : {}),
    ...(planId ? { planId: String(planId).slice(0, 64) } : {}),
    signal: signal && typeof signal === 'object' ? signal : null,
  };
  acc.trades = [...acc.trades, trade].slice(-PAPER_TRADES_KEEP);
  acc.updatedAt = ts;
  return { account: acc, trade };
}

/** 增量资金：现金与累计追加同步增加；本金口径由此变化，但不产生盈亏。 */
function applyCapitalInjection(account, { amount, at, note = '', by = '', batchId = '' } = {}) {
  const acc = cloneAccount(account);
  const amt = round2(amount);
  if (!(amt > 0)) return { error: { status: 400, message: '增量资金必须大于 0' } };
  const ts = Number(at) || Date.now();
  // 旧账本的日终值包含当晚入金。首次按收盘时点记账后，盘后入金计入下一段收益的资金流。
  if (!acc.equityCloseFrom) acc.equityCloseFrom = shanghaiDateKey(ts);
  acc.cash = round2(acc.cash + amt);
  acc.capital = {
    injected: round2(acc.capital.injected + amt),
    events: [
      ...acc.capital.events,
      { at: ts, amount: amt, ...(batchId ? { batchId } : {}), note: String(note || '').slice(0, 60), by: String(by || '').slice(0, 40) },
    ].slice(-50),
  };
  acc.updatedAt = ts;
  return { account: acc, event: acc.capital.events[acc.capital.events.length - 1] };
}

function snapshotTime(account, day) {
  const marketClose = account?.equityCloseFrom && day >= account.equityCloseFrom;
  return Date.parse(day + (marketClose ? 'T15:00:00+08:00' : 'T23:59:59.999+08:00'));
}

// 资金区间左开右闭。流水只保留最近 50 笔，起点更早时不能将缺失金额算作盈利。
function capitalBetween(account, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return null;
  const events = account?.capital?.events || [];
  if (events.length >= 50 && events.every(e => e.at > start)) return null;
  return round2(events.reduce((sum, e) => e.at > start && e.at <= end ? sum + num(e.amount) : sum, 0));
}

// 日线回放按自然日结算，转换成与该日实际保存的快照相同的时点再核对或补齐。
function snapshotFromCalendar(account, day, value) {
  const start = snapshotTime(account, day);
  const end = Date.parse(day + 'T23:59:59.999+08:00');
  const late = start === end ? 0 : capitalBetween(account, start, end);
  if (late === null || !(value > late)) return null;
  return round2(value - late);
}

/* ---------------- 汇总 / 持仓行 ---------------- */

function quotePriceOf(quote, cost) {
  const price = num(quote && quote.price);
  if (price > 0) return { price, priceMode: quote && quote.priceMode === 'prevClose' ? 'prevClose' : 'live' };
  const c = num(cost);
  if (c > 0) return { price: c, priceMode: 'cost' };
  return { price: 0, priceMode: 'missing' };
}

function positionRows(account, quoteMap) {
  const qmap = quoteMap instanceof Map ? quoteMap : new Map(Object.entries(quoteMap || {}));
  return Object.entries(account.positions || {}).map(([secid, p]) => {
    const q = qmap.get(secid) || null;
    const priced = quotePriceOf(q, p.cost);
    const price = priced.price;
    const shares = num(p.shares);
    const cost = num(p.cost);
    const mv = price * shares;
    const cv = cost * shares;
    const prevClose = num(q && q.prevClose);
    const ledger = account.realized && account.realized[secid];
    return {
      secid,
      code: p.code || String(secid.split('.')[1] || ''),
      name: p.name || '',
      shares,
      cost,
      cleared: shares <= 0,
      clearedDate: String(p.clearedDate || ''),
      price: round3(price),
      priceMode: priced.priceMode,
      pct: q && Number.isFinite(Number(q.pct)) ? Number(q.pct) : null,
      prevClose: prevClose > 0 ? round3(prevClose) : null,
      dayPnl: prevClose > 0 ? round2((price - prevClose) * shares) : null,
      marketValue: round2(mv),
      costValue: round2(cv),
      profit: round2(mv - cv),
      profitPct: cv > 0 ? roundPct(((mv - cv) / cv) * 100) : null,
      realizedAmount: ledger ? round2(ledger.realized) : null,
      realizedPct: ledger && ledger.costBasis > 0 ? roundPct((ledger.realized / ledger.costBasis) * 100) : null,
    };
  }).sort((a, b) => b.marketValue - a.marketValue);
}

/** 账户汇总：本金 = initial + 累计追加；累计盈亏不含追加资金。 */
function accountTotals(account, quoteMap) {
  const positions = positionRows(account, quoteMap);
  let marketValue = 0;
  let costValue = 0;
  let prevCloseCount = 0;
  for (const p of positions) {
    marketValue += p.marketValue;
    costValue += p.costValue;
    if (p.priceMode === 'prevClose') prevCloseCount += 1;
  }
  const injected = num(account.capital && account.capital.injected);
  const principal = round2(num(account.initial) + injected);
  const total = round2(num(account.cash) + marketValue);
  const profit = round2(total - principal);
  const positionProfit = round2(marketValue - costValue);
  return {
    cash: round2(account.cash),
    initial: round2(account.initial),
    injected,
    principal,
    marketValue: round2(marketValue),
    costValue: round2(costValue),
    total,
    profit,
    profitPct: principal > 0 ? roundPct((profit / principal) * 100) : 0,
    positionProfit,
    realizedProfit: round2(profit - positionProfit),
    anyPrevClose: prevCloseCount > 0,
    prevCloseCount,
    positions,
  };
}

/**
 * 未结委托冻结（v2.17.0）：同花顺式「委托即锁定」。
 * - 买入限价单按「剩余股数 × 限价 + 佣金」冻结现金；
 * - 卖出限价单按剩余股数冻结可卖份额。
 * 冻结是派生值（每次从 orders 现算），撤单 / 成交 / 到期后自动释放，无需落盘。
 */
function frozenOf(account, fees) {
  const f = normalizeFees(fees);
  let cash = 0;
  const shares = {};
  for (const o of (account && account.orders) || []) {
    if (!o || (o.status !== 'pending' && o.status !== 'partial')) continue;
    const secid = String(o.secid || '');
    const total = Math.max(0, Math.floor(num(o.shares)));
    const filled = Math.max(0, Math.min(total, Math.floor(num(o.filledShares))));
    const remain = total - filled;
    if (!secid || remain <= 0) continue;
    if (o.side === 'sell') {
      shares[secid] = (shares[secid] || 0) + remain;
      continue;
    }
    const px = num(o.limitPrice);
    if (!(px > 0)) continue;
    const amount = px * remain;
    cash += amount + feeOf(amount, f) + transferOf(amount, f, secid);
  }
  return { cash: round2(cash), shares };
}

/** 个股累计收益表：清仓后仍保留；仍持仓时补「含浮盈总盈亏」。 */
function realizedRows(account, quoteMap) {
  const qmap = quoteMap instanceof Map ? quoteMap : new Map(Object.entries(quoteMap || {}));
  return Object.values(account.realized || {})
    .filter((r) => r && r.sellShares > 0)
    .map((r) => {
      const pos = account.positions && account.positions[r.secid];
      const holding = Boolean(pos && num(pos.shares) > 0);
      let unrealized = null;
      if (holding) {
        const q = qmap.get(r.secid) || null;
        const priced = quotePriceOf(q, pos.cost);
        unrealized = round2((priced.price - num(pos.cost)) * num(pos.shares));
      }
      return {
        secid: r.secid,
        code: r.code || String(r.secid.split('.')[1] || ''),
        name: r.name || '',
        sellShares: r.sellShares,
        sellAmount: round2(r.sellAmount),
        costBasis: round2(r.costBasis),
        realized: round2(r.realized),
        realizedPct: r.costBasis > 0 ? roundPct((r.realized / r.costBasis) * 100) : null,
        avgSellPrice: r.sellShares > 0 ? round3(r.sellAmount / r.sellShares) : null,
        avgCost: r.sellShares > 0 ? round3(r.costBasis / r.sellShares) : null,
        lastAt: r.lastAt || 0,
        rounds: r.rounds || 1,
        holding,
        holdingShares: holding ? num(pos.shares) : 0,
        unrealized,
        totalProfit: holding && unrealized !== null ? round2(r.realized + unrealized) : round2(r.realized),
        incomplete: r.incomplete === true,
      };
    })
    .sort((a, b) => b.lastAt - a.lastAt);
}

/* ---------------- 逐日盈亏（盈亏日历 / 资产曲线） ---------------- */

function normalizeBars(list) {
  return (Array.isArray(list) ? list : [])
    .map((c) => ({ d: String((c && c.d) || '').slice(0, 10), c: num(c && c.c) }))
    .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0)
    .sort((a, b) => a.d.localeCompare(b.d));
}

function clampDays(days) {
  const n = Math.floor(num(days, 800));
  return Math.min(PAPER_DAYS_MAX, Math.max(PAPER_DAYS_MIN, n));
}

/**
 * 从成交流水 + 日线收盘价重建逐日账户盈亏。
 *
 * 关键口径：
 * - 当日盈亏 = 当日收盘总资产 − 上一可用日总资产 − 当日入金（增量资金不算收益）；
 * - 买入当天按「成交后持仓 + 当日收盘」估值，现金按实际成交额/费用推进；
 * - 缺当日 K 线的标的沿用上一收盘；整段没有 K 线的标的按成本价估值并列入 missing；
 * - 只从首笔成交日开始，绝不把开户前的历史算进来。
 */
function reconstructDailyPnl({ account, barsBySecid, days = 800, today, dividends, fees } = {}) {
  const acc = account || emptyAccount();
  const f = normalizeFees(fees);
  const todayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(today || '')) ? String(today) : shanghaiDateKey();
  const limit = clampDays(days);
  // v2.12.0 分红除权：除权日现金入账 + 送转股调整，否则除权日会凭空出现一笔浮亏
  const divByDate = new Map();
  for (const ev of (Array.isArray(dividends) ? dividends : [])) {
    const exDate = String((ev && ev.exDate) || '').slice(0, 10);
    const secid = String((ev && ev.secid) || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exDate) || !secid) continue;
    const cashPerShare = Math.max(0, num(ev.cashPerShare));
    const shareRatio = Math.max(0, num(ev.shareRatio));
    if (!(cashPerShare > 0) && !(shareRatio > 0)) continue;
    if (!divByDate.has(exDate)) divByDate.set(exDate, []);
    divByDate.get(exDate).push({ secid, cashPerShare, shareRatio });
  }
  const barMaps = {};
  const missing = [];
  let estimated = false;
  for (const [secid, list] of Object.entries(barsBySecid || {})) {
    const bars = normalizeBars(list);
    if (bars.length) {
      barMaps[secid] = new Map(bars.map((b) => [b.d, b.c]));
    } else {
      // 没有日线的标的（新股 / 停牌 / 上游失败 / 已清仓）：按成本估值，并标记出来
      missing.push(secid);
      estimated = true;
    }
  }
  for (const secid of Object.keys(acc.positions || {})) {
    if (!barMaps[secid] && !missing.includes(secid)) {
      missing.push(secid);
      estimated = true;
    }
  }
  const trades = (acc.trades || [])
    .filter((t) => t && t.ts > 0 && (t.side === 'buy' || t.side === 'sell') && num(t.shares) > 0 && num(t.price) > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts);
  const injections = (((acc.capital || {}).events) || [])
    .filter((e) => e && e.at > 0 && num(e.amount) > 0)
    .slice()
    .sort((a, b) => a.at - b.at);
  const injectionByDate = new Map();
  for (const e of injections) {
    const d = shanghaiDateKey(e.at);
    injectionByDate.set(d, round2((injectionByDate.get(d) || 0) + num(e.amount)));
  }
  const todayFlow = round2(injectionByDate.get(todayKey) || 0);
  if (!trades.length) {
    return {
      rows: [],
      empty: true,
      startDate: '',
      endDate: todayKey,
      todayFlow,
      missing,
      estimated,
      truncated: false,
      days: limit,
      costValue: null,
      marketValue: null,
      principal: round2(num(acc.initial) + num((acc.capital || {}).injected)),
    };
  }
  const firstTs = trades[0].ts;
  const firstDate = shanghaiDateKey(firstTs);
  const dateSet = new Set();
  for (const t of trades) dateSet.add(shanghaiDateKey(t.ts));
  for (const e of injections) {
    const d = shanghaiDateKey(e.at);
    if (d >= firstDate) dateSet.add(d);
  }
  for (const map of Object.values(barMaps)) {
    for (const d of map.keys()) {
      if (d >= firstDate && d <= todayKey) dateSet.add(d);
    }
  }
  for (const d of divByDate.keys()) {
    if (d >= firstDate && d <= todayKey) dateSet.add(d);
  }
  const grid = [...dateSet].filter((d) => d >= firstDate && d <= todayKey).sort();
  const truncated = grid.length > limit;
  // 截断只影响输出，较早的入金和除权仍需按发生顺序入账。
  // 首个交易日之前的入金只抬基准、不算当日盈亏（日历从首笔成交开始）
  let baseline = num(acc.initial);
  for (const e of injections) {
    if (shanghaiDateKey(e.at) < firstDate) baseline += num(e.amount);
  }
  baseline = round2(baseline);
  let cash = baseline;
  const shares = {};
  const avgCost = {};
  for (const [secid, p] of Object.entries(acc.positions || {})) {
    // 当前持仓只作为成本兜底；股数/成本由回放决定
    avgCost[secid] = num(p.cost);
  }
  const lastClose = {};
  let tradeIdx = 0;
  let injIdx = 0;
  while (injIdx < injections.length && shanghaiDateKey(injections[injIdx].at) < firstDate) injIdx += 1;
  let prevEquity = baseline;
  let lastCostBasis = 0;
  const rows = [];
  let inferredFees = 0;
  for (const d of grid) {
    let flow = 0;
    while (tradeIdx < trades.length && shanghaiDateKey(trades[tradeIdx].ts) <= d) {
      const t = trades[tradeIdx];
      const secid = String(t.secid);
      const price = num(t.price);
      const qty = Math.floor(num(t.shares));
      const amount = num(t.amount) > 0 ? num(t.amount) : price * qty;
      const recorded = recordedTradeFee(t);
      if (recorded === null) inferredFees++;
      const fee = recorded ?? (feeOf(amount, f) + transferOf(amount, f, secid)
        + (t.side === 'sell' ? taxOf(amount, f, secid) : 0));
      if (t.side === 'buy') {
        cash = round2(cash - amount - fee);
        const oldQty = shares[secid] || 0;
        const newQty = oldQty + qty;
        avgCost[secid] = (num(avgCost[secid]) * oldQty + amount + fee) / newQty;
        shares[secid] = newQty;
      } else {
        // v2.26.0：回放同样按品种免印花税、并计入过户费
        cash = round2(cash + amount - fee);
        shares[secid] = (shares[secid] || 0) - qty;
        if (shares[secid] <= 0) { shares[secid] = 0; delete avgCost[secid]; }
      }
      tradeIdx += 1;
    }
    while (injIdx < injections.length && shanghaiDateKey(injections[injIdx].at) === d) {
      const e = injections[injIdx];
      cash += num(e.amount);
      flow += num(e.amount);
      injIdx += 1;
    }
    // 分红除权：现金分红进现金、送转股增加股数（总成本不变，每股成本被摊薄）
    const divs = divByDate.get(d);
    if (divs) {
      for (const ev of divs) {
        const qty = num(shares[ev.secid]);
        if (!(qty > 0)) continue;
        const totalCost = num(avgCost[ev.secid]) * qty;
        const cashAdd = round2(ev.cashPerShare * qty);
        if (cashAdd > 0) cash += cashAdd;
        const newQty = ev.shareRatio > 0 ? Math.max(1, Math.floor(qty * (1 + ev.shareRatio / 10))) : qty;
        const remainCost = Math.max(0, totalCost - cashAdd);
        shares[ev.secid] = newQty;
        avgCost[ev.secid] = round4(remainCost / newQty);
      }
    }
    let mv = 0;
    const fallback = [];
    let costBasis = 0;
    for (const [secid, qty] of Object.entries(shares)) {
      if (!(qty > 0)) continue;
      const barMap = barMaps[secid];
      let price = barMap ? barMap.get(d) : null;
      if (!(price > 0)) fallback.push(secid);
      if (Number.isFinite(price) && price > 0) lastClose[secid] = price;
      else if (Number.isFinite(lastClose[secid])) price = lastClose[secid];
      else if (Number.isFinite(avgCost[secid]) && avgCost[secid] > 0) { price = avgCost[secid]; estimated = true; }
      else price = 0;
      mv += price * qty;
      costBasis += num(avgCost[secid]) * qty;
    }
    const equity = cash + mv;
    lastCostBasis = costBasis;
    const pnl = equity - prevEquity - flow;
    const base = prevEquity;
    // v2.16.0：收益率分母改为「当日期初权益 + 当日增量资金」。
    // 只把入金从分子剔掉、分母仍用入金前的 100 万，会把 WEEK/MONTH 收益率放大 3 倍
    // （用户反馈「还是按之前的 100 万在算」）。没有入金的交易日 flow=0，历史日百分比完全不变。
    const invested = base + flow;
    rows.push({
      d,
      pnl: round2(pnl),
      pct: invested > 0 ? roundPct((pnl / invested) * 100) : null,
      mv: round2(equity),
      base: round2(base),
      flow: round2(flow),
      ...(fallback.length ? { fallback } : {}),
    });
    prevEquity = equity;
  }
  const last = rows[rows.length - 1] || null;
  return {
    rows: rows.slice(-limit),
    inferredFees,
    empty: false,
    startDate: rows.length ? rows[Math.max(0, rows.length - limit)].d : firstDate,
    endDate: last ? last.d : todayKey,
    todayFlow,
    missing,
    estimated,
    truncated,
    days: limit,
    costValue: round2(lastCostBasis),
    marketValue: last ? round2(last.mv - cash) : null,
    cash: round2(cash),
    principal: round2(num(acc.initial) + num((acc.capital || {}).injected)),
  };
}

// 现行流水的 fee 已含税费，旧格式只有佣金 fee 和单列的 tax。
function recordedTradeFee(t) {
  if (t.fee == null || t.fee === '' || !Number.isFinite(Number(t.fee)) || Number(t.fee) < 0) return null;
  return Number(t.fee) + (t.commission == null ? num(t.tax) + num(t.transferFee) : 0);
}

module.exports = {
  recordedTradeFee,
  FEES,
  PAPER_TRADES_KEEP,
  PAPER_DAYS_MIN,
  PAPER_DAYS_MAX,
  CASH_EPS,
  normalizeFees,
  slippagePrice,
  availableShares,
  frozenOf,
  num,
  codeOf,
  lotOf,
  lotRuleOf,
  tickSizeOf,
  roundToTick,
  taxExempt,
  transferOf,
  feeOf,
  taxOf,
  buyCostOf,
  sellProceedsOf,
  maxBuyShares,
  normalizeAccount,
  backfillRealized,
  applyBuy,
  applySell,
  applyCapitalInjection,
  snapshotTime,
  capitalBetween,
  snapshotFromCalendar,
  positionRows,
  accountTotals,
  realizedRows,
  reconstructDailyPnl,
  shanghaiDateKey,
  round2,
  round3,
  round4,
  roundPct,
  clampDays,
};
