'use strict';
/**
 * 模拟盘自动化（v2.12.0）
 * ---------------------------------------------------------------
 * 纯逻辑：委托（限价/挂单/撤单/部分成交）、条件单（止盈止损）、
 * 网格、定投、公司行为（分红除权）、日终权益快照、周期收益与回撤、复盘指标。
 *
 * 这里同样不做 I/O、不取行情：server.js 负责取价与存取，
 * 账本记账复用 src/services/paper-ledger.js（唯一口径）。
 *
 * 设计取舍（都写进界面说明，避免"看起来像 bug"）：
 * - 挂单不冻结资金：成交那一刻才校验可用资金/可卖股数，钱不够就部分成交，
 *   剩下的留到到期或手动撤单 —— 和"冻结"相比不容易出现"撤单后钱回不来"；
 * - 撮合在服务端每分钟 tick + 用户打开页面时触发，不依赖前端常开；
 * - 网格/定投按"上海日期"推进，只做交易日，不做节假日日历（周末跳过）；
 * - 分红除权由管理员录入事件（data/paper-dividends.json），除权日入账，
 *   不猜、不自动编造数据。
 */

const L = require('./paper-ledger');
const { hasResult, reviewBreakdown } = require('./paper-insights');

const {
  round2, round3, round4, roundPct, num, feeOf, taxOf, maxBuyShares, lotOf, lotRuleOf,
  tickSizeOf, roundToTick,
  shanghaiDateKey, normalizeFees, slippagePrice, availableShares, frozenOf,
} = L;

const PAPER_ORDER_ACTIVE_MAX = 30;
const PAPER_ORDER_HISTORY_KEEP = 60;
const PAPER_CONDITION_MAX = 24;
const PAPER_PLAN_MAX = 12;
const PAPER_EQUITY_KEEP = 1500;
const PAPER_CORPORATE_KEEP = 200;
const PAPER_FOLLOW_MAX = 5;
const CONDITION_KINDS = ['takeProfit', 'stopLoss', 'priceAbove', 'priceBelow', 'trailingStop'];
const PLAN_KINDS = ['grid', 'dca'];
const DCA_FREQS = ['daily', 'weekly', 'monthly'];
const ORDER_STATUSES = ['pending', 'partial', 'filled', 'cancelled', 'expired', 'rejected'];

/* ---------------- 上海日期工具（全部基于日期字符串，可单测） ---------------- */

function dateKeyOf(v) {
  const s = String(v || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function dateAddDays(key, days) {
  const base = dateKeyOf(key);
  if (!base) return '';
  const ms = Date.UTC(
    Number(base.slice(0, 4)), Number(base.slice(5, 7)) - 1, Number(base.slice(8, 10)),
  ) + Number(days || 0) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** 0=周日 … 6=周六（按日期字符串，不受本机时区影响） */
function weekdayOf(key) {
  const base = dateKeyOf(key);
  if (!base) return -1;
  return new Date(`${base}T00:00:00Z`).getUTCDay();
}

function isWorkday(key) {
  const wd = weekdayOf(key);
  return wd >= 1 && wd <= 5;
}

/* ---------------- 节假日（v2.24.0） ----------------
   法定节假日没有行情（priceMode 不是 live），成交本来就靠行情兜住；
   但「交易时段」的状态与「下次开盘」文案会因为只按工作日判断而误报「交易中」。
   这里支持由后台维护一份休市日清单（data/paper-holidays.json），所有日期判断都会跳过它。
   清单为空时行为与之前完全一致。 */
function holidaySetOf(list) {
  if (list instanceof Set) return list;
  const out = new Set();
  for (const v of (Array.isArray(list) ? list : [])) {
    const k = dateKeyOf(v);
    if (k) out.add(k);
  }
  return out;
}

/** 交易日 = 工作日 且 不在休市清单里 */
function isTradingDay(key, holidays) {
  const k = dateKeyOf(key);
  if (!k || !isWorkday(k)) return false;
  return !holidaySetOf(holidays).has(k);
}

/* ---------------- 交易时段（v2.18.0） ----------------
   模拟盘是 A 股口径：周一至周五 09:30–11:30、13:00–15:00（东八区）。
   非交易时段只能挂限价委托，不能直接成交；周末与节假日（行情没有实时成交价）一样不成交。
   这里只按「工作日 + 时段」判断；节假日由行情 priceMode 不是 live 兜住。 */
const CN_TRADING_SESSIONS = [
  { start: 9 * 60 + 30, end: 11 * 60 + 30, label: '09:30–11:30' },
  { start: 13 * 60, end: 15 * 60, label: '13:00–15:00' },
];
const CN_TRADING_SESSION_TEXT = CN_TRADING_SESSIONS.map((s) => s.label).join('、');

/** 东八区挂钟：不依赖本机时区，便于单测 */
function shanghaiClock(now = Date.now()) {
  const d = new Date(Number(now) + 8 * 3600 * 1000);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: d.getUTCDay(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    secondsOfDay: d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds(),
  };
}

/** 下一次开盘（东八区时间戳）；周末 / 节假日 / 收盘后顺延到下一个交易日 09:30 */
function nextTradingOpenAt(now = Date.now(), holidays = null) {
  const c = shanghaiClock(now);
  const pad = (n) => String(n).padStart(2, '0');
  const off = holidaySetOf(holidays);
  for (let i = 0; i < 14; i += 1) {
    const day = new Date(Date.UTC(c.year, c.month - 1, c.day + i));
    const wd = day.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    const y = day.getUTCFullYear();
    const m = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    const dayKey = `${y}-${pad(m)}-${pad(d)}`;
    if (off.has(dayKey)) continue;
    for (const session of CN_TRADING_SESSIONS) {
      // 09:30 对应 UTC 01:30、13:00 对应 UTC 05:00
      const utcMinutes = session.start - 8 * 60;
      const ts = Date.UTC(y, m - 1, d, Math.floor(utcMinutes / 60), utcMinutes % 60, 0);
      if (ts > Number(now) + 1000) {
        return { at: ts, key: dayKey, label: `${dayKey} ${session.label.slice(0, 5)}` };
      }
    }
  }
  return null;
}

/** 交易时段状态：open=true 才允许直接成交；非交易时段只允许挂限价单 */
function tradingSessionInfo(now = Date.now(), holidays = null) {
  const c = shanghaiClock(now);
  const workday = c.weekday >= 1 && c.weekday <= 5;
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = `${c.year}-${pad(c.month)}-${pad(c.day)}`;
  const holiday = holidaySetOf(holidays).has(dayKey);
  const inSession = workday && !holiday
    && CN_TRADING_SESSIONS.some((s) => c.secondsOfDay >= s.start * 60 && c.secondsOfDay <= s.end * 60);
  const next = inSession ? null : nextTradingOpenAt(now, holidays);
  return {
    open: inSession,
    workday,
    holiday,
    label: inSession ? '交易中' : (holiday ? '休市（节假日）' : '休市'),
    sessions: CN_TRADING_SESSION_TEXT,
    nextOpenAt: next ? next.at : null,
    nextOpenLabel: next ? next.label : '',
    note: inSession
      ? `交易时段 ${CN_TRADING_SESSION_TEXT}：市价 / 限价都可成交`
      : holiday
        ? `今天是休市日（节假日），只能挂限价委托，开盘后自动撮合${next ? `（下次开盘 ${next.label}）` : ''}`
        : `非交易时段（A 股 ${CN_TRADING_SESSION_TEXT}）：只能挂限价委托，开盘后自动撮合`,
  };
}

/* ---------------- v2.27.0：集合竞价 / 价格笼子 / 单笔上限 ---------------- */

/**
 * 集合竞价阶段（只在 trading.auction 打开时参与撮合判断）。
 * 真实 A 股时间表：
 *   09:15–09:20 开盘集合竞价（可撤单）
 *   09:20–09:25 开盘集合竞价（不可撤单）
 *   09:25–09:30 撮合完成、等待连续竞价（不能成交）
 *   14:57–15:00 收盘集合竞价（不可撤单），15:00 统一撮合
 * 打开后：这几个阶段下的委托不会立即成交，等 09:30 / 15:00 的 tick 再撮合。
 */
const CN_AUCTION_PHASES = [
  { phase: 'auctionOpen', start: 9 * 60 + 15, end: 9 * 60 + 20, label: '开盘集合竞价（可撤单）', canCancel: true },
  { phase: 'auctionOpen', start: 9 * 60 + 20, end: 9 * 60 + 25, label: '开盘集合竞价（不可撤单）', canCancel: false },
  { phase: 'halt', start: 9 * 60 + 25, end: 9 * 60 + 30, label: '开盘集合竞价已结束，等待 09:30 连续竞价', canCancel: false },
  { phase: 'auctionClose', start: 14 * 60 + 57, end: 15 * 60, label: '收盘集合竞价（不可撤单）', canCancel: false },
];

/** 当前处于哪个竞价阶段；不在竞价窗口内返回 phase='none' */
function auctionInfo(now = Date.now(), holidays = null) {
  const c = shanghaiClock(now);
  const workday = c.weekday >= 1 && c.weekday <= 5;
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = `${c.year}-${pad(c.month)}-${pad(c.day)}`;
  if (!workday || holidaySetOf(holidays).has(dayKey)) {
    return { phase: 'none', label: '', canCancel: true, inAuction: false, note: '' };
  }
  const mins = c.secondsOfDay / 60;
  for (const p of CN_AUCTION_PHASES) {
    if (mins >= p.start && mins < p.end) {
      return {
        phase: p.phase,
        label: p.label,
        canCancel: p.canCancel,
        inAuction: true,
        note: `${p.label}：现在下的单不会立即成交，${p.phase === 'auctionClose' ? '15:00 收盘' : '09:30 开盘'}统一撮合`,
      };
    }
  }
  return { phase: 'none', label: '', canCancel: true, inAuction: false, note: '' };
}

// 中航电测于 2025-02-17 更名为中航成飞，代码由 300114 变为 302132。
// 保留历史代码的板块判定，未核实的其他 302 代码不自动纳入。
function isChiNextCode(code) {
  return /^(300|301)\d{3}$/.test(code) || code === '302132';
}

/**
 * 价格笼子（有效竞价范围）：创业板 / 科创板 ±2%，北交所 ±5%，主板不设。
 * 只在 trading.priceCage 打开时校验，基准价取最新成交价。
 */
function priceCageRatioOf(secid) {
  const s = String(secid || '');
  const code = s.includes('.') ? s.split('.')[1] : s;
  if (isChiNextCode(code) || /^(688|689)\d{3}$/.test(code)) return 0.02;
  if (/^(4|8|920)\d{5}$/.test(code)) return 0.05;
  return 0;
}

/** 价格笼子校验：买入不高于基准价×(1+r)、卖出不低于基准价×(1-r) */
function priceCageCheck({ secid, side = 'buy', price, base, tick } = {}) {
  const ratio = priceCageRatioOf(secid);
  const p = num(price);
  const b = num(base);
  if (!(ratio > 0) || !(p > 0) || !(b > 0)) return { blocked: false, ratio, upper: null, lower: null };
  const t = Number(tick) > 0 ? Number(tick) : 0.01;
  const roundTick = (v) => (t === 0.001 ? round3(Math.round(v / t) * t) : round2(Math.round(v / t) * t));
  const upper = roundTick(b * (1 + ratio));
  const lower = roundTick(b * (1 - ratio));
  if (side === 'buy' && p > upper + t / 2.5) {
    return {
      blocked: true,
      ratio,
      upper,
      lower,
      message: `超出价格笼子：创业板 / 科创板买入申报价不能高于基准价 ${round3(b)} 元的 ${(ratio * 100).toFixed(0)}%（上限 ${upper} 元）`,
    };
  }
  if (side === 'sell' && p < lower - t / 2.5) {
    return {
      blocked: true,
      ratio,
      upper,
      lower,
      message: `超出价格笼子：创业板 / 科创板卖出申报价不能低于基准价 ${round3(b)} 元的 ${(ratio * 100).toFixed(0)}%（下限 ${lower} 元）`,
    };
  }
  return { blocked: false, ratio, upper, lower };
}

/** 单笔申报上限（按板块）：科创板限价 10 万股 / 市价 5 万股，创业板 30 万 / 15 万，其余 100 万股 */
function orderShareCapOf(secid, type = 'limit') {
  const s = String(secid || '');
  const code = s.includes('.') ? s.split('.')[1] : s;
  const market = type === 'market';
  if (/^(688|689)\d{3}$/.test(code)) return { max: market ? 50000 : 100000, board: '科创板' };
  if (isChiNextCode(code)) return { max: market ? 150000 : 300000, board: '创业板' };
  if (/^(4|8|920)\d{5}$/.test(code)) return { max: 1000000, board: '北交所' };
  return { max: 1000000, board: '主板 / 场内基金' };
}

/**
 * 按成交量折算的「本笔最多能成交多少股」（trading.volumeCap 打开时生效）。
 * 只用成交额（元）换算，避免不同行情源「成交量单位是手还是股」的歧义；
 * 取不到成交额就不限制（宁可少拦，也不要因为字段缺失把所有单子卡死）。
 */
function volumeCapShares({ quote, pct = 10, lot = 100 } = {}) {
  const q = quote || {};
  const price = num(q.price);
  const turnover = num(q.dollarVolume) || num(q.amount) || 0;
  const p = Math.min(100, Math.max(1, Number(pct) || 10));
  if (!(price > 0) || !(turnover > 0)) return { capped: false, shares: 0, turnover: 0, pct: p };
  const amount = turnover * (p / 100);
  const step = Math.max(1, Math.floor(Number(lot) || 100));
  const shares = Math.floor(amount / price / step) * step;
  return { capped: true, shares, turnover, amount, pct: p };
}

function nextWorkday(key, holidays = null) {
  let k = dateKeyOf(key);
  const off = holidaySetOf(holidays);
  for (let i = 0; i < 400 && k; i += 1) {
    if (isWorkday(k) && !off.has(k)) return k;
    k = dateAddDays(k, 1);
  }
  return k;
}

/** 上一个交易日（跳过周末 / 休市日），v2.26.0：股权登记日缺省用 */
function prevTradingDay(key, holidays = null) {
  const off = holidaySetOf(holidays);
  let k = dateAddDays(key, -1);
  for (let i = 0; i < 400 && k; i += 1) {
    if (isWorkday(k) && !off.has(k)) return k;
    k = dateAddDays(k, -1);
  }
  return k;
}

/**
 * 每个交易日 15:00（东八区）委托到期（v2.26.0 起按交易日计算）。
 * ---------------------------------------------------------------
 * 以前按「日历日 + 收盘后顺延」算，周末 / 节假日挂的单会落到「周六 15:00」这种
 * 非交易日上，开盘前就已失效 —— 用户以为挂上了，实际永远不会成交。
 * 现在：第 1 个有效日 = 今天（还没收盘）或下一个交易日，再往后数 validDays-1 个交易日。
 */
function expireAtOf(validDays, todayKey, now = Date.now(), holidays = null) {
  const days = Number.isFinite(Number(validDays)) && Number(validDays) >= 1
    ? Math.min(30, Math.floor(Number(validDays))) : 1;
  const off = holidaySetOf(holidays);
  const closeAtOf = (key) => Date.parse(`${key}T15:00:00+08:00`);
  const tradable = (key) => isWorkday(key) && !off.has(key);
  let key = dateKeyOf(todayKey) || shanghaiDateKey(now);
  // 第 1 个有效交易日：跳过周末 / 休市日，以及今天已经收盘的情况
  let guard = 0;
  while (guard < 400 && (!tradable(key) || !(closeAtOf(key) > Number(now)))) {
    key = dateAddDays(key, 1);
    guard += 1;
  }
  // 再往后数 days - 1 个交易日
  for (let i = 1; i < days && guard < 800; i += 1) {
    key = dateAddDays(key, 1);
    guard += 1;
    while (guard < 800 && !tradable(key)) {
      key = dateAddDays(key, 1);
      guard += 1;
    }
  }
  return closeAtOf(key);
}

/* ---------------- 涨跌停 / 停牌强校验 ---------------- */

/**
 * 成交前置校验：停牌（无实时价）、涨停不买、跌停不卖。
 * ctx: { suspend, limitCheck, limitRatio, tick }
 */
// 适用于盘中实际取回的行情。日线回测使用自己的回放日历。
function executableQuote(q, now, holidays) {
  if (!q || q.priceMode !== 'live' || q.stale || !(q.price > 0) || !Number.isFinite(q.quoteAt)
      || q.quoteDate !== shanghaiDateKey(now) || q.quoteAt > now || now - q.quoteAt > 90000) return false;
  return tradingSessionInfo(now, holidays).open && tradingSessionInfo(q.quoteAt, holidays).open;
}

function tradeGuard({ quote, side, ctx = {} } = {}) {
  if (ctx.quoteBlocked) return { blocked: true, message: '缺少本交易时段的有效报价，暂不成交' };
  const price = num(quote && quote.price);
  const priceMode = String((quote && quote.priceMode) || 'live');
  if (!(price > 0)) return { blocked: true, code: 'noPrice', message: '取不到最新价，稍后再试' };
  // v2.18.0：非交易时段不允许直接成交（限价委托可以挂着等开盘）
  if (ctx.hoursCheck !== false && ctx.sessionOpen === false) {
    return { blocked: true, code: 'closed', message: `非交易时段（A 股 ${CN_TRADING_SESSION_TEXT}）不能直接成交；可以改用「限价委托」，开盘后自动撮合` };
  }
  // v2.27.0：集合竞价阶段不即时成交（等 09:30 / 15:00 统一撮合）
  if (ctx.auctionOn && ctx.auction && ctx.auction.inAuction) {
    return { blocked: true, code: 'auction', message: `${ctx.auction.label}：现在不会即时成交，${ctx.auction.phase === 'auctionClose' ? '15:00 收盘' : '09:30 开盘'}统一撮合` };
  }
  if (ctx.suspend !== false && priceMode !== 'live') {
    return { blocked: true, code: 'suspended', message: '停牌或未开盘：没有实时成交价，不能成交' };
  }
  if (ctx.limitCheck !== false) {
    const prevClose = num(quote && quote.prevClose);
    const ratio = num(ctx.limitRatio);
    if (prevClose > 0 && ratio > 0) {
      // v2.26.0：涨跌停价按最小变动价位取整（场内基金 0.001、股票 0.01）
      const tick = Number(ctx.tick) > 0 ? Number(ctx.tick) : 0.01;
      const roundTick = (v) => (tick === 0.001 ? round3(Math.round(v / tick) * tick) : round2(Math.round(v / tick) * tick));
      const up = roundTick(prevClose * (1 + ratio));
      const down = roundTick(prevClose * (1 - ratio));
      const eps = tick / 2.5;
      if (side === 'buy' && price >= up - eps) {
        // v2.27.0：涨停排队 —— 打开后买单允许挂上去排队，只是不会成交（和实盘一致）
        if (ctx.limitQueue) {
          return {
            blocked: false,
            queued: true,
            code: 'limitQueue',
            message: `已涨停（${up} 元），买单按涨停价排队中：封板期间不成交，开板后自动撮合`,
            limitUp: up,
            limitDown: down,
          };
        }
        return { blocked: true, code: 'limitUp', message: `已涨停（${up} 元），涨停价不能买入`, limitUp: up, limitDown: down };
      }
      if (side === 'sell' && price <= down + eps) {
        if (ctx.limitQueue) {
          return {
            blocked: false,
            queued: true,
            code: 'limitQueue',
            message: `已跌停（${down} 元），卖单按跌停价排队中：跌停封单期间不成交，打开后自动撮合`,
            limitUp: up,
            limitDown: down,
          };
        }
        return { blocked: true, code: 'limitDown', message: `已跌停（${down} 元），跌停价不能卖出`, limitUp: up, limitDown: down };
      }
      return { blocked: false, limitUp: up, limitDown: down };
    }
  }
  return { blocked: false, limitUp: null, limitDown: null };
}

/* ---------------- 委托单 ---------------- */

function makeOrderId(ts = Date.now()) {
  return `o-${ts}-${Math.floor(Math.random() * 9999)}`;
}

function sanitizeFill(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const shares = Math.floor(num(src.shares));
  const price = num(src.price);
  if (!(shares > 0) || !(price > 0)) return null;
  return {
    ts: Number(src.ts) || 0,
    shares,
    price: round3(price),
    fee: round2(src.fee),
    tax: round2(src.tax),
  };
}

function sanitizeOrder(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const secid = String(raw.secid || '');
  if (!/^\d+\.[0-9A-Za-z]+$/.test(secid)) return null;
  const side = raw.side === 'sell' ? 'sell' : 'buy';
  const type = raw.type === 'limit' ? 'limit' : 'market';
  const shares = Math.floor(num(raw.shares));
  if (!(shares > 0)) return null;
  const status = ORDER_STATUSES.includes(raw.status) ? raw.status : 'pending';
  const filledShares = Math.min(shares, Math.max(0, Math.floor(num(raw.filledShares))));
  const fills = (Array.isArray(raw.fills) ? raw.fills : []).map(sanitizeFill).filter(Boolean).slice(-20);
  return {
    id: String(raw.id || '').slice(0, 64) || makeOrderId(),
    clientOrderId: String(raw.clientOrderId || '').slice(0, 64),
    secid,
    code: String(raw.code || secid.split('.')[1] || '').slice(0, 16),
    name: String(raw.name || '').slice(0, 40),
    side,
    type,
    limitPrice: type === 'limit' ? round3(num(raw.limitPrice)) : null,
    shares,
    filledShares,
    avgPrice: filledShares > 0 ? round3(num(raw.avgPrice)) : null,
    status,
    createdAt: Number(raw.createdAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    expiresAt: Number(raw.expiresAt) || 0,
    cancelReason: String(raw.cancelReason || '').slice(0, 80),
    rejectReason: String(raw.rejectReason || '').slice(0, 80),
    note: String(raw.note || '').slice(0, 80),
    source: String(raw.source || 'manual').slice(0, 20),
    trigger: raw.trigger && typeof raw.trigger === 'object' ? raw.trigger : null,
    fills,
    lastCheck: raw.lastCheck && typeof raw.lastCheck === 'object' ? {
      at: Number(raw.lastCheck.at) || 0,
      price: Number.isFinite(Number(raw.lastCheck.price)) ? round3(raw.lastCheck.price) : null,
      reason: String(raw.lastCheck.reason || '').slice(0, 100),
    } : null,
  };
}

/** 保留「未结委托 + 最近 60 条已结」，未结数量超上限时拒绝新单（由调用方给出提示） */
function sanitizeOrders(raw) {
  const list = (Array.isArray(raw) ? raw : []).map(sanitizeOrder).filter(Boolean);
  const active = list.filter((o) => o.status === 'pending' || o.status === 'partial');
  const settled = list.filter((o) => !(o.status === 'pending' || o.status === 'partial'));
  // 新单配额由下单入口校验。读取、撮合或裁剪历史时必须保留所有未结委托和相应冻结。
  return [...settled.slice(-PAPER_ORDER_HISTORY_KEEP), ...active];
}

function activeOrderCount(orders) {
  return (Array.isArray(orders) ? orders : [])
    .filter((o) => o && (o.status === 'pending' || o.status === 'partial')).length;
}

function newOrder({
  secid, code, name, side, type = 'limit', limitPrice, shares, note = '', source = 'manual',
  trigger = null, validDays = 1, at = Date.now(), todayKey, clientOrderId, holidays = null,
} = {}) {
  const now = Number(at) || Date.now();
  const tk = todayKey || shanghaiDateKey(now);
  return sanitizeOrder({
    id: makeOrderId(now),
    clientOrderId,
    secid,
    code,
    name,
    side,
    type,
    limitPrice: type === 'limit' ? limitPrice : null,
    shares,
    filledShares: 0,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    // v2.26.0：到期日按交易日算（周末 / 节假日挂单不会再落到非交易日）
    expiresAt: type === 'market' ? now : expireAtOf(validDays, tk, now, holidays),
    note,
    source,
    trigger,
    fills: [],
  });
}

/** 把一笔立即成交的市价单也记成「已成交委托」，保证委托列表口径一致 */
function orderFromTrade(trade, { type = 'market', limitPrice = null, note = '', source = 'manual', at } = {}) {
  if (!trade) return null;
  const ts = Number(trade.ts || at) || Date.now();
  return sanitizeOrder({
    id: `o-${ts}-${Math.floor(Math.random() * 9999)}`,
    secid: trade.secid,
    code: trade.code,
    name: trade.name,
    side: trade.side,
    type,
    limitPrice,
    shares: trade.shares,
    filledShares: trade.shares,
    avgPrice: trade.price,
    status: 'filled',
    createdAt: ts,
    updatedAt: ts,
    expiresAt: ts,
    note: note || trade.note || '',
    source,
    fills: [{ ts, shares: trade.shares, price: trade.price, fee: trade.fee, tax: trade.tax || 0 }],
  });
}

/** 追加委托（截断到上限、保留未结） */
function pushOrder(orders, order) {
  const list = sanitizeOrders([...(Array.isArray(orders) ? orders : []), order]);
  return list;
}

/** 撤单：只允许未结委托；返回 { order } 或 { error } */
function cancelOrder(orders, orderId, { at = Date.now(), reason = '手动撤单' } = {}) {
  const list = [...(Array.isArray(orders) ? orders : [])];
  const idx = list.findIndex((o) => o && String(o.id) === String(orderId));
  if (idx < 0) return { error: { status: 404, message: '委托不存在' } };
  const o = list[idx];
  if (!(o.status === 'pending' || o.status === 'partial')) {
    return { error: { status: 400, message: '该委托已结束，不能撤单' } };
  }
  const next = {
    ...o,
    status: 'cancelled',
    updatedAt: Number(at) || Date.now(),
    cancelReason: String(reason || '手动撤单').slice(0, 80),
  };
  list[idx] = next;
  return { orders: sanitizeOrders(list), order: next };
}

/**
 * 改单（v2.27.0）：未成交部分改价 / 改量，沿用原委托 id 与创建时间。
 * ---------------------------------------------------------------
 * - 只有限价委托能改（市价单本来就立即成交，没有「改」的意义）；
 * - 改后的股数不能小于已成交股数；买入仍受申报数量规则约束；
 * - 不传 validDays 就沿用原到期时间（同花顺的「改单不重新计时」）；
 * - 资金 / 份额的重新冻结由 frozenOf 按新价新量自动算，不需要额外处理。
 */
function replaceOrder(orders, orderId, {
  limitPrice, shares, at = Date.now(), validDays = 0, todayKey, holidays = null, note,
} = {}) {
  const list = [...(Array.isArray(orders) ? orders : [])];
  const idx = list.findIndex((o) => o && String(o.id) === String(orderId));
  if (idx < 0) return { error: { status: 404, message: '委托不存在' } };
  const o = list[idx];
  if (!(o.status === 'pending' || o.status === 'partial')) {
    return { error: { status: 400, message: '该委托已结束，不能改单' } };
  }
  if (o.type !== 'limit') {
    return { error: { status: 400, message: '只有限价委托可以改单；市价单请撤单后重下' } };
  }
  const now = Number(at) || Date.now();
  const filled = Math.max(0, Math.floor(num(o.filledShares)));
  const oldShares = Math.max(0, Math.floor(num(o.shares)));
  const nextShares = shares === undefined || shares === null || shares === ''
    ? oldShares : Math.floor(num(shares));
  if (!(nextShares > 0)) return { error: { status: 400, message: '委托股数必须是正整数' } };
  if (nextShares < filled) {
    return { error: { status: 400, message: `已成交 ${filled} 股，改后的股数不能小于已成交数量` } };
  }
  const nextPrice = limitPrice === undefined || limitPrice === null || limitPrice === ''
    ? num(o.limitPrice) : roundToTick(limitPrice, o.secid);
  if (!(nextPrice > 0)) return { error: { status: 400, message: '限价必须大于 0' } };
  const rule = lotRuleOf(o.secid);
  if (nextShares !== oldShares) {
    if (o.side === 'buy' && rule.step === rule.min && nextShares % rule.min !== 0) {
      return { error: { status: 400, message: `买入股数必须是 ${rule.min} 股的整数倍` } };
    }
    if (o.side === 'buy' && nextShares < rule.min) {
      return { error: { status: 400, message: `买入需至少 ${rule.min} 股，之后可按 ${rule.step} 股递增` } };
    }
    if (o.side === 'sell' && rule.step > 1 && nextShares % rule.step !== 0) {
      return { error: { status: 400, message: `卖出股数必须是 ${rule.step} 股的整数倍（清仓可带零股）` } };
    }
  }
  const cap = orderShareCapOf(o.secid, o.type);
  if (nextShares > cap.max) {
    return { error: { status: 400, message: `${cap.board}单笔最多 ${cap.max} 股` } };
  }
  const next = {
    ...o,
    limitPrice: round3(nextPrice),
    shares: nextShares,
    status: filled > 0 ? (filled >= nextShares ? 'filled' : 'partial') : 'pending',
    updatedAt: now,
    expiresAt: Number(validDays) > 0
      ? expireAtOf(validDays, todayKey || shanghaiDateKey(now), now, holidays)
      : o.expiresAt,
    note: note === undefined ? o.note : String(note || '').slice(0, 80),
    lastCheck: { at: now, price: null, reason: '改单成功，等待撮合' },
  };
  list[idx] = next;
  return { orders: sanitizeOrders(list), order: next };
}

/** 过期扫尾：到期未成交直接失效（返回新的 orders 与本次过期的条数） */
function expireOrders(orders, { now = Date.now() } = {}) {
  let expired = 0;
  const list = (Array.isArray(orders) ? orders : []).map((o) => {
    if (!o || !(o.status === 'pending' || o.status === 'partial')) return o;
    if (!(o.expiresAt > 0) || Number(now) < o.expiresAt) return o;
    expired += 1;
    return {
      ...o,
      status: 'expired',
      updatedAt: Number(now),
      cancelReason: '委托到期自动失效（未成交部分不再保留）',
    };
  });
  return { orders: sanitizeOrders(list), expired };
}

/**
 * 撮合一笔委托（限价/市价都走这里；市价单在服务端创建时就会立即撮合一次）。
 * ctx: { now, todayKey, fees, t1, suspend, limitCheck, limitRatio }
 * 返回 { order, account, trade?, blocked?, expired? }；account 只在真成交时变化。
 */
function matchOrder({ account, order, quote, ctx = {} } = {}) {
  const now = num(ctx.now) || Date.now();
  const todayKey = ctx.todayKey || shanghaiDateKey(now);
  const fees = normalizeFees(ctx.fees);
  let o = { ...(order || {}), fills: [...(((order || {}).fills) || [])] };
  if (!o || !(o.status === 'pending' || o.status === 'partial')) return { order: o, account, settled: true };
  if (o.expiresAt > 0 && now >= o.expiresAt) {
    return {
      order: {
        ...o,
        status: 'expired',
        updatedAt: now,
        cancelReason: '委托到期自动失效（未成交部分不再保留）',
      },
      account,
      expired: true,
    };
  }
  const price = num(quote && quote.price);
  const priceMode = String((quote && quote.priceMode) || 'live');
  // v2.18.0：休市时只挂单不撮合；开盘后的第一个 tick 再按当时的价格判断
  if (ctx.hoursCheck !== false && ctx.sessionOpen === false) {
    return {
      order: { ...o, lastCheck: { at: now, price: price || null, reason: `非交易时段（A 股 ${CN_TRADING_SESSION_TEXT}），开盘后自动撮合` } },
      account,
      blocked: 'closed',
    };
  }
  if (ctx.quoteBlocked || !(price > 0) || priceMode !== 'live') {
    return { order: { ...o, lastCheck: { at: now, price: price || null, reason: '缺少本交易时段的有效实时报价，暂不成交' } }, account, blocked: 'noPrice' };
  }
  if (o.type === 'limit') {
    const lp = num(o.limitPrice);
    if (!(lp > 0)) {
      return {
        order: { ...o, status: 'rejected', updatedAt: now, rejectReason: '限价非法' },
        account,
        blocked: 'badLimit',
      };
    }
    const touched = o.side === 'buy' ? price <= lp : price >= lp;
    if (!touched) {
      return {
        order: {
          ...o,
          lastCheck: { at: now, price: round3(price), reason: `限价 ${round3(lp)} 未触及（现价 ${round3(price)}）` },
        },
        account,
        blocked: 'priceNotTouched',
      };
    }
  }
  const guard = tradeGuard({ quote, side: o.side, ctx });
  if (guard.blocked) {
    return { order: { ...o, lastCheck: { at: now, price: round3(price), reason: guard.message } }, account, blocked: guard.code };
  }
  // v2.27.0：涨停 / 跌停排队 —— 委托保留在「挂单中」，只是封板期间不成交
  if (guard.queued) {
    return {
      order: { ...o, lastCheck: { at: now, price: round3(price), reason: guard.message } },
      account,
      blocked: guard.code || 'limitQueue',
    };
  }
  const rule = lotRuleOf(o.secid);
  const lot = rule.step;
  const remaining = Math.max(0, Math.floor(num(o.shares)) - Math.floor(num(o.filledShares)));
  if (!(remaining > 0)) return { order: { ...o, status: 'filled', updatedAt: now }, account, settled: true };
  let fill = remaining;
  if (o.side === 'buy') {
    // v2.24.0：可用资金可显式传入（调用方扣掉「其它未结买单」的冻结，避免 A 单吃掉 B 单预留的钱）
    const cashForFill = Number.isFinite(Number(ctx.cashOverride)) ? Math.max(0, Number(ctx.cashOverride)) : account.cash;
    const max = maxBuyShares({ price, cash: cashForFill, lot, min: rule.min, fees, secid: o.secid });
    fill = Math.min(remaining, max.shares);
    if (!(fill > 0)) {
      return {
        order: {
          ...o,
          lastCheck: { at: now, price: round3(price), reason: `可用资金不足（现价 ${round3(price)} 元，每手约 ${round2(price * lot).toFixed(0)} 元）` },
        },
        account,
        blocked: 'noCash',
      };
    }
  } else {
    const heldAvailable = ctx.t1 === false
      ? Math.max(0, Math.floor(num(((account.positions || {})[o.secid] || {}).shares)))
      : availableShares(account, o.secid, todayKey);
    fill = Math.min(remaining, heldAvailable);
    if (!(fill > 0)) {
      return {
        order: {
          ...o,
          lastCheck: { at: now, price: round3(price), reason: ctx.t1 === false ? '当前没有可卖持仓' : 'T+1：当日买入的股数不能当日卖出' },
        },
        account,
        blocked: 'noShares',
      };
    }
  }
  // v2.27.0：成交量上限 —— 单笔最多吃掉当日成交额的一定比例，超出部分留在委托里
  if (ctx.volumeCap) {
    const cap = volumeCapShares({ quote, pct: ctx.volumeCapPct, lot });
    if (cap.capped) {
      if (!(cap.shares > 0) || (o.side === 'buy' && cap.shares < rule.min)) {
        return {
          order: {
            ...o,
            lastCheck: {
              at: now,
              price: round3(price),
              reason: `成交量上限：当日成交额 ${round2(cap.turnover / 10000).toFixed(0)} 万元，按 ${cap.pct}% 折算不足${o.side === 'buy' ? ` ${rule.min} 股` : '一手'}，暂不成交`,
            },
          },
          account,
          blocked: 'volumeCap',
        };
      }
      if (fill > cap.shares) fill = cap.shares;
    }
  }
  const fillQuote = { ...(quote || {}), secid: o.secid, price };
  const res = o.side === 'buy'
    ? L.applyBuy(account, {
      quote: fillQuote, shares: fill, note: o.note, fees, at: now, orderId: o.id, source: o.source, today: todayKey,
    })
    : L.applySell(account, {
      quote: fillQuote, shares: fill, note: o.note, fees, at: now, orderId: o.id, source: o.source, t1: ctx.t1 !== false, today: todayKey,
    });
  if (res.error) {
    return { order: { ...o, lastCheck: { at: now, price: round3(price), reason: res.error.message } }, account, blocked: 'applyError' };
  }
  const filledNow = Math.floor(num(res.trade.shares));
  const prevFilled = Math.floor(num(o.filledShares));
  const prevAvg = num(o.avgPrice);
  const newFilled = prevFilled + filledNow;
  o = {
    ...o,
    filledShares: newFilled,
    avgPrice: round3(newFilled > 0 ? (prevAvg * prevFilled + price * filledNow) / newFilled : price),
    status: newFilled >= o.shares ? 'filled' : 'partial',
    updatedAt: now,
    lastCheck: { at: now, price: round3(price), reason: '' },
    fills: [...o.fills, {
      ts: now, shares: filledNow, price: round3(price), fee: round2(res.trade.fee), tax: round2(res.trade.tax || 0),
    }].slice(-20),
  };
  return { order: o, account: res.account, trade: res.trade, filled: filledNow };
}

/**
 * 逐笔撮合未结委托（v2.24.0 从 server.js sweep 抽出）。
 * ---------------------------------------------------------------
 * 修复「服务端 tick 成交不落账」：此前 server.js 的循环只取每笔的 order/trade，
 * 丢掉 matchOrder 返回的新账户，导致限价单在服务端撮合后委托显示已成交，
 * 但现金 / 持仓 / 流水 / 已实现全都没变（幽灵成交）。
 * 这里每笔成交后把新账户作为下一笔的输入，同一 tick 多笔成交依次落账。
 * ctxFor(order, quote) 可选：按标的算撮合上下文（如涨跌幅限制）；不传就用同一个 ctx。
 * 返回 lastCheckOnly=true 表示本轮只有「最后检查」提示文案变化（调用方可据此不推 updatedAt）。
 */
function matchOrders({ account, orders, quoteMap, ctx = {}, ctxFor = null } = {}) {
  let acc = account;
  const qmap = quoteMap instanceof Map ? quoteMap : new Map(Object.entries(quoteMap || {}));
  const fees = normalizeFees(ctx.fees);
  const next = [];
  const trades = [];
  let changed = false;
  let lastCheckOnly = true;
  const list = Array.isArray(orders) ? orders : [];
  for (let i = 0; i < list.length; i += 1) {
    const o = list[i];
    if (!o || !(o.status === 'pending' || o.status === 'partial')) { next.push(o); continue; }
    const q = qmap.get(String(o.secid || '')) || null;
    const orderCtx = typeof ctxFor === 'function' ? (ctxFor(o, q) || ctx) : ctx;
    // v2.24.0：买入撮合的可用资金 = 现金 − 其它未结委托冻结（本单自己的冻结随成交释放）
    let cashOverride;
    if (o.side === 'buy') {
      // 冻结口径要基于「本 tick 进行到此刻」的委托状态：已处理用新状态、未处理保持原状态。
      // 当前这笔不在 liveOrders 里，所以 fz.cash 天然就是「其它委托占用的钱」。
      const liveOrders = [...next, ...list.slice(i + 1)];
      const fz = frozenOf({ orders: liveOrders }, fees);
      cashOverride = Math.max(0, num(acc.cash) - num(fz.cash));
    }
    const r = matchOrder({
      account: acc,
      order: o,
      quote: q,
      ctx: cashOverride === undefined ? orderCtx : { ...orderCtx, cashOverride },
    });
    next.push(r.order);
    if (r.trade) {
      trades.push(r.trade);
      acc = r.account; // 成交写回账户（B1 修复）
      changed = true;
      lastCheckOnly = false;
    } else if (r.expired || r.order.status !== o.status) {
      changed = true;
      lastCheckOnly = false;
    } else if (r.order.lastCheck && (!o.lastCheck || o.lastCheck.reason !== r.order.lastCheck.reason)) {
      changed = true; // 只有提示文案变化，lastCheckOnly 保持 true
    }
  }
  return { account: acc, orders: sanitizeOrders(next), trades, changed, lastCheckOnly };
}

/** 委托视图（给前端）：剩余股数、进度、到期日、能否撤单 */
function orderView(order, { todayKey = shanghaiDateKey() } = {}) {
  const o = order || {};
  const shares = Math.floor(num(o.shares));
  const filled = Math.min(shares, Math.floor(num(o.filledShares)));
  const remaining = Math.max(0, shares - filled);
  const expireKey = o.expiresAt > 0 ? shanghaiDateKey(o.expiresAt) : '';
  const active = o.status === 'pending' || o.status === 'partial';
  return {
    ...o,
    remainingShares: remaining,
    progressPct: shares > 0 ? round2((filled / shares) * 100) : 0,
    canCancel: active,
    expiresDate: expireKey,
    active,
    expireLabel: o.expiresAt > 0 && expireKey === todayKey ? '当日 15:00 失效' : expireKey ? `${expireKey} 15:00 失效` : '',
  };
}

/* ---------------- 条件单（止盈止损 / 价格条件） ---------------- */

function sanitizeCondition(raw) {
    if (!raw || typeof raw !== 'object') return null;
  const secid = String(raw.secid || '');
  if (!/^\d+\.[0-9A-Za-z]+$/.test(secid)) return null;
  const kind = CONDITION_KINDS.includes(raw.kind) ? raw.kind : '';
  if (!kind) return null;
  const value = Number(raw.value);
  if (!Number.isFinite(value) || value <= 0) return null;
  const status = ['active', 'triggered', 'cancelled', 'failed'].includes(raw.status) ? raw.status : 'active';
  return {
    id: String(raw.id || '').slice(0, 64) || `c-${Date.now()}-${Math.floor(Math.random() * 9999)}`,
    secid,
    code: String(raw.code || secid.split('.')[1] || '').slice(0, 16),
    name: String(raw.name || '').slice(0, 40),
    kind,
    // 止盈/止损/移动止损的 value 是收益率百分数（8 = +8%），价格条件 value 是价格
    value: kind === 'takeProfit' || kind === 'stopLoss' || kind === 'trailingStop' ? round2(value) : round3(value),
    side: raw.side === 'buy' ? 'buy' : 'sell',
    shares: Math.max(0, Math.floor(num(raw.shares))),
    status,
    createdAt: Number(raw.createdAt) || Date.now(),
    triggeredAt: Number(raw.triggeredAt) || 0,
    note: String(raw.note || '').slice(0, 80),
    lastError: String(raw.lastError || '').slice(0, 100),
    lastCheck: raw.lastCheck && typeof raw.lastCheck === 'object'
      ? { at: Number(raw.lastCheck.at) || 0, price: round3(num(raw.lastCheck.price)), reason: String(raw.lastCheck.reason || '').slice(0, 100) }
      : null,
  };
}

function sanitizeConditions(raw) {
  return (Array.isArray(raw) ? raw : []).map(sanitizeCondition).filter(Boolean)
    .filter((c, i, list) => c.status === 'active' || i >= list.length - PAPER_CONDITION_MAX * 2);
}

function conditionLabel(cond) {
  if (!cond) return '';
  const v = Number(cond.value);
  if (cond.kind === 'takeProfit') return `止盈：浮盈 ≥ ${v}%`;
  if (cond.kind === 'stopLoss') return `止损：浮亏 ≥ ${v}%`;
  if (cond.kind === 'trailingStop') return `移动止损：距峰值回撤 ≥ ${v}%`;
  if (cond.kind === 'priceAbove') return `价格 ≥ ${v} 元`;
  if (cond.kind === 'priceBelow') return `价格 ≤ ${v} 元`;
  return String(cond.kind || '');
}

/**
 * 判定一条条件单是否触发。
 * pos 传当前持仓（含 cost），没有持仓时止盈止损永不触发。
 */
function evalCondition({ cond, quote, pos, todayKey } = {}) {
  if (!cond || cond.status !== 'active') return { hit: false };
  const price = num(quote && quote.price);
  if (!(price > 0)) return { hit: false, reason: '取不到最新价' };
  const cost = num(pos && pos.cost);
  const held = Math.max(0, Math.floor(num(pos && pos.shares)));
  if (cond.kind === 'takeProfit' || cond.kind === 'stopLoss') {
    if (!(held > 0) || !(cost > 0)) return { hit: false, reason: '当前没有该标的持仓' };
    const pct = ((price - cost) / cost) * 100;
    const hit = cond.kind === 'takeProfit' ? pct >= Number(cond.value) : pct <= -Math.abs(Number(cond.value));
    return {
      hit,
      price,
      pct: round2(pct),
      reason: `现价 ${round3(price)}，持仓收益率 ${round2(pct)}%（成本 ${round3(cost)}）`,
    };
  }
  if (cond.kind === 'trailingStop') {
    if (!(held > 0) || !(cost > 0)) return { hit: false, reason: '当前没有该标的持仓' };
    // 峰值优先用持仓记录的 peakPrice（服务端 sweep 逐 tick 只抬不降），老数据回退成本价
    const peak = num(pos && pos.peakPrice) > 0 ? num(pos.peakPrice) : cost;
    const dd = ((price - peak) / peak) * 100;
    // 1e-6 容差：18.4 / 20 在浮点里是 -7.999999999999998，不能因为差 2e-15 就漏触发
    const hit = dd <= -Math.abs(Number(cond.value)) + 1e-6;
    return {
      hit,
      price,
      pct: round2(dd),
      reason: `现价 ${round3(price)}，距峰值 ${round3(peak)} 回撤 ${round2(dd)}%（成本 ${round3(cost)}）`,
    };
  }
  if (cond.kind === 'priceAbove') {
    return { hit: price >= Number(cond.value), price, reason: `现价 ${round3(price)}` };
  }
  if (cond.kind === 'priceBelow') {
    return { hit: price <= Number(cond.value), price, reason: `现价 ${round3(price)}` };
  }
  return { hit: false };
}

/** 条件单触发后要下的股数：0 = 全部可用（卖出）/ 按可用资金最大（买入）。
 *  cash 可传「扣除未结委托冻结后的可用资金」，缺省用 account.cash（v2.17.0）。 */
function conditionShares({ cond, quote, account, todayKey, fees, t1, cash } = {}) {
  const price = num(quote && quote.price);
  if (!(price > 0)) return 0;
  const rule = lotRuleOf(cond.secid);
  const lot = rule.step;
  const usableCash = cash === undefined ? num(account.cash) : Math.max(0, num(cash));
  if (cond.side === 'sell') {
    const pos = (account.positions || {})[cond.secid];
    if (!pos) return 0;
    const available = t1 === false ? Math.floor(num(pos.shares)) : availableShares(account, cond.secid, todayKey);
    const want = cond.shares > 0 ? Math.min(cond.shares, available) : available;
    return Math.max(0, Math.floor(want));
  }
  if (cond.shares > 0) {
    const max = maxBuyShares({ price, cash: usableCash, lot, min: rule.min, fees, secid: cond.secid });
    return Math.min(cond.shares, max.shares);
  }
  return maxBuyShares({ price, cash: usableCash, lot, min: rule.min, fees, secid: cond.secid }).shares;
}

/* ---------------- 网格 / 定投 ---------------- */

function sanitizePlan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const secid = String(raw.secid || '');
  if (!/^\d+\.[0-9A-Za-z]+$/.test(secid)) return null;
  const kind = PLAN_KINDS.includes(raw.kind) ? raw.kind : '';
  if (!kind) return null;
  const status = ['active', 'paused', 'stopped'].includes(raw.status) ? raw.status : 'active';
  const base = {
    id: String(raw.id || '').slice(0, 64) || `p-${Date.now()}-${Math.floor(Math.random() * 9999)}`,
    secid,
    code: String(raw.code || secid.split('.')[1] || '').slice(0, 16),
    name: String(raw.name || '').slice(0, 40),
    kind,
    status,
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || 0,
    runs: Math.max(0, Math.floor(num(raw.runs))),
    note: String(raw.note || '').slice(0, 80),
    lastAction: String(raw.lastAction || '').slice(0, 120),
    lastError: String(raw.lastError || '').slice(0, 120),
    lastErrorAt: Number(raw.lastErrorAt) || 0,
    todayRuns: Math.max(0, Math.floor(num(raw.todayRuns))),
    todayKey: dateKeyOf(raw.todayKey),
  };
  if (kind === 'grid') {
    const lower = round3(num(raw.lower));
    const upper = round3(num(raw.upper));
    const grids = Math.max(2, Math.min(30, Math.floor(num(raw.grids, 6))));
    const sharesPerGrid = Math.floor(num(raw.sharesPerGrid));
    // v2.24.0：建底仓份数（初始化时按「每格股数 × 份数」一次买入，0 = 只记位置不买）
    const baseLots = Math.max(0, Math.min(30, Math.floor(num(raw.baseLots, 0))));
    if (!(lower > 0) || !(upper > lower) || !(sharesPerGrid > 0)) return null;
    return {
      ...base,
      lower,
      upper,
      grids,
      sharesPerGrid,
      baseLots,
      gridIndex: Number.isFinite(Number(raw.gridIndex)) ? Math.max(-1, Math.min(grids, Math.floor(Number(raw.gridIndex)))) : null,
    };
  }
  const amount = round2(num(raw.amount));
  const freq = DCA_FREQS.includes(raw.freq) ? raw.freq : 'weekly';
  if (!(amount >= 1000)) return null;
  return {
    ...base,
    kind: 'dca',
    amount,
    freq,
    weekday: Math.max(1, Math.min(5, Math.floor(num(raw.weekday, 1)))),
    dayOfMonth: Math.max(1, Math.min(28, Math.floor(num(raw.dayOfMonth, 1)))),
    nextDateKey: dateKeyOf(raw.nextDateKey) || '',
  };
}

function sanitizePlans(raw) {
  return (Array.isArray(raw) ? raw : []).map(sanitizePlan).filter(Boolean)
    .filter((p, i, list) => p.status === 'active' || i >= list.length - PAPER_PLAN_MAX * 2);
}

/** 网格价位：把 [lower, upper] 等分成 grids 段，返回 grids+1 个价位 */
function gridLevels(plan) {
  const lower = num(plan && plan.lower);
  const upper = num(plan && plan.upper);
  const grids = Math.max(2, Math.floor(num(plan && plan.grids, 6)));
  if (!(lower > 0) || !(upper > lower)) return [];
  const out = [];
  for (let i = 0; i <= grids; i += 1) {
    out.push(round3(lower + ((upper - lower) * i) / grids));
  }
  return out;
}

/** 现价落在第几格：低于下界 → -1，高于上界 → grids */
function gridIndexFor(plan, price) {
  const levels = gridLevels(plan);
  const p = num(price);
  if (!levels.length || !(p > 0)) return null;
  if (p < levels[0]) return -1;
  let idx = -1;
  for (let i = 0; i < levels.length; i += 1) {
    if (p >= levels[i]) idx = i;
  }
  return idx;
}

/**
 * 网格动作：跌破一格买一份、涨过一格卖一份（一次 tick 只做一格）。
 * catchUp > 1 时允许一次补多格（价格跳空跨过多格时按「格数 × 每格股数」追）。
 * 返回 { action: 'init'|'buy'|'sell'|'hold', index, newIndex, shares, message }
 */
function gridAction({ plan, price, pos, cash = 0, fees, t1, todayKey, available, catchUp = 1 } = {}) {
  const levels = gridLevels(plan);
  const p = num(price);
  if (!levels.length || !(p > 0)) return { action: 'hold', message: '价格不可用' };
  const idx = gridIndexFor(plan, p);
  const rawIdx = plan && plan.gridIndex;
  const prev = rawIdx === null || rawIdx === undefined || rawIdx === ''
    ? null : (Number.isFinite(Number(rawIdx)) ? Number(rawIdx) : null);
  if (prev === null) return { action: 'init', index: idx, newIndex: idx, shares: 0, message: `初始化网格位置（第 ${idx + 1} 段）` };
  const step = Math.max(0, Math.floor(num(plan.sharesPerGrid)));
  const maxSteps = Math.max(1, Math.floor(num(catchUp)));
  if (idx < prev) {
    const gap = Math.min(maxSteps, prev - idx);
    const need = maxBuyShares({ price: p, cash, lot: lotRuleOf(plan.secid).step, min: lotRuleOf(plan.secid).min, fees, secid: plan.secid });
    const shares = Math.min(step * gap, need.shares);
    if (!(shares > 0)) return { action: 'hold', index: idx, newIndex: prev, shares: 0, message: '可用资金不足，等下一次' };
    const newIndex = prev - Math.ceil(shares / step);
    return {
      action: 'buy', index: idx, newIndex, shares,
      message: gap > 1 ? `跳空跌破 ${gap} 格，买入 ${shares} 股` : `跌到第 ${idx + 1} 段，买入 ${shares} 股`,
    };
  }
  if (idx > prev) {
    const gap = Math.min(maxSteps, idx - prev);
    const held = Math.max(0, Math.floor(num(pos && pos.shares)));
    const sellable = Number.isFinite(Number(available)) ? Number(available) : held;
    const shares = Math.min(step * gap, sellable);
    if (!(shares > 0)) return { action: 'hold', index: idx, newIndex: prev, shares: 0, message: '没有可卖持仓（T+1 锁仓中）' };
    const newIndex = prev + Math.ceil(shares / step);
    return {
      action: 'sell', index: idx, newIndex, shares,
      message: gap > 1 ? `跳空涨过 ${gap} 格，卖出 ${shares} 股` : `涨到第 ${idx + 1} 段，卖出 ${shares} 股`,
    };
  }
  return { action: 'hold', index: idx, newIndex: prev, shares: 0, message: '' };
}

/** 定投下一个执行日（只排交易日，周末与节假日顺延） */
function dcaNextDate({ freq, weekday = 1, dayOfMonth = 1, fromKey, holidays = null } = {}) {
  const base = dateKeyOf(fromKey) || shanghaiDateKey();
  if (freq === 'daily') return nextWorkday(dateAddDays(base, 1), holidays);
  if (freq === 'weekly') {
    const target = Math.max(1, Math.min(5, Math.floor(num(weekday, 1))));
    // 先找到下一个「目标星期几」（不跳过节假日），再把它顺延到最近的交易日：
    // 这样「每周一」遇到周一是节假日时，会在节后第一个交易日执行，而不是直接跳到下周一。
    for (let i = 1; i <= 14; i += 1) {
      const raw = dateAddDays(base, i);
      if (weekdayOf(raw) === target) return nextWorkday(raw, holidays);
    }
    return nextWorkday(dateAddDays(base, 7), holidays);
  }
  // monthly：下个月的同一天，落到周末 / 节假日顺延到下一个交易日
  const y = Number(base.slice(0, 4));
  const m = Number(base.slice(5, 7));
  const day = Math.max(1, Math.min(28, Math.floor(num(dayOfMonth, 1))));
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return nextWorkday(`${ny}-${String(nm).padStart(2, '0')}-${String(day).padStart(2, '0')}`, holidays);
}

/** 定投今天该不该执行 */
function dcaDue({ plan, todayKey, holidays = null } = {}) {
  if (!plan || plan.kind !== 'dca' || plan.status !== 'active') return false;
  const tk = dateKeyOf(todayKey) || shanghaiDateKey();
  if (!isTradingDay(tk, holidays)) return false;
  const due = dateKeyOf(plan.nextDateKey);
  return !due || tk >= due;
}

/**
 * 单次网格推进（v2.24.0 从 server.js sweep 抽出，可单测）。
 * - 初始化只记位置；baseLots > 0 时按「每格股数 × 份数」建底仓（受可用资金约束）；
 * - 跌破买入 / 涨过卖出，catchUp = maxSteps 允许一次补多格；
 * - 冻结口径与手动下单一致：可用资金扣未结买单冻结、可卖份额扣未结卖单冻结；
 * - 账户在多次成交之间传递（同一 tick 补多格也逐笔落账）。
 * 返回 { account, plan, trades, changed, message }；plan 是新的计划对象。
 */
function gridTick({ plan, account, quote, ctx = {}, at = Date.now(), maxSteps = 1 } = {}) {
  const fees = normalizeFees(ctx.fees);
  const todayKey = ctx.todayKey || shanghaiDateKey(at);
  const t1 = ctx.t1 !== false;
  let acc = account;
  let p = plan;
  const trades = [];
  const secid = String(p && p.secid);
  const price = num(quote && quote.price);
  const fz = () => frozenOf(acc, fees);
  const usableCash = () => Math.max(0, round2(num(acc.cash) - num(fz().cash)));
  const sellable = () => Math.max(0, Math.floor(
    (t1 ? availableShares(acc, secid, todayKey) : Math.floor(num((acc.positions || {})[secid] && (acc.positions || {})[secid].shares)))
    - Math.floor(num(fz().shares[secid] || 0)),
  ));
  if (!p || p.kind !== 'grid' || !secid || !(price > 0)) {
    return { account: acc, plan: p, trades, changed: false, message: '价格不可用' };
  }
  const rule = lotRuleOf(secid);
  const lot = rule.step;
  const act = gridAction({
    plan: p, price, pos: (acc.positions || {})[secid] || null, cash: usableCash(), fees, t1, todayKey,
    available: sellable(), catchUp: Math.max(1, Math.floor(num(maxSteps))),
  });
  if (act.action === 'init') {
    const baseShares = Math.max(0, Math.floor(num(p.baseLots))) * Math.max(0, Math.floor(num(p.sharesPerGrid)));
    if (baseShares > 0) {
      const max = maxBuyShares({ price, cash: usableCash(), lot, min: rule.min, fees, secid });
      const shares = Math.min(baseShares, max.shares);
      const guard = tradeGuard({ quote, side: 'buy', ctx });
      if (guard.blocked || !(shares > 0)) {
        p = { ...p, lastError: guard.blocked ? guard.message : '建底仓资金不足，只记录网格位置', lastErrorAt: at, gridIndex: act.index, updatedAt: at };
        return { account: acc, plan: p, trades, changed: true, message: p.lastError };
      }
      const fillPrice = round3(slippagePrice(price, 'buy', fees));
      const res = L.applyBuy(acc, {
        quote: { ...(quote || {}), secid, price: fillPrice }, shares, note: `网格·建底仓 ${shares} 股`,
        fees, at, today: todayKey, source: 'grid', planId: p.id,
      });
      if (res.error) {
        p = { ...p, lastError: res.error.message, lastErrorAt: at, gridIndex: act.index, updatedAt: at };
        return { account: acc, plan: p, trades, changed: true, message: res.error.message };
      }
      acc = res.account;
      trades.push(res.trade);
      p = { ...p, gridIndex: act.index, runs: (num(p.runs) || 0) + 1, lastAction: `建底仓买入 ${shares} 股`, lastError: '', updatedAt: at };
      return { account: acc, plan: p, trades, changed: true, message: p.lastAction };
    }
    p = { ...p, gridIndex: act.index, updatedAt: at };
    return { account: acc, plan: p, trades, changed: p.gridIndex !== plan.gridIndex, message: act.message };
  }
  if (act.action !== 'buy' && act.action !== 'sell') {
    return { account: acc, plan: p, trades, changed: false, message: act.message };
  }
  const side = act.action === 'buy' ? 'buy' : 'sell';
  const guard = tradeGuard({ quote, side, ctx });
  if (guard.blocked) {
    p = { ...p, lastError: guard.message, lastErrorAt: at, updatedAt: at };
    return { account: acc, plan: p, trades, changed: true, message: guard.message };
  }
  const fillPrice = round3(slippagePrice(price, side, fees));
  const res = side === 'buy'
    ? L.applyBuy(acc, {
      quote: { ...(quote || {}), secid, price: fillPrice }, shares: act.shares, note: `网格·第 ${act.index + 1} 段`,
      fees, at, today: todayKey, source: 'grid', planId: p.id,
    })
    : L.applySell(acc, {
      quote: { ...(quote || {}), secid, price: fillPrice }, shares: act.shares, note: `网格·第 ${act.index + 1} 段`,
      fees, at, today: todayKey, t1, source: 'grid', planId: p.id,
    });
  if (res.error) {
    p = { ...p, lastError: res.error.message, lastErrorAt: at, updatedAt: at };
    return { account: acc, plan: p, trades, changed: true, message: res.error.message };
  }
  acc = res.account;
  trades.push(res.trade);
  p = {
    ...p,
    gridIndex: act.newIndex,
    runs: (num(p.runs) || 0) + 1,
    lastAction: act.message,
    lastError: '',
    updatedAt: at,
  };
  return { account: acc, plan: p, trades, changed: true, message: act.message };
}

/**
 * 单次定投推进（v2.24.0 从 server.js sweep 抽出，可单测）。
 * 每个交易日最多买一期（防 nextDateKey 异常导致一天多买）；到期未买到也顺延。
 * 返回 { account, plan, trades, changed }。
 */
function dcaTick({ plan, account, quote, ctx = {}, at = Date.now() } = {}) {
  const fees = normalizeFees(ctx.fees);
  const todayKey = ctx.todayKey || shanghaiDateKey(at);
  const holidays = ctx.holidays || null;
  const acc = account;
  const p = plan;
  const trades = [];
  if (!p || p.kind !== 'dca' || !dcaDue({ plan: p, todayKey, holidays })) {
    return { account: acc, plan: p, trades, changed: false };
  }
  // v2.24.0：每交易日最多一期
  if (p.todayKey === todayKey && num(p.todayRuns) >= 1) {
    return { account: acc, plan: p, trades, changed: false };
  }
  const nextDate = dcaNextDate({ freq: p.freq, weekday: p.weekday, dayOfMonth: p.dayOfMonth, fromKey: todayKey, holidays });
  const price = num(quote && quote.price);
  const usableCash = Math.max(0, round2(num(acc.cash) - num(frozenOf(acc, fees).cash)));
  if (!(price > 0)) {
    return {
      account: acc, trades, changed: true,
      plan: { ...p, lastError: '取不到行情，顺延到下一个交易日', nextDateKey: nextDate, updatedAt: at },
    };
  }
  const guard = tradeGuard({ quote, side: 'buy', ctx });
  if (guard.blocked) {
    return {
      account: acc, trades, changed: true,
      plan: { ...p, lastError: guard.message, nextDateKey: nextDate, updatedAt: at },
    };
  }
  const fillPrice = round3(slippagePrice(price, 'buy', fees));
  const rule = lotRuleOf(p.secid);
  const lot = rule.step;
  let shares = Math.floor(num(p.amount) / (fillPrice * (1 + fees.rate)) / lot) * lot;
  const max = maxBuyShares({ price: fillPrice, cash: usableCash, lot, min: rule.min, fees, secid: p.secid });
  if (shares > max.shares) shares = max.shares;
  if (!(shares > 0)) {
    return {
      account: acc, trades, changed: true,
      plan: {
        ...p,
        lastError: `每期 ${Math.round(num(p.amount))} 元买不到一手（现价 ${round3(fillPrice)} 元），本期跳过`,
        nextDateKey: nextDate, updatedAt: at,
      },
    };
  }
  const res = L.applyBuy(acc, {
    quote: { ...(quote || {}), secid: p.secid, price: fillPrice }, shares,
    note: `定投 ${p.freq === 'daily' ? '每日' : p.freq === 'weekly' ? '每周' : '每月'} ${Math.round(num(p.amount))} 元`,
    fees, at, today: todayKey, source: 'dca', planId: p.id,
  });
  if (res.error) {
    return {
      account: acc, trades, changed: true,
      plan: { ...p, lastError: res.error.message, nextDateKey: nextDate, updatedAt: at },
    };
  }
  return {
    account: res.account,
    trades: [res.trade],
    changed: true,
    plan: {
      ...p,
      runs: (num(p.runs) || 0) + 1,
      todayRuns: p.todayKey === todayKey ? (num(p.todayRuns) || 0) + 1 : 1,
      todayKey,
      lastRun: at,
      nextDateKey: nextDate,
      lastAction: `定投买入 ${shares} 股`,
      lastError: '',
      updatedAt: at,
    },
  };
}

/* ---------------- 公司行为（分红除权） ---------------- */

function sanitizeCorporateEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const secid = String(raw.secid || '');
  if (!/^\d+\.[0-9A-Za-z]+$/.test(secid)) return null;
  const exDate = dateKeyOf(raw.exDate);
  if (!exDate) return null;
  const cashPerShare = Math.max(0, round4(raw.cashPerShare));
  const shareRatio = Math.max(0, round4(raw.shareRatio));
  if (!(cashPerShare > 0) && !(shareRatio > 0)) return null;
  return {
    id: String(raw.id || '').slice(0, 64) || `div-${secid}-${exDate}`,
    secid,
    code: String(raw.code || secid.split('.')[1] || '').slice(0, 16),
    name: String(raw.name || '').slice(0, 40),
    exDate,
    // v2.26.0：股权登记日（缺省在入账时按「除权日前一个交易日」推算）
    recordDate: dateKeyOf(raw.recordDate) || '',
    cashPerShare,
    // 每 10 股送转 N 股（1 = 10 送 1）
    shareRatio,
    note: String(raw.note || '').slice(0, 80),
    createdAt: Number(raw.createdAt) || Date.now(),
    createdBy: String(raw.createdBy || '').slice(0, 40),
  };
}

function sanitizeCorporateEvents(raw) {
  return (Array.isArray(raw) ? raw : []).map(sanitizeCorporateEvent).filter(Boolean).slice(-500);
}

/** 已入账记录（按标的事件 id 幂等） */
function sanitizeCorporateApplied(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [key, v] of Object.entries(src)) {
    if (!v || typeof v !== 'object') continue;
    out[String(key).slice(0, 96)] = {
      at: Number(v.at) || 0,
      eventId: String(v.eventId || '').slice(0, 64),
      secid: String(v.secid || '').slice(0, 32),
      exDate: dateKeyOf(v.exDate),
      recordDate: dateKeyOf(v.recordDate),
      entitled: Math.max(0, Math.floor(num(v.entitled))),
      cash: round2(v.cash),
      sharesBefore: Math.floor(num(v.sharesBefore)),
      sharesAfter: Math.floor(num(v.sharesAfter)),
      note: String(v.note || '').slice(0, 80),
    };
  }
  return out;
}

/**
 * 某标的在指定日期收盘时的持股数（用成交流水回放）。
 * 返回 { shares, truncated }：truncated=true 表示流水不完整（老账户只保留部分成交），
 * 调用方应改用当前持仓兜底，而不是当作「当天没持仓」。
 */
function sharesHeldAt(account, secid, dateKey) {
  const tk = dateKeyOf(dateKey);
  const key = String(secid || '');
  const trades = ((account && account.trades) || [])
    .filter((t) => t && String(t.secid) === key && t.ts > 0
      && (t.side === 'buy' || t.side === 'sell') && num(t.shares) > 0)
    .slice()
    .sort((a, b) => a.ts - b.ts);
  if (!trades.length) return { shares: 0, truncated: true };
  let qty = 0;
  let truncated = false;
  for (const t of trades) {
    const d = shanghaiDateKey(t.ts);
    if (d > tk) break;
    qty += (t.side === 'buy' ? 1 : -1) * Math.floor(num(t.shares));
    if (qty < 0) { qty = 0; truncated = true; }
  }
  return { shares: Math.max(0, qty), truncated };
}

/**
 * 除权日入账：现金分红进现金、送转股增加股数（总成本按现金分红扣减，每股成本被摊薄）。
 * v2.26.0：按**股权登记日**持股数计算分红 / 送转，除权日之后才买入的不再白拿分红；
 * 登记日缺省为除权日前一个交易日（A 股惯例），老事件没有 recordDate 时同样按此推算。
 * 只处理「今天 >= 除权日、且此前没入过账」的事件。
 */
function applyCorporateActions({ account, events, todayKey, at = Date.now(), holidays = null } = {}) {
  const acc = account;
  const applied = sanitizeCorporateApplied(acc.corporate);
  const tk = dateKeyOf(todayKey) || shanghaiDateKey();
  const list = sanitizeCorporateEvents(events);
  const done = [];
  let touched = false;
  for (const ev of list) {
    if (ev.exDate > tk) continue;
    const key = `${ev.id}:${ev.secid}`;
    if (applied[key]) continue;
    const pos = (acc.positions || {})[ev.secid];
    const sharesBefore = Math.max(0, Math.floor(num(pos && pos.shares)));
    const recordDate = ev.recordDate || prevTradingDay(ev.exDate, holidays);
    const heldAtRecord = sharesHeldAt(acc, ev.secid, recordDate);
    // 流水完整时按登记日持股算；流水被截断（老账户）时退回当前持仓，宁可少发也不多发
    const entitled = heldAtRecord.truncated ? sharesBefore : heldAtRecord.shares;
    if (!(entitled > 0)) continue;
    const cash = round2(ev.cashPerShare * entitled);
    // 送转股只加给「现在仍持有」的部分：登记日后已清仓的，股票已经卖出去了，不再补股
    const bonus = ev.shareRatio > 0 && sharesBefore > 0
      ? Math.floor(Math.min(entitled, sharesBefore) * (ev.shareRatio / 10))
      : 0;
    const sharesAfter = sharesBefore + bonus;
    if (cash > 0) acc.cash = Math.max(0, round2(num(acc.cash) + cash));
    if (sharesBefore > 0 && (cash > 0 || bonus > 0)) {
      const totalCost = num(pos.cost) * sharesBefore;
      const remainCost = Math.max(0, totalCost - cash);
      acc.positions[ev.secid] = {
        ...pos,
        shares: sharesAfter,
        cost: round4(remainCost / Math.max(1, sharesAfter)),
        lockedShares: Math.min(sharesAfter, Math.max(0, Math.floor(num(pos.lockedShares)))),
      };
    }
    applied[key] = {
      at: Number(at) || Date.now(),
      eventId: ev.id,
      secid: ev.secid,
      exDate: ev.exDate,
      recordDate,
      entitled,
      cash,
      sharesBefore,
      sharesAfter,
      note: ev.note,
    };
    done.push(applied[key]);
    touched = true;
  }
  if (touched) {
    acc.corporate = applied;
    acc.updatedAt = Number(at) || Date.now();
  }
  return { account: acc, applied: done };
}

/* ---------------- 日终权益快照 / 周期收益 / 回撤 ---------------- */

function sanitizeEquity(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const keys = Object.keys(src).filter((k) => dateKeyOf(k)).sort();
  for (const k of keys.slice(-PAPER_EQUITY_KEEP)) {
    const v = num(src[k]);
    if (v > 0) out[dateKeyOf(k)] = round2(v);
  }
  return out;
}

/** 记录某一天的账户总资产（同一天覆盖，最多保留 1500 天） */
function recordEquity(account, dateKey, total) {
  const tk = dateKeyOf(dateKey);
  const v = round2(total);
  if (!tk || !(v > 0)) return account;
  const equity = sanitizeEquity(account && account.equity);
  equity[tk] = v;
  return { ...account, equity };
}

function equitySeries(account) {
  const equity = sanitizeEquity(account && account.equity);
  return Object.keys(equity).sort().map((d) => ({ d, v: equity[d] }));
}

/** 截至某日（含）累计追加资金：算回撤 / 周期收益时要把入金剔掉 */
function injectedUpTo(account, dateKey, atSnapshot = false) {
  const events = ((account && account.capital && account.capital.events) || []);
  const tk = dateKeyOf(dateKey);
  const cutoff = !tk ? Infinity : atSnapshot ? L.snapshotTime(account, tk) : Date.parse(tk + 'T23:59:59.999+08:00');
  let sum = 0;
  for (const e of events) {
    const at = Number(e && e.at) || 0;
    if (!at) continue;
    if (at > cutoff) continue;
    sum += num(e.amount);
  }
  return round2(sum);
}

function periodStart(todayKey, unit) {
  const tk = dateKeyOf(todayKey) || shanghaiDateKey();
  if (unit === 'week') {
    const wd = weekdayOf(tk); // 0=周日
    const back = wd === 0 ? 6 : wd - 1; // 回退到本周一
    return dateAddDays(tk, -back);
  }
  if (unit === 'month') return `${tk.slice(0, 7)}-01`;
  if (unit === 'year') return `${tk.slice(0, 4)}-01-01`;
  return tk;
}

/**
 * 周期收益与最大回撤（口径：用日终总资产；周期内追加资金从"期末"里剔掉，
 * 否则一加钱收益率就虚高；回撤也按"剔除入金后"的净值曲线算）。
 */
function periodStats({ account, totalNow, todayKey } = {}) {
  const tk = dateKeyOf(todayKey) || shanghaiDateKey();
  const total = round2(totalNow);
  const series = equitySeries(account);
  if (total > 0) {
    const last = series[series.length - 1];
    if (last && last.d === tk) last.v = total;
    else series.push({ d: tk, v: total });
  }
  const principal = round2(num(account && account.initial) + num(account && account.capital && account.capital.injected));
  // v2.16.0：从没成交过、也没有持仓的账户（只充了增量资金 / 全新账户）现金不会产生盈亏，
  // 盘中排行榜以前整列显示 --（因为权益快照还没累积两天）。这类账户直接给 0.00%，
  // 与「全部现金」的事实一致，也不影响有成交账户的日终快照口径。
  const hasTrades = Boolean(((account && account.trades) || []).length);
  const hasPositions = Object.keys((account && account.positions) || {}).length > 0;
  if (!hasTrades && !hasPositions && series.length <= 1) {
    const flat = total > 0 && principal > 0 ? 0 : null;
    return {
      todayPct: flat,
      weekPct: flat,
      monthPct: flat,
      yearPct: flat,
      totalPct: principal > 0 && total > 0 ? roundPct(((total - principal) / principal) * 100) : null,
      mdd: flat === null ? null : 0,
      mddFrom: '',
      mddTo: '',
      equityDays: series.length,
      firstDate: series.length ? series[0].d : '',
    };
  }
  const valueAt = (key) => {
    let pick = null;
    for (const row of series) {
      if (row.d < key) pick = row;
      else break;
    }
    return pick;
  };
  const firstAtOrAfter = (key) => series.find((row) => row.d >= key) || null;
  const pctOf = (unit) => {
    if (!(total > 0)) return null;
    const start = periodStart(tk, unit);
    let base = valueAt(start);
    if (!base) {
      base = firstAtOrAfter(start);
      // 期初没有快照、只有今天这一天的快照时，收益率为空（不能用今天当基数）
      if (!base || base.d >= tk) return null;
    }
    const injectedSince = L.capitalBetween(account, L.snapshotTime(account, base.d), Date.parse(tk + 'T23:59:59.999+08:00'));
    if (injectedSince === null) return null;
    const baseValue = num(base.v);
    if (!(baseValue > 0)) return null;
    // v2.15.4：区间内追加的资金既要从分子里剔掉，也要摊进分母。
    // 只剔分子会把收益率仍按「追加前的本金」放大：本金 100 万、中途加 200 万后
    // 变成 330 万，按旧口径是 +30%（0.3/1），按资金加权口径应是 +10%（0.3/3）。
    const invested = baseValue + injectedSince;
    if (!(invested > 0)) return null;
    return roundPct(((total - injectedSince - baseValue) / invested) * 100);
  };
  // 最大回撤：剔除入金后的净值曲线
  let peak = 0;
  let mdd = 0;
  let peakDate = '';
  let troughDate = '';
  // v2.13.1：peakDate 会被后面的新高覆盖，直接拿它当回撤起点会出现「起点晚于终点」；
  // 这里单独记住「产生当前最大回撤的那一次峰顶」。
  let mddPeakDate = '';
  for (const row of series) {
    // 当天实时估值已经包含最新入金，历史收盘快照只扣入账时已包含的资金。
    const live = total > 0 && row.d === tk;
    const adj = round2(num(row.v) - injectedUpTo(account, row.d, !live));
    if (adj <= 0) continue;
    if (adj > peak) { peak = adj; peakDate = row.d; }
    else if (peak > 0) {
      const dd = ((peak - adj) / peak) * 100;
      if (dd > mdd) { mdd = dd; troughDate = row.d; mddPeakDate = peakDate; }
    }
  }
  const totalPct = principal > 0 && total > 0 ? roundPct(((total - principal) / principal) * 100) : null;
  return {
    todayPct: pctOf('today'),
    weekPct: pctOf('week'),
    monthPct: pctOf('month'),
    yearPct: pctOf('year'),
    totalPct,
    mdd: series.length > 1 ? roundPct(mdd) : null,
    mddFrom: mdd > 0 ? mddPeakDate : '',
    mddTo: mdd > 0 ? troughDate : '',
    equityDays: series.length,
    firstDate: series.length ? series[0].d : '',
  };
}

/* ---------------- 复盘报告（胜率 / 盈亏比 / 回撤 / 集中度） ---------------- */

function reviewMetrics({ account, totalNow, positions, todayKey } = {}) {
  const acc = account || {};
  const trades = (Array.isArray(acc.trades) ? acc.trades : [])
    .filter((t) => t && t.ts > 0 && (t.side === 'buy' || t.side === 'sell'));
  const sells = trades.filter(hasResult);
  const wins = sells.filter((t) => Number(t.realized) > 0);
  const losses = sells.filter((t) => Number(t.realized) < 0);
  const winSum = round2(wins.reduce((s, t) => s + Number(t.realized), 0));
  const lossSum = round2(losses.reduce((s, t) => s + Number(t.realized), 0));
  const avgWin = wins.length ? round2(winSum / wins.length) : null;
  const avgLoss = losses.length ? round2(lossSum / losses.length) : null;
  const profitFactor = lossSum !== 0 ? round2(winSum / Math.abs(lossSum)) : (winSum > 0 ? null : 0);
  const realizedTotal = round2(sells.reduce((s, t) => s + Number(t.realized), 0));
  // 持仓天数：按标的从首笔买入到「卖光那一笔」（只统计已经清仓的回合）
  const firstBuyAt = new Map();
  const bought = new Map();
  const holdingDaysList = [];
  for (const t of trades) {
    const sid = String(t.secid);
    if (t.side === 'buy') {
      if (!firstBuyAt.has(sid)) firstBuyAt.set(sid, t.ts);
      bought.set(sid, (bought.get(sid) || 0) + Math.floor(num(t.shares)));
    } else {
      const qty = Math.floor(num(t.shares));
      const remain = (bought.get(sid) || 0) - qty;
      bought.set(sid, remain);
      const start = firstBuyAt.get(sid);
      if (remain <= 0 && start && t.ts > start) {
        holdingDaysList.push(Math.max(0, Math.round((t.ts - start) / 86400000)));
        firstBuyAt.delete(sid);
      }
    }
  }
  const avgHoldDays = holdingDaysList.length
    ? round2(holdingDaysList.reduce((s, v) => s + v, 0) / holdingDaysList.length) : null;
  const stats = periodStats({ account: acc, totalNow, todayKey });
  // 集中度：单一最大持仓占「总资产」的比例 + 赫芬达尔指数（含现金）
  const total = num(totalNow) > 0 ? num(totalNow) : round2(num(acc.cash));
  let topWeight = null;
  let topName = '';
  let hhi = null;
  if (total > 0) {
    const weights = [];
    for (const p of (Array.isArray(positions) ? positions : [])) {
      const w = num(p.marketValue) / total;
      weights.push(w);
      if (topWeight === null || w > topWeight) { topWeight = w; topName = String(p.name || p.code || ''); }
    }
    weights.push(num(acc.cash) / total);
    hhi = round4(weights.reduce((s, w) => s + w * w, 0));
    topWeight = roundPct(topWeight === null ? 0 : topWeight * 100);
  }
  const best = sells.reduce((m, t) => (m === null || Number(t.realized) > Number(m.realized) ? t : m), null);
  const worst = sells.reduce((m, t) => (m === null || Number(t.realized) < Number(m.realized) ? t : m), null);
  // v2.24.0：按「成交时的大盘评分评级」分组复盘。signal 从 v2.11.0 起就记在每笔成交里，
  // 但此前没有任何页面消费它 —— 这里把「什么行情下做的这笔最赚钱」回答出来。
  const signalMap = new Map();
  for (const t of trades) {
    const sig = t.signal && typeof t.signal === 'object' ? t.signal : null;
    const rating = String((sig && sig.rating) || '').trim() || '未记录';
    const key = rating;
    const cur = signalMap.get(key) || { rating: key, trades: 0, buys: 0, sells: 0, realized: 0, wins: 0, losses: 0, scoreSum: 0, scoreCount: 0 };
    cur.trades += 1;
    if (t.side === 'buy') cur.buys += 1;
    else if (hasResult(t)) {
      cur.sells += 1;
      cur.realized = round2(cur.realized + Number(t.realized));
      if (Number(t.realized) > 0) cur.wins += 1;
      else if (Number(t.realized) < 0) cur.losses += 1;
    }
    const sc = Number(sig && sig.score);
    if (sig?.score != null && Number.isFinite(sc)) { cur.scoreSum += sc; cur.scoreCount += 1; }
    signalMap.set(key, cur);
  }
  const signalStats = [...signalMap.values()]
    .map((r) => ({
      rating: r.rating,
      trades: r.trades,
      buys: r.buys,
      sells: r.sells,
      realized: round2(r.realized),
      winRate: r.sells ? roundPct((r.wins / r.sells) * 100) : null,
      avgScore: r.scoreCount ? round2(r.scoreSum / r.scoreCount) : null,
    }))
    .sort((a, b) => b.realized - a.realized);
  return {
    trades: trades.length,
    buys: trades.filter((t) => t.side === 'buy').length,
    sells: sells.length,
    closedSells: sells.length,
    breakdown: reviewBreakdown(trades),
    winCount: wins.length,
    lossCount: losses.length,
    winRate: sells.length ? roundPct((wins.length / sells.length) * 100) : null,
    avgWin,
    avgLoss,
    // 盈亏比 = 平均盈利单 / 平均亏损单（亏损取绝对值）
    payoffRatio: avgWin !== null && avgLoss !== null && avgLoss !== 0 ? round2(avgWin / Math.abs(avgLoss)) : null,
    profitFactor,
    realizedTotal,
    avgHoldDays,
    bestTrade: best ? { name: String(best.name || ''), code: String(best.code || ''), realized: round2(best.realized), at: best.ts } : null,
    worstTrade: worst ? { name: String(worst.name || ''), code: String(worst.code || ''), realized: round2(worst.realized), at: worst.ts } : null,
    mdd: stats.mdd,
    mddFrom: stats.mddFrom,
    mddTo: stats.mddTo,
    totalPct: stats.totalPct,
    todayPct: stats.todayPct,
    weekPct: stats.weekPct,
    monthPct: stats.monthPct,
    yearPct: stats.yearPct,
    equityDays: stats.equityDays,
    topWeight,
    topName,
    hhi,
    signalStats,
  };
}

/* ---------------- 跟单 ---------------- */

function sanitizeFollow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const target = String(raw.target || raw.username || '').trim().slice(0, 40);
  if (!target) return null;
  const ratio = Number(raw.ratio);
  return {
    target,
    ratio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? round4(ratio) : 0.5,
    maxShares: Math.max(0, Math.floor(num(raw.maxShares, 1000))),
    createdAt: Number(raw.createdAt) || Date.now(),
  };
}

function sanitizeFollows(raw) {
  const list = (Array.isArray(raw) ? raw : []).map(sanitizeFollow).filter(Boolean);
  const seen = new Set();
  return list.filter((f) => {
    const k = f.target.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(-PAPER_FOLLOW_MAX);
}

function sanitizeFollowers(raw) {
  const list = (Array.isArray(raw) ? raw : []).map(sanitizeFollow).filter(Boolean);
  const seen = new Set();
  return list.filter((f) => {
    const k = f.target.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(-200);
}

/** 跟单股数：按比例取整手，买入不超过可用资金、卖出不超过可卖股数 */
function followShares({ trade, ratio, lot = 100, cash = 0, price = 0, fees, held = 0, maxShares = 0 } = {}) {
  const r = num(ratio);
  const base = Math.floor(num(trade && trade.shares));
  if (!(r > 0) || !(base > 0)) return 0;
  let shares = Math.floor((base * r) / Math.max(1, lot)) * Math.max(1, lot);
  if (maxShares > 0) shares = Math.min(shares, Math.floor(maxShares));
  if (trade.side === 'buy') {
    const max = maxBuyShares({ price, cash, lot, fees, secid: trade.secid });
    shares = Math.min(shares, max.shares);
  } else {
    shares = Math.min(shares, Math.max(0, Math.floor(held)));
  }
  return Math.max(0, shares);
}

/* ---------------- 账户内新字段的归一化 ---------------- */

function normalizeAutomationFields(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    orders: sanitizeOrders(src.orders),
    conditions: sanitizeConditions(src.conditions),
    plans: sanitizePlans(src.plans),
    corporate: sanitizeCorporateApplied(src.corporate),
    equity: sanitizeEquity(src.equity),
    ...(dateKeyOf(src.equityCloseFrom) ? { equityCloseFrom: dateKeyOf(src.equityCloseFrom) } : {}),
    following: sanitizeFollows(src.following),
    followers: sanitizeFollowers(src.followers),
    allowFollow: src.allowFollow === false ? false : true,
  };
}

module.exports = {
  PAPER_ORDER_ACTIVE_MAX,
  PAPER_ORDER_HISTORY_KEEP,
  PAPER_CONDITION_MAX,
  PAPER_PLAN_MAX,
  PAPER_EQUITY_KEEP,
  PAPER_CORPORATE_KEEP,
  PAPER_FOLLOW_MAX,
  CONDITION_KINDS,
  PLAN_KINDS,
  DCA_FREQS,
  ORDER_STATUSES,
  dateKeyOf,
  dateAddDays,
  weekdayOf,
  isWorkday,
  isTradingDay,
  holidaySetOf,
  nextWorkday,
  prevTradingDay,
  expireAtOf,
  CN_TRADING_SESSIONS,
  CN_TRADING_SESSION_TEXT,
  CN_AUCTION_PHASES,
  shanghaiClock,
  tradingSessionInfo,
  auctionInfo,
  isChiNextCode,
  priceCageRatioOf,
  priceCageCheck,
  orderShareCapOf,
  volumeCapShares,
  nextTradingOpenAt,
  executableQuote,
  tradeGuard,
  makeOrderId,
  sanitizeOrder,
  sanitizeOrders,
  activeOrderCount,
  newOrder,
  orderFromTrade,
  pushOrder,
  cancelOrder,
  replaceOrder,
  expireOrders,
  matchOrder,
  matchOrders,
  orderView,
  sanitizeCondition,
  sanitizeConditions,
  conditionLabel,
  evalCondition,
  conditionShares,
  sanitizePlan,
  sanitizePlans,
  gridLevels,
  gridIndexFor,
  gridAction,
  gridTick,
  dcaNextDate,
  dcaDue,
  dcaTick,
  sanitizeCorporateEvent,
  sanitizeCorporateEvents,
  sanitizeCorporateApplied,
  sharesHeldAt,
  applyCorporateActions,
  sanitizeEquity,
  recordEquity,
  equitySeries,
  injectedUpTo,
  periodStart,
  periodStats,
  reviewMetrics,
  sanitizeFollow,
  sanitizeFollows,
  sanitizeFollowers,
  followShares,
  normalizeAutomationFields,
};
