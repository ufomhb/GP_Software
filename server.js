'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exec } = require('node:child_process');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const VERSION = '2.54.0';
const PORT = Number((process.argv.find(a=>a.startsWith('--port='))||'').split('=')[1] || process.env.PORT || 8090);
const HOST = (process.argv.find(a=>a.startsWith('--host='))||'').split('=')[1] || process.env.HOST || '0.0.0.0';
const writerGate = require('./src/lib/writer-gate').gate({
  data:path.join(__dirname,'data'), version:VERSION, host:HOST, port:PORT,
  activate:()=>{ delete require.cache[__filename]; require(__filename); },
});
if (writerGate.waiting) return;

const { computeSeries } = require('./lib/indicators');
// 数据中心取数层（阶段 2）：龙虎榜 / 财经日历 / 可转债 / 全市场选股 / 港股 / F10
const datacenter = require('./lib/datacenter');
const { analyze, stockAdvice, marketAdvice, aggregateNews, shanghaiToday, nf, pctText } = require('./lib/engine');
// 场外基金「当日估值」的重仓穿透公式（实盘与历史回测共用，v2.9.0 抽出）
const { estimateFromProfile } = require('./src/services/fund-estimate');
const { openDecisionBars } = require('./src/services/strategy-estimates');
const {
  CAPABILITIES: SOURCE_CAPABILITIES,
  ETF_FLOW_ENABLED, ETF_FLOW_NOTE,
  register: registerSource,
  run: runSource,
  runBuiltin: runBuiltinSource,
  runProvider: runSourceProvider,
  status: sourceStatus,
  probe: probeSource,
  recover: recoverSources,
  isCoolingDown: isSourceCoolingDown,
  getConfig: getSourceConfig,
  saveConfig: saveSourceConfig,
  labelFor: sourceLabel,
} = require('./lib/source');
const akshare = require('./lib/akshare').createAkshare({ today: shanghaiToday, finishCandles, aggregateCandles });
function hasAkBackup(cap) {
  return akshare.enabled && !getSourceConfig().strict && !isSourceCoolingDown(cap, 'akshare');
}
const {
  emQuotes,
  tencentQuotes,
  sinaQuotes,
  thsQuotes,
  emSectors,
  sinaSectors,
  emStockFlow,
  sinaStockFlow,
  emRank,
  sinaRank,
  emNews,
  sinaNews,
  applyQuotePriceFallback,
  sohuAshareCode,
} = require('./lib/marketdata');
const dataStore = require('./lib/store');
// 模拟交易账本（v2.11.0）：费用/整手/已实现累计/增量资金/逐日盈亏的纯逻辑
const paperLedger = require('./src/services/paper-ledger');
const paperSweep = require('./src/services/paper-sweep');
const alertMetrics = require('./src/services/alert-latency');
const alertLatency = alertMetrics.createLatency();
const tasks = require('./src/services/task-monitor').createMonitor({
  sweep:'模拟盘撮合', quant:'量化扫描', trendPool:'趋势版盘前选股', research:'每周调参调度', alerts:'云端预警',
  push:'定时推送检查', equity:'历史权益回补', archive:'市场快照归档', strategy:'持仓策略评价',
});
const { createQuantRunner } = require('./src/services/paper-quant-runner');
const TrendPool = require('./src/services/trend-pool');
const { slippageBps } = require('./src/services/paper-quant-execution');
const { createResearch } = require('./src/services/paper-research');
const { auditEquity } = require('./src/services/paper-insights');
// 模拟盘自动化（v2.12.0）：委托/条件单/网格/定投/分红除权/周期收益/复盘
const paperAuto = require('./src/services/paper-automation');
// v2.27.0：资金流水 / 交割单 / 持仓分析（纯逻辑）
const paperFlow = require('./src/services/paper-flow');
// v2.30.0：个股行业查询（腾讯 / 新浪的行情不带行业字段，不能用行情当唯一来源）
const industryBook = require('./src/lib/industry');
const portfolioTransfer = require('./src/lib/portfolio-transfer');
const { createLogFiles } = require('./src/lib/log-files');

/* =========================================================
   日志落盘（2026-11-15）
   console 输出同时写 logs/server.log，按大小轮转保留 3 份；
   后台「系统日志」菜单读的就是这里（外加 data/crash.log）。
   LOG_TO_FILE=0 关闭；LOG_DIR / LOG_MAX_BYTES / LOG_KEEP 可调。
   ========================================================= */
const CRASH_LOG = path.join(__dirname, 'data', 'crash.log');
const LOG_DIR = process.env.LOG_DIR || path.join(__dirname, 'logs');
const logsStore = createLogFiles({
  dir: LOG_DIR,
  ...(Number(process.env.LOG_MAX_BYTES) > 0 ? { maxBytes: Number(process.env.LOG_MAX_BYTES) } : {}),
  ...(Number(process.env.LOG_KEEP) >= 0 ? { keep: Number(process.env.LOG_KEEP) } : {}),
});
logsStore.addSource({ id: 'crash', label: 'crash.log（崩溃 / 强杀，data/）', file: CRASH_LOG });
if (process.env.LOG_TO_FILE !== '0') logsStore.installConsoleTee(console);

// 存储后端：STORE=sqlite 用 data/gp.sqlite（事务），否则维持 data/*.json。
const STORE_MODE = dataStore.init();

const PUBLIC_DIR = path.join(__dirname, 'public');


/* =========================================================
   P0 安全基线的运行配置（纯函数实现已抽到 src/lib/security.js）
   - 注册默认关闭（空库时仍允许创建第一个账号）
   - 只有显式声明 TRUST_PROXY 时才采信转发头，否则客户端 IP 一律取 socket 地址
   - CSP 先用 Report-Only 观察，确认无违规后再设 CSP_ENFORCE=1 强制执行
   ========================================================= */
const ALLOW_REGISTER = process.env.ALLOW_REGISTER === '1';
const INVITE_CODE = String(process.env.INVITE_CODE || '');
const TRUST_PROXY = String(process.env.TRUST_PROXY || '').trim().toLowerCase();
const CSP_ENFORCE = process.env.CSP_ENFORCE === '1';

// 纯函数直接用；带配置的三个用薄包装保持调用方签名不变。
const {
  requestIsHttps,
  redactQuery,
  isSameOriginRequest,
  sessionKey,
  inviteMatches: inviteCodeMatches,
  sessionCookie: buildSessionCookie,
} = require('./src/lib/security');
const { assertSafeOutboundUrl } = require('./src/lib/net-safety');
const securityLib = require('./src/lib/security');

function setSecurityHeaders(req, res) {
  securityLib.setSecurityHeaders(req, res, CSP_ENFORCE);
}

function inviteMatches(code) {
  return inviteCodeMatches(code, INVITE_CODE);
}

function sessionCookie(req, token, maxAgeSec) {
  return buildSessionCookie({
    name: SESSION_COOKIE,
    token,
    maxAgeSec,
    secure: requestIsHttps(req),
  });
}

// 局域网访问用：列出本机所有非内网回环的 IPv4，手机连同一个 Wi-Fi 就能打开。
function lanAddresses() {
  const out = [];
  let ifaces = {};
  try { ifaces = os.networkInterfaces() || {}; } catch { return out; }
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (!item || item.internal) continue;
      const family = typeof item.family === 'string' ? item.family : `IPv${item.family}`;
      if (family !== 'IPv4') continue;
      if (/^(127\.|169\.254\.)/.test(item.address)) continue;
      out.push({ name, address: item.address });
    }
  }
  return out;
}

function accessUrls() {
  const urls = [`http://127.0.0.1:${PORT}`];
  if (HOST === '0.0.0.0' || HOST === '::' || HOST === '') {
    for (const a of lanAddresses()) urls.push(`http://${a.address}:${PORT}`);
  } else if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    urls.push(`http://${HOST}:${PORT}`);
  }
  return [...new Set(urls)];
}

const EM_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
  Accept: '*/*',
};

const GROUPS = {
  cn: ['1.000001', '0.399001', '0.399006', '1.000688', '0.899050', '1.000300'],
  global: [
    '100.HSI', '100.HSCEI', '124.HSTECH', '100.N225', '100.KS11', '100.TWII', '100.GDAXI', '100.FTSE',
    '100.FCHI', '100.SX5E', '100.DJIA', '100.SPX', '100.NDX', '100.NDX100', '100.TSX',
    '100.AS51', '100.SENSEX', '100.BVSP', '100.XIN9', '100.UDI', '100.HSAHP',
  ],
  commodities: [
    '101.GC00Y', '101.SI00Y', '101.HG00Y', '102.CL00Y', '102.PL00Y', '112.B00Y',
    '112.M00Y', '113.aum', '113.agm', '113.cum', '113.rbm', '118.AU9999', '118.AGTD',
    '122.XAU', '122.XAG', '104.CN00Y',
  ],
  fx: ['133.USDCNH', '119.USDJPY', '119.EURUSD', '119.USDHKD', '119.USDGBP'],
};

const cache = new Map();
const inflight = new Map();

// 东方财富接口在高并发下容易瞬时断开；用全局并发闸门 + 指数退避降低失败率。
const MAX_UPSTREAM = 6;
let upstreamActive = 0;
const upstreamQueue = [];

function acquireUpstream() {
  if (upstreamActive < MAX_UPSTREAM) {
    upstreamActive += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => upstreamQueue.push(resolve));
}

function releaseUpstream() {
  upstreamActive = Math.max(0, upstreamActive - 1);
  const next = upstreamQueue.shift();
  if (next) {
    upstreamActive += 1;
    next();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v, digits = 2) {
  if (!Number.isFinite(v)) return null;
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

/**
 * 上游直接掐断连接（东财风控 / 瞬时限流）的特征错误。
 * 这类错误重试也没用，反而会继续触发风控，所以只打一次就交给备用源。
 */
function isUpstreamReset(err) {
  const text = `${(err && err.name) || ''} ${(err && err.message) || ''} ${(err && err.cause && err.cause.code) || ''}`;
  return /UND_ERR_SOCKET|ECONNRESET|EPIPE|socket hang up|closed abruptly|ERR_STREAM_PREMATURE_CLOSE|other side closed/i.test(text);
}

async function fetchJSON(url, timeout = 12000, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await acquireUpstream();
    try {
      const res = await fetch(url, {
        headers: EM_HEADERS,
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error(`上游返回 HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      lastError = err;
      // v2.31.1：连接被上游主动重置时不重试（每次轮询 4 连发只会被风控得更狠）
      if (isUpstreamReset(err) || err.message === '上游返回 HTTP 429') break;
      if (attempt < attempts - 1) await sleep(300 * (attempt + 1) + Math.floor(Math.random() * 180));
    } finally {
      releaseUpstream();
    }
  }
  throw lastError || new Error('上游请求失败');
}

/* 行情缓存（v2.33.0 加 LRU 上限）
 * 以前是裸 Map：只增不删，7×24 常开后内存单调增长；且部分 key 含用户输入
 * （advice:${risk}、fundwatch:${codes}:${risk}），可被用来灌条目。
 */
const CACHE_MAX_ENTRIES = 600;
const cacheStats = { hits: 0, misses: 0, evicted: 0 };

function cacheTouch(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  // Map 保持插入顺序：命中即删后重插 = 移到队尾，实现 LRU
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheTrim() {
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
    cacheStats.evicted += 1;
  }
}

function cached(key, ttl, fn) {
  const hit = cacheTouch(key);
  if (hit && Date.now() - hit.at < ttl) { cacheStats.hits += 1; return Promise.resolve(hit.val); }
  cacheStats.misses += 1;
  if (inflight.has(key)) return inflight.get(key);
  const promise = (async () => {
    try {
      const val = await fn();
      cache.set(key, { at: Date.now(), val });
      cacheTrim();
      return val;
    } catch (err) {
      if (hit) {
        // 数组不能挂 stale 标记（展开成对象会破坏调用方），原样返回旧值
        if (Array.isArray(hit.val)) return hit.val;
        return { ...hit.val, stale: true, staleReason: err.message };
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, promise);
  return promise;
}

/** 风险偏好白名单：不是三种档位就回落 balanced（避免拿任意字符串当缓存 key） */
const RISK_LEVELS = ['conservative', 'balanced', 'aggressive'];
function normalizeRisk(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  return RISK_LEVELS.includes(s) ? s : 'balanced';
}

function normalizeQuote(d, group) {
  const amount = num(d.f6);
  const main = num(d.f62);
  return applyQuotePriceFallback({
    group,
    secid: `${d.f13}.${d.f12}`,
    code: String(d.f12),
    market: d.f13,
    name: d.f14 || '',
    price: num(d.f2),
    pct: num(d.f3),
    change: num(d.f4),
    volume: num(d.f5),
    amount,
    amountYi: amount === null ? null : round(amount / 1e8, 2),
    turnover: num(d.f8),
    pe: num(d.f9),
    high: num(d.f15),
    low: num(d.f16),
    open: num(d.f17),
    prevClose: num(d.f18),
    mktCap: num(d.f20),
    mktCapYi: num(d.f20) === null ? null : round(num(d.f20) / 1e8, 1),
    floatCap: num(d.f21),
    main,
    mainYi: main === null ? null : round(main / 1e8, 2),
    mainPct: num(d.f184),
    industry: d.f100 || '',
    up: num(d.f104),
    down: num(d.f105),
    flat: num(d.f106),
  });
}

const QUOTE_SOURCE = new Map();

// 只保留最近一次各市场的聚合质量，不记录用户和自选代码。
const quoteHealth = new Map();
function measureQuotes(ids, merged, group, primary) {
  const items=ids.map(id=>applyQuotePriceFallback(merged.get(id))).filter(Boolean);
  const timestamps=items.map(q=>q.quoteAt).filter(x=>Number.isFinite(x)&&x>0);
  quoteHealth.set(group,{group,at:Date.now(),requested:ids.length,received:items.length,
    primary, fallback:items.filter(q=>q.quoteSource!==primary).length,
    previous:items.filter(q=>q.priceMode==='prevClose').length,
    oldest:timestamps.length ? Math.min(...timestamps):null, undated:items.length-timestamps.length});
  return items;
}

async function fetchQuoteList(secids, group) {
  const unique = [...new Set(secids)];
  if (!unique.length) return [];
  const { data, source } = await runSource('quotes', [unique, group]);
  QUOTE_SOURCE.set(group, source);
  const merged = new Map(data.map((q) => [q.secid, { ...q, quoteSource: source }]));
  let missing = unique.filter((id) => !merged.has(id));
  if (!missing.length) return measureQuotes(unique,merged,group,source);
  // 单一数据源常常只覆盖部分品种（如腾讯只覆盖 6 个全球指数），
  // 这里用其它数据源补齐缺的那些，行情页不至于大面积空白。
  // v2.31.1：补位是「尽力而为」——冷却中的源直接跳过，失败也不记失败次数，
  // 避免借补位把已经被风控的源反复重打、把冷却越叠越长。
  for (const provider of getSourceConfig().strict ? [] : ['eastmoney', 'tencent', 'sina']) {
    if (provider === source) continue;
    if (isSourceCoolingDown('quotes', provider)) continue;
    missing = unique.filter((id) => !merged.has(id));
    if (!missing.length) break;
    try {
      const extra = await runSourceProvider('quotes', provider, [missing, group], { silent: true });
      for (const q of extra.data) merged.set(q.secid, { ...q, quoteSource: provider });
    } catch { /* 该源不支持这些品种时忽略 */ }
  }
  // v2.9.2：开盘前 / 停牌时上游可能给 price=0，这里统一归一成「昨收」，
  // 否则模拟盘会把 0 当成现价、把持仓算成 -100%。所有行情出口都经过这里。
  return measureQuotes(unique,merged,group,source);
}

function zonedParts(timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    weekday: weekdays[parts.weekday],
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    text: `${parts.hour}:${parts.minute}`,
  };
}

/* 当前 A 股 / 场外基金时段（v2.9.2）：
   前端用它给「今日盈亏 / 当日估值」标时间口径，避免分不清是按前日净值还是当日估值。
   preopen 9:15 前（没有成交价）· call 集合竞价 · open 连续竞价 · closed 收盘后 · weekend 周末 */
function cnMarketPhase(clock) {
  const c = clock || zonedParts('Asia/Shanghai');
  if (c.weekday === 0 || c.weekday === 6) return 'weekend';
  const m = c.minutes;
  if (m < 9 * 60 + 15) return 'preopen';
  if (m < 9 * 60 + 30) return 'call';
  if (m < CN_CLOSE_MINUTES) return 'open';
  return 'closed';
}

/* =========================================================
   会话按「上海自然日」失效（v2.8.0）
   ---------------------------------------------------------
   需求：每天 0 点后必须重新登录，登录记录才能反映真实登录。
   做法：会话创建日 !== 今天 → 立即失效；Cookie Max-Age 设成「距下个 0 点」，
   浏览器到点自动丢 Cookie，服务端校验兜底（老会话用持久化的 createdAt 推导，
   json 与 sqlite 两种存储都有该字段，不需要 schema 迁移）。
   ========================================================= */
function shanghaiDayOf(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  return year && month && day ? `${year}-${month}-${day}` : '';
}

/** 距下一个上海 0 点的秒数（最小 60 秒，避免刚过 0 点拿到 0 或负数） */
function secondsToShanghaiMidnight() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type) => Number((parts.find((p) => p.type === type) || {}).value || 0);
  const elapsed = get('hour') * 3600 + get('minute') * 60 + get('second');
  return Math.max(60, 86400 - elapsed);
}

function sessionStatus(timeZone, segments) {
  const p = zonedParts(timeZone);
  if (p.weekday === 0 || p.weekday === 6) {
    return { state: 'closed', label: '周末休市', local: p.text, timeZone };
  }
  for (const seg of segments) {
    if (p.minutes >= seg[0] && p.minutes < seg[1]) {
      return { state: 'open', label: '交易中', local: p.text, timeZone };
    }
  }
  if (p.minutes < segments[0][0]) {
    return { state: 'pre', label: '未开盘', local: p.text, timeZone };
  }
  if (p.minutes >= segments[segments.length - 1][1]) {
    return { state: 'closed', label: '已收盘', local: p.text, timeZone };
  }
  return { state: 'break', label: '休市', local: p.text, timeZone };
}

function futuresStatus() {
  const p = zonedParts('America/New_York');
  if (p.weekday === 6) return { state: 'closed', label: '周末休市', local: p.text, timeZone: 'America/New_York' };
  if (p.weekday === 0 && p.minutes < 18 * 60) {
    return { state: 'closed', label: '周末休市', local: p.text, timeZone: 'America/New_York' };
  }
  if (p.weekday === 5 && p.minutes >= 17 * 60) {
    return { state: 'closed', label: '已收盘', local: p.text, timeZone: 'America/New_York' };
  }
  if (p.minutes >= 17 * 60 && p.minutes < 18 * 60) {
    return { state: 'break', label: '结算休市', local: p.text, timeZone: 'America/New_York' };
  }
  return { state: 'open', label: '交易中', local: p.text, timeZone: 'America/New_York' };
}

// v2.32.0：美股 23/5 后时段不再是「09:30–16:00 一段」，单独返回夜盘 / 维护休市。
function usSessionInfo() {
  const clock = usTradingClock();
  const open = ['night', 'pre', 'regular', 'post'].includes(clock.phase);
  return {
    state: open ? 'open' : clock.phase === 'pause' ? 'break' : 'closed',
    label: usPhaseLabel(clock),
    local: clock.local,
    timeZone: 'America/New_York',
    phase: clock.phase,
    day: clock.day,
  };
}

function getSessions() {
  return {
    cn: sessionStatus('Asia/Shanghai', [[570, 690], [780, 900]]),
    hk: sessionStatus('Asia/Hong_Kong', [[570, 720], [780, 960]]),
    us: usSessionInfo(),
    eu: sessionStatus('Europe/London', [[480, 990]]),
    futures: futuresStatus(),
  };
}

/* 全球指数所属市场的交易时段：用于逐行显示 未开盘 / 交易中 / 已收盘。
   时间为当地分钟数，[开盘, 收盘)；跨午休的市场拆成两段。 */
const INDEX_SESSIONS = {
  HSI: { tz: 'Asia/Hong_Kong', segs: [[570, 720], [780, 960]] },
  HSCEI: { tz: 'Asia/Hong_Kong', segs: [[570, 720], [780, 960]] },
  HSTECH: { tz: 'Asia/Hong_Kong', segs: [[570, 720], [780, 960]] },
  N225: { tz: 'Asia/Tokyo', segs: [[540, 690], [750, 900]] },
  KS11: { tz: 'Asia/Seoul', segs: [[540, 930]] },
  TWII: { tz: 'Asia/Taipei', segs: [[540, 810]] },
  AS51: { tz: 'Australia/Sydney', segs: [[600, 960]] },
  SENSEX: { tz: 'Asia/Kolkata', segs: [[555, 930]] },
  GDAXI: { tz: 'Europe/Berlin', segs: [[540, 1050]] },
  FTSE: { tz: 'Europe/London', segs: [[480, 990]] },
  FCHI: { tz: 'Europe/Paris', segs: [[540, 1050]] },
  SX5E: { tz: 'Europe/Berlin', segs: [[540, 1050]] },
  DJIA: { tz: 'America/New_York', segs: [[570, 960]] },
  SPX: { tz: 'America/New_York', segs: [[570, 960]] },
  NDX: { tz: 'America/New_York', segs: [[570, 960]] },
  NDX100: { tz: 'America/New_York', segs: [[570, 960]] },
  TSX: { tz: 'America/Toronto', segs: [[570, 960]] },
  BVSP: { tz: 'America/Sao_Paulo', segs: [[600, 1020]] },
};

function indexSession(code) {
  if (code === 'XIN9') return futuresStatus();
  const conf = INDEX_SESSIONS[code];
  if (!conf) return null;
  return sessionStatus(conf.tz, conf.segs);
}

async function getFlow(secid) {
  return cached(`flow:${secid}`, 15000, async () => {
    const { data } = await runSource('stockFlow', [secid]);
    return { ...data, secid, updatedAt: Date.now() };
  });
}

async function getOverview() {
  return cached('overview', 9000, async () => {
    // 各组独立容错。仅复用同组短时快照，并保留真实采集时间。
    const groups = ['cn', 'global', 'commodities', 'fx'];
    const [results, marketFlow] = await Promise.all([
      Promise.allSettled(groups.map((group) => cached('overview:' + group, 9000, async () => ({
        items: await fetchQuoteList(GROUPS[group], group), at: Date.now(),
      })))),
      getFlow('1.000001').catch(() => ({ points: [], last: null, date: null, unavailable: true })),
    ]);
    const partial = [];
    const [cn, global, commodities, fx] = results.map((res, i) => {
      const value = res.value;
      if (!value?.items?.length || value.stale) partial.push(groups[i]);
      if (!value || Date.now() - value.at > 5 * 60 * 1000) return [];
      return value.stale ? value.items.map((q) => ({ ...q, stale: true, cachedAt: value.at })) : value.items;
    });
    if (!cn.length && !global.length && !commodities.length && !fx.length) throw new Error('市场快照全部不可用');
    // 只统计沪、深、北三个全市场口径指数，避免沪深300/创业板等重叠样本重复计数。
    const breadthCodes = new Set(['000001', '399001', '899050']);
    const breadthRows = cn.filter(
      (q) => breadthCodes.has(q.code) && q.up !== null && q.up !== undefined,
    );
    let breadth;
    if (breadthRows.length) {
      breadth = breadthRows.reduce(
        (acc, q) => {
          acc.up += Number(q.up) || 0;
          acc.down += Number(q.down) || 0;
          acc.flat += Number(q.flat) || 0;
          return acc;
        },
        { up: 0, down: 0, flat: 0 },
      );
      breadth.total = breadth.up + breadth.down + breadth.flat;
      breadth.available = true;
    } else {
      // 腾讯 / 新浪的快照不含涨跌家数；同花顺的指数快照带「总家数 / 上涨 / 下跌」，
      // 用它补出沪市 + 深市口径的涨跌家数（不含北交所）。
      breadth = {
        up: null,
        down: null,
        flat: null,
        total: 0,
        available: false,
        note: '当前数据源不提供涨跌家数，切换至东方财富后恢复',
      };
      try {
        if (getSourceConfig().strict || isSourceCoolingDown('quotes', 'ths')) throw new Error('未启用补位');
        const { data } = await runSourceProvider('quotes', 'ths', [['1.000001', '0.399001'], 'cn']);
        const rows = data.filter((q) => q.up !== null && q.up !== undefined);
        if (rows.length === 2) {
          breadth = rows.reduce(
            (acc, q) => {
              acc.up += Number(q.up) || 0;
              acc.down += Number(q.down) || 0;
              acc.flat += Number(q.flat) || 0;
              return acc;
            },
            { up: 0, down: 0, flat: 0 },
          );
          breadth.total = breadth.up + breadth.down + breadth.flat;
          breadth.available = true;
          breadth.source = 'ths';
          breadth.note = '同花顺沪市 + 深市口径，不含北交所';
        }
      } catch { /* 同花顺不可用时仍显示占位符 */ }
    }
    return {
      updatedAt: Date.now(),
      serverTime: new Date().toISOString(),
      dataDate: marketFlow.date,
      cn,
      global: global.map((q) => ({ ...q, session: indexSession(String(q.secid || '').split('.')[1] || q.code) })),
      commodities,
      fx,
      breadth,
      marketFlow,
      sessions: getSessions(),
      partial,
      stale: Boolean(marketFlow.stale || partial.length),
      source: `行情快照: ${[...new Set(['cn', 'global', 'commodities', 'fx']
        .map((g) => QUOTE_SOURCE.get(g))
        .filter(Boolean))]
        .map(sourceLabel)
        .join('/') || '东方财富'} · 个股资金流: ${marketFlow.source ? sourceLabel(marketFlow.source) : '暂无数据'}`,
    };
  });
}

/* v2.32.0：两市成交额较上一交易日的变化
   用于全景「主力净流入」下面的「较上一日缩量 / 增量」。
   两所必须为同一天、同一货币单位。快照可补当前交易日，历史不全就隐藏差额。 */
async function getMarketTurnover() {
  const today = shanghaiToday();
  return cached(`turnover:${today}`, 300000, async () => {
    const ids = ['1.000001', '0.399001'];
    const [overview, ...klines] = await Promise.all([
      getOverview().catch(() => null),
      ...ids.map((secid) => getKline(secid, 101, 6).catch(() => null)),
    ]);
    const markets = klines.map((k, i) => {
      const amounts = new Map();
      for (const c of (k && !k.stale && k.candles) || []) {
        const d = String(c.d).slice(0, 10);
        const amount = Number(c.a) * (k.source === 'sohu' ? 1e4 : 1);
        if (d && d <= today) amounts.set(d, Number.isFinite(amount) && amount > 0 ? amount : null);
      }
      const q = overview?.cn?.find((item) => item.secid === ids[i]);
      if (!overview?.stale && !q?.stale && q?.quoteDate === today && q.amount > 0) amounts.set(today, q.amount);
      return amounts;
    });
    const dates = [...new Set(markets.flatMap((m) => [...m.keys()]))].sort();
    const byDate = new Map();
    for (const d of dates) {
      if (markets.every((m) => m.get(d) > 0)) byDate.set(d, markets[0].get(d) + markets[1].get(d));
    }
    const todayKey = dates.at(-1) || null;
    const prevKey = dates.at(-2);
    const todayAmount = byDate.get(todayKey) || null;
    const prevAmount = prevKey ? byDate.get(prevKey) || null : null;
    const delta = todayAmount !== null && prevAmount !== null ? todayAmount - prevAmount : null;
    return {
      market: 'cn',
      date: todayKey,
      prevDate: prevKey || null,
      today: todayAmount === null ? null : round(todayAmount, 0),
      prev: prevAmount === null ? null : round(prevAmount, 0),
      delta: delta === null ? null : round(delta, 0),
      deltaPct: delta !== null && prevAmount > 0 ? round((delta / prevAmount) * 100, 2) : null,
      updatedAt: Date.now(),
      source: 'index-kline+quotes',
      unavailable: todayAmount === null,
      note: '两市成交额为沪深两所同日金额之和，任一市场缺报时不计算差额。',
    };
  });
}

const DIST_BUCKETS = [
  { key: 'up10', label: '>10%', tone: 'up' },
  { key: 'up7_10', label: '7~10%', tone: 'up' },
  { key: 'up5_7', label: '5~7%', tone: 'up' },
  { key: 'up3_5', label: '3~5%', tone: 'up' },
  { key: 'up0_3', label: '0~3%', tone: 'up' },
  { key: 'flat', label: '平盘', tone: 'flat' },
  { key: 'down0_3', label: '0~-3%', tone: 'down' },
  { key: 'down3_5', label: '-3~-5%', tone: 'down' },
  { key: 'down5_7', label: '-5~-7%', tone: 'down' },
  { key: 'down7_10', label: '-7~-10%', tone: 'down' },
  { key: 'down10', label: '<-10%', tone: 'down' },
];

function bucketDistribution(pcts) {
  const buckets = DIST_BUCKETS.map((b) => ({ ...b, count: 0 }));
  const byKey = Object.fromEntries(buckets.map((b) => [b.key, b]));
  let up = 0;
  let down = 0;
  let flat = 0;
  for (const pct of pcts) {
    const p = Number(pct);
    if (!Number.isFinite(p)) continue;
    if (p > 0) up += 1;
    else if (p < 0) down += 1;
    else flat += 1;
    if (p > 10) byKey.up10.count += 1;
    else if (p >= 7) byKey.up7_10.count += 1;
    else if (p >= 5) byKey.up5_7.count += 1;
    else if (p >= 3) byKey.up3_5.count += 1;
    else if (p > 0) byKey.up0_3.count += 1;
    else if (p === 0) byKey.flat.count += 1;
    else if (p >= -3) byKey.down0_3.count += 1;
    else if (p >= -5) byKey.down3_5.count += 1;
    else if (p >= -7) byKey.down5_7.count += 1;
    else if (p >= -10) byKey.down7_10.count += 1;
    else byKey.down10.count += 1;
  }
  const total = buckets.reduce((s, b) => s + b.count, 0);
  const avgPct = pcts.length ? pcts.reduce((s, p) => s + (Number(p) || 0), 0) / pcts.length : null;
  return { buckets, total, up, down, flat, avgPct: round(avgPct, 2) };
}

function latestUsTradingDate() {
  const p = zonedParts('America/New_York');
  const d = new Date(`${p.date}T12:00:00Z`);
  const day = d.getUTCDay();
  if (day === 0) d.setUTCDate(d.getUTCDate() - 2);
  else if (day === 6) d.setUTCDate(d.getUTCDate() - 1);
  else if (p.minutes < 570) d.setUTCDate(d.getUTCDate() - (day === 1 ? 3 : 1));
  return d.toISOString().slice(0, 10);
}

async function fetchSinaUSPage(page) {
  const url =
    'https://stock.finance.sina.com.cn/usstock/api/jsonp.php/var%20x=/' +
    `US_CategoryService.getList?page=${page}&num=20&sort=volume&asc=0&market=`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`新浪美股 HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/var\s+x=\(([\s\S]*)\);?\s*$/);
  if (!m) throw new Error('新浪美股数据格式异常');
  const data = JSON.parse(m[1]);
  return Array.isArray(data.data) ? data.data : [];
}

async function getUSHotStocks() {
  return cached('ushot', 30000, async () => {
    const pages = Array.from({ length: 20 }, (_, i) => i + 1);
    const batches = await mapLimit(pages, 5, (p) => fetchSinaUSPage(p).catch(() => []));
    const seen = new Set();
    const rows = [];
    for (const d of batches.flat()) {
      const symbol = String(d.symbol || '').toUpperCase();
      if (!symbol || seen.has(symbol)) continue;
      const market = String(d.market || '');
      if (!/NASDAQ|NYSE|AMEX/i.test(market)) continue;
      const displayName = d.cname || d.name || symbol;
      if (/ETF|ETN|Trust|Fund|2X|3X|做多|做空|每日|指数/i.test(`${displayName} ${d.name || ''}`)) continue;
      const price = num(d.price);
      const pct = num(d.chg);
      const volume = num(d.volume);
      if (price === null || price < 1 || pct === null || !volume) continue;
      seen.add(symbol);
      rows.push({
        symbol,
        name: displayName,
        enName: d.name || '',
        market,
        price,
        pct,
        change: num(d.diff),
        volume,
        dollarVolume: price * volume,
        dollarVolumeYi: round((price * volume) / 1e8, 1),
        marketCapYi: num(d.mktcap) === null ? null : round(num(d.mktcap) / 1e8, 1),
      });
    }
    rows.sort((a, b) => b.dollarVolume - a.dollarVolume);
    return {
      items: rows.slice(0, 100).map((x, i) => ({ ...x, rank: i + 1 })),
      updatedAt: Date.now(),
      source: 'sina',
      note: '按最近交易日成交额排序，成交额越高视为关注度越高。',
    };
  });
}

/* =========================================================
   美股盘前 / 盘中 / 盘后
   盘前 04:00–09:30、盘中 09:30–16:00、盘后 16:00–20:00（美东）。
   延时时段没有统一的批量接口：新浪美股快照带最近一次延时成交明细，
   CNBC 带当前延时时段快照，Nasdaq 补最近一次完整盘后的收盘值。
   每个交易日的盘前/盘后收盘值写入 data/us-sessions.json，重启后仍可回看。
   ========================================================= */
/* v2.32.0：美股 23/5（2026-12-06 起生效）
   一个交易日 = 美东前一日 20:00 → 当日 20:00；其中 20:00–21:00 维护休市。
   夜盘 21:00–次日 04:00、盘前 04:00–09:30、盘中 09:30–16:00、盘后 16:00–20:00。
   交易日的分界从 04:00 改到 20:00：20:00 起就算「下一交易日」的夜盘。 */
const US_EXT_SESSIONS = {
  night: { label: '夜盘', start: 1260, end: 240 },
  pre: { label: '盘前', start: 240, end: 570 },
  regular: { label: '盘中', start: 570, end: 960 },
  post: { label: '盘后', start: 960, end: 1200 },
};
const US_MAINTENANCE = { start: 1200, end: 1260 };
const US_MONTH_INDEX = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};
const US_SESSION_FILE = path.join(__dirname, 'data', 'us-sessions.json');
const US_SINA_HEADERS = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' };
const US_CNBC_HEADERS = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.cnbc.com/' };
const US_NASDAQ_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Accept: 'application/json, text/plain, */*',
  Origin: 'https://www.nasdaq.com',
  Referer: 'https://www.nasdaq.com/',
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

function shiftUsDay(iso, delta) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function shiftUsTradingDay(iso, delta = -1) {
  let day = iso;
  for (let i = 0; i < 12; i += 1) {
    day = shiftUsDay(day, delta);
    const wd = new Date(`${day}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) return day;
  }
  return day;
}

// 当前所属的最近美股交易日：20:00 起算下一交易日；周末按最近/下一个交易日折算。
function usTradingDayNow() {
  const p = zonedParts('America/New_York');
  if (p.weekday === 6) return shiftUsTradingDay(p.date, -1);
  if (p.weekday === 0) {
    return p.minutes >= US_MAINTENANCE.start ? shiftUsDay(p.date, 1) : shiftUsDay(p.date, -2);
  }
  if (p.minutes >= US_MAINTENANCE.start) return shiftUsTradingDay(p.date, 1);
  return p.date;
}

/** 23/5 时段判定；返回 night / pre / regular / post / pause / closed */
function usPhaseAt(weekday, minutes) {
  if (weekday === 0) return minutes >= US_EXT_SESSIONS.night.start ? 'night' : 'closed';
  if (weekday === 6) return 'closed';
  if (minutes < US_EXT_SESSIONS.pre.start) return 'night';
  if (minutes < US_EXT_SESSIONS.pre.end) return 'pre';
  if (minutes < US_EXT_SESSIONS.regular.end) return 'regular';
  if (minutes < US_EXT_SESSIONS.post.end) return 'post';
  if (weekday === 5) return 'closed'; // 周五 20:00 之后到周日 21:00 休市
  if (minutes < US_MAINTENANCE.end) return 'pause';
  return 'night';
}

function usTradingClock() {
  const p = zonedParts('America/New_York');
  return {
    phase: usPhaseAt(p.weekday, p.minutes),
    date: p.date,
    weekday: p.weekday,
    minutes: p.minutes,
    local: p.text,
    day: usTradingDayNow(),
  };
}

function usPhaseLabel(clock) {
  if (clock.phase === 'night') return '夜盘';
  if (clock.phase === 'pre') return '盘前';
  if (clock.phase === 'regular') return '盘中';
  if (clock.phase === 'post') return '盘后';
  if (clock.phase === 'pause') return '维护休市';
  return clock.weekday === 0 || clock.weekday === 6 ? '周末休市' : '已收盘';
}

// 最近一次已经结束的盘后时段所属交易日：永远是「上一个交易日」。
function usLatestPostDay(clock) {
  return shiftUsTradingDay(clock.day, -1);
}

// 新浪延时行情时间形如 "Nov 02 07:55AM EST"。
function parseSinaUsExtTime(text) {
  const m = String(text || '').match(/([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return null;
  const key = m[1].slice(0, 1).toUpperCase() + m[1].slice(1, 3).toLowerCase();
  const month = US_MONTH_INDEX[key];
  if (!month) return null;
  const day = Number(m[2]);
  const hour = (Number(m[3]) % 12) + (/^p/i.test(m[5]) ? 12 : 0);
  const minutes = hour * 60 + Number(m[4]);
  const now = zonedParts('America/New_York');
  let year = Number(now.date.slice(0, 4));
  const nowMonth = Number(now.date.slice(5, 7));
  if (month - nowMonth > 6) year -= 1; // 跨年：1 月初看到的是上一年 12 月的数据
  return {
    day: `${year}-${pad2(month)}-${pad2(day)}`,
    minutes,
    hhmm: `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`,
  };
}

// 延时成交分钟数落在哪个时段；09:30–16:00 之间的「延时」值不可用于其它时段。
// v2.32.0：00:00–04:00 与 21:00 之后都算夜盘（23/5）。
function usExtSessionKey(minutes) {
  if (!Number.isFinite(minutes)) return null;
  if (minutes < US_EXT_SESSIONS.pre.start) return 'night';
  if (minutes < US_EXT_SESSIONS.pre.end) return 'pre';
  if (minutes >= US_MAINTENANCE.end) return 'night';
  if (minutes >= US_EXT_SESSIONS.post.start) return 'post';
  return null;
}

function etPartsOfDate(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    hhmm: `${parts.hour}:${parts.minute}`,
  };
}

function usNumText(value) {
  return num(String(value === null || value === undefined ? '' : value).replace(/[$,%+]/g, ''));
}

// 新浪美股批量快照：一次请求覆盖上百只股票，返回最新价与最近一次延时成交。
async function fetchSinaUSQuotes(symbols) {
  const list = symbols.map((s) => `gb_${String(s).toLowerCase()}`).join(',');
  const res = await fetch(`https://hq.sinajs.cn/list=${list}`, {
    headers: US_SINA_HEADERS,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`新浪美股行情 HTTP ${res.status}`);
  const text = new TextDecoder('gbk').decode(await res.arrayBuffer());
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = line.match(/hq_str_gb_([A-Za-z0-9.\-_]+)="([^"]*)"/);
    if (!m || !m[2]) continue;
    const f = m[2].split(',');
    const symbol = m[1].toUpperCase();
    const extTime = parseSinaUsExtTime(f[24]);
    const regTime = parseSinaUsExtTime(f[25]);
    const extPrice = num(f[21]);
    const extVolume = num(f[27]);
    const session = extTime ? usExtSessionKey(extTime.minutes) : null;
    out.set(symbol, {
      regular: {
        symbol,
        price: num(f[1]),
        pct: num(f[2]),
        change: num(f[4]),
        volume: num(f[10]),
        at: regTime ? `${regTime.day}T${regTime.hhmm}` : null,
      },
      ext: session && extPrice !== null && extPrice > 0 && (extVolume === null || extVolume > 0)
        ? {
            price: extPrice,
            pct: num(f[22]),
            change: num(f[23]),
            volume: extVolume,
            session,
            day: extTime.day,
            at: `${extTime.day}T${extTime.hhmm}`,
            source: 'sina',
          }
        : null,
    });
  }
  return out;
}

// CNBC 延时快照：一次请求覆盖上百只股票，明确标注 PRE_MKT / POST_MKT。
async function fetchCnbcUSQuotes(symbols) {
  const url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=' +
    encodeURIComponent(symbols.join('|')) +
    '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';
  const res = await fetch(url, { headers: US_CNBC_HEADERS, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`CNBC 行情 HTTP ${res.status}`);
  const json = await res.json();
  const list = json?.FormattedQuoteResult?.FormattedQuote || [];
  const out = new Map();
  for (const d of list) {
    const symbol = String(d.symbol || '').toUpperCase();
    if (!symbol) continue;
    const raw = d.ExtendedMktQuote;
    let ext = null;
    if (raw && /PRE_MKT|POST_MKT/i.test(String(raw.type || ''))) {
      const price = num(String(raw.last || '').replace(/[$,]/g, ''));
      const when = raw.last_time
        ? new Date(String(raw.last_time).replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
        : null;
      const et = when && !Number.isNaN(when.getTime()) ? etPartsOfDate(when) : null;
      if (price !== null && price > 0) {
        ext = {
          price,
          pct: usNumText(raw.change_pct),
          change: usNumText(raw.change),
          volume: num(String(raw.volume || '').replace(/,/g, '')),
          session: /PRE_MKT/i.test(String(raw.type)) ? 'pre' : 'post',
          day: et ? et.day : null,
          at: et ? `${et.day}T${et.hhmm}` : null,
          source: 'cnbc',
        };
      }
    }
    out.set(symbol, {
      regular: {
        symbol,
        price: num(String(d.last || '').replace(/[$,]/g, '')),
        pct: usNumText(d.change_pct),
        change: usNumText(d.change),
        volume: num(String(d.volume || '').replace(/,/g, '')),
        at: null,
      },
      ext,
    });
  }
  return out;
}

// Nasdaq 延时页面：盘后时段结束后仍保留最近一次盘后的收盘值。
async function fetchNasdaqPostSession(symbol) {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/extended-trading?assetclass=stocks&markettype=post&time=1`;
  const res = await fetch(url, { headers: US_NASDAQ_HEADERS, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Nasdaq 盘后 HTTP ${res.status}`);
  const json = await res.json();
  const row = json?.data?.infoTable?.rows?.[0];
  if (!row) return null;
  const price = num(String(row.consolidated || '').replace(/[$,]/g, '').split(/\s+/)[0]);
  if (price === null || price <= 0) return null;
  return { price, volume: num(String(row.volume || '').replace(/,/g, '')) };
}

const usSessMemo = new Map();
let usSessMemoLoaded = false;
let usSessSaveTimer = null;

function loadUsSessMemo() {
  if (usSessMemoLoaded) return;
  usSessMemoLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(US_SESSION_FILE, 'utf8'));
    for (const [sym, val] of Object.entries(raw?.rows || {})) {
      if (!val || typeof val !== 'object') continue;
      usSessMemo.set(String(sym).toUpperCase(), {
        night: val.night || null,
        pre: val.pre || null,
        post: val.post || null,
      });
    }
  } catch { /* 首次运行没有历史快照 */ }
}

function saveUsSessMemo() {
  usSessSaveTimer = null;
  const rows = {};
  for (const [sym, val] of usSessMemo) {
    if (val && (val.night || val.pre || val.post)) rows[sym] = val;
  }
  try {
    fs.mkdirSync(path.dirname(US_SESSION_FILE), { recursive: true });
    fs.writeFileSync(US_SESSION_FILE, JSON.stringify({ updatedAt: Date.now(), rows }), 'utf8');
  } catch { /* 快照写入失败不影响行情 */ }
}

function scheduleUsSessSave() {
  if (usSessSaveTimer) return;
  usSessSaveTimer = setTimeout(saveUsSessMemo, 4000);
  if (typeof usSessSaveTimer.unref === 'function') usSessSaveTimer.unref();
}

function putUsSessSnapshot(symbol, session, val) {
  if (!symbol || !session || !val || !(Number(val.price) > 0)) return;
  const key = String(symbol).toUpperCase();
  const current = usSessMemo.get(key) || { night: null, pre: null, post: null };
  const old = current[session];
  if (old && old.at && (!val.at || val.at < old.at)) return;
  current[session] = val;
  usSessMemo.set(key, current);
  scheduleUsSessSave();
}

function compactUsSession(val) {
  if (!val || !(Number(val.price) > 0)) return null;
  return {
    price: round(Number(val.price), 4),
    pct: val.pct === null || val.pct === undefined ? null : round(Number(val.pct), 2),
    change: val.change === null || val.change === undefined ? null : round(Number(val.change), 4),
    at: val.at || null,
    source: val.source || null,
  };
}

let usPostBackfillAt = 0;
let usPostBackfillRunning = false;

// 首次启动 / 重启后补最近一次盘后收盘：只在盘前与收盘后触发，
// 这时「最新价」就是该盘后时段对应的正式收盘价，涨跌幅才对得上。
function queueUsPostBackfill(items, clock) {
  if (clock.phase === 'regular') return;
  const postDay = usLatestPostDay(clock);
  const missing = items.filter((item) => {
    const post = usSessMemo.get(item.symbol)?.post;
    return !post || !post.day || post.day < postDay;
  });
  if (missing.length < 10) return;
  if (usPostBackfillRunning || Date.now() - usPostBackfillAt < 15 * 60 * 1000) return;
  usPostBackfillRunning = true;
  usPostBackfillAt = Date.now();
  (async () => {
    try {
      await mapLimit(missing, 3, async (item) => {
        const snap = await fetchNasdaqPostSession(item.symbol).catch(() => null);
        if (!snap) return;
        const ref = Number(item.price);
        putUsSessSnapshot(item.symbol, 'post', {
          price: snap.price,
          pct: ref > 0 ? round(((snap.price - ref) / ref) * 100, 2) : null,
          change: ref > 0 ? round(snap.price - ref, 4) : null,
          volume: snap.volume,
          day: postDay,
          at: `${postDay}T20:00`,
          source: 'nasdaq',
        });
        await sleep(120);
      });
    } finally {
      usPostBackfillRunning = false;
    }
  })();
}

async function enrichUSHotSessions(items) {
  if (!items.length) return items;
  const clock = usTradingClock();
  loadUsSessMemo();
  const symbols = items.map((x) => x.symbol);
  // 新浪一批就能覆盖上百只；只有它整体不可用、或盘前/盘后覆盖率明显偏低时才补 CNBC，
  // 避免每次刷新都多等一次跨网请求。
  const sina = await fetchSinaUSQuotes(symbols).catch(() => null);
  let cnbc = null;
  if (!sina) {
    cnbc = await fetchCnbcUSQuotes(symbols).catch(() => null);
  } else if (clock.phase === 'pre' || clock.phase === 'post' || clock.phase === 'night') {
    const covered = [...sina.values()].filter((row) => row.ext).length;
    if (covered < symbols.length * 0.5) cnbc = await fetchCnbcUSQuotes(symbols).catch(() => null);
  }
  const regular = new Map();
  const fresh = new Map();
  const addExt = (sym, ext) => {
    if (!ext || !ext.session) return;
    const prev = fresh.get(sym);
    if (!prev || (ext.at && (!prev.at || ext.at > prev.at))) fresh.set(sym, ext);
  };
  for (const [sym, row] of sina || []) {
    if (row.regular && row.regular.price !== null) regular.set(sym, row.regular);
    addExt(sym, row.ext);
  }
  for (const [sym, row] of cnbc || []) {
    if (!regular.has(sym) && row.regular && row.regular.price !== null) regular.set(sym, row.regular);
    addExt(sym, row.ext);
  }
  for (const [sym, ext] of fresh) putUsSessSnapshot(sym, ext.session, ext);

  for (const item of items) {
    const sym = item.symbol;
    const live = regular.get(sym);
    const reg = live && live.price !== null
      ? live
      : (Number.isFinite(Number(item.price)) ? { price: item.price, pct: item.pct, change: item.change, at: null } : null);
    const memo = usSessMemo.get(sym) || {};
    item.sessions = {
      night: compactUsSession(memo.night),
      pre: compactUsSession(memo.pre),
      regular: compactUsSession(reg),
      post: compactUsSession(memo.post),
    };
  }
  queueUsPostBackfill(items, clock);
  return items;
}

async function fetchNasdaqScreener(exchange, download = false) {
  const url =
    'https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=5000&offset=0' +
    `&exchange=${encodeURIComponent(exchange)}${download ? '&download=true' : ''}`;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0',
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://www.nasdaq.com',
          Referer: 'https://www.nasdaq.com/',
        },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`Nasdaq HTTP ${res.status}`);
      const json = await res.json();
      // download=true 时 rows 直接挂在 data 下；普通模式在 data.table.rows。
      return json?.data?.table?.rows || json?.data?.rows || [];
    } catch (err) {
      lastError = err;
      await sleep(250 * (attempt + 1));
    }
  }
  throw lastError || new Error('Nasdaq 列表请求失败');
}

/* =========================================================
   美股全市场快照（纳斯达克筛选器，带行业字段）
   同一份数据同时用于：全美涨跌分布、热门股所属板块、美股板块资金。
   ========================================================= */
const US_SECTOR_CN = {
  Technology: '信息技术',
  'Health Care': '医疗保健',
  Finance: '金融',
  'Consumer Discretionary': '可选消费',
  'Consumer Staples': '必需消费',
  Industrials: '工业',
  Energy: '能源',
  Utilities: '公用事业',
  'Real Estate': '房地产',
  'Basic Materials': '基础材料',
  Telecommunications: '电信服务',
  Miscellaneous: '综合',
};

function parseUsMoney(text) {
  return num(String(text == null ? '' : text).replace(/[$,%+\s]/g, '').replace(/,/g, ''));
}

async function getUsScreenerUniverse() {
  return cached('us:screener:v2', 10 * 60 * 1000, async () => {
    const exchanges = ['NASDAQ', 'NYSE', 'AMEX'];
    const batches = await mapLimit(exchanges, 3, (ex) => fetchNasdaqScreener(ex, true).catch(() => []));
    if (!batches.some((rows) => rows.length)) throw new Error('美股全市场列表暂不可用');
    const seen = new Set();
    const rows = [];
    batches.forEach((list, i) => {
      for (const d of list) {
        const symbol = String(d.symbol || '').toUpperCase();
        if (!symbol || seen.has(symbol)) continue;
        const pct = parseUsMoney(d.pctchange);
        const price = parseUsMoney(d.lastsale);
        if (pct === null || price === null || price <= 0) continue;
        const volume = parseUsMoney(d.volume) || 0;
        seen.add(symbol);
        rows.push({
          symbol,
          name: String(d.name || symbol),
          exchange: exchanges[i],
          price,
          pct,
          volume,
          dollarVolume: price * volume,
          marketCap: parseUsMoney(d.marketCap) || 0,
          sector: String(d.sector || '').trim() || 'Miscellaneous',
          industry: String(d.industry || '').trim(),
        });
      }
    });
    return { rows, updatedAt: Date.now(), exchanges: exchanges.map((ex, i) => ({ exchange: ex, rows: batches[i].length })) };
  });
}

function usSectorLabel(en) {
  return US_SECTOR_CN[en] || en || '其他';
}

/** 美股板块资金：成交额、成交额加权涨跌幅、涨跌家数、资金流估算（成交额 × 涨跌幅）。 */
function buildUsSectorFlow(rows) {
  const map = new Map();
  for (const r of rows) {
    if (!(r.dollarVolume >= 200000)) continue;
    const key = r.sector || 'Miscellaneous';
    let s = map.get(key);
    if (!s) {
      s = {
        sector: key,
        name: usSectorLabel(key),
        count: 0,
        amount: 0,
        weightedPct: 0,
        up: 0,
        down: 0,
        flat: 0,
        flow: 0,
        leaders: [],
      };
      map.set(key, s);
    }
    s.count += 1;
    s.amount += r.dollarVolume;
    s.weightedPct += r.pct * r.dollarVolume;
    s.flow += (r.pct / 100) * r.dollarVolume;
    if (r.pct > 0.0001) s.up += 1;
    else if (r.pct < -0.0001) s.down += 1;
    else s.flat += 1;
    s.leaders.push({ symbol: r.symbol, name: r.name, pct: r.pct, price: r.price, amount: r.dollarVolume });
  }
  const items = [...map.values()].map((s) => ({
    sector: s.sector,
    name: s.name,
    count: s.count,
    amountYi: round(s.amount / 1e8, 1),
    pct: s.amount ? round(s.weightedPct / s.amount, 2) : 0,
    flowYi: round(s.flow / 1e8, 2),
    up: s.up,
    down: s.down,
    flat: s.flat,
    leaders: s.leaders
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 3)
      .map((x) => ({ symbol: x.symbol, name: x.name, pct: round(x.pct, 2), price: x.price, amountYi: round(x.amount / 1e8, 1) })),
  }));
  const totalAmount = items.reduce((sum, x) => sum + x.amountYi, 0);
  const totalFlow = items.reduce((sum, x) => sum + x.flowYi, 0);
  items.sort((a, b) => b.amountYi - a.amountYi);
  return {
    items,
    totalAmountYi: round(totalAmount, 1),
    totalFlowYi: round(totalFlow, 2),
    note: '资金流估算 = Σ(成交额 × 涨跌幅)，用价格变动与成交额刻画板块资金方向，不是交易所披露的真实净流入。',
    updatedAt: Date.now(),
  };
}

async function getUSDistribution() {
  return cached('distribution:us', 300000, async () => {
    const universe = await getUsScreenerUniverse();
    const dist = bucketDistribution(universe.rows.map((r) => r.pct));
    return {
      ...dist,
      market: 'us',
      date: latestUsTradingDate(),
      exchanges: universe.exchanges,
      updatedAt: Date.now(),
      source: 'nasdaq-screener',
    };
  });
}

async function getUSHotSectors() {
  const universe = await getUsScreenerUniverse();
  return buildUsSectorFlow(universe.rows);
}

/* =========================================================
   美股分时（盘前 / 盘中 / 盘后）
   CNBC 的 1D 分钟图天然覆盖 04:00–20:00（美东）全部时段，
   一次请求即可切出盘前 / 盘中 / 盘后三段并保留最近两个交易日，
   因此盘前、盘后也能画真实成交曲线，而不是只有一个收盘价。
   ========================================================= */
async function fetchCnbcMinuteDays(symbol) {
  const url =
    'https://ts-api.cnbc.com/harmony/app/charts/1D.json' +
    `?symbol=${encodeURIComponent(symbol)}&interval=1&events=1&extended=1`;
  const res = await fetch(url, {
    headers: US_CNBC_HEADERS,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`CNBC 分时 HTTP ${res.status}`);
  const json = await res.json();
  const bars = json?.barData?.priceBars;
  if (!Array.isArray(bars) || !bars.length) throw new Error('CNBC 未返回分时数据');
  const days = new Map();
  for (const b of bars) {
    const t = String(b.tradeTime || '');
    if (t.length < 12) continue;
    const price = num(b.close);
    if (price === null) continue;
    const day = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
    const hhmm = `${t.slice(8, 10)}:${t.slice(10, 12)}`;
    const minute = Number(t.slice(8, 10)) * 60 + Number(t.slice(10, 12));
    // 23/5：21:00 之后的夜盘属于「下一个交易日」，00:00–04:00 延续同一个交易日。
    const tradeDay = minute >= US_MAINTENANCE.end ? shiftUsTradingDay(day, 1) : day;
    let d = days.get(tradeDay);
    if (!d) {
      d = { day: tradeDay, night: [], pre: [], regular: [], post: [] };
      days.set(tradeDay, d);
    }
    const point = [hhmm, price];
    if (minute >= US_MAINTENANCE.end || minute < US_EXT_SESSIONS.pre.start) d.night.push(point);
    else if (minute < US_EXT_SESSIONS.pre.end) d.pre.push(point);
    else if (minute < US_EXT_SESSIONS.regular.end) d.regular.push(point);
    else if (minute < US_MAINTENANCE.start) d.post.push(point);
    // 20:00–21:00 是维护休市，不画点
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function usMinuteSummary(symbol, days) {
  const latest = days[days.length - 1] || null;
  const prev = days[days.length - 2] || null;
  const prevClose = prev && prev.regular.length ? prev.regular[prev.regular.length - 1][1] : null;
  const pickLast = (d) => {
    if (!d) return null;
    const seg = d.post.length ? d.post
      : d.regular.length ? d.regular
        : d.pre.length ? d.pre
          : d.night;
    return seg.length ? seg[seg.length - 1][1] : null;
  };
  const last = pickLast(latest);
  const pct = prevClose && last ? round(((last - prevClose) / prevClose) * 100, 2) : null;
  return {
    symbol,
    day: latest ? latest.day : null,
    days: days.slice(-2),
    prevClose,
    last,
    pct,
  };
}

async function getUsMinutes(symbols) {
  const list = [...new Set(symbols.map((s) => String(s || '').toUpperCase()).filter(Boolean))].slice(0, US_TOP_CARDS);
  if (!list.length) return { items: [], updatedAt: Date.now() };
  return cached(`usmin:${list.join(',')}`, 120000, async () => {
    const items = await mapLimit(list, 4, async (symbol) => {
      try {
        return usMinuteSummary(symbol, await fetchCnbcMinuteDays(symbol));
      } catch (err) {
        // 部分代码在新浪用 BRK.B、在 CNBC 用 BRK-B，失败时换一种写法再试一次。
        const alt = symbol.includes('.') ? symbol.replace(/\./g, '-') : null;
        if (alt) {
          try {
            return usMinuteSummary(symbol, await fetchCnbcMinuteDays(alt));
          } catch { /* 仍然失败则返回空 */ }
        }
        return { symbol, days: [], error: err.message };
      }
    });
    return {
      items,
      updatedAt: Date.now(),
      source: 'cnbc',
      windows: {
        night: '21:00–04:00',
        pre: '04:00–09:30',
        regular: '09:30–16:00',
        post: '16:00–20:00',
        all: '21:00–次日20:00',
      },
      note: 'CNBC 1 分钟成交价，覆盖 23/5 的夜盘 21:00–04:00、盘前 04:00–09:30、盘中与盘后，20:00–21:00 维护休市；单位美元，美东时间。',
    };
  });
}

async function getChinaDistribution() {
  return cached('distribution:cn', 300000, async () => {
    const pages = Array.from({ length: 60 }, (_, i) => i + 1);
    const batches = await mapLimit(pages, 8, async (page) => {
      const url =
        'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData' +
        `?page=${page}&num=100&sort=changepercent&asc=0&node=hs_a&symbol=&_s_r_a=page`;
      return fetchSinaJSON(url).catch(() => []);
    });
    const pcts = [];
    for (const d of batches.flat()) {
      const price = num(d.trade);
      const pct = num(d.changepercent);
      if (pct === null || price === null || price <= 0) continue;
      pcts.push(pct);
    }
    const dist = bucketDistribution(pcts);
    const overview = await getOverview().catch(() => null);
    return {
      ...dist,
      market: 'cn',
      date: overview?.dataDate || shanghaiToday(),
      updatedAt: Date.now(),
      source: 'sina',
    };
  });
}

const CSI300_ETF_HINTS = [
  '510300', '510310', '510330', '159919', '515330', '510360', '515380',
  '510350', '159925', '159673', '515390', '159300', '510380', '515130',
];

async function getCsi300FundRatio(top = 10) {
  const n = Math.max(3, Math.min(20, Number(top) || 10));
  return cached(`csi300ratio:${n}`, 300000, async () => {
    const [overview, universe, kline] = await Promise.all([
      getOverview(),
      getEtfUniverse(),
      getKline('1.000300', 101, 130).catch(() => null),
    ]);
    const index = (overview.cn || []).find((q) => q.code === '000300');
    if (!index || !Number.isFinite(Number(index.floatCap)) || Number(index.floatCap) <= 0) {
      throw new Error('暂未获取到沪深300流通市值');
    }
    const universeMap = new Map((universe || []).map((x) => [x.code, x]));
    for (const code of CSI300_ETF_HINTS) {
      if (!universeMap.has(code)) universeMap.set(code, { code, name: '', price: null, pct: null });
    }
    const candidates = [...universeMap.values()].filter((x) => {
      const name = String(x.name || '');
      if (CSI300_ETF_HINTS.includes(x.code)) return true;
      return /沪深300|300ETF/.test(name) &&
        !/价值|成长|红利|低波|ESG|增强|质量|医药|非银|银行|消费|科技|可选|A500|中证300/.test(name);
    });
    const basicRows = await mapLimit(candidates, 5, async (etf) => {
      const basic = await fetchFundBasic(etf.code).catch(() => null);
      const size = num(basic?.ENDNAV);
      const name = basic?.SHORTNAME || etf.name || '';
      if (!size || size <= 0 || !/沪深300/.test(name) || /价值|成长|红利|低波|ESG|增强|质量|医药|非银|银行|消费|科技|可选/.test(name)) return null;
      return {
        code: etf.code,
        name,
        size,
        sizeYi: round(size / 1e8, 1),
        price: etf.price,
        pct: etf.pct,
      };
    });
    const funds = basicRows
      .filter(Boolean)
      .sort((a, b) => b.size - a.size)
      .slice(0, n);
    const totalSize = funds.reduce((s, x) => s + x.size, 0);
    const floatCap = Number(index.floatCap);
    const currentClose = Number(index.price) || kline?.candles?.at(-1)?.c || null;
    const history = currentClose && kline?.candles
      ? kline.candles.slice(-130).map((c) => {
          const capAt = floatCap * (Number(c.c) / currentClose);
          return {
            d: c.d,
            close: round(c.c, 2),
            ratio: capAt > 0 ? round((totalSize / capAt) * 100, 3) : null,
          };
        }).filter((x) => x.ratio !== null)
      : [];
    return {
      indexName: index.name || '沪深300',
      indexCode: index.code,
      floatCap,
      floatCapYi: round(floatCap / 1e8, 1),
      fundCount: funds.length,
      totalSize,
      totalSizeYi: round(totalSize / 1e8, 1),
      ratio: round((totalSize / floatCap) * 100, 3),
      funds,
      history,
      date: overview.dataDate || shanghaiToday(),
      updatedAt: Date.now(),
      note: `头部 ${funds.length} 只纯沪深300 ETF 的基金规模合计，除以沪深300指数流通市值；曲线中的基金规模使用最新披露值，流通市值按指数收盘点位回溯。`,
    };
  });
}

// 「24H 热门美股」实时分时卡片的数量：与页面标题一致（12 只）。
const US_TOP_CARDS = 12;

async function getUSDashboard() {
  return cached('usdashboard', 30000, async () => {
    const clock = usTradingClock();
    const [indices, hot, distribution, sectorFlow] = await Promise.all([
      fetchQuoteList(['100.NDX', '100.NDX100', '100.SPX', '100.DJIA'], 'global').catch(() => []),
      getUSHotStocks().catch(() => ({ items: [], note: '' })),
      getUSDistribution().catch(() => null),
      getUSHotSectors().catch(() => null),
    ]);
    const hotItems = await enrichUSHotSessions(hot.items || []).catch(() => hot.items || []);
    // 把纳斯达克筛选器里的行业字段补到热门股上，取前 12 只作为分时卡片。
    const sectorMap = new Map();
    try {
      const universe = await getUsScreenerUniverse();
      for (const r of universe.rows) sectorMap.set(r.symbol, r);
    } catch { /* 行业信息不可用时不影响热门榜 */ }
    for (const item of hotItems) {
      const u = sectorMap.get(item.symbol);
      item.sector = u ? u.sector : '';
      item.sectorName = u ? usSectorLabel(u.sector) : '';
      item.industry = u ? u.industry : '';
    }
    // v2.32.0：夜盘快照由前端的 /api/us/minutes 分钟成交补（见 app.js renderUS），
    // 这里不重复拉 CNBC，避免 /api/us 被 12 个分时请求拖慢首屏。
    return {
      indices,
      hot: hotItems,
      topHot: hotItems.slice(0, US_TOP_CARDS),
      hotNote: hot.note || '',
      distribution,
      sectorFlow,
      sessions: getSessions().us,
      usBoard: {
        phase: clock.phase,
        label: usPhaseLabel(clock),
        day: clock.day,
        local: clock.local,
        postDay: usLatestPostDay(clock),
        windows: {
          night: '21:00–04:00',
          pre: '04:00–09:30',
          regular: '09:30–16:00',
          post: '16:00–20:00',
          all: '21:00–次日20:00',
        },
      },
      updatedAt: Date.now(),
      source: '东方财富 / 新浪财经 / CNBC / Nasdaq',
    };
  });
}

const KLINE_META = {
  '1.000001': '上证指数', '0.399001': '深证成指', '0.399006': '创业板指',
  '1.000688': '科创50', '0.899050': '北证50', '1.000300': '沪深300',
  '1.000016': '上证50', '1.000905': '中证500', '1.000852': '中证1000',
  '100.HSI': '恒生指数', '100.HSCEI': '国企指数', '124.HSTECH': '恒生科技指数', '100.N225': '日经225',
  '100.KS11': '韩国KOSPI', '100.TWII': '台湾加权', '100.GDAXI': '德国DAX30',
  '100.FTSE': '英国富时100', '100.FCHI': '法国CAC40', '100.SX5E': '欧洲斯托克50',
  '100.DJIA': '道琼斯', '100.SPX': '标普500', '100.NDX': '纳斯达克',
  '100.NDX100': '纳斯达克100', '100.TSX': '加拿大S&P/TSX', '100.AS51': '澳大利亚标普200',
  '100.SENSEX': '印度孟买SENSEX', '100.BVSP': '巴西BOVESPA', '100.XIN9': '富时中国A50',
  '100.UDI': '美元指数', '100.HSAHP': 'AH股溢价',
  '101.GC00Y': 'COMEX黄金', '101.SI00Y': 'COMEX白银', '101.HG00Y': 'COMEX铜',
  '102.CL00Y': 'NYMEX原油', '102.PL00Y': 'NYMEX铂金', '112.B00Y': '布伦特原油',
  '112.M00Y': '天然气', '122.XAU': '伦敦金', '122.XAG': '伦敦银',
  '104.CN00Y': '富时中国A50期货', '113.aum': '沪金主连', '113.agm': '沪银主连',
  '113.cum': '沪铜主连', '113.rbm': '螺纹钢主连', '118.AU9999': '黄金9999',
};

const TENCENT_KLINE = {
  '100.HSI': { symbol: 'hkHSI', endpoint: 'hkfqkline' },
  '124.HSTECH': { symbol: 'hkHSTECH', endpoint: 'hkfqkline' },
  '100.DJIA': { symbol: 'usDJI', endpoint: 'usfqkline' },
  '100.NDX': { symbol: 'usIXIC', endpoint: 'usfqkline' },
  '100.NDX100': { symbol: 'usNDX', endpoint: 'usfqkline' },
  '100.SPX': { symbol: 'usINX', endpoint: 'usfqkline' },
};

const SINA_FUTURES_KLINE = {
  '101.GC00Y': { symbol: 'GC', type: 'global' },
  '101.SI00Y': { symbol: 'SI', type: 'global' },
  '101.HG00Y': { symbol: 'HG', type: 'global' },
  '102.CL00Y': { symbol: 'CL', type: 'global' },
  '112.B00Y': { symbol: 'OIL', type: 'global' },
  '122.XAU': { symbol: 'XAU', type: 'global' },
  '122.XAG': { symbol: 'XAG', type: 'global' },
  '104.CN00Y': { symbol: 'CHA50CFD', type: 'global' },
};

async function fetchSinaText(url, timeout = 20000) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': EM_HEADERS['User-Agent'],
      Referer: 'https://finance.sina.com.cn/',
      Accept: '*/*',
    },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`新浪行情 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return new TextDecoder('gbk').decode(buf);
}

function parseJSONP(text) {
  const start = text.indexOf('([');
  const end = text.lastIndexOf('])');
  if (start < 0 || end < 0) throw new Error('新浪期货数据格式异常');
  return JSON.parse(text.slice(start + 1, end + 1));
}

function sinaAshareSymbol(secid) {
  const [market, code] = secid.split('.');
  if (market === '1') return `sh${code}`;
  if (market === '0') {
    if (/^[489]/.test(code)) return `bj${code}`;
    return `sz${code}`;
  }
  return null;
}

function buildCandles(rows, map) {
  const out = [];
  for (const row of rows) {
    const o = num(row[map.o]);
    const c = num(row[map.c]);
    const h = num(row[map.h]);
    const l = num(row[map.l]);
    if (![o, c, h, l].every(Number.isFinite)) continue;
    out.push({
      d: row[map.d],
      o,
      c,
      h,
      l,
      v: num(row[map.v]) || 0,
      a: map.a ? num(row[map.a]) : null,
    });
  }
  return finishCandles(out);
}

function finishCandles(candles) {
  for (let i = 0; i < candles.length; i += 1) {
    const c = candles[i];
    const prev = i > 0 ? candles[i - 1].c : c.o;
    c.change = prev ? c.c - prev : 0;
    c.pct = prev ? ((c.c - prev) / prev) * 100 : 0;
    c.amplitude = prev ? ((c.h - c.l) / prev) * 100 : 0;
    c.turnover = null;
  }
  return candles;
}

function isoWeekKey(dateStr) {
  const d = new Date(`${dateStr.slice(0, 10)}T12:00:00+08:00`);
  const target = new Date(d.valueOf());
  const dayNr = (d.getDay() + 6) % 7;
  target.setDate(target.getDate() - dayNr + 3);
  const firstThursday = new Date(target.getFullYear(), 0, 4);
  const diff = target - firstThursday;
  const week = 1 + Math.round(diff / 604800000);
  return `${target.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

function aggregateCandles(candles, period) {
  if (period !== 'week' && period !== 'month') return candles;
  const groups = new Map();
  for (const c of candles) {
    const key = period === 'week' ? isoWeekKey(c.d) : c.d.slice(0, 7);
    if (!groups.has(key)) {
      groups.set(key, { ...c });
    } else {
      const g = groups.get(key);
      g.c = c.c;
      g.h = Math.max(g.h, c.h);
      g.l = Math.min(g.l, c.l);
      g.v += c.v;
      g.a = g.a === null || c.a === null ? null : g.a + c.a;
      g.d = c.d;
    }
  }
  return finishCandles([...groups.values()]);
}

const collectWatchScores = require('./src/services/watch-scores').createWatchScores();
const { watchAdvice } = require('./src/services/watch-advice');
const { dailyPhase, createDailyHistory } = require('./src/services/ashare-history');
const fetchSohuDaily = createDailyHistory({ today: shanghaiToday, cached, codeOf: sohuAshareCode, build: buildCandles });

async function fetchTencentAshareLong(symbol, limit = 2600) {
  const now = new Date();
  const endYear = now.getFullYear();
  const startYear = endYear - 10;
  const ranges = [];
  for (let y = startYear; y <= endYear; y += 2) {
    ranges.push([`${y}-01-01`, `${Math.min(y + 1, endYear)}-12-31`]);
  }
  const batches = await mapLimit(ranges, 3, async ([start, end]) => {
    const param = `${symbol},day,${start},${end},1000,qfq`;
    const url = `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${encodeURIComponent(param)}`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/', Accept: '*/*' },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return [];
      const json = await res.json();
      const node = json?.data?.[symbol];
      return node?.qfqday || node?.day || [];
    } catch {
      return [];
    }
  });
  const map = new Map();
  for (const row of batches.flat()) {
    if (Array.isArray(row) && row[0]) map.set(String(row[0]), row);
  }
  const rows = [...map.values()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (!rows.length) throw new Error('未获取到 A 股长周期 K 线');
  return buildCandles(rows, { d: 0, o: 1, c: 2, h: 3, l: 4, v: 5 });
}

async function fetchAshareSina(secid, klt, limit, allowAdjusted = true, meta = {}) {
  meta.source = 'sina';
  const backup = hasAkBackup([101, 102, 103].includes(klt) ? 'kline' : 'minute')
    && akshare.seriesFor(secid, klt, limit, 0);
  const symbol = sinaAshareSymbol(secid);
  if (!symbol) throw new Error('不支持的 A 股代码');
  if ([101, 102, 103].includes(klt)) {
    try {
      const need = klt === 101 ? Math.min(limit, 500) : 500;
      const { candles: daily, collectedAt } = await fetchSohuDaily(secid, klt === 101 ? limit : Math.max(2600, limit),
        backup ? 5500 : Infinity);
      if (daily.length >= need) {
        meta.source = 'sohu';
        meta.collectedAt = collectedAt;
        if (klt === 101) return daily.slice(-limit);
        return aggregateCandles(daily, klt === 102 ? 'week' : 'month').slice(-limit);
      }
    } catch {
      // 搜狐历史失败时继续尝试腾讯，再回退新浪
    }
    // 腾讯长周期接口返回的是前复权价：用户选「不复权」时跳过它，避免口径被悄悄改掉。
    if (allowAdjusted) {
      try {
        const daily = await fetchTencentAshareLong(symbol, Math.max(2600, limit));
        if (daily.length >= 200) {
          meta.source = 'tencent';
          if (klt === 101) return daily.slice(-limit);
          const aggregated = aggregateCandles(daily, klt === 102 ? 'week' : 'month');
          return aggregated.slice(-limit);
        }
      } catch {
        // 腾讯长周期失败时回退到新浪的短周期日线
      }
    }
  }
  const scale = klt === 101 ? 240 : [60, 30, 15, 5, 1].includes(klt) ? klt : 240;
  // 日线第一根的涨幅、振幅也需要前收，计算完成后再裁去预热的一根。
  const need = klt === 102 ? Math.max(limit * 5, 300) : klt === 103 ? Math.max(limit * 22, 600)
    : klt === 101 ? limit + 1 : limit;
  const url =
    'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData' +
    `?symbol=${symbol}&scale=${scale}&ma=no&datalen=${Math.min(1000, need)}`;
  const text = await fetchSinaText(url, (backup || (klt === 101 && limit <= 250)) ? 3500 : 20000);
  let rows;
  try { rows = JSON.parse(text); } catch { throw new Error('新浪 K 线返回格式异常'); }
  if (!Array.isArray(rows) || !rows.length) throw new Error('未获取到 K 线数据');
  let candles = buildCandles(rows, { d: 'day', o: 'open', c: 'close', h: 'high', l: 'low', v: 'volume', a: 'amount' });
  if (klt === 1 && candles.length) {
    const lastDay = String(candles[candles.length - 1].d).slice(0, 10);
    candles = candles.filter((c) => String(c.d).slice(0, 10) === lastDay);
  }
  if (klt === 102) candles = aggregateCandles(candles, 'week');
  if (klt === 103) candles = aggregateCandles(candles, 'month');
  return candles.slice(-limit);
}

async function fetchTencentKline(secid, limit) {
  const conf = TENCENT_KLINE[secid];
  if (!conf) throw new Error('暂无该市场 K 线数据');
  // 指数没有复权概念，这里固定 qfq；保留参数位是为了与个股链路口径一致。
  const fqTag = 'qfq';
  const url =
    `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/${conf.endpoint}/get` +
    `?param=${conf.symbol},day,,,${Math.min(320, limit)},${fqTag}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/', Accept: '*/*' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`腾讯行情 HTTP ${res.status}`);
  const json = await res.json();
  const node = json?.data?.[conf.symbol];
  const rows = node?.day;
  if (!Array.isArray(rows) || !rows.length) throw new Error('暂无该市场 K 线数据');
  return buildCandles(rows, { d: 0, o: 1, c: 2, h: 3, l: 4, v: 5 }).slice(-limit);
}

let emKlineBlockedUntil = 0;
async function fetchEastmoneyKline(secid, klt = 101, limit = 200, fqt = 1) {
  const kltMap = { 1: 1, 5: 5, 15: 15, 30: 30, 60: 60, 101: 101, 102: 102, 103: 103 };
  // fqt：0 不复权 / 1 前复权 / 2 后复权（东财三种口径都支持，非法值按不复权处理）
  const fq = [0, 1, 2].includes(Number(fqt)) ? Number(fqt) : 0;
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    `?secid=${encodeURIComponent(secid)}&klt=${kltMap[klt] || 101}&fqt=${fq}` +
    '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61' +
    // 东财部分海外指数及外汇在没有 end 时返回 rc=102，日期上界不代表日线已经收盘。
    `&lmt=${Math.max(1, limit)}&end=20500101`;
  // 给备用源留出响应时间。明确限流时同一批自选不再逐只重试这个接口。
  const backup = hasAkBackup('kline') && akshare.seriesFor(secid, klt, limit, 0);
  if (backup && Date.now() < emKlineBlockedUntil) throw new Error('东财日线接口冷却中');
  let json;
  try {
    json = backup || (klt === 101 && limit <= 250 && fq === 0)
      ? await fetchJSON(url, 3500, 1) : await fetchJSON(url, 20000);
  } catch (err) {
    if (isUpstreamReset(err) || err.message === '上游返回 HTTP 429') emKlineBlockedUntil = Date.now() + 90000;
    throw err;
  }
  const rows = json?.data?.klines;
  if (!Array.isArray(rows) || !rows.length) throw new Error('未获取到 K 线数据');
  return buildCandles(rows.map((line) => String(line).split(',')), {
    d: 0, o: 1, c: 2, h: 3, l: 4, v: 5, a: 6,
  });
}

async function fetchSinaFuturesKline(secid, limit) {
  const conf = SINA_FUTURES_KLINE[secid];
  if (!conf) throw new Error('暂无该品种 K 线数据');
  const url = conf.type === 'domestic'
    ? `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_${conf.symbol}=/InnerFuturesNewService.getDailyKLine?symbol=${conf.symbol}`
    : `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_${conf.symbol}=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${conf.symbol}&_=${Date.now()}`;
  const text = await fetchSinaText(url, 25000);
  const rows = parseJSONP(text);
  if (!Array.isArray(rows) || !rows.length) throw new Error('暂无该品种 K 线数据');
  const global = conf.type === 'global';
  return buildCandles(rows, {
    d: global ? 'date' : 'd',
    o: global ? 'open' : 'o',
    c: global ? 'close' : 'c',
    h: global ? 'high' : 'h',
    l: global ? 'low' : 'l',
    v: global ? 'volume' : 'v',
  }).slice(-limit);
}

/* =========================================================
   金银分时（伦敦金 / 伦敦银 / 上海金）1 分钟明细
   新浪全球期货分钟线：07:00 起连续 1 分钟点，自带「均价」列（官方口径）；
   新浪内盘分钟线：沪金 / 沪银主连，带均价与持仓量；
   东财 trends2：上海金现货 Au99.99 的分钟点，夜盘 20:00 起可用，
   点数不足时退回沪金主连（清晰标注，二者存在基差）。
   ========================================================= */
const METAL_INTRADAY_DEFS = {
  XAU: { name: '伦敦金', unit: 'USD/oz', sinaType: 'global', sinaSymbol: 'XAU' },
  XAG: { name: '伦敦银', unit: 'USD/oz', sinaType: 'global', sinaSymbol: 'XAG' },
  AU9999: { name: '上海金', unit: 'CNY/g', eastmoneySecid: '118.AU9999', sinaType: 'inner', sinaSymbol: 'AU0' },
};

async function fetchSinaMinuteSeries(type, symbol) {
  const url = type === 'inner'
    ? 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_m=/InnerFuturesNewService.getMinLine' +
      `?symbol=${encodeURIComponent(symbol)}`
    : 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_m=/GlobalFuturesService.getGlobalFuturesMinLine' +
      `?symbol=${encodeURIComponent(symbol)}`;
  const text = await fetchSinaText(url, 20000);
  // 新浪 jsonp 两种写法：var _m=([...]) 与 var _m=({"minLine_1d":[...]})，统一取括号里的 JSON。
  const eq = text.lastIndexOf('=(');
  let raw = null;
  if (eq >= 0) {
    const close = text.lastIndexOf(')');
    if (close > eq + 2) raw = text.slice(eq + 2, close);
  }
  if (!raw) {
    const start = text.indexOf('([');
    const end = text.lastIndexOf('])');
    if (start >= 0 && end > start) raw = text.slice(start + 1, end + 1);
  }
  if (!raw) throw new Error('新浪分时返回格式异常');
  let rows;
  try { rows = JSON.parse(raw); } catch { throw new Error('新浪分时返回格式异常'); }
  if (rows && !Array.isArray(rows) && Array.isArray(rows.minLine_1d)) rows = rows.minLine_1d;
  if (!Array.isArray(rows) || !rows.length) throw new Error('新浪分时暂无数据');
  const points = [];
  let day = '';
  let preClose = null;
  for (const r of rows) {
    if (!Array.isArray(r) || !r.length) continue;
    if (type === 'inner') {
      const t = String(r[0] || '');
      const p = num(r[1]);
      if (r.length >= 7) {
        preClose = preClose === null ? num(r[5]) : preClose;
        day = day || String(r[6] || '').slice(0, 10);
      }
      if (!/^\d{2}:\d{2}$/.test(t) || p === null) continue;
      points.push({ t, p, avg: num(r[2]), v: num(r[3]) || 0, oi: num(r[4]) });
    } else if (r.length >= 10) {
      // 全球期货首行是表头：[日期, 昨收, 交易所, '', 时间, 价格, 量, '', 均价, 时间戳]
      day = day || String(r[0] || '').slice(0, 10);
      preClose = preClose === null ? num(r[1]) : preClose;
      const t = String(r[4] || '');
      const p = num(r[5]);
      if (!/^\d{2}:\d{2}$/.test(t) || p === null) continue;
      points.push({ t, p, avg: num(r[8]), v: num(r[6]) || 0 });
    } else {
      const t = String(r[0] || '');
      const p = num(r[1]);
      if (!/^\d{2}:\d{2}$/.test(t) || p === null) continue;
      points.push({ t, p, avg: num(r[4]), v: num(r[2]) || 0 });
    }
  }
  if (points.length < 2) throw new Error('新浪分时暂无数据');
  return { day: day || shanghaiToday(), preClose, points };
}

async function fetchEastmoneyTrends(secid, ndays = 1) {
  const url =
    'https://push2.eastmoney.com/api/qt/stock/trends2/get' +
    `?secid=${encodeURIComponent(secid)}` +
    '&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13' +
    `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=${ndays}&iscr=0&iscca=0`;
  const json = await fetchJSON(url, 15000);
  const data = json?.data;
  if (!data || !Array.isArray(data.trends) || data.trends.length < 2) {
    throw new Error(`${secid.split('.')[1] || secid} 暂无分时点`);
  }
  const points = [];
  let day = '';
  for (const line of data.trends) {
    const f = String(line).split(',');
    const stamp = String(f[0] || '');
    const p = num(f[2]);
    if (p === null) continue;
    day = day || stamp.slice(0, 10);
    points.push({ t: stamp.slice(11, 16), p, avg: num(f[7]), v: num(f[5]) || 0, a: num(f[6]) || 0 });
  }
  return { day: day || shanghaiToday(), preClose: num(data.preClose), points, name: data.name };
}

function buildMetalIntraday(code, def, got, source, sourceLabel, note = '') {
  const points = got.points || [];
  const prices = points.map((p) => p.p);
  const avgList = points.map((p) => (Number.isFinite(p.avg) && p.avg > 0 ? p.avg : null));
  const hasAvg = avgList.some((v) => v !== null);
  const preClose = Number.isFinite(Number(got.preClose)) && Number(got.preClose) > 0 ? Number(got.preClose) : null;
  const last = prices.length ? prices[prices.length - 1] : null;
  const candles = points.map((p) => ({
    d: `${got.day || '1970-01-01'} ${p.t}:00`,
    o: p.p,
    c: p.p,
    h: p.p,
    l: p.p,
    v: p.v || 0,
    a: Number.isFinite(p.a) && p.a > 0 ? p.a : (p.v ? p.p * p.v : 0),
  }));
  return {
    code,
    name: def.name,
    unit: def.unit,
    source,
    sourceLabel,
    note,
    day: got.day || '',
    preClose,
    first: prices[0] ?? null,
    last,
    high: prices.length ? round(Math.max(...prices), 3) : null,
    low: prices.length ? round(Math.min(...prices), 3) : null,
    avgLine: hasAvg ? avgList : null,
    change: preClose && last !== null ? round(last - preClose, 3) : null,
    pct: preClose && last !== null ? round(((last - preClose) / preClose) * 100, 2) : null,
    amplitude: preClose && prices.length
      ? round(((Math.max(...prices) - Math.min(...prices)) / preClose) * 100, 2)
      : null,
    volume: points.reduce((s, p) => s + (p.v || 0), 0),
    points: points.map((p) => [p.t, p.p]),
    candles,
    updatedAt: Date.now(),
  };
}

async function getMetalsIntraday(codes) {
  const wanted = (codes && codes.length ? codes : ['XAU', 'XAG', 'AU9999'])
    .map((c) => String(c || '').toUpperCase())
    .filter((c) => METAL_INTRADAY_DEFS[c]);
  const list = [...new Set(wanted)].slice(0, 4);
  return cached(`metals:${list.join(',')}`, 30000, async () => {
    const items = await mapLimit(list, 3, async (code) => {
      const def = METAL_INTRADAY_DEFS[code];
      const errors = [];
      if (def.eastmoneySecid) {
        try {
          const got = await fetchEastmoneyTrends(def.eastmoneySecid, 1);
          if (got.points.length >= 30) {
            return buildMetalIntraday(code, def, got, 'eastmoney', `${def.name} · 上海黄金交易所 Au99.99`);
          }
          errors.push('东财现货分时点不足');
        } catch (err) { errors.push(err.message); }
      }
      try {
        const got = await fetchSinaMinuteSeries(def.sinaType, def.sinaSymbol);
        const inner = def.sinaType === 'inner';
        return buildMetalIntraday(
          code, def, got, 'sina',
          inner ? `${def.name} · 沪金主连（上期所 1 分钟）` : `${def.name} · 1 分钟分时`,
          inner ? '上海金现货 Au99.99 的公开分钟线暂缺，图中为沪金主连（上期所），与现货存在基差。' : '',
        );
      } catch (err) { errors.push(err.message); }
      return {
        code, name: def.name, unit: def.unit,
        points: [], candles: [], error: errors.join(' / ') || '暂无分时数据',
        updatedAt: Date.now(),
      };
    });
    return { items, updatedAt: Date.now(), note: '分钟点来自新浪公开行情，可能有 1 分钟级延迟。' };
  });
}

function intradayPeriodLabel(period) {
  if (period === 1) return '1分钟分时';
  if (period === 5) return '5分钟分时';
  if (period === 15) return '15分钟分时';
  if (period === 30) return '30分钟分时';
  if (period === 60) return '60分钟分时';
  return '分时';
}

function calendarAgeDays(date) {
  const target = new Date(`${date}T12:00:00+08:00`).valueOf();
  const today = new Date(`${shanghaiToday()}T12:00:00+08:00`).valueOf();
  if (!Number.isFinite(target)) return 9999;
  return Math.max(0, Math.round((today - target) / 86400000));
}

async function fetchTencentDayMinute(symbol, date) {
  const url =
    'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/day/query' +
    `?code=${encodeURIComponent(symbol)}&date=${encodeURIComponent(date)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/', Accept: '*/*' },
    signal: AbortSignal.timeout(hasAkBackup('minute') ? 3000 : 20000),
  });
  if (!res.ok) throw new Error(`腾讯分时 HTTP ${res.status}`);
  const json = await res.json();
  const node = json?.data?.[symbol];
  const target = String(date).replace(/-/g, '');
  const rows = Array.isArray(node?.data)
    ? node.data
        .filter((block) => String(block?.date || '') === target)
        .flatMap((block) => (Array.isArray(block?.data) ? block.data : []))
    : [];
  let prevVol = 0;
  let prevAmount = 0;
  const candles = [];
  for (const line of rows) {
    const parts = String(line).trim().split(/\s+/);
    if (parts.length < 3) continue;
    const t = parts[0];
    const price = num(parts[1]);
    const cumVol = num(parts[2]) || 0;
    const cumAmount = num(parts[3]) || 0;
    if (price === null) continue;
    const time = `${t.slice(0, 2)}:${t.slice(2, 4)}`;
    const volume = Math.max(0, cumVol - prevVol);
    const amount = Math.max(0, cumAmount - prevAmount);
    prevVol = cumVol;
    prevAmount = cumAmount;
    candles.push({
      d: `${date} ${time}:00`,
      o: price, c: price, h: price, l: price,
      v: volume, a: amount,
      change: null, pct: null, amplitude: null, turnover: null,
    });
  }
  return { candles, qt: node?.qt?.[symbol] || null };
}

async function fetchEastmoneyMinute(secid, date, period) {
  const compact = date.replace(/-/g, '');
  const url =
    'https://push2his.eastmoney.com/api/qt/stock/kline/get' +
    `?secid=${encodeURIComponent(secid)}` +
    '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58' +
    `&klt=${period}&fqt=0&beg=${compact}&end=${compact}&lmt=1000`;
  const json = hasAkBackup('minute') ? await fetchJSON(url, 3000, 1) : await fetchJSON(url, 20000);
  const rows = json?.data?.klines;
  if (!Array.isArray(rows)) return [];
  const candles = [];
  for (const line of rows) {
    const p = String(line).split(',');
    if (p.length < 6) continue;
    const time = String(p[0]);
    if (time.slice(0, 10) !== date) continue;
    const o = num(p[1]);
    const c = num(p[2]);
    const h = num(p[3]);
    const l = num(p[4]);
    if ([o, c, h, l].some((v) => v === null)) continue;
    candles.push({
      d: `${time}:00`,
      o, c, h, l,
      v: num(p[5]) || 0,
      a: num(p[6]),
      change: null, pct: null, amplitude: null, turnover: null,
    });
  }
  return candles;
}

async function fetchSinaMinute(symbol, date, scale) {
  const url =
    'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData' +
    `?symbol=${encodeURIComponent(symbol)}&scale=${scale}&ma=no&datalen=1023`;
  const text = await fetchSinaText(url, hasAkBackup('minute') ? 2500 : 25000);
  let rows;
  try { rows = JSON.parse(text); } catch { throw new Error('新浪分时返回格式异常'); }
  if (!Array.isArray(rows)) return [];
  const candles = [];
  for (const r of rows) {
    const day = String(r?.day || '');
    if (day.slice(0, 10) !== date) continue;
    const o = num(r.open);
    const c = num(r.close);
    const h = num(r.high);
    const l = num(r.low);
    if ([o, c, h, l].some((v) => v === null)) continue;
    candles.push({
      d: day.length === 16 ? `${day}:00` : day,
      o, c, h, l,
      v: num(r.volume) || 0,
      a: num(r.amount),
      change: null, pct: null, amplitude: null, turnover: null,
    });
  }
  return candles;
}

async function fetchIntradayDaily(secid, age) {
  try {
    if (hasAkBackup('kline') && akshare.seriesFor(secid, 101, 40, 0)) {
      const daily = await getKline(secid, 101, Math.min(1000, age + 40), 0);
      if (daily.stale) return [];
      // 日线摘要用元，只有搜狐的成交额需要从万元还原。
      return daily.candles.map(c => ({ ...c, a: c.a == null ? null : c.a * (daily.source === 'sohu' ? 10000 : 1) }));
    }
    const meta = {};
    const bars = await fetchAshareSina(secid, 101, 3000, true, meta);
    return bars.map(c => ({ ...c, a: c.a == null ? null : c.a * (meta.source === 'sohu' ? 10000 : 1) }));
  } catch {
    return [];
  }
}

function buildIntradayResult({ secid, date, period, candles, daily, fallbackPreClose, source }) {
  const dayIndex = daily.findIndex((c) => String(c.d).slice(0, 10) === date);
  const prev = dayIndex > 0 ? daily[dayIndex - 1] : null;
  const preClose = prev ? Number(prev.c) : (Number.isFinite(Number(fallbackPreClose)) ? Number(fallbackPreClose) : null);
  const first = Number(candles[0].c);
  const last = Number(candles[candles.length - 1].c);
  const change = preClose ? last - preClose : null;
  const pct = preClose ? (change / preClose) * 100 : null;
  const points = candles.map((c) => ({ t: String(c.d).slice(11, 16), p: c.c }));
  return {
    secid,
    date,
    name: KLINE_META[secid] || '',
    period,
    periodLabel: intradayPeriodLabel(period),
    points,
    candles,
    preClose,
    first,
    last,
    change: change === null ? null : round(change, 2),
    pct: pct === null ? null : round(pct, 2),
    updatedAt: Date.now(),
    source,
  };
}

async function getIntraday(secid, date) {
  const symbol = sinaAshareSymbol(secid);
  if (!symbol) throw new Error('不支持的 A 股代码');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) throw new Error('日期格式应为 YYYY-MM-DD');
  const key = `intraday:${secid}:${date}`;
  const ttl = date === shanghaiToday() ? 30000 : 3600000;
  return cached(key, ttl, async () => {
    const age = calendarAgeDays(date);
    const daily = fetchIntradayDaily(secid, age);
    const attempts = [];
    if (age <= 8) {
      attempts.push({ period: 1, source: 'tencent', run: async () => {
        const { candles, qt } = await fetchTencentDayMinute(symbol, date);
        return { candles, preClose: num(qt?.[4]) };
      } });
    }
    if (age <= 30) {
      attempts.push({ period: 5, source: 'eastmoney', run: async () => ({ candles: await fetchEastmoneyMinute(secid, date, 5) }) });
    }
    if (age <= 45) {
      attempts.push({ period: 5, source: 'sina', run: async () => ({ candles: await fetchSinaMinute(symbol, date, 5) }) });
    }
    if (age <= 120) {
      attempts.push({ period: 15, source: 'sina', run: async () => ({ candles: await fetchSinaMinute(symbol, date, 15) }) });
    }
    if (age <= 220) {
      attempts.push({ period: 30, source: 'sina', run: async () => ({ candles: await fetchSinaMinute(symbol, date, 30) }) });
    }
    if (age <= 430) {
      attempts.push({ period: 60, source: 'sina', run: async () => ({ candles: await fetchSinaMinute(symbol, date, 60) }) });
    }
    let lastError = null;
    // AKShare 的新浪接口最多返回约 1970 根，只接受指定日期的真实分钟线。
    const period = age <= 45 ? 5 : age <= 120 ? 15 : age <= 220 ? 30 : 60;
    try {
      const data = await runBuiltinSource('minute', [secid, period, 1970, 0, date], async () => {
        for (const attempt of attempts) {
          try {
            const got = await attempt.run();
            if (got.candles?.length >= 2) return { ...got, period: attempt.period, source: attempt.source };
          } catch (err) { lastError = err; }
        }
        throw lastError || new Error('指定日期暂无分钟数据');
      });
      return {
        ...buildIntradayResult({ secid, date, period: data.period || period, candles: data.candles,
          daily: await daily, fallbackPreClose: data.preClose, source: data.source }),
        ...(data.akshareInterface ? { akshareInterface: data.akshareInterface } : {}),
      };
    } catch (err) { lastError = err; }
    const summary = await daily;
    const dayIndex = summary.findIndex((c) => String(c.d).slice(0, 10) === date);
    if (dayIndex >= 0) {
      const row = summary[dayIndex];
      const prev = dayIndex > 0 ? summary[dayIndex - 1] : null;
      const preClose = prev ? Number(prev.c) : Number(row.o);
      const pct = preClose ? ((Number(row.c) - preClose) / preClose) * 100 : null;
      return {
        secid,
        date,
        name: KLINE_META[secid] || '',
        period: 'day',
        periodLabel: '日线摘要',
        points: [
          { t: '09:30', p: row.o },
          { t: '15:00', p: row.c },
        ],
        candles: [{ ...row, change: null, pct: null, amplitude: null, turnover: null }],
        preClose,
        first: Number(row.o),
        last: Number(row.c),
        change: Number(row.c) - preClose,
        pct: round(pct, 2),
        high: Number(row.h),
        low: Number(row.l),
        volume: row.v,
        amount: row.a,
        updatedAt: Date.now(),
        source: 'daily',
        note: '免费分钟数据最多回溯约 1 年，该日期展示日线摘要。',
      };
    }
    throw new Error(lastError ? `未获取到 ${date} 的分时数据` : `未找到 ${date} 的行情数据，请选择交易日`);
  });
}

async function getIndexCompare(days = 250) {
  const n = Math.max(30, Math.min(500, Number(days) || 250));
  return cached(`indexcompare:${n}`, 300000, async () => {
    const defs = [
      ['1.000001', '上证指数'],
      ['0.399001', '深证成指'],
      ['0.399006', '创业板指'],
      ['1.000300', '沪深300'],
      ['1.000688', '科创50'],
    ];
    const series = await mapLimit(defs, 3, async ([secid, name]) => {
      const k = await getKline(secid, 101, n).catch(() => null);
      if (!k || !Array.isArray(k.candles) || k.candles.length < 2) return null;
      const base = Number(k.candles[0].c);
      if (!base) return null;
      const lastCandle = k.candles[k.candles.length - 1];
      const closes = k.candles.map((c) => Number(c.c)).filter((v) => Number.isFinite(v));
      return {
        secid,
        code: k.code || secid.split('.')[1],
        name,
        first: round(base, 2),
        last: round(Number(lastCandle.c), 2),
        dayPct: Number.isFinite(lastCandle.pct) ? round(lastCandle.pct, 2) : null,
        changePct: round(((Number(lastCandle.c) - base) / base) * 100, 2),
        high: round(Math.max(...closes), 2),
        low: round(Math.min(...closes), 2),
        data: k.candles.map((c) => [c.d, round(Number(c.c), 2)]),
      };
    });
    return {
      items: series.filter(Boolean),
      days: n,
      updatedAt: Date.now(),
      note: '五大指数各自独立坐标展示近一年走势，避免高波动指数压缩其他指数。',
    };
  });
}

// 分时 K 线的「昨收」基准：不能拿倒数第二根分钟线充数（那是 14:59 的收盘价），
// 否则早盘下跌、午后拉回时整条曲线的红绿会跟顶部涨跌幅对不上。
async function resolveIntradayPreClose(secid, date) {
  try {
    const ov = await getOverview();
    const pool = [
      ...(ov.cn || []), ...(ov.global || []),
      ...(ov.commodities || []), ...(ov.fx || []),
    ];
    const hit = pool.find((q) => q && q.secid === secid);
    if (hit && Number.isFinite(Number(hit.prevClose)) && Number(hit.prevClose) > 0) {
      return Number(hit.prevClose);
    }
  } catch { /* 快照不可用时回退到日线 */ }
  try {
    const daily = await getKline(secid, 101, 40);
    const prior = (daily.candles || []).filter((c) => String(c.d).slice(0, 10) < date);
    const prev = prior[prior.length - 1];
    if (prev && Number.isFinite(Number(prev.c))) return Number(prev.c);
  } catch { /* 日线也不可用时返回 null，前端会退回快照昨收 */ }
  return null;
}

/* =========================================================
   A股指数多周期涨跌（近1周 / 1月 / 3月 / 6月）
   用日线收盘价做「N 个交易日前收盘 → 最新收盘」的区间涨跌幅，
   与行情终端里的「阶段涨幅」口径一致，避免按自然日算错交易日。
   ========================================================= */
const A_PERIOD_DEFS = [
  { key: 'w1', label: '近1周', days: 5 },
  { key: 'm1', label: '近1月', days: 20 },
  { key: 'm3', label: '近3月', days: 60 },
  { key: 'm6', label: '近6月', days: 120 },
];

const A_PERIOD_INDICES = [
  ['1.000001', '上证指数'],
  ['0.399001', '深证成指'],
  ['0.399006', '创业板指'],
  ['1.000688', '科创50'],
  ['1.000300', '沪深300'],
  ['1.000016', '上证50'],
  ['1.000905', '中证500'],
  ['1.000852', '中证1000'],
  ['0.899050', '北证50'],
];

async function getIndexPeriods() {
  return cached('indexperiods', 180000, async () => {
    const need = Math.max(...A_PERIOD_DEFS.map((p) => p.days)) + 60;
    const items = await mapLimit(A_PERIOD_INDICES, 3, async ([secid, name]) => {
      const k = await getKline(secid, 101, need).catch(() => null);
      const candles = (k && Array.isArray(k.candles)) ? k.candles : [];
      if (candles.length < 22) return null;
      const lastCandle = candles[candles.length - 1];
      const lastClose = Number(lastCandle.c);
      const prevClose = Number(candles[candles.length - 2].c);
      if (!Number.isFinite(lastClose) || lastClose <= 0) return null;
      const pctOf = (base) => (Number.isFinite(base) && base > 0
        ? round(((lastClose - base) / base) * 100, 2)
        : null);
      const periods = {};
      const bases = {};
      for (const p of A_PERIOD_DEFS) {
        const idx = candles.length - 1 - p.days;
        const base = idx >= 0 ? Number(candles[idx].c) : null;
        bases[p.key] = Number.isFinite(base) ? round(base, 2) : null;
        periods[p.key] = pctOf(base);
      }
      return {
        secid,
        code: k.code || secid.split('.')[1],
        name: k.name || name,
        close: round(lastClose, 2),
        date: String(lastCandle.d).slice(0, 10),
        todayPct: pctOf(prevClose),
        periods,
        bases,
      };
    });
    const rows = items.filter(Boolean);
    if (!rows.length) throw new Error('暂未获取到指数多周期数据');
    const avg = (key) => {
      const vals = rows.map((r) => r.periods[key]).filter((v) => Number.isFinite(v));
      return vals.length ? round(vals.reduce((s, v) => s + v, 0) / vals.length, 2) : null;
    };
    return {
      items: rows,
      periods: A_PERIOD_DEFS,
      average: Object.fromEntries(A_PERIOD_DEFS.map((p) => [p.key, avg(p.key)])),
      upCount: Object.fromEntries(A_PERIOD_DEFS.map((p) => [p.key, rows.filter((r) => Number(r.periods[p.key]) > 0).length])),
      total: rows.length,
      updatedAt: Date.now(),
      note: '区间涨跌按交易日计：近1周=5个交易日，1月=20，3月=60，6月=120；基准为对应交易日的收盘点位。',
    };
  });
}

/**
 * 腾讯复权 K 线（前复权 qfq / 后复权 hfq）。
 * 东财 push2his 在部分网络会返回 rc:102 / data:null（本项目即如此），
 * 这时用腾讯 web.ifzq.gtimg.cn 的 fqkline 兜底，仍然能拿到真正的复权序列。
 */
async function fetchAshareTencentAdjusted(secid, klt, limit, fqt) {
  const symbol = sinaAshareSymbol(secid);
  if (!symbol) throw new Error('不支持的 A 股代码');
  const tag = fqt === 2 ? 'hfq' : 'qfq';
  const key = tag === 'hfq' ? 'hfqday' : 'qfqday';
  const need = klt === 102 ? Math.max(limit * 5, 600) : klt === 103 ? Math.max(limit * 22, 900) : Math.max(limit, 320);
  const param = `${symbol},day,,,${Math.min(need, 640)},${tag}`;
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(param)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/', Accept: '*/*' },
    signal: AbortSignal.timeout(hasAkBackup('kline') ? 5000 : 20000),
  });
  if (!res.ok) throw new Error(`腾讯复权 K 线 HTTP ${res.status}`);
  const json = await res.json();
  const node = json && json.data ? json.data[symbol] : null;
  const rows = node ? node[key] : null;
  if (!Array.isArray(rows) || !rows.length) throw new Error('暂无该股复权 K 线数据');
  let candles = buildCandles(rows, { d: 0, o: 1, c: 2, h: 3, l: 4, v: 5 });
  if (klt === 102) candles = aggregateCandles(candles, 'week');
  if (klt === 103) candles = aggregateCandles(candles, 'month');
  return candles.slice(-limit);
}

/**
 * A 股 K 线的复权调度：
 *   fqt=1/2（前复权 / 后复权）→ 先试东方财富（三种口径齐全），
 *                              再用腾讯 qfq/hfq 兜底（东财在部分网络不可用时仍能拿到真复权价），
 *                              备用复权链路也失败才回退未复权，fqtApplied=false；
 *   fqt=0（不复权）→ 优先搜狐 / 新浪（本身不复权），失败回退东财 fqt=0；
 *   分钟级 K 线没有复权概念，直接走原链路。
 */
async function fetchAshareKline(secid, klt, limit, fqt) {
  const minute = [1, 5, 15, 30, 60].includes(klt);
  const load = (adjust) => runBuiltinSource(minute ? 'minute' : 'kline', [secid, klt, limit, adjust],
    () => fetchNativeAshareKline(secid, klt, limit, adjust));
  if (!fqt || minute) return load(fqt);
  try { return await load(fqt); }
  catch {
    const raw = await load(0);
    return { ...raw, fqtApplied: false };
  }
}

async function fetchNativeAshareKline(secid, klt, limit, fqt) {
  const meta = {};
  const minute = [1, 5, 15, 30, 60].includes(klt);
  if (minute) {
    const candles = await fetchAshareSina(secid, klt, limit, false, meta);
    return { candles, source: meta.source, collectedAt: meta.collectedAt, fqtApplied: true };
  }
  if (fqt === 0) {
    try {
      const candles = await fetchAshareSina(secid, klt, limit, false, meta);
      if (candles && candles.length >= Math.min(limit, 30)) return { candles, source: meta.source, collectedAt: meta.collectedAt, fqtApplied: true };
    } catch {
      // 未复权链路失败时回退东财 fqt=0
    }
    const candles = await fetchEastmoneyKline(secid, klt, limit, 0);
    return { candles, source: 'eastmoney', fqtApplied: true };
  }
  try {
    const candles = await fetchEastmoneyKline(secid, klt, limit, fqt);
    if (candles && candles.length) return { candles, source: 'eastmoney', fqtApplied: true };
  } catch {
    // 东财不可用时继续走腾讯复权
  }
  const candles = await fetchAshareTencentAdjusted(secid, klt, limit, fqt);
  return { candles, source: 'tencent-fq', fqtApplied: true };
}

/**
 * A 股指数 secid 判定：市场前缀 1 + 000xxx（上证 / 沪深300 / 科创50），
 * 或市场前缀 0 + 399xxx / 899xxx（深证 / 创业板 / 北证50）。
 * 指数没有复权概念，前端要据此显示「该标的无复权概念」而不是「暂无复权序列」。
 */
function isAshareIndexSecid(secid) {
  const m = /^([01])\.(\d{6})$/.exec(String(secid));
  if (!m) return false;
  const market = m[1];
  const code = m[2];
  if (market === '1') return /^000\d{3}$/.test(code);
  return /^(399|899)\d{3}$/.test(code);
}

async function getKline(secid, klt = 101, limit = 160, fqt = 0) {
  const fq = [0, 1, 2].includes(Number(fqt)) ? Number(fqt) : 0;
  // 复权口径必须进缓存 key，否则切换复权会命中另一口径的缓存。
  const requestedAt = Date.now();
  const phase = klt === 101 ? ':' + dailyPhase(shanghaiToday(), requestedAt) : '';
  const key = `kline:${secid}:${klt}:${limit}:fq${fq}${phase}`;
  // 当天分时是「实时」视图，缓存必须足够短，否则用户看到的是一分钟前的曲线。
  const ttl = klt === 1 ? 12000 : klt === 5 || klt === 15 || klt === 30 || klt === 60 ? 60000 : 180000;
  return cached(key, ttl, async () => {
    let candles;
    let source = 'sina';
    let collectedAt = requestedAt;
    let fqtApplied = true;
    let fqtApplicable = true;
    let akshareInterface;
    if (SINA_FUTURES_KLINE[secid]) {
      candles = await fetchSinaFuturesKline(secid, limit);
      source = 'sina-futures';
      fqtApplied = fq === 0;
      fqtApplicable = false; // 期货没有复权概念
    } else if (TENCENT_KLINE[secid]) {
      const res = await runBuiltinSource('kline', [secid, klt, limit, 0], async () =>
        ({ candles: await fetchTencentKline(secid, limit), source: 'tencent' }));
      candles = res.candles;
      source = res.source;
      akshareInterface = res.akshareInterface;
      collectedAt = res.collectedAt || requestedAt;
      fqtApplicable = false; // 海外指数没有复权概念
    } else if (/^\d+\.\d{6}$/.test(secid)) {
      const res = await fetchAshareKline(secid, klt, limit, fq);
      akshareInterface = res.akshareInterface;
      candles = res.candles;
      source = res.source;
      collectedAt = res.collectedAt || requestedAt;
      fqtApplied = res.fqtApplied;
      fqtApplicable = !isAshareIndexSecid(secid);
    } else {
      candles = await fetchEastmoneyKline(secid, klt, limit, fq);
      source = 'eastmoney';
    }
    if (!candles || !candles.length) throw new Error('未获取到 K 线数据');
    const metaName = KLINE_META[secid] || '';
    const last = candles[candles.length - 1];
    const intradayBars = [1, 5, 15, 30, 60].includes(klt);
    const sameSessionDay = intradayBars && candles.length > 1
      && String(candles[0].d).slice(0, 10) === String(last.d).slice(0, 10);
    let preClose;
    if (sameSessionDay) {
      preClose = await resolveIntradayPreClose(secid, String(last.d).slice(0, 10));
      if (!Number.isFinite(Number(preClose)) || Number(preClose) <= 0) {
        // 当前分钟开盘价不能充当昨收。留空让图表优先使用快照中的昨收，仍缺报时省略百分比。
        preClose = null;
      }
    } else {
      preClose = candles.length > 1 ? candles[candles.length - 2].c : last.o;
    }
    return {
      secid,
      code: secid.split('.')[1] || secid,
      name: metaName,
      decimal: 2,
      preClose,
      candles,
      series: computeSeries(candles),
      updatedAt: collectedAt,
      source,
      ...(akshareInterface ? { akshareInterface } : {}),
      fqt: fq,
      fqtApplied,
      fqtApplicable,
    };
  });
}

function normalizeSector(d) {
  return {
    code: d.f12,
    name: d.f14 || '',
    price: num(d.f2),
    pct: num(d.f3),
    amount: num(d.f6),
    amountYi: num(d.f6) === null ? null : round(num(d.f6) / 1e8, 1),
    mktCapYi: num(d.f20) === null ? null : round(num(d.f20) / 1e8, 1),
    main: num(d.f62) === null ? 0 : round(num(d.f62) / 1e8, 2),
    mainPct: num(d.f184),
    super: num(d.f66) === null ? 0 : round(num(d.f66) / 1e8, 2),
    large: num(d.f72) === null ? 0 : round(num(d.f72) / 1e8, 2),
    medium: num(d.f78) === null ? 0 : round(num(d.f78) / 1e8, 2),
    small: num(d.f84) === null ? 0 : round(num(d.f84) / 1e8, 2),
    up: num(d.f104),
    down: num(d.f105),
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const BOARDS_FILE = path.join(__dirname, 'data', 'boards.json');
let boardsCache = null;

async function getBoards() {
  if (boardsCache) return boardsCache;
  try {
    boardsCache = JSON.parse(fs.readFileSync(BOARDS_FILE, 'utf8'));
    return boardsCache;
  } catch { /* 文件缺失时从东方财富页面解析 */ }
  const html = await (await fetch('https://data.eastmoney.com/bkzj/hy.html', {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://data.eastmoney.com/' },
    signal: AbortSignal.timeout(15000),
  })).text();
  const parts = html.split(/<div class="pop-cont"/).slice(1);
  const keys = ['industry', 'concept', 'region'];
  const parsed = { updatedAt: new Date().toISOString() };
  parts.forEach((part, i) => {
    const section = part.split('</div>')[0];
    parsed[keys[i]] = [...section.matchAll(/<a href="\/bkzj\/(BK\d+)\.html">([^<]+)<\/a>/g)]
      .map((m) => ({ code: m[1], name: m[2] }));
  });
  boardsCache = parsed;
  try {
    fs.mkdirSync(path.dirname(BOARDS_FILE), { recursive: true });
    fs.writeFileSync(BOARDS_FILE, JSON.stringify(parsed, null, 2));
  } catch { /* 忽略写入失败 */ }
  return parsed;
}

async function fetchBoardQuotes(secids) {
  const unique = [...new Set(secids)];
  const chunks = [];
  for (let i = 0; i < unique.length; i += 50) chunks.push(unique.slice(i, i + 50));
  const responses = await mapLimit(chunks, 3, async (chunk) => {
    const fields = 'f2,f3,f6,f12,f13,f14,f20,f62,f66,f69,f72,f75,f78,f81,f84,f87,f104,f105,f184';
    const url =
      'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=' +
      fields +
      `&secids=${chunk.join(',')}`;
    return fetchJSON(url);
  });
  const map = new Map();
  for (const json of responses) {
    for (const d of json?.data?.diff || []) map.set(`${d.f13}.${d.f12}`, normalizeSector(d));
  }
  return unique.map((id) => map.get(id)).filter(Boolean);
}

async function getSectors(type = 'industry') {
  return cached(`sectors:${type}`, 45000, async () => {
    const { data, source } = await runSource('sectors', [type]);
    // v2.33.0：把口径与数据源显式带出去。站内有三套「板块资金」（今日榜 / 多周期 / 板块确认），
    // 排序与样本范围不同，不标注的话用户会以为数字对不上是 bug。
    return {
      ...data,
      updatedAt: Date.now(),
      caliber: {
        kind: 'today',
        label: '今日主力净流入排行（按主力净额排序）',
        sample: '行业 / 概念全量板块',
        provider: source || '',
      },
    };
  });
}

/* =========================================================
   板块资金 · 多周期
   今日 / 近3日 / 近5日 / 近2周 / 近1月 的热门板块排行，
   并给出「当前周期 vs 上一等长周期」的 TOP10 对比数据。
   ========================================================= */
const SECTOR_FS = { industry: 'm:90+t:2', concept: 'm:90+t:3' };
const SECTOR_PERIODS = {
  today: { label: '今日', stat: 1, days: 1, mainField: 'f62', mainPctField: 'f184', pctField: 'f3', main: 'f62' },
  '3d': { label: '近3日', stat: 3, days: 3, mainField: 'f267', mainPctField: 'f268', pctField: 'f127', main: 'f267' },
  '5d': { label: '近5日', stat: 5, days: 5, mainField: 'f164', mainPctField: 'f165', pctField: 'f109', main: 'f164' },
  '10d': { label: '近2周', stat: 10, days: 10, mainField: 'f174', mainPctField: 'f175', pctField: 'f160', main: 'f174' },
  '20d': { label: '近1月', stat: 20, days: 20, mainField: 'f178', mainPctField: 'f179', pctField: 'f161', main: 'f178' },
};

function sectorPeriodConf(period) {
  return SECTOR_PERIODS[period] || SECTOR_PERIODS.today;
}

// 东财板块接口被限流时的熔断时间点，避免每个周期各自等满超时。
let emClistBlockedUntil = 0;
let boardFlowBlockedUntil = 0;

const EM_SECTOR_FIELDS =
  'f2,f3,f6,f12,f13,f14,f20,f62,f104,f105,f184,f267,f268,f127,f164,f165,f109,f174,f175,f160,f161,f178,f179';

function parseSectorFlowRow(d, conf) {
  const main = num(d[conf.mainField]);
  const pct = num(d[conf.pctField]);
  const mainPct = num(d[conf.mainPctField]);
  return {
    code: String(d.f12),
    name: String(d.f14 || ''),
    price: num(d.f2),
    pct: pct === null ? num(d.f3) : pct,
    main: main === null ? null : round(main / 1e8, 2),
    mainPct: mainPct === null ? num(d.f184) : mainPct,
    amountYi: num(d.f6) === null ? null : round(num(d.f6) / 1e8, 1),
    up: num(d.f104),
    down: num(d.f105),
  };
}

/** 用板块清单批量取快照：一次拿回今日 / 3日 / 5日 / 10日等多周期字段，覆盖全部板块。 */
async function fetchEmSectorUlist(type) {
  if (Date.now() < emClistBlockedUntil) throw new Error('东方财富板块资金接口暂不可用');
  const boards = await getBoards();
  const list = type === 'concept'
    ? boards.concept || []
    : (boards.industry || []).filter((b) => !/[ⅡⅢ]$/.test(b.name));
  if (!list.length) throw new Error('缺少板块清单缓存');
  const chunks = [];
  for (let i = 0; i < list.length; i += 50) chunks.push(list.slice(i, i + 50));
  let batches;
  try {
    batches = await mapLimit(chunks, 3, (part) => {
      const url =
        'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=' +
        EM_SECTOR_FIELDS +
        `&secids=${part.map((b) => `90.${b.code}`).join(',')}`;
      return fetchJSON(url, 9000, 2);
    });
  } catch (err) {
    emClistBlockedUntil = Date.now() + 90000;
    throw err;
  }
  const map = new Map();
  for (const json of batches) {
    for (const d of json?.data?.diff || []) map.set(String(d.f12), d);
  }
  if (!map.size) throw new Error('板块资金榜暂不可用');
  return map;
}

async function fetchEmSectorFlowRank(type, conf) {
  // 一批快照已包含各个周期，切换周期时共享请求，拒绝把过期快照当成本期数据。
  const rows = await cached('sectorulist:' + type, 60000, () => fetchEmSectorUlist(type));
  if (rows.stale) throw new Error('板块快照已过期');
  const items = [...rows.values()]
    .map((d) => parseSectorFlowRow(d, conf))
    .filter((x) => x.name && x.main !== null);
  if (items.length) return items;

  // ulist 不带该周期字段时，退回 clist 的 stat 排行接口。
  const fields = EM_SECTOR_FIELDS;
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=500&po=1&np=1&fltt=2&invt=2' +
    `&fid=${conf.mainField}&fs=${SECTOR_FS[type]}&stat=${conf.stat}&fields=${fields}`;
  let json;
  try {
    json = await fetchJSON(url, 9000, 2);
  } catch (err) {
    emClistBlockedUntil = Date.now() + 90000;
    throw err;
  }
  const diff = json?.data?.diff;
  const list = Array.isArray(diff) ? diff : Object.values(diff || {});
  return list
    .map((d) => parseSectorFlowRow(d, conf))
    .filter((x) => x.name && x.main !== null);
}

/** 单个板块的每日主力净额历史（东财资金流日线），单位亿元。 */
async function fetchBoardFlowHistory(code, days = 60) {
  if (Date.now() < boardFlowBlockedUntil) throw new Error('板块资金历史暂不可用');
  const key = `boardflow:${code}:${days}`;
  return cached(key, 30 * 60 * 1000, async () => {
    const url =
      'https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get' +
      `?lmt=${days}&klt=101&secid=90.${encodeURIComponent(code)}&fields1=f1,f2,f3,f7` +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
    let json;
    try {
      json = await fetchJSON(url, 8000, 2);
    } catch (err) {
      boardFlowBlockedUntil = Date.now() + 120000;
      throw err;
    }
    const lines = json?.data?.klines;
    if (!Array.isArray(lines) || !lines.length) throw new Error('板块资金历史暂不可用');
    return lines
      .map((line) => {
        const p = String(line).split(',');
        const main = num(p[1]);
        if (main === null) return null;
        return { date: p[0], mainYi: round(main / 1e8, 2), mainPct: num(p[6]) };
      })
      .filter(Boolean);
  });
}

function sumArray(list) {
  return list.reduce((s, v) => s + (Number.isFinite(Number(v)) ? Number(v) : 0), 0);
}

async function getSectorPeriod(type = 'industry', period = 'today') {
  const t = SECTOR_FS[type] ? type : 'industry';
  const conf = sectorPeriodConf(period);
  return cached(`sectorperiod:${t}:${period}`, 60000, async () => {
    let items = [];
    let source = 'eastmoney';
    let sampleLimited = false;
    let fallbackNote = '';
    try {
      const result = await runBuiltinSource('sectorPeriod', [t, conf.days], async () => {
        try { return { items: await fetchEmSectorFlowRank(t, conf), source: 'eastmoney' }; }
        catch (err) {
          if (period !== 'today') throw err;
          // 今日榜优先复用行情页已有的备用结果，避免另拉一套板块分类。
          const base = await getSectors(t);
          if (base.stale) throw err;
          return { source: base.source || 'sina',
            items: (base.items || []).filter(x => Number.isFinite(x.main)),
            note: '今日视图使用板块行情来源，历史对比图暂缺。' };
        }
      });
      if (result.source === 'akshare') {
        // 同花顺分类和资金定义均不同，单独返回净额，避免复用主力字段或拼接东财历史。
        const sorted = result.items.sort((a, b) => b.netYi - a.netYi);
        return {
          ...result, type: t, period, periodLabel: conf.label, days: conf.days,
          topIn: sorted.filter(x => x.netYi > 0).slice(0, 10),
          topOut: sorted.filter(x => x.netYi < 0).reverse().slice(0, 10),
          stats: {
            netInflow: round(sumArray(sorted.map(x => x.netYi)), 2),
            inflowCount: sorted.filter(x => x.netYi > 0).length,
            outflowCount: sorted.filter(x => x.netYi < 0).length,
            total: sorted.length,
          },
          compare: { inflow: [], outflow: [] },
          caliber: { kind: 'net', label: '同花顺资金净额', sample: '同花顺分类', provider: 'akshare' },
          note: 'AKShare · 同花顺资金净额（流入减流出）。与东财主力净额口径不同，仅供查看。',
          updatedAt: Date.now(),
        };
      }
      items = result.items;
      source = result.source;
      fallbackNote = result.note || '';
    } catch {
      items = [];
    }

    // 东财没有该周期榜单（如近1月）或接口不可用时：
    // 用近2周活跃板块的每日主力净额历史逐日累加，得到样本内排行。
    if (!items.length && period !== 'today') {
      // 只读已缓存的其它周期，避免多周期互相 await 形成环。
      let base = { items: [] };
      for (const candidate of ['10d', '5d', '3d']) {
        if (candidate === period) continue;
        const hit = cache.get(`sectorperiod:${t}:${candidate}`);
        if (hit?.val?.source === 'eastmoney' && hit.val.items?.length) {
          base = hit.val;
          break;
        }
      }
      if (!base.items.length) {
        base = await getSectors(t).catch(() => ({ items: [] }));
      }
      const candidates = (base.items || []).filter(x => /^BK\d+$/i.test(x.code))
        .sort((a, b) => (b.main || 0) - (a.main || 0)).slice(0, 60);
      const calculated = await mapLimit(candidates, 4, async (x) => {
        try {
          const hist = await fetchBoardFlowHistory(x.code, Math.min(120, conf.days * 2 + 10));
          const values = hist.map((h) => h.mainYi);
          if (values.length < conf.days) return null;
          const sum = round(sumArray(values.slice(-conf.days)), 2);
          return { ...x, main: sum, pct: x.pct };
        } catch {
          return null;
        }
      });
      items = calculated.filter(Boolean);
      if (items.length) {
        sampleLimited = true;
        fallbackNote = `${conf.label}榜单由近2周活跃板块的每日主力净额逐日累加得出，样本外板块未参与排名。`;
      }
    }

    const sorted = [...items].sort((a, b) => b.main - a.main);
    if (!sorted.length) {
      return {
        type: t,
        period,
        periodLabel: conf.label,
        days: conf.days,
        items: [],
        topIn: [],
        topOut: [],
        stats: { netInflow: 0, inflowCount: 0, outflowCount: 0, total: 0 },
        compare: { inflow: [], outflow: [] },
        error: period === 'today'
          ? '板块资金接口暂不可用，稍后重试'
          : `${conf.label}板块资金需要东方财富板块资金接口，当前接口不可用`,
        note: '',
        sampleLimited: false,
        source,
        updatedAt: Date.now(),
      };
    }
    const topIn = sorted.slice(0, 10);
    const topOut = [...sorted].reverse().slice(0, 10);
    const focus = [...topIn, ...topOut];

    // TOP10 的逐日主力净额历史，用于「与昨日/上一周期比较」和 sparkline。
    const need = Math.min(120, Math.max(conf.days * 2 + 4, 8));
    const historyMap = new Map();
    if (source === 'eastmoney') {
      await mapLimit(focus, 5, async (x) => {
        try {
          historyMap.set(x.code, await fetchBoardFlowHistory(x.code, need));
        } catch { /* 单个板块失败不影响整体 */ }
      });
    }

    const enrich = (x) => {
      const hist = historyMap.get(x.code) || [];
      const n = conf.days;
      const values = hist.map((h) => h.mainYi);
      const periodMain = values.length >= n ? round(sumArray(values.slice(-n)), 2) : x.main;
      const prevMain = values.length >= n * 2 ? round(sumArray(values.slice(-n * 2, -n)), 2) : null;
      return {
        ...x,
        periodMain,
        prevMain,
        changeVsPrev: prevMain === null ? null : round(periodMain - prevMain, 2),
        history: values.slice(-6).map((v) => round(v, 2)),
      };
    };

    const topInEnriched = topIn.map(enrich);
    const topOutEnriched = topOut.map(enrich);
    const netInflow = round(sumArray(sorted.map((x) => x.main)), 2);
    const inflowCount = sorted.filter((x) => x.main > 0).length;
    const outflowCount = sorted.filter((x) => x.main < 0).length;
    const byPct = [...items].filter((x) => Number.isFinite(x.pct)).sort((a, b) => b.pct - a.pct);

    return {
      type: t,
      period,
      periodLabel: conf.label,
      days: conf.days,
      items: sorted,
      topIn: topInEnriched,
      topOut: topOutEnriched,
      compare: {
        currentLabel: conf.days === 1 ? '今日' : '本期',
        previousLabel: conf.days === 1 ? '昨日' : '上期',
        flowLabel: conf.days === 1 ? '今日主力净额' : `${conf.label}主力净额`,
        inflow: topInEnriched.map((x) => ({ code: x.code, name: x.name, current: x.periodMain, previous: x.prevMain })),
        outflow: topOutEnriched.map((x) => ({ code: x.code, name: x.name, current: x.periodMain, previous: x.prevMain })),
      },
      stats: {
        netInflow,
        inflowCount,
        outflowCount,
        total: sorted.length,
        topPct: byPct[0] ? { name: byPct[0].name, pct: byPct[0].pct } : null,
        worstPct: byPct.length ? { name: byPct[byPct.length - 1].name, pct: byPct[byPct.length - 1].pct } : null,
      },
      sampleLimited,
      note: fallbackNote,
      source,
      // v2.33.0：口径显式化（三套板块资金里这一套是「多周期 + 样本受限」口径）
      caliber: {
        kind: 'period',
        label: `${conf.label}主力净额排行`,
        sample: sampleLimited ? '近 2 周活跃板块（样本外不参与排名）' : '行业 / 概念全量板块',
        provider: source || '',
      },
      updatedAt: Date.now(),
    };
  });
}

function sinaSecid(symbol) {
  const s = String(symbol || '');
  const code = s.replace(/^(sh|sz|bj)/, '');
  const prefix = s.slice(0, 2);
  const market = prefix === 'sh' ? 1 : 0;
  return { secid: `${market}.${code}`, code, market };
}

async function fetchSinaJSON(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': EM_HEADERS['User-Agent'],
      Referer: 'https://finance.sina.com.cn/',
      Accept: '*/*',
    },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`新浪接口 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const text = new TextDecoder('gbk').decode(buf);
  const json = JSON.parse(text);
  if (json && json.__ERROR) throw new Error(json.__ERRORMSG || '新浪接口返回错误');
  return json;
}

async function getRank(type = 'gain', limit = 20) {
  return cached(`rank:${type}:${limit}`, 15000, async () => {
    const { data } = await runSource('rank', [type, Math.min(50, Math.max(1, limit))]);
    return data;
  });
}

/* =========================================================
   基金 / ETF 数据
   ========================================================= */
const FUND_FALLBACK = [
  ['510300', '沪深300ETF华泰柏瑞', 1],
  ['510500', '中证500ETF南方', 1],
  ['510050', '上证50ETF华夏', 1],
  ['588000', '科创50ETF华夏', 1],
  ['159915', '创业板ETF易方达', 0],
  ['159919', '沪深300ETF嘉实', 0],
  ['512690', '酒ETF鹏华', 1],
  ['512880', '证券ETF国泰', 1],
  ['512480', '半导体ETF国联安', 1],
  ['515790', '光伏ETF华泰柏瑞', 1],
  ['513100', '纳指ETF国泰', 1],
  ['518880', '黄金ETF华安', 1],
];

let etfUniverseCache = null;

function isEtfLike(code, name = '') {
  return isExchangeTradedFund(code, name);
}

function fundSecid(code) {
  const c = String(code);
  if (/^5/.test(c)) return `1.${c}`;
  if (/^(15|16|18)/.test(c)) return `0.${c}`;
  return null;
}

function fundCategory(name) {
  const n = String(name || '');
  if (/货币|添益|快线|现金|日利|保证金|理财/.test(n)) return 'money';
  if (/债|国债|城投|信用|短融|政金|金融债/.test(n)) return 'bond';
  if (/黄金|白银|有色|原油|豆粕|商品|能源化工/.test(n)) return 'commodity';
  return 'equity';
}

async function fetchFundJSON(url, referer = 'https://fund.eastmoney.com/', timeout = 15000) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: referer,
      Accept: 'application/json,text/plain,*/*',
    },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`基金接口 HTTP ${res.status}`);
  return res.json();
}

async function fetchFundText(url, timeout = 25000) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await acquireUpstream();
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': EM_HEADERS['User-Agent'],
          Referer: 'https://fund.eastmoney.com/',
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) throw new Error(`基金数据接口 HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastError = err;
      if (attempt < 2) await sleep(400 * (attempt + 1) + Math.floor(Math.random() * 200));
    } finally {
      releaseUpstream();
    }
  }
  throw lastError || new Error('基金数据接口请求失败');
}

async function fetchFundQuotes(secids) {  const unique = [...new Set(secids)];
  const chunks = [];
  for (let i = 0; i < unique.length; i += 50) chunks.push(unique.slice(i, i + 50));
  const responses = await mapLimit(chunks, 3, async (chunk) => {
    const fields = 'f2,f3,f5,f6,f12,f13,f14,f15,f16,f17,f18,f62,f184';
    const url =
      'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=' +
      fields +
      `&secids=${chunk.join(',')}`;
    return fetchJSON(url);
  });
  const map = new Map();
  for (const json of responses) {
    for (const d of json?.data?.diff || []) {
      const q = normalizeQuote(d, 'fund');
      q.type = 'etf';
      q.mainYi = q.main === null ? null : round(q.main / 1e8, 2);
      map.set(q.secid, q);
    }
  }
  return unique.map((id) => map.get(id)).filter(Boolean);
}

async function getEtfUniverse() {  if (etfUniverseCache && Date.now() - etfUniverseCache.at < 600000) {
    return etfUniverseCache.items;
  }
  let items = [];
  try {
    const pages = await mapLimit([1, 2, 3, 4], 2, async (page) => {
      const url =
        'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData' +
        `?page=${page}&num=100&sort=amount&asc=0&node=etf_hq_fund&symbol=&_s_r_a=page`;
      const rows = await fetchSinaJSON(url);
      return (Array.isArray(rows) ? rows : []).map((d) => {
        const symbol = String(d.symbol || '');
        const market = symbol.startsWith('sh') ? 1 : 0;
        const code = String(d.code || symbol.replace(/^(sh|sz)/, ''));
        return {
          code,
          name: d.name || '',
          market,
          secid: `${market}.${code}`,
          price: num(d.trade),
          pct: num(d.changepercent),
          amount: num(d.amount),
          amountYi: num(d.amount) === null ? null : round(num(d.amount) / 1e8, 2),
          high: num(d.high),
          low: num(d.low),
          open: num(d.open),
          prevClose: num(d.settlement),
          volume: num(d.volume),
          type: 'etf',
          category: fundCategory(d.name),
        };
      });
    });
    items = pages.flat();
  } catch { /* 使用内置样本 */ }

  const dedup = new Map();
  for (const item of items) if (item.code) dedup.set(item.code, item);
  if (!dedup.size) {
    for (const [code, name, market] of FUND_FALLBACK) {
      dedup.set(code, {
        code, name, market, secid: `${market}.${code}`,
        price: null, pct: null, amount: null, amountYi: null,
        high: null, low: null, open: null, prevClose: null, volume: null, type: 'etf',
        category: fundCategory(name),
      });
    }
  }
  const sorted = [...dedup.values()].sort((a, b) => (b.amount || 0) - (a.amount || 0));
  etfUniverseCache = { at: Date.now(), items: sorted };
  return sorted;
}

async function getEtfFlow(type = 'inflow', limit = 30, category = 'all') {
  const missing = (reason) => ({
    type, category, items: [], universe: 0, totalNet: null, inflowCount: 0, outflowCount: 0, categories: [],
    unavailable: true, disabled: !ETF_FLOW_ENABLED, reason, updatedAt: Date.now(), source: 'none',
  });
  if (!ETF_FLOW_ENABLED) return missing(ETF_FLOW_NOTE);
  return cached(`etfFlow:${type}:${limit}:${category}`, 60000, async () => {
    try {
      const { data } = await runSource('etfFlow', [type, limit, category]);
      return data;
    } catch (err) {
      return missing(err.message || 'ETF 资金流暂无可用数据源');
    }
  });
}

async function buildEtfFlow(type = 'inflow', limit = 30, category = 'all') {
  return cached(`fundflow:${type}:${limit}:${category}`, 60000, async () => {
    const universe = await getEtfUniverse();
    const quotes = await fetchFundQuotes(universe.map((x) => x.secid));
    const qmap = new Map(quotes.map((q) => [q.code, q]));
    const all = universe.map((u) => {
      const q = qmap.get(u.code);
      if (!q) return null;
      return {
        ...u,
        ...q,
        name: q.name || u.name,
        type: 'etf',
        category: u.category || fundCategory(q.name || u.name),
        mainYi: Number.isFinite(q.mainYi) ? q.mainYi : null,
      };
    }).filter((x) => x && Number.isFinite(x.mainYi));

    const categoryMap = new Map([
      ['equity', { key: 'equity', label: '股票 ETF', net: 0, count: 0 }],
      ['bond', { key: 'bond', label: '债券 ETF', net: 0, count: 0 }],
      ['commodity', { key: 'commodity', label: '商品 ETF', net: 0, count: 0 }],
      ['money', { key: 'money', label: '货币 ETF', net: 0, count: 0 }],
    ]);
    for (const item of all) {
      const c = categoryMap.get(item.category) || categoryMap.get('equity');
      c.net += item.mainYi;
      c.count += 1;
    }

    const filtered = category === 'all' ? all : all.filter((x) => x.category === category);
    filtered.sort((a, b) => type === 'outflow' ? a.mainYi - b.mainYi : b.mainYi - a.mainYi);
    const topInflow = [...filtered].sort((a, b) => b.mainYi - a.mainYi)[0] || null;
    const topOutflow = [...filtered].sort((a, b) => a.mainYi - b.mainYi)[0] || null;
    const totalNet = filtered.reduce((s, x) => s + x.mainYi, 0);
    const inflowCount = filtered.filter((x) => x.mainYi > 0).length;
    let date = null;
    try { date = (await getFlow('1.000001')).date; } catch { /* 忽略 */ }
    return {
      type,
      category,
      items: filtered.slice(0, Math.min(500, limit)),
      topInflow,
      topOutflow,
      universe: filtered.length,
      totalNet: round(totalNet, 1),
      inflowCount,
      outflowCount: filtered.length - inflowCount,
      categories: [...categoryMap.values()].map((c) => ({ ...c, net: round(c.net, 1) })),
      date,
      updatedAt: Date.now(),
      source: 'sina+eastmoney',
    };
  });
}

async function fetchFundNav(code, pages = 1) {
  return runBuiltinSource('fund', [code, pages], () => fetchFundNavF10(code, pages));
}

async function fetchFundNavF10(code, pages) {
  const pageList = Array.from({ length: Math.max(1, pages) }, (_, i) => i + 1);
  const results = await mapLimit(pageList, 3, async (pageIndex) => {
    const url =
      'https://api.fund.eastmoney.com/f10/lsjz' +
      `?fundCode=${encodeURIComponent(code)}&pageIndex=${pageIndex}&pageSize=20&startDate=&endDate=&_=${Date.now()}`;
    return fetchFundJSON(url, 'https://fundf10.eastmoney.com/', hasAkBackup('fund') ? 5000 : 15000);
  });
  // 首页缺失时不能把后一页的旧净值作为最新披露。
  const today = shanghaiToday();
  const valid = r => /^\d{4}-\d{2}-\d{2}$/.test(r?.FSRQ) && r.FSRQ <= today && num(r.DWJZ) > 0;
  if (!results[0]?.Data?.LSJZList?.some(valid)) return [];
  const rows = [];
  for (const json of results) {
    for (const row of json?.Data?.LSJZList || []) rows.push(row);
  }
  const seen = new Set();
  return rows
    .filter((r) => {
      if (!valid(r) || seen.has(r.FSRQ)) return false;
      seen.add(r.FSRQ);
      return true;
    })
    .sort((a, b) => String(b.FSRQ).localeCompare(String(a.FSRQ)));
}

async function getFundSearch(q) {
  const query = String(q || '').trim();
  if (!query) return { items: [] };
  const url =
    'https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx?m=1&key=' +
    encodeURIComponent(query);
  const json = await fetchFundJSON(url);
  const mapped = (json?.Datas || []).slice(0, 12).map((d) => {
    const code = String(d.CODE || d.FundBaseInfo?.FCODE || '');
    const name = d.NAME || d.FundBaseInfo?.SHORTNAME || '';
    const type = isEtfLike(code, name) ? 'etf' : 'open';
    return {
      code,
      name,
      type,
      secid: type === 'etf' ? fundSecid(code) : null,
      ftype: d.FundBaseInfo?.FTYPE || '',
      category: d.CATEGORYDESC || '基金',
    };
  }).filter((x) => x.code);

  // 场外基金搜索通常不会把同名 ETF 排在前面，这里用 ETF 样本补一层匹配。
  let etfMatches = [];
  try {
    const universe = await getEtfUniverse();
    const lower = query.toLowerCase();
    etfMatches = universe
      .filter((e) => e.code === query || e.name.toLowerCase().includes(lower))
      .slice(0, 4)
      .map((e) => ({
        code: e.code,
        name: e.name,
        type: 'etf',
        secid: e.secid,
        ftype: '场内 ETF',
        category: '基金',
      }));
  } catch { /* 忽略 ETF 补全失败 */ }

  const seen = new Set();
  const items = [...etfMatches, ...mapped].filter((x) => {
    if (seen.has(x.code)) return false;
    seen.add(x.code);
    return true;
  }).slice(0, 15);
  return { items };
}

async function getFundWatch(codes, risk = 'balanced') {
  const list = [...new Set(codes.filter(Boolean))].slice(0, 20);
  if (!list.length) return { items: [], updatedAt: Date.now() };
  const lvl = normalizeRisk(risk); // v2.33.0：白名单，避免任意字符串当缓存 key
  return cached(`fundwatch:${list.join(',')}:${lvl}`, 30000, async () => {
    const today = shanghaiToday();
    // 15:00 之后才算「收盘」：此后的当日估值就是估值终值，冻结下来供事后和净值比对。
    const pastClose = zonedParts('Asia/Shanghai').minutes >= CN_CLOSE_MINUTES;
    const etfCodes = list.filter((c) => isEtfLike(c, ''));
    const openCodes = list.filter((c) => !isEtfLike(c, ''));
    const etfQuotes = etfCodes.length
      ? await fetchQuoteList(etfCodes.map((c) => fundSecid(c)).filter(Boolean), 'fund').catch(() => [])
      : [];
    const infoRows = openCodes.length ? await fetchFundMNFInfo(openCodes).catch(() => []) : [];
    const infoMap = new Map(infoRows.map((r) => [r.FCODE, r]));
    // 「当日估值」要不要算，只看今天有没有冻结过，与「今日净值是否已公布」无关：
    // 净值公布后估值仍必须保留，否则两列没法对比。官方估值可用时则不必穿透估算。
    const needEst = openCodes.filter((code) => {
      if (frozenFundEstimate(code, today)) return false;
      const info = infoMap.get(code);
      const gzToday =
        info && Number(info.GSZ) > 0 && Number.isFinite(fundRate(info.GSZZL))
        && String(info.GZTIME || '').startsWith(today);
      return !gzToday;
    });
    const estMap = needEst.length
      ? await estimateFundDayPctBatch(
        needEst.map((code) => ({ code, name: (infoMap.get(code) || {}).SHORTNAME || '' })),
      ).catch(() => new Map())
      : new Map();
    const openItems = await mapLimit(openCodes, 3, async (code) => {
      const info = infoMap.get(code);
      const est = estMap.get(code) || null;
      if (info) {
        const nav = num(info.NAV);
        const navPct = fundRate(info.NAVCHGRT);
        const navDate = String(info.PDATE || '');
        const r = resolveFundTodayPct({
          navDate,
          navPct,
          gsz: num(info.GSZ),
          gszzl: fundRate(info.GSZZL),
          gzTime: info.GZTIME,
          est,
          today,
        });
        // 官方盘中估值（天天基金 GSZ/GSZZL/GZTIME）：与「当日涨跌」口径分开返回，
        // 前端可同屏对比净值涨跌与估值偏差；非当日估值一律置空，避免拿旧估值冒充。
        const pair = resolveFundPctPair({ code, info, today, pastClose, est });
        // 决策口径：15:00 冻结估值优先；场内 ETF 之外的基金绝不回落到实时净值。
        // 注意 Number(null) === 0：缺估值必须显式判空，否则会被当成 0% 估值。
        const hasEstimate = pair.estimatePct !== null && pair.estimatePct !== undefined && pair.estimatePct !== ''
          && Number.isFinite(Number(pair.estimatePct));
        const decisionPct = hasEstimate
          ? Number(pair.estimatePct)
          : (r.kind !== 'nav' && r.kind !== 'stale' && Number.isFinite(Number(r.pct)) ? Number(r.pct) : null);
        const decisionKind = hasEstimate
          ? (pair.estimateKind || (r.kind === 'estimate' ? 'estimate' : '') || 'estimate')
          : (r.kind !== 'nav' && r.kind !== 'stale' ? r.kind : 'stale');
        let price = nav;
        if (r.kind === 'estimate') price = num(info.GSZ) ?? nav;
        else if ((r.kind === 'etf' || r.kind === 'holdings') && nav && Number.isFinite(r.pct)) {
          price = round(nav * (1 + r.pct / 100), 4);
        }
        return {
          code,
          name: info.SHORTNAME || '',
          type: 'open',
          secid: null,
          price,
          nav,
          navAcc: num(info.ACCNAV),
          navDate,
          navPct,
          pct: r.pct,
          pctKind: r.kind,
          decisionPct,
          decisionKind,
          pctDate: r.date,
          pctLabel: r.label,
          pctNote: r.note,
          pctStale: r.kind === 'stale',
          date: navDate,
          estimateTime: r.kind === 'estimate' ? (info.GZTIME || '') : '',
          // 「当日涨跌」只认今日净值；「当日估值」是 15:00 冻结的预估涨跌幅。
          navPctToday: pair.navPctToday,
          navPctShow: pair.navPctShow,
          navPctShowDate: pair.navPctShowDate,
          navPctIsToday: pair.navPctIsToday,
          navPctLagging: pair.navPctLagging,
          estimate: pair.estimateNav,
          estimatePct: pair.estimatePct,
          estimateAt: pair.estimateAt,
          estimateFrozen: pair.estimateFrozen,
          estimateKind: pair.estimateKind,
          mainYi: null,
          mainPct: null,
          amountYi: null,
        };
      }
      try {
        const rows = await fetchFundNav(code, 1);
        const latest = rows[0];
        if (!latest) return null;
        const navDate = String(latest.FSRQ || '');
        const navPct = fundRate(latest.JZZZL);
        const nav = num(latest.DWJZ);
        const pair = resolveFundPctPair({
          code,
          info: { PDATE: navDate, NAVCHGRT: navPct, SHORTNAME: '' },
          today,
          pastClose,
          est,
        });
        const r = resolveFundTodayPct({ navDate, navPct, gsz: 0, gszzl: null, gzTime: '', est, today });
        const hasEstimate = pair.estimatePct !== null && pair.estimatePct !== undefined && pair.estimatePct !== ''
          && Number.isFinite(Number(pair.estimatePct));
        const decisionPct = hasEstimate
          ? Number(pair.estimatePct)
          : (r.kind !== 'nav' && r.kind !== 'stale' && Number.isFinite(Number(r.pct)) ? Number(r.pct) : null);
        const decisionKind = hasEstimate
          ? (pair.estimateKind || (r.kind === 'estimate' ? 'estimate' : '') || 'estimate')
          : (r.kind !== 'nav' && r.kind !== 'stale' ? r.kind : 'stale');
        let price = nav;
        if ((r.kind === 'etf' || r.kind === 'holdings') && nav && Number.isFinite(r.pct)) {
          price = round(nav * (1 + r.pct / 100), 4);
        }
        return {
          code,
          name: '',
          type: 'open',
          secid: null,
          price,
          nav,
          navAcc: latest.LJJZ == null ? null : num(latest.LJJZ),
          navSource: latest.source || 'eastmoney',
          navDate,
          navPct,
          pct: r.pct,
          pctKind: r.kind,
          decisionPct,
          decisionKind,
          pctDate: r.date,
          pctLabel: r.label,
          pctNote: r.note,
          pctStale: r.kind === 'stale',
          date: navDate,
          // 这条分支拿不到天天基金的官方数据（只有净值序列），估值只能靠穿透估算。
          navPctToday: pair.navPctToday,
          navPctShow: pair.navPctShow,
          navPctShowDate: pair.navPctShowDate,
          navPctIsToday: pair.navPctIsToday,
          navPctLagging: pair.navPctLagging,
          estimate: pair.estimateNav,
          estimatePct: pair.estimatePct,
          estimateAt: pair.estimateAt,
          estimateFrozen: pair.estimateFrozen,
          estimateKind: pair.estimateKind,
          mainYi: null,
          mainPct: null,
          amountYi: null,
        };
      } catch { return null; }
    });
    const map = new Map();
    for (const q of etfQuotes) {
      const date = q.quoteDate || '';
      const fresh = date === today && q.priceMode === 'live' && Number.isFinite(q.pct);
      map.set(q.code, {
        ...q,
        type: 'etf',
        pctKind: fresh ? 'market' : 'stale',
        decisionPct: fresh ? q.pct : null,
        decisionKind: fresh ? 'market' : 'stale',
        pctDate: date,
        pctLabel: fresh ? '场内实时' : '当日未更新',
        pctNote: fresh ? '' : '缺少当日成交，暂不参与调仓',
        pctStale: !fresh,
        navDate: date,
        navPct: q.pct,
        date,
        navPctToday: fresh ? q.pct : null,
        navPctShow: q.pct,
        navPctShowDate: date,
        navPctIsToday: fresh,
        navPctLagging: !fresh,
        estimate: null,
        estimatePct: null,
        estimateAt: '',
        estimateFrozen: false,
        estimateKind: '',
      });
    }
    for (const q of openItems) if (q) map.set(q.code, q);
    const items = list.map((c) => map.get(c)).filter(Boolean);
    // 自选基金与自选股保持同一套展示口径：主力净流入 + 技术评分 + 评级/仓位。
    await mapLimit(items, 3, async (item) => {
      try {
        if (item.type === 'etf' && item.secid) {
          const kline = await getKline(item.secid, 101, 120);
          if (kline.stale || item.pctStale) { item.advice = null; return; }
          const result = watchAdvice(item,kline,{risk,holidays:loadPaperHolidays()});
          item.advice = result.advice;
          item.scoreThrough = result.scoreThrough;
          item.scoreReason = result.reason;
          return;
        }
        // 场外基金按最近净值序列计算均线 / RSI / MACD 技术评分。
        // 关键（2026-11-18）：今日这一根必须用 15:00 估值，不能用收盘后公布的真实净值。
        // 所以先去掉序列里「今天」的真实净值，再用决策估值补一根；没有估值就不给评分，
        // 这样分类阶段会把它当成「未更新」而不是拿净值来做错误决策。
        const basis = item.decisionPct === null || item.decisionPct === undefined || item.decisionPct === ''
          ? null
          : (Number.isFinite(Number(item.decisionPct)) ? Number(item.decisionPct) : null);
        if (basis === null) { item.advice = null; return; }
        const rows = await fetchFundNav(item.code, 4);
        const history = openDecisionBars(rows.map(r => ({ d: r.FSRQ, c: r.DWJZ, pct: r.JZZZL })),
          today, basis, item.navDate);
        if (history.length >= 20) {
          item.advice = stockAdvice(
            { name: item.name || item.code, price: item.price, pct: basis },
            history,
            { risk },
          );
          if (item.advice && item.advice.analysis) item.advice.analysis.includesToday = true;
        } else {
          item.advice = null;
        }
      } catch {
        item.advice = null;
      }
    });
    return {
      items,
      today,
      updatedAt: Date.now(),
      // v2.9.2：给前端标注「今日盈亏」当前口径用（前日净值 / 当日估值 / 今日净值）
      phase: cnMarketPhase(),
    };
  });
}

async function getFundDetail(code, type) {
  const kind = type === 'open' || type === 'etf' ? type : (isEtfLike(code, '') ? 'etf' : 'open');
  return cached(`funddetail:${kind}:${code}`, 60000, async () => {
    if (kind === 'etf') {
      const secid = fundSecid(code);
      if (!secid) throw new Error('无法识别该 ETF 的市场');
      const [quote, kline, flow] = await Promise.all([
        fetchQuoteList([secid], 'fund').then((items) => items[0] || null),
        getKline(secid, 101, 150).catch(() => null),
        getFlow(secid).catch(() => null),
      ]);
      if (!quote && !kline) throw new Error('未获取到该 ETF 数据');
      return { type: 'etf', code, quote, kline, flow, updatedAt: Date.now() };
    }
    const rows = await fetchFundNav(code, 6);
    if (!rows.length) throw new Error('未获取到该基金净值');
    const infoRows = await fetchFundMNFInfo([code]).catch(() => []);
    const info = infoRows[0] || null;
    const latest = rows[0];
    return {
      type: 'open',
      code,
      source: latest.source || 'eastmoney',
      ...(latest.akshareInterface ? { akshareInterface: latest.akshareInterface } : {}),
      latest: {
        date: latest.FSRQ,
        nav: num(latest.DWJZ),
        navAcc: latest.LJJZ == null ? null : num(latest.LJJZ),
        pct: fundRate(latest.JZZZL),
        subscribe: latest.SGZT,
        redeem: latest.SHZT,
        estimate: info && num(info.GSZ) > 0 ? num(info.GSZ) : null,
        estimatePct: info && num(info.GSZ) > 0 ? fundRate(info.GSZZL) : null,
        estimateTime: info && num(info.GSZ) > 0 ? info.GZTIME : '',
      },
      history: rows
        .slice()
        .reverse()
        .map((r) => ({ d: r.FSRQ, c: num(r.DWJZ), pct: fundRate(r.JZZZL) }))
        .filter((x) => Number.isFinite(x.c)),
      updatedAt: Date.now(),
    };
  });
}

/* =========================================================
   基金多周期表现 / 风险指标 / 持仓结构（基金详情页增强）
   阶段涨幅与同类排名来自天天基金 FundMNPeriodIncrease，
   夏普、最大回撤、波动率来自基金档案里的近 1/2/3 年指标，
   ETF 没有这些字段时按日线收盘价自行计算。
   ========================================================= */
const FUND_PERIOD_LABELS = {
  Z: '近1周',
  Y: '近1月',
  '3Y': '近3月',
  '6Y': '近6月',
  '1N': '近1年',
  '2N': '近2年',
  '3N': '近3年',
  '5N': '近5年',
  JN: '今年以来',
  LN: '成立以来',
};

async function fetchFundPeriodIncrease(code) {
  const url =
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease' +
    `?FCODE=${encodeURIComponent(code)}&deviceid=globalpulse&plat=Android&product=EFund` +
    `&version=6.2.8&appType=ttjj&_=${Date.now()}`;
  const json = await fetchFundJSON(url);
  return Array.isArray(json?.Datas) ? json.Datas : [];
}

function periodReturnsFromCloses(closes) {
  const n = closes.length;
  const last = n ? closes[n - 1] : null;
  const pctOf = (back) => {
    const idx = n - 1 - back;
    if (!Number.isFinite(last) || idx < 0 || !Number.isFinite(closes[idx]) || closes[idx] <= 0) return null;
    return round(((last - closes[idx]) / closes[idx]) * 100, 2);
  };
  return { w1: pctOf(5), m1: pctOf(20), m3: pctOf(60), m6: pctOf(120), y1: pctOf(250) };
}

function riskFromCloses(closes) {
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i - 1] > 0) rets.push(closes[i] / closes[i - 1] - 1);
  }
  if (rets.length < 20) return null;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
  const vol = Math.sqrt(variance) * Math.sqrt(250) * 100;
  let peak = -Infinity;
  let mdd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    if (peak > 0) mdd = Math.max(mdd, ((peak - c) / peak) * 100);
  }
  const annReturn = mean * 250 * 100;
  const sharpe = vol > 0 ? (annReturn - 2) / vol : null;
  return {
    vol: round(vol, 2),
    mdd: round(mdd, 2),
    sharpe: sharpe === null ? null : round(sharpe, 4),
    annReturn: round(annReturn, 2),
    samples: rets.length,
  };
}

function buildIndustryMix(holdings) {
  const map = new Map();
  for (const h of holdings) {
    const key = h.industry || '未分类';
    map.set(key, round((map.get(key) || 0) + (Number(h.pct) || 0), 2));
  }
  return [...map.entries()]
    .map(([name, pct]) => ({ name, pct }))
    .sort((a, b) => b.pct - a.pct);
}

async function getFundMetrics(code, type) {
  const kind = type === 'open' || type === 'etf' ? type : (isEtfLike(code, '') ? 'etf' : 'open');
  return cached(`fundmetrics:${kind}:${code}`, 120000, async () => {
    if (kind === 'etf') {
      const secid = fundSecid(code);
      if (!secid) throw new Error('无法识别该 ETF 的市场');
      const kline = await getKline(secid, 101, 260).catch(() => null);
      const candles = (kline && kline.candles) || [];
      const closes = candles.map((c) => Number(c.c)).filter((v) => Number.isFinite(v) && v > 0);
      if (closes.length < 25) throw new Error('未获取到足够的 ETF 历史数据');
      const rets = periodReturnsFromCloses(closes);
      return {
        code,
        type: 'etf',
        name: (kline && kline.name) || '',
        periods: [
          { key: 'w1', label: '近1周', pct: rets.w1 },
          { key: 'm1', label: '近1月', pct: rets.m1 },
          { key: 'm3', label: '近3月', pct: rets.m3 },
          { key: 'm6', label: '近6月', pct: rets.m6 },
          { key: 'y1', label: '近1年', pct: rets.y1 },
        ],
        risk: riskFromCloses(closes),
        profile: {
          type: 'ETF',
          sizeYi: null,
          estabDate: candles.length ? String(candles[0].d).slice(0, 10) : '',
        },
        holdings: [],
        industryMix: [],
        nav: candles.slice(-120).map((c) => ({ d: c.d, c: round(Number(c.c), 3) })),
        updatedAt: Date.now(),
        note: 'ETF 阶段涨幅与风险指标由日线收盘价计算。',
      };
    }
    const [periodRows, basic, holdings, navRows] = await Promise.all([
      fetchFundPeriodIncrease(code).catch(() => []),
      fetchFundBasic(code).catch(() => null),
      fetchFundPositions(code).catch(() => []),
      fetchFundNav(code, 6).catch(() => []),
    ]);
    const info = basic || {};
    const periods = periodRows
      .filter((r) => r && r.title)
      .map((r) => {
        const total = num(r.sc);
        const rank = num(r.rank);
        const avg = num(r.avg);
        const bench = num(r.hs300);
        return {
          key: r.title,
          label: FUND_PERIOD_LABELS[r.title] || r.title,
          pct: num(r.syl),
          avg: Number.isFinite(avg) && avg !== 0 ? avg : null,
          bench: Number.isFinite(bench) && bench !== 0 ? bench : null,
          rank: Number.isFinite(rank) && rank > 0 ? rank : null,
          total: Number.isFinite(total) && total > 0 ? total : null,
          percentile: Number.isFinite(rank) && rank > 0 && Number.isFinite(total) && total > 0
            ? round((rank / total) * 100, 1)
            : null,
        };
      });
    const pick = (v) => {
      const n = num(v);
      return Number.isFinite(n) ? n : null;
    };
    const holdingItems = (Array.isArray(holdings) ? holdings : []).slice(0, 12).map((h) => ({
      code: String(h.GPDM || ''),
      name: h.GPJC || '',
      pct: num(h.JZBL),
      industry: h.INDEXNAME || '',
      chgType: h.PCTNVCHGTYPE || '',
      chg: num(h.PCTNVCHG),
      secid: h.NEWTEXCH === '1' ? `1.${h.GPDM}` : h.NEWTEXCH === '0' ? `0.${h.GPDM}` : null,
    }));
    return {
      code,
      type: 'open',
      name: info.SHORTNAME || '',
      periods,
      risk: {
        sharpe: pick(info.SHARP1),
        sharpe2: pick(info.SHARP2),
        sharpe3: pick(info.SHARP3),
        mdd: pick(info.MAXRETRA1),
        vol: pick(info.STDDEV1),
        vol2: pick(info.STDDEV2),
        vol3: pick(info.STDDEV3),
      },
      profile: {
        name: info.SHORTNAME || '',
        type: info.FTYPE || '',
        company: info.JJGS || '',
        sizeYi: num(info.ENDNAV) === null ? null : round(num(info.ENDNAV) / 1e8, 2),
        estabDate: info.ESTABDATE || '',
        riskLevel: info.RISKLEVEL || '',
        rate: info.RATE || '',
        sourceRate: info.SOURCERATE || '',
        minBuy: info.MINSG || '',
        buyable: info.BUY === true,
        navDate: info.FSRQ || '',
      },
      holdings: holdingItems,
      industryMix: buildIndustryMix(holdingItems),
      nav: navRows
        .slice()
        .reverse()
        .map((r) => ({ d: r.FSRQ, c: num(r.DWJZ) }))
        .filter((x) => Number.isFinite(x.c)),
      updatedAt: Date.now(),
      note: '阶段涨幅与同类排名为天天基金口径；夏普、最大回撤、波动率为近 1 年指标；重仓股为最近一期季报披露。',
    };
  });
}

/* =========================================================
   股票型基金情报
   ========================================================= */
const STOCK_FUND_TYPES = {
  gp: '股票型',
  zs: '指数型',
  hh: '混合型',
  zq: '债券型',
};

const FUND_SORT_MAP = {
  day: 'rzdf',
  week: 'zzf',
  month: '1yzf',
  month3: '3yzf',
  month6: '6yzf',
  year: '1nzf',  year3: '3nzf',
};

async function fetchFundMNFInfo(codes) {
  const list = [...new Set(codes.filter(Boolean))].slice(0, 50);
  if (!list.length) return [];
  const body = new URLSearchParams({
    pageIndex: '1',
    pageSize: String(list.length),
    appType: 'ttjj',
    product: 'EFund',
    plat: 'Android',
    deviceid: 'globalpulse',
    Version: '1',
    Fcodes: list.join(','),
  });
  const res = await fetch('https://fundmobapi.eastmoney.com/FundMNewApi/FundMNFInfo', {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0',
      Referer: 'https://fund.eastmoney.com/',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`基金估值接口 HTTP ${res.status}`);
  const json = await res.json();
  return Array.isArray(json?.Datas) ? json.Datas : [];
}

async function fetchFundBasic(code) {
  const url =
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation' +
    `?version=6.2.4&plat=Android&appType=ttjj&FCODE=${encodeURIComponent(code)}` +
    '&onFundCache=3&product=EFund&deviceid=globalpulse';
  const json = await fetchFundJSON(url);
  return json?.Datas || null;
}

async function fetchFundPositions(code) {
  const url =
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition' +
    `?FCODE=${encodeURIComponent(code)}&deviceid=globalpulse&plat=Android&product=EFund&version=6.2.8&appType=ttjj`;
  const json = await fetchFundJSON(url);
  return Array.isArray(json?.Datas?.fundStocks) ? json.Datas.fundStocks : [];
}

/* =========================================================
   场外基金「当日」估值
   天天基金的盘中估值接口（fundgz / FundMNFInfo 的 GSZ/GSZZL）已经不再返回数据，
   于是过去一旦估值为空就退回「上一交易日净值涨跌」，看起来就像在用昨天的数据。
   这里改成自己算：用基金披露的重仓股（场内穿透）× 个股当日实时涨跌，
   再按最新股票仓位缩放；ETF 联接基金直接用目标 ETF 的场内涨跌。
   ========================================================= */
const FUND_ALLOC_TTL = 6 * 3600 * 1000;
const FUND_ALLOC_CACHE = new Map();

function isQdiiFund(name) {
  return /QDII|全球|海外|美元|纳指|纳斯达克|标普|道琼斯|日经|德国|法国|印度|越南|欧洲|新兴市场/i.test(String(name || ''));
}

async function fetchFundStockRatio(code) {
  const hit = FUND_ALLOC_CACHE.get(code);
  if (hit && Date.now() - hit.at < FUND_ALLOC_TTL) return hit.val;
  try {
    const url =
      'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNAssetAllocationNew' +
      `?FCODE=${encodeURIComponent(code)}&deviceid=globalpulse&plat=Android&product=EFund&version=6.2.8&appType=ttjj`;
    const json = await fetchFundJSON(url);
    const row = (json?.Datas || [])[0] || null;
    const val = row
      ? { stockRatio: num(row.GP), bondRatio: num(row.ZQ), cashRatio: num(row.HB), date: row.FSRQ || '' }
      : null;
    FUND_ALLOC_CACHE.set(code, { at: Date.now(), val });
    return val;
  } catch {
    return hit ? hit.val : null;
  }
}

async function fetchFundHoldingsProfile(code) {
  return cached(`fundholdprofile:${code}`, 6 * 3600 * 1000, async () => {
    const url =
      'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition' +
      `?FCODE=${encodeURIComponent(code)}&deviceid=globalpulse&plat=Android&product=EFund&version=6.2.8&appType=ttjj`;
    const json = await fetchFundJSON(url);
    const d = json?.Datas || {};
    const stocks = (Array.isArray(d.fundStocks) ? d.fundStocks : [])
      .slice(0, 10)
      .map((p) => ({
        code: String(p.GPDM || ''),
        name: p.GPJC || '',
        weight: num(p.JZBL),
        market: String(p.NEWTEXCH ?? p.TEXCH ?? '0'),
      }))
      .filter((p) => p.code && Number.isFinite(p.weight) && p.weight > 0);
    return {
      stocks,
      etfCode: d.ETFCODE ? String(d.ETFCODE) : '',
      etfName: d.ETFSHORTNAME || '',
    };
  });
}

/* 「当日估值」走哪种算法：只看持仓结构，与「今日净值是否已出」无关（两列口径必须解耦）。
   - etf：目标 ETF 联接 / 发起式联接。这类基金净值的绝大部分压在目标 ETF 上
     （FundMNAssetAllocationNew 里的 JJ = 基金投资占净值比，实测可达 90%+），
     直接披露的个股只是零头。注意坑：有的联接基金会把这些标的股票也披露成 0.x% 的小权重，
     于是「fundStocks 非空」并不等于能用重仓法——例如 024418（华夏上证科创板半导体材料设备
     主题ETF发起式联接C）直持个股合计只有 1.87%，重仓法永远过不了 15% 的门槛，
     估值就一直算不出来（当日估值显示 --）。判定必须按「直持个股合计」而不是「有没有个股」。
   - holdings：普通主动/指数基金，直接持股合计有份量，按前十大重仓加权。
   - qdii：净值滞后一交易日，不做盘中估算。
   - none：没有目标 ETF 也没有可用持仓（货币 / 纯债等），老实留空。 */
const FUND_DIRECT_STOCK_MAX = 15; // 直持个股合计低于此值 ⇒ 认定净值主要压在目标 ETF 上

function fundEstimateRoute({ stockWeight, etfCode, etfName, name }) {
  if (isQdiiFund(name) || isQdiiFund(etfName)) return 'qdii';
  const w = Number(stockWeight) || 0;
  if (etfCode && w < FUND_DIRECT_STOCK_MAX) return 'etf';
  if (w > 0) return 'holdings';
  return 'none';
}

// 批量估算：一次性把需要的美股/港股/A股重仓行情取回来，避免每只基金单独打接口。
async function estimateFundDayPctBatch(list) {
  const out = new Map();
  const funds = (list || []).filter((x) => x && x.code);
  if (!funds.length) return out;
  const profiles = await mapLimit(funds, 4, async (f) => {
    try {
      return { ...f, profile: await fetchFundHoldingsProfile(f.code) };
    } catch {
      return { ...f, profile: null };
    }
  });
  // 先按持仓结构定路由，再只取这条路由真正要用的行情（联接基金不必再取那份用不上的个股行情）。
  const plans = profiles.map((f) => {
    const p = f.profile;
    const stockWeight = p ? round(p.stocks.reduce((s, x) => s + (Number(x.weight) || 0), 0), 2) : 0;
    const route = p
      ? fundEstimateRoute({ stockWeight, etfCode: p.etfCode, etfName: p.etfName, name: f.name || '' })
      : 'none';
    return { ...f, stockWeight, route };
  });
  const wantSecids = [];
  for (const f of plans) {
    const p = f.profile;
    if (!p) continue;
    if (f.route === 'etf' && p.etfCode) {
      const secid = fundSecid(p.etfCode);
      if (secid) wantSecids.push(secid);
      continue;
    }
    for (const s of p.stocks) {
      if (s.market === '0' || s.market === '1' || s.market === '105' || s.market === '106' || s.market === '107' || s.market === '116') {
        wantSecids.push(`${s.market}.${s.code}`);
      }
    }
  }
  let qmap = new Map();
  if (wantSecids.length) {
    try {
      const quotes = await fetchQuoteList(wantSecids, 'stock');
      qmap = new Map(quotes.map((q) => [q.code, q]));
    } catch { /* 行情取不到时下游按缺失处理 */ }
  }
  const allocMap = new Map(
    await mapLimit(
      plans.filter((f) => f.profile && f.profile.stocks.length),
      4,
      async (f) => [f.code, await fetchFundStockRatio(f.code).catch(() => null)],
    ),
  );
  const asOf = shanghaiToday();
  // 个股/目标 ETF 的「当日涨跌」按代码查；估值公式本身在 src/services/fund-estimate.js，
  // 历史回测（estimateFundHistPctBatch）用同一个函数、把实时行情换成历史日线。
  const pctByCode = new Map();
  for (const [code, q] of qmap) {
    // v2.9.2：只有真实成交价才能参与估值。开盘前 / 停牌时 quote 是「昨收顶替」，
    // 它的 pct 我们记 0，如果拿来算估值会得出「今天涨跌 0%」的假结论。
    if (q && q.priceMode && q.priceMode !== 'live') continue;
    if (q?.quoteDate && q.quoteDate !== asOf) continue;
    if (q && q.pct != null && q.pct !== '' && Number.isFinite(Number(q.pct))) pctByCode.set(String(code), Number(q.pct));
  }
  for (const f of plans) {
    const p = f.profile;
    const alloc = allocMap.get(f.code) || null;
    const gatedRatio = alloc && Number.isFinite(alloc.stockRatio) && alloc.stockRatio > 20 ? alloc.stockRatio : null;
    const est = estimateFromProfile({
      route: f.route,
      profile: p,
      stockRatio: f.route === 'holdings' ? gatedRatio : null,
      pctByCode,
    });
    out.set(f.code, {
      asOf,
      route: f.route,
      kind: est.kind,
      pct: est.pct,
      covered: est.covered,
      weight: est.weight,
      stockRatio: est.stockRatio,
      note: est.note,
    });
  }
  return out;
}

/* ---------------------------------------------------------
   历史「当日估值」批量重建（v2.9.0，持仓策略回测用）
   与实盘 estimateFundDayPctBatch 同一套规则，只把输入换掉：
   - 重仓股 / 目标 ETF 的「当日涨跌」来自历史日线（前复权收盘价涨跌）；
   - 股票仓位仍取最新季报（历史仓位接口不可得），这一点页面会写明。
   返回 Map<基金代码, Map<日期, { pct, kind, note, covered, weight, stockRatio }>>
   --------------------------------------------------------- */
async function estimateFundHistPctBatch({ funds = [], dates = [] } = {}) {
  const out = new Map();
  const list = (funds || []).filter((f) => f && f.code);
  const dayList = [...new Set((dates || []).map((d) => String(d || '').slice(0, 10)).filter(Boolean))].sort();
  if (!list.length || !dayList.length) return out;
  const limit = Math.max(60, Math.min(2000, dayList.length + 60));

  const profiles = await mapLimit(list, 4, async (f) => {
    try {
      return { ...f, profile: await fetchFundHoldingsProfile(f.code) };
    } catch {
      return { ...f, profile: null };
    }
  });
  const plans = profiles.map((f) => {
    const p = f.profile;
    const stockWeight = p ? round(p.stocks.reduce((s, x) => s + (Number(x.weight) || 0), 0), 2) : 0;
    const route = p
      ? fundEstimateRoute({ stockWeight, etfCode: p.etfCode, etfName: p.etfName, name: f.name || '' })
      : 'none';
    return { ...f, stockWeight, route };
  });

  const wantSecids = new Set();
  for (const f of plans) {
    const p = f.profile;
    if (!p) continue;
    if (f.route === 'etf' && p.etfCode) {
      const secid = fundSecid(p.etfCode);
      if (secid) wantSecids.add(secid);
      continue;
    }
    if (f.route !== 'holdings') continue;
    for (const s of p.stocks) {
      if (['0', '1', '105', '106', '107', '116'].includes(String(s.market))) wantSecids.add(`${s.market}.${s.code}`);
    }
  }
  const pctBySecid = new Map();
  await mapLimit([...wantSecids], 4, async (secid) => {
    try {
      const kline = await getKline(secid, 101, limit);
      const candles = (kline && kline.candles) || [];
      const m = new Map();
      for (let i = 1; i < candles.length; i += 1) {
        const c = num(candles[i].c);
        const prev = num(candles[i - 1].c);
        if (!(c > 0) || !(prev > 0)) continue;
        m.set(String(candles[i].d).slice(0, 10), round(((c - prev) / prev) * 10000) / 100);
      }
      pctBySecid.set(secid, m);
    } catch { /* 取不到就按未覆盖处理 */ }
  });
  // 港美股与 A 股不同步：取「该日及之前最近一个有行情的交易日」
  const makeLookup = (secid) => {
    const rows = [...((pctBySecid.get(secid) || new Map()).entries())].sort((a, b) => a[0].localeCompare(b[0]));
    let cursor = -1;
    return (date) => {
      while (cursor + 1 < rows.length && rows[cursor + 1][0] <= date) cursor += 1;
      return cursor >= 0 ? rows[cursor][1] : null;
    };
  };

  const allocMap = new Map(
    await mapLimit(
      plans.filter((f) => f.profile && f.profile.stocks.length),
      4,
      async (f) => [f.code, await fetchFundStockRatio(f.code).catch(() => null)],
    ),
  );

  for (const f of plans) {
    const p = f.profile;
    const series = new Map();
    const alloc = allocMap.get(f.code) || null;
    const gatedRatio = alloc && Number.isFinite(alloc.stockRatio) && alloc.stockRatio > 20 ? alloc.stockRatio : null;
    if (p && f.route === 'etf') {
      const secid = fundSecid(p.etfCode);
      const look = makeLookup(secid);
      for (const d of dayList) {
        const v = look(d);
        if (v === null) {
          series.set(d, { pct: null, kind: null, covered: 0, weight: 0, stockRatio: null, note: `目标 ETF ${p.etfCode} 当日行情不可用` });
        } else {
          series.set(d, estimateFromProfile({ route: 'etf', profile: p, pctByCode: new Map([[p.etfCode, v]]) }));
        }
      }
    } else if (p && f.route === 'holdings') {
      const looks = p.stocks.map((s) => ({ code: String(s.code), look: makeLookup(`${s.market}.${s.code}`) }));
      for (const d of dayList) {
        const pctByCode = new Map();
        for (const item of looks) {
          const v = item.look(d);
          if (v !== null) pctByCode.set(item.code, v);
        }
        series.set(d, estimateFromProfile({ route: 'holdings', profile: p, stockRatio: gatedRatio, pctByCode }));
      }
    } else {
      const note = p ? (f.route === 'qdii' ? 'QDII 净值滞后一交易日，不做盘中估算' : '未披露持仓，无法穿透估算') : '重仓数据不可用';
      for (const d of dayList) {
        series.set(d, { pct: null, kind: null, covered: 0, weight: 0, stockRatio: null, note });
      }
    }
    out.set(f.code, series);
  }
  return out;
}

/* ---------------------------------------------------------
   当日估值冻结（2026-11-17）
   「当日估值」= 15:00 收盘那一刻的预估涨跌幅，冻结后不再变；
   「当日涨跌」= 当天公布的真实净值涨跌幅。两者必须分开口径，
   否则净值出来后拿估值去比净值，两列永远一样，就失去了「估值准不准」的意义。
   --------------------------------------------------------- */
const FUND_ESTIMATE_FILE = path.join(__dirname, 'data', 'fund-estimate-freeze.json');
// 训练支持最多 180 个交易日，旧的 40 个日期键不够覆盖窗口。归档也可能包含周末。
const FUND_ESTIMATE_KEEP_DAYS = 366;
const CN_CLOSE_MINUTES = 15 * 60; // A 股 / 场外基金 15:00 截止

let fundEstimateCache = null; // { 'YYYY-MM-DD': { [code]: { pct, at, nav } } }

function fundEstimateStore() {
  if (!fundEstimateCache) {
    const raw = dataStore.readJsonFile(FUND_ESTIMATE_FILE, {});
    fundEstimateCache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }
  return fundEstimateCache;
}

function persistFundEstimateStore() {
  const all = fundEstimateStore();
  const days = Object.keys(all).sort();
  const drop = days.slice(0, Math.max(0, days.length - FUND_ESTIMATE_KEEP_DAYS));
  for (const d of drop) delete all[d];
  try {
    dataStore.writeJsonFile(FUND_ESTIMATE_FILE, all);
  } catch (err) {
    console.warn(`[FUND] 估值冻结落盘失败：${err.message}`);
  }
}

function frozenFundEstimateOn(date, code) {
  const day = fundEstimateStore()[String(date)];
  const hit = day && day[String(code)];
  return hit && hit.pct != null && String(hit.pct).trim() && Number.isFinite(Number(hit.pct)) ? hit : null;
}

function frozenFundEstimate(code, today) {
  return frozenFundEstimateOn(today, code);
}

function freezeFundEstimate(code, today, live) {
  const all = fundEstimateStore();
  const day = all[today] || (all[today] = {});
  const existing = frozenFundEstimateOn(today, code);
  if (existing) return existing;
  day[String(code)] = { pct: live.pct, capturedAt: Date.now(), navDate: live.navDate || '', at: live.at || '', nav: live.nav ?? null, kind: live.kind || 'official' };
  persistFundEstimateStore();
  return day[String(code)];
}

/* 场外基金的两个口径一起算：
   - navPctToday：当日涨跌，只认「今天公布的净值」，没出就是 null（不拿估值冒充净值）
   - estimatePct：当日估值，15:00 后冻结；盘中给实时值并标 estimateFrozen=false */
/* 「当日涨跌」列的取值口径（2026-11-17 按用户要求改）：
   目标是「只要有一期准确净值能看就显示出来」，只有真正在等今天净值时才留空：
   - 今天净值已公布（PDATE 就是今天）→ 显示今天的真实净值涨跌幅，标「今日净值」
   - 今天还没到 15:00 收盘，或者今天不是交易日 → 显示最近一期已公布净值的涨跌幅，标「最新净值 · 日期」
   - 今天是交易日、且已过 15:00，但今天的净值还没出 → 返回 null，前端显示 --（不能让昨天的涨跌冒充今天）
   注意：navPctToday 保持「只认今天」的严格语义，供「当日估值」计算与今日净值的偏差用，不受这里影响。 */
/* navDate 到 today 之间隔了几个交易日（只算周一~周五，不含法定节假日）。
   用来识别「净值公布节奏比市场慢一档」的基金：QDII 通常 T+2 才披露净值，
   如果用普通基金的 T+1 口径判断，它会在收盘后长时间显示 --，看着像没数据。 */
function fundNavLagTradingDays(navDate, today) {
  const a = Date.parse(`${navDate}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  let lag = 0;
  for (let t = a + 86400000; t <= b; t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) lag += 1;
  }
  return lag;
}

// 名称就能判定为「延迟披露」的品种复用既有 isQdiiFund()，避免两套判定标准互相打架。
function fundRate(v) {
  return (typeof v === 'number' || typeof v === 'string') && String(v).trim() ? num(v) : null;
}

function fundDayPctView({ navDate, navPct, today, name }) {
  const date = String(navDate || '');
  // 注意 Number(null) === 0：缺数据必须先显式判空，否则会被当成「0% 涨跌」显示出来。
  const present = navPct !== null && navPct !== undefined && navPct !== '';
  const pct = present ? num(navPct) : null;
  const now = zonedParts('Asia/Shanghai');
  const isTradingDay = now.weekday !== 0 && now.weekday !== 6;
  const pastClose = now.minutes >= CN_CLOSE_MINUTES;
  if (!date || pct === null) return { pct: null, date, isToday: false, lagging: false };
  if (date === today) return { pct, date, isToday: true, lagging: false };
  // 延迟披露的基金（lag>=2 个交易日，或名称即 QDII 类）：收盘后也回退显示最近一期净值，
  // 不让它长期挂着 --；普通基金仍按「等今天的净值」留空。
  const lagging = fundNavLagTradingDays(date, today) >= 2 || isQdiiFund(name);
  if (isTradingDay && pastClose && !lagging) return { pct: null, date, isToday: false, lagging: false };
  return { pct, date, isToday: false, lagging };
}

/* 两个口径必须各自独立地算，不能"二选一"：
   - navPctShow：当日涨跌，来自真实净值（口径见 fundDayPctView）
   - estimatePct：当日估值，来自穿透估算/官方估值，15:00 后冻结
   过去的实现是单一口径（净值一出就只剩 nav，估值被整体丢弃），
   导致今日净值公布后「当日估值」变成 --，两列无法对比——估值就失去意义了。 */
function resolveFundPctPair({ code, info, today, pastClose, est }) {
  const gsz = num(info && info.GSZ);
  const gszzl = fundRate(info && info.GSZZL);
  const gzTime = String((info && info.GZTIME) || '');
  const navDate = String((info && info.PDATE) || '');
  const navPct = fundRate(info && info.NAVCHGRT);
  const navPctToday = navDate === today && navPct !== null ? navPct : null;
  const name = String((info && info.SHORTNAME) || (info && info.NAME) || '');
  const dayView = fundDayPctView({ navDate, navPct, today, name });

  const fin = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  // 估值来源优先级：已冻结终值 > 官方盘中估值 > 场内穿透估算。
  // 这三者和「今日净值是否已公布」完全无关。
  const official = fin(gsz) && Number(gsz) > 0 && fin(gszzl) && gzTime.startsWith(today)
    ? { pct: Number(gszzl), at: gzTime, nav: Number(gsz), kind: 'official' }
    : null;
  const viaEst = est && fin(est.pct)
    ? { pct: Number(est.pct), at: '', nav: null, kind: est.kind === 'etf' ? 'etf' : 'holdings' }
    : null;
  const candidate = official || viaEst;

  const base = {
    navPctToday,
    navPctShow: dayView.pct,
    navPctShowDate: dayView.date,
    navPctIsToday: dayView.isToday,
    navPctLagging: dayView.lagging,
  };

  const frozen = frozenFundEstimate(code, today);
  if (frozen) {
    return {
      ...base,
      estimatePct: Number(frozen.pct),
      estimateAt: frozen.at || '',
      estimateNav: frozen.nav === null || frozen.nav === undefined ? null : Number(frozen.nav),
      estimateFrozen: true,
      estimateKind: frozen.kind || 'official',
    };
  }
  // 收盘后第一次拿到当日估值就固化为「当日估值终值」，之后无论净值怎么变都不动它。
  if (candidate && pastClose) {
    const saved = freezeFundEstimate(code, today, { ...candidate, navDate });
    return {
      ...base,
      estimatePct: Number(saved.pct),
      estimateAt: saved.at || '',
      estimateNav: saved.nav === null || saved.nav === undefined ? null : Number(saved.nav),
      estimateFrozen: true,
      estimateKind: saved.kind || 'official',
    };
  }
  if (candidate) {
    return {
      ...base,
      estimatePct: candidate.pct,
      estimateAt: candidate.at,
      estimateNav: candidate.nav,
      estimateFrozen: false,
      estimateKind: candidate.kind,
    };
  }
  return {
    ...base,
    estimatePct: null,
    estimateAt: '',
    estimateNav: null,
    estimateFrozen: false,
    estimateKind: '',
  };
}

// 决定「今天」这一只基金用哪个涨跌口径。优先级：
// 天天基金盘中估值（若哪天恢复）> 当日官方净值 > 场内穿透估算 > 无（标为未更新）。
function resolveFundTodayPct({ navDate, navPct, gsz, gszzl, gzTime, est, today }) {
  // 注意 Number(null) === 0：缺数据时必须显式判空，否则会被当成「0% 涨跌」。
  const fin = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const gzToday = fin(gsz) && Number(gsz) > 0 && fin(gszzl) && String(gzTime || '').startsWith(today);
  if (gzToday) {
    return { pct: Number(gszzl), kind: 'estimate', date: today, label: '盘中估值', note: gzTime || '' };
  }
  if (String(navDate || '') === today && fin(navPct)) {
    return { pct: Number(navPct), kind: 'nav', date: today, label: '今日净值', note: '' };
  }
  if (est && fin(est.pct)) {
    return {
      pct: Number(est.pct),
      kind: est.kind === 'etf' ? 'etf' : 'holdings',
      date: today,
      label: est.kind === 'etf' ? '穿透估算·ETF' : '穿透估算·重仓',
      note: est.note || '',
    };
  }
  return {
    pct: null,
    kind: 'stale',
    date: String(navDate || ''),
    label: '当日未更新',
    note: (est && est.note) || '',
  };
}

async function fetchFundManagerName(code) {
  try {
    const res = await fetch(`https://fundf10.eastmoney.com/jjjl_${encodeURIComponent(code)}.html`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://fundf10.eastmoney.com/' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return '';
    const html = await res.text();
    const match = html.match(/基金经理([^的<]{1,40})的信息/);
    return match ? match[1].replace(/&nbsp;/g, ' ').trim() : '';
  } catch {
    return '';
  }
}

function parseRankRows(text) {
  const match = String(text).match(/datas:\s*(\[[\s\S]*?\])\s*,\s*allRecords\s*:\s*(\d+)/);
  if (!match) throw new Error('基金排行数据格式异常');
  return {
    datas: JSON.parse(match[1]),
    allRecords: Number(match[2]) || 0,
  };
}

async function getStockFundRank(ft = 'gp', sort = 'year', limit = 30, sector = '') {
  const type = STOCK_FUND_TYPES[ft] ? ft : 'gp';
  const sortKey = FUND_SORT_MAP[sort] ? sort : 'year';
  const sc = FUND_SORT_MAP[sortKey];
  const n = Math.min(50, Math.max(5, limit));
  return cached(`stockfundrank:${type}:${sortKey}:${n}:${sector || 'all'}`, 60000, async () => {
    if (sector && sector !== 'all') {
      const all = await getStockFundsAll(type);
      const list = all.items
        .filter((x) => x.sector === sector)
        .sort((a, b) => (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0));
      return {
        type,
        typeLabel: STOCK_FUND_TYPES[type],
        sortKey,
        sector,
        count: list.length,
        date: list[0]?.date || all.items[0]?.date || shanghaiToday(),
        items: list.slice(0, n),
        updatedAt: Date.now(),
      };
    }
    const end = shanghaiToday();
    const startDate = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
    const url =
      'https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=kf' +
      `&ft=${type}&rs=&gs=0&sc=${sc}&st=desc&sd=${startDate}&ed=${end}` +
      `&qdii=&tabSubtype=,,,,,&pi=1&pn=${n}&dx=1`;
    const text = await (await fetch(url, {
      headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://fund.eastmoney.com/' },
      signal: AbortSignal.timeout(20000),
    })).text();
    const parsed = parseRankRows(text);
    const rows = Array.isArray(parsed?.datas) ? parsed.datas : [];
    const items = rows.map((line, index) => {
      const p = String(line).split(',');
      if (p.length < 12) return null;
      return {
        rank: index + 1,
        code: p[0],
        name: p[1],
        pinyin: p[2],
        date: p[3],
        nav: num(p[4]),
        accNav: num(p[5]),
        day: num(p[6]),
        week: num(p[7]),
        month: num(p[8]),
        month3: num(p[9]),
        month6: num(p[10]),
        year: num(p[11]),
        year2: num(p[12]),
        year3: num(p[13]),
        thisYear: num(p[14]),
        since: num(p[15]),
        establish: p[16] || '',
        fee: p[19] || '',
        type: STOCK_FUND_TYPES[type],
        typeKey: type,
      };
    }).filter(Boolean);
    return {
      type,
      typeLabel: STOCK_FUND_TYPES[type],
      sortKey,
      sector: 'all',
      count: parsed?.allRecords || items.length,
      date: items[0]?.date || end,
      items,
      updatedAt: Date.now(),
    };
  });
}

async function getStockFundDetail(code) {
  return cached(`stockfund:${code}`, 60000, async () => {
    const [info, basic, positions, history, managerName, holdingsHistory] = await Promise.all([
      fetchFundMNFInfo([code]).then((rows) => rows[0] || null),
      fetchFundBasic(code).catch(() => null),
      fetchFundPositions(code).catch(() => []),
      fetchFundNav(code, 6).catch(() => []),
      fetchFundManagerName(code),
      getFundHoldingsHistory(code).catch(() => []),
    ]);
    if (!info && !basic) {
      throw new Error('未获取到该基金情报');
    }

    const top = positions.slice(0, 10);
    const secids = top
      .map((p) => {
        const market = String(p.NEWTEXCH ?? p.TEXCH ?? '0');
        return market === '1' ? `1.${p.GPDM}` : `0.${p.GPDM}`;
      })
      .filter(Boolean);
    let quotes = [];
    try { quotes = await fetchQuoteList(secids, 'stock'); } catch { /* 忽略重仓股行情失败 */ }
    const qmap = new Map(quotes.map((q) => [q.code, q]));

    return {
      type: 'stock',
      code,
      info: info ? {
        name: info.SHORTNAME,
        date: info.PDATE,
        nav: num(info.NAV),
        accNav: num(info.ACCNAV),
        dayPct: fundRate(info.NAVCHGRT),
        estimate: num(info.GSZ) > 0 ? num(info.GSZ) : null,
        estimatePct: num(info.GSZ) > 0 ? fundRate(info.GSZZL) : null,
        estimateTime: info.GZTIME,
        marketPrice: num(info.NEWPRICE) > 0 ? num(info.NEWPRICE) : null,
        marketPct: num(info.CHANGERATIO),
      } : null,
      basic: basic ? {
        name: basic.SHORTNAME,
        fullName: basic.FULLNAME,
        ftype: basic.FTYPE,
        manager: managerName || basic.JJJL || '',
        company: basic.JJGS || '',
        size: num(basic.ENDNAV),
        sizeDate: basic.FEGMRQ || '',
        establish: basic.ESTABDATE || '',
        risk: basic.RISKLEVEL || '',
        benchmark: basic.BENCH || '',
        subscribe: basic.SGZT || '',
        redeem: basic.SHZT || '',
        fee: basic.RATE || '',
        minBuy: basic.MINSG || '',
        theme: basic.TTYPENAME || '',
        indexName: basic.INDEXNAME || '',
        sharpe1: num(basic.SHARP1),
        maxDrawdown: num(basic.MAXRETRA1),
      } : null,
      positions: top.map((p) => ({
        code: p.GPDM,
        name: p.GPJC,
        weight: num(p.JZBL),
        changeType: p.PCTNVCHGTYPE || '',
        change: num(p.PCTNVCHG),
        industry: p.INDEXNAME || '',
        pct: qmap.get(p.GPDM)?.pct ?? null,
        price: qmap.get(p.GPDM)?.price ?? null,
      })),
      history: history.slice().reverse().map((r) => ({
        d: r.FSRQ,
        c: num(r.DWJZ),
        pct: fundRate(r.JZZZL),
      })).filter((x) => Number.isFinite(x.c)),
      holdingsHistory,
      updatedAt: Date.now(),
    };
  });
}

async function fetchFundPeriodPerformance(code) {
  const url =
    'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease' +
    `?FCODE=${encodeURIComponent(code)}&deviceid=globalpulse&plat=Android&product=EFund&version=6.2.8&appType=ttjj`;
  const json = await fetchFundJSON(url);
  const map = {
    Z: 'week',
    Y: 'month',
    '3Y': 'month3',
    '6Y': 'month6',
    '1N': 'year',
    '2N': 'year2',
    '3N': 'year3',
    JN: 'thisYear',
    LN: 'since',
  };
  const out = {};
  for (const row of json?.Datas || []) {
    const key = map[row.title];
    if (!key) continue;
    out[key] = {
      value: num(row.syl),
      avg: num(row.avg),
      hs300: num(row.hs300),
      rank: num(row.rank),
      total: num(row.sc),
      diff: num(row.diff),
    };
  }
  return out;
}

function parseHoldingsArchive(text) {
  const blocks = String(text || '').split(/<div class='boxitem w790'>/).slice(1);
  const quarters = [];
  for (const block of blocks) {
    const qm = block.match(/(\d{4})年(\d)季度/);
    if (!qm) continue;
    const dm = block.match(/截止至：<font[^>]*>([^<]+)/);
    const stocks = [];
    for (const tr of block.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const row = tr[1];
      const code = row.match(/<td><a[^>]*>(\d{6})<\/a><\/td>/);
      if (!code) continue;
      const name = row.match(/<td class='tol'><a[^>]*>([^<]+)<\/a><\/td>/);
      const weight = row.match(/class='tor'>([\d.]+)%<\/td>/);
      stocks.push({
        code: code[1],
        name: name ? name[1].replace(/\s+/g, '') : '',
        weight: weight ? num(weight[1]) : null,
      });
    }
    quarters.push({
      quarter: `${qm[1]}Q${qm[2]}`,
      reportDate: dm ? dm[1] : '',
      stocks,
    });
  }
  return quarters.sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)));
}

function attachHoldingChanges(quarters) {
  return quarters.map((q, i) => {
    const prev = quarters[i + 1];
    if (!prev) {
      return { ...q, changes: { new: [], exit: [], increase: [], decrease: [] } };
    }
    const currMap = new Map(q.stocks.map((s) => [s.code, s]));
    const prevMap = new Map(prev.stocks.map((s) => [s.code, s]));
    const added = q.stocks.filter((s) => !prevMap.has(s.code));
    const exited = prev.stocks.filter((s) => !currMap.has(s.code));
    const increased = [];
    const decreased = [];
    for (const s of q.stocks) {
      const old = prevMap.get(s.code);
      if (!old || !Number.isFinite(s.weight) || !Number.isFinite(old.weight)) continue;
      const delta = s.weight - old.weight;
      if (delta > 0.1) increased.push({ code: s.code, name: s.name, delta: round(delta, 2) });
      if (delta < -0.1) decreased.push({ code: s.code, name: s.name, delta: round(delta, 2) });
    }
    return {
      ...q,
      changes: {
        new: added.map((s) => ({ code: s.code, name: s.name, weight: s.weight })),
        exit: exited.map((s) => ({ code: s.code, name: s.name, weight: s.weight })),
        increase: increased,
        decrease: decreased,
      },
    };
  });
}

async function getFundHoldingsHistory(code) {
  return cached(`fundholdings:${code}`, 600000, async () => {
    const year = new Date().getFullYear();
    const years = [year, year - 1];
    const results = await mapLimit(years, 2, async (y) => {
      const url =
        'https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc' +
        `&code=${encodeURIComponent(code)}&topline=10&year=${y}&month=&rt=${Date.now()}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://fundf10.eastmoney.com/' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return [];
      return parseHoldingsArchive(await res.text());
    });
    const seen = new Set();
    const quarters = results.flat()
      .filter((q) => {
        if (!q.reportDate || seen.has(q.quarter)) return false;
        seen.add(q.quarter);
        return true;
      })
      .sort((a, b) => String(b.reportDate).localeCompare(String(a.reportDate)))
      .slice(0, 8);
    return attachHoldingChanges(quarters);
  });
}

function classifyFundSector(name) {
  const n = String(name || '');
  if (/医药|医疗|生物|创新药|疫苗|CXO/i.test(n)) return '医药医疗';
  if (/半导体|芯片|电子|集成电路|消费电子|面板/i.test(n)) return '半导体电子';
  if (/新能源|光伏|储能|锂电|电池|风电|碳中和/i.test(n)) return '新能源';
  if (/白酒|酒|消费|食品|饮料|家电|零售|旅游|养殖|农业|种业/i.test(n)) return '大消费';
  if (/军工|国防|航天|航空|船舶/i.test(n)) return '军工国防';
  if (/证券|银行|金融|保险|非银/i.test(n)) return '金融';
  if (/地产|基建|建筑|建材|水泥/i.test(n)) return '地产基建';
  if (/港股|海外|QDII|纳斯达克|标普|恒生|全球|纳指|日经|德国|法国|美国/i.test(n)) return '海外QDII';
  if (/互联网|传媒|游戏|人工智能|AI|科技|软件|计算机|通信/i.test(n)) return '科技互联网';
  if (/汽车|智能车|汽车零部件/i.test(n)) return '汽车';
  if (/有色|黄金|稀土|资源|煤炭|石油|化工/i.test(n)) return '资源周期';
  if (/红利|价值|低波|股息/i.test(n)) return '红利价值';
  if (/沪深300|中证500|中证1000|上证50|创业板|科创|宽基/i.test(n)) return '宽基指数';
  if (/量化|对冲/i.test(n)) return '量化';
  if (/混合|灵活|平衡|均衡/i.test(n)) return '混合均衡';
  return '其他主题';
}

async function getStockFundsAll(ft = 'gp') {
  const type = STOCK_FUND_TYPES[ft] ? ft : 'gp';
  return cached(`stockfundall:${type}`, 300000, async () => {
    const end = shanghaiToday();
    const startDate = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
    const url =
      'https://fund.eastmoney.com/data/rankhandler.aspx?op=ph&dt=kf' +
      `&ft=${type}&rs=&gs=0&sc=1nzf&st=desc&sd=${startDate}&ed=${end}` +
      '&qdii=&tabSubtype=,,,,,&pi=1&pn=10000&dx=1';
    const text = await (await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://fund.eastmoney.com/' },
      signal: AbortSignal.timeout(25000),
    })).text();
    const parsed = parseRankRows(text);
    const items = (parsed?.datas || []).map((line) => {
      const p = String(line).split(',');
      if (p.length < 12) return null;
      return {
        code: p[0],
        name: p[1],
        nav: num(p[4]),
        date: p[3],
        day: num(p[6]),
        week: num(p[7]),
        month: num(p[8]),
        month3: num(p[9]),
        month6: num(p[10]),
        year: num(p[11]),
        year2: num(p[12]),
        year3: num(p[13]),
        thisYear: num(p[14]),
        since: num(p[15]),
        establish: p[16] || '',
        sector: classifyFundSector(p[1]),
        type: STOCK_FUND_TYPES[type],
        typeKey: type,
      };
    }).filter(Boolean);
    return { type, typeLabel: STOCK_FUND_TYPES[type], count: items.length, items, updatedAt: Date.now() };
  });
}

async function getStockFundSectors(ft = 'gp', sort = 'day') {
  const sortKey = ['day', 'week', 'month', 'month3', 'year'].includes(sort) ? sort : 'day';
  return cached(`stocksectors:${ft}:${sortKey}`, 120000, async () => {
    const data = await getStockFundsAll(ft);
    const groups = new Map();
    for (const item of data.items) {
      if (!groups.has(item.sector)) groups.set(item.sector, []);
      groups.get(item.sector).push(item);
    }
    const sectors = [...groups.entries()].map(([sector, list]) => {
      const n = list.length;
      const avg = (key) => list.reduce((s, x) => s + (Number(x[key]) || 0), 0) / n;
      const sorted = [...list].sort((a, b) => (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0));
      return {
        sector,
        count: n,
        avgDay: round(avg('day'), 2),
        avgWeek: round(avg('week'), 2),
        avgMonth: round(avg('month'), 2),
        avgYear: round(avg('year'), 2),
        leader: sorted[0] ? {
          code: sorted[0].code,
          name: sorted[0].name,
          value: sorted[0][sortKey],
          nav: sorted[0].nav,
        } : null,
        items: sorted.slice(0, 5),
      };
    });
    const avgKey = { day: 'avgDay', week: 'avgWeek', month: 'avgMonth', year: 'avgYear' }[sortKey] || 'avgMonth';
    sectors.sort((a, b) => (Number(b[avgKey]) || 0) - (Number(a[avgKey]) || 0));
    return { type: ft, typeLabel: STOCK_FUND_TYPES[ft] || '股票型', sortKey, sectors, updatedAt: Date.now() };
  });
}

async function getFundCompare(codes) {
  const list = [...new Set(codes.filter(Boolean))].slice(0, 4);
  if (list.length < 2) throw new Error('至少选择 2 只基金进行对比');
  return cached(`fundcompare:${list.join(',')}`, 120000, async () => {
    const items = await mapLimit(list, 3, async (code) => {
      const [info, basic, period, positions, managerName] = await Promise.all([
        fetchFundMNFInfo([code]).then((rows) => rows[0] || null).catch(() => null),
        fetchFundBasic(code).catch(() => null),
        fetchFundPeriodPerformance(code).catch(() => ({})),
        fetchFundPositions(code).catch(() => []),
        fetchFundManagerName(code),
      ]);
      if (!info && !basic) return null;
      return {
        code,
        name: basic?.SHORTNAME || info?.SHORTNAME || code,
        type: basic?.FTYPE || '',
        manager: managerName || basic?.JJJL || '',
        company: basic?.JJGS || '',
        size: num(basic?.ENDNAV),
        risk: basic?.RISKLEVEL || '',
        fee: basic?.RATE || '',
        nav: num(info?.NAV),
        estimate: num(info?.GSZ) > 0 ? num(info.GSZ) : null,
        day: fundRate(info?.NAVCHGRT),
        week: period.week?.value ?? null,
        month: period.month?.value ?? null,
        month3: period.month3?.value ?? null,
        month6: period.month6?.value ?? null,
        year: period.year?.value ?? null,
        year2: period.year2?.value ?? null,
        year3: period.year3?.value ?? null,
        maxDrawdown: num(basic?.MAXRETRA1),
        sharpe: num(basic?.SHARP1),
        holdings: positions.slice(0, 10).map((p) => ({ code: p.GPDM, name: p.GPJC, weight: num(p.JZBL) })),
      };
    });
    const valid = items.filter(Boolean);
    const baseCodes = new Set((valid[0]?.holdings || []).map((h) => h.code));
    valid.forEach((item) => {
      const overlap = item.holdings.filter((h) => baseCodes.has(h.code)).length;
      item.overlap = baseCodes.size ? Math.round((overlap / baseCodes.size) * 100) : null;
    });
    // v2.10.0：对比弹窗加一条「近半年归一化走势」，让「基金比较」不只是一张指标表
    try {
      const series = await getFundPnlSeries(list, 180, { index: false });
      const byCode = new Map(((series && series.items) || []).map((x) => [String(x.code), x.points || []]));
      for (const item of valid) {
        const points = byCode.get(String(item.code)) || [];
        const rows = points
          .map((p) => ({ d: String(p.d).slice(0, 10), c: Number(p.c) }))
          .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.d) && Number.isFinite(p.c) && p.c > 0)
          .sort((a, b) => a.d.localeCompare(b.d));
        if (rows.length >= 2) {
          const base = rows[0].c;
          item.history = rows.map((p) => ({ d: p.d, v: Math.round((p.c / base) * 10000) / 100 }));
        } else {
          item.history = [];
        }
      }
    } catch {
      valid.forEach((item) => { item.history = []; });
    }
    return { items: valid, count: valid.length, updatedAt: Date.now() };
  });
}

function fundBaseName(name) {
  return String(name || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .replace(/[A-Za-z]人民币$/, '')
    .replace(/人民币$/, '')
    .replace(/[A-Za-z]$/, '');
}

async function getHotFunds() {
  return cached('fundhot', 120000, async () => {
    const [equityData, etfFlow] = await Promise.all([
      getAllEquityFunds().catch(() => ({ items: [] })),
      getEtfFlow('inflow', 20).catch(() => ({ items: [] })),
    ]);
    const seen = new Set();
    const seenSector = new Set();
    const stocks = equityData.items
      .filter((x) => (Number(x.year) || 0) > 0 && (Number(x.month) || 0) > 0)
      .sort((a, b) => (Number(b.month) * 0.6 + Number(b.year) * 0.4) - (Number(a.month) * 0.6 + Number(a.year) * 0.4))
      .filter((x) => {
        const key = fundBaseName(x.name);
        if (seen.has(key)) return false;
        if (seenSector.has(x.sector)) return false;
        seen.add(key);
        seenSector.add(x.sector);
        return true;
      })
      .slice(0, 3)
      .map((x) => ({
        code: x.code,
        name: x.name,
        type: 'stock',
        nav: x.nav,
        day: x.day,
        month: x.month,
        year: x.year,
        reason: `近1月 ${pctText(x.month)}，近1年 ${pctText(x.year)}，短期与中期动量同时为正`,
      }));
    const etfs = (etfFlow.items || [])
      .filter((x) => x.mainYi > 0 && x.pct > 0 && x.category !== 'money' && x.category !== 'bond')
      .sort((a, b) => b.mainYi - a.mainYi)
      .slice(0, 3)
      .map((x) => ({
        code: x.code,
        name: x.name,
        type: 'etf',
        nav: x.price,
        day: x.pct,
        mainYi: x.mainYi,
        reason: `主力净流入 ${nf(x.mainYi, 1)} 亿，日涨 ${pctText(x.pct)}`,
      }));
    return {
      stocks,
      etfs,
      updatedAt: Date.now(),
      note: '按阶段涨幅与资金流规则筛选，仅作关注线索，不构成推荐。',
    };
  });
}

async function getFundWarnings() {
  return cached('fundwarnings', 120000, async () => {
    const [equityData, etfFlow] = await Promise.all([
      getAllEquityFunds().catch(() => ({ items: [] })),
      getEtfFlow('outflow', 20).catch(() => ({ items: [] })),
    ]);
    const seen = new Set();
    const stocks = equityData.items
      .filter((x) => (Number(x.month) || 0) < -8 || (Number(x.year) || 0) < -20)
      .sort((a, b) => (Number(a.month) || 0) - (Number(b.month) || 0))
      .filter((x) => {
        const key = fundBaseName(x.name);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 3)
      .map((x) => ({
        code: x.code,
        name: x.name,
        type: 'stock',
        day: x.day,
        month: x.month,
        year: x.year,
        reason: `近1月 ${pctText(x.month)}，近1年 ${pctText(x.year)}，处于弱势区间，需警惕继续回撤`,
      }));
    const etfs = (etfFlow.items || [])
      .filter((x) => x.mainYi < 0 && x.pct < 0 && x.category !== 'money' && x.category !== 'bond')
      .sort((a, b) => a.mainYi - b.mainYi)
      .slice(0, 3)
      .map((x) => ({
        code: x.code,
        name: x.name,
        type: 'etf',
        day: x.pct,
        mainYi: x.mainYi,
        reason: `主力净流出 ${nf(Math.abs(x.mainYi), 1)} 亿，日跌 ${pctText(x.pct)}，短期资金持续撤离`,
      }));
    return {
      stocks,
      etfs,
      updatedAt: Date.now(),
      note: '基于公开数据与固定规则筛选，仅作风险提醒，不构成对基金的管理能力评价。',
    };
  });
}

async function getAllEquityFunds() {
  return cached('allequityfunds', 300000, async () => {
    const types = ['gp', 'zs', 'hh'];
    const batches = await mapLimit(types, 3, (type) => getStockFundsAll(type).catch(() => ({ items: [] })));
    const map = new Map();
    for (const batch of batches) {
      for (const item of batch.items || []) {
        if (!map.has(item.code)) map.set(item.code, item);
      }
    }
    return { count: map.size, items: [...map.values()], types: STOCK_FUND_TYPES };
  });
}

async function getFundSectorFlow() {
  return cached('fundsectorflow', 60000, async () => {
    const [etfFlow, equityData] = await Promise.all([
      getEtfFlow('inflow', 500),
      getAllEquityFunds().catch(() => ({ items: [] })),
    ]);
    const map = new Map();
    const ensure = (sector) => {
      if (!map.has(sector)) {
        map.set(sector, {
          sector,
          etfCount: 0,
          stockCount: 0,
          etfs: [],
          stocks: [],
        });
      }
      return map.get(sector);
    };

    for (const etf of etfFlow.items || []) {
      if (etf.category === 'money' || etf.category === 'bond') continue;
      const item = ensure(classifyFundSector(etf.name));
      item.etfCount += 1;
      item.etfs.push(etf);
    }
    for (const fund of equityData.items || []) {
      const item = ensure(classifyFundSector(fund.name));
      item.stockCount += 1;
      item.stocks.push(fund);
    }

    // 涨跌幅缺报和净流入为零含义不同，每项只统计实际返回的数值。
    function aggregate(rows, key, mean = false) {
      const values = rows.map((x) => x[key]).filter((v) => v != null && v !== '' && Number.isFinite(Number(v)));
      if (!values.length) return null;
      return round(values.reduce((total, v) => total + Number(v), 0) / (mean ? values.length : 1), mean ? 2 : 1);
    }
    const sectors = [...map.values()].map((s) => {
      const etfs = [...s.etfs].sort((a, b) => (b.mainYi ?? -Infinity) - (a.mainYi ?? -Infinity));
      const stocks = [...s.stocks].sort((a, b) => (b.month ?? -Infinity) - (a.month ?? -Infinity));
      return {
        sector: s.sector,
        etfCount: s.etfCount,
        stockCount: s.stockCount,
        fundCount: s.etfCount + s.stockCount,
        etfNet: aggregate(etfs, 'mainYi'),
        etfAvgPct: aggregate(etfs, 'pct', true),
        etfAmount: aggregate(etfs, 'amountYi'),
        stockAvgDay: aggregate(stocks, 'day', true),
        stockAvgMonth: aggregate(stocks, 'month', true),
        stockAvgYear: aggregate(stocks, 'year', true),
        leaderEtf: etfs[0] ? {
          code: etfs[0].code, name: etfs[0].name, pct: etfs[0].pct, mainYi: etfs[0].mainYi,
        } : null,
        leaderStock: stocks[0] ? {
          code: stocks[0].code, name: stocks[0].name, day: stocks[0].day, month: stocks[0].month,
        } : null,
        etfs: etfs.slice(0, 10).map((x) => ({
          code: x.code, name: x.name, price: x.price, pct: x.pct, mainYi: x.mainYi, amountYi: x.amountYi,
        })),
        stocks: stocks.slice(0, 6).map((x) => ({
          code: x.code, name: x.name, nav: x.nav, day: x.day, month: x.month, year: x.year,
        })),
      };
    }).sort((a, b) => b.etfNet - a.etfNet);

    const netInflow = aggregate(sectors, 'etfNet');
    return {
      sectors,
      unavailable: Boolean(etfFlow.unavailable) || netInflow == null,
      disabled: Boolean(etfFlow.disabled),
      netInflow,
      inflowCount: sectors.filter((s) => s.etfNet > 0).length,
      outflowCount: sectors.filter((s) => s.etfNet < 0).length,
      etfCount: etfFlow.items.filter((x) => x.category !== 'money' && x.category !== 'bond').length,
      stockCount: equityData.items?.length || 0,
      date: etfFlow.date,
      updatedAt: Date.now(),
    };
  });
}

/* =========================================================
   场外基金资金流（基金季报申购 / 赎回）
   ========================================================= */
function openFundCategory(name = '') {
  const s = String(name);
  if (/货币|现金|添益|快线|日利|理财|保证金|活期|日鑫|安鑫|天天宝|现金宝/.test(s)) return 'money';
  if (/黄金|白银|有色|原油|豆粕|贵金属|能源化工|商品期货|商品ETF/.test(s)) return 'commodity';
  if (/债券|纯债|信用债|利率债|短债|中短债|转债|债/.test(s)) return 'bond';
  if (/混合|灵活|平衡|配置/.test(s) && !/指数|ETF联接|联接/.test(s)) return 'mixed';
  if (/指数|ETF联接|联接|沪深300|中证|上证50|创业板|科创|北证|MSCI|A500|A50|纳指|标普|恒生|日经|德国|法国|美国/.test(s)) return 'index';
  if (/回报|优选|成长|价值|精选|全球|海外|QDII|中概/.test(s)) return 'mixed';
  if (/股票/.test(s)) return 'equity';
  return 'mixed';
}

const OPEN_FUND_CATEGORIES = new Set(['all', 'equity', 'mixed', 'index', 'bond', 'money', 'commodity']);

function parseGmbdRows(text) {
  const source = String(text || '');
  const dataMatch = source.match(/data:\s*(\[[\s\S]*?\])\s*,\s*record:/);
  if (!dataMatch) return { data: [], record: 0 };
  try {
    const data = JSON.parse(dataMatch[1]);
    const record = Number((source.match(/record:"(\d+)"/) || [])[1]) || data.length;
    return { data: Array.isArray(data) ? data : [], record };
  } catch {
    return { data: [], record: 0 };
  }
}

async function fetchGmbdPage(period, page, sort = 'qmzfe') {
  const url =
    'https://fund.eastmoney.com/data/FundDataPortfolio_Interface.aspx' +
    `?dt=8&t=${encodeURIComponent(period)}&pn=2000&pi=${page}&mc=hypzDetail&st=desc&sc=${sort}`;
  return parseGmbdRows(await fetchFundText(url));
}

async function getGmbdLatestPeriod() {
  try {
    const text = await fetchFundText(
      'https://fund.eastmoney.com/data/FundDataPortfolio_Interface.aspx?dt=13&collname=Gmbd&mc=quarterlist',
    );
    const m = String(text).match(/data:\s*(\[[^\]]*\])/);
    if (m) {
      const list = JSON.parse(m[1]);
      if (Array.isArray(list) && list.length) return String(list[0]);
    }
  } catch { /* 回退到按当前季度推算 */ }
  const now = new Date();
  const year = now.getFullYear();
  const quarter = Math.max(1, Math.ceil((now.getMonth() + 1) / 3) - 1) || 1;
  return `${year}_${quarter}`;
}

function gmbdPeriodLabel(period) {
  const [year, quarter] = String(period || '').split('_');
  return year && quarter ? `${year}Q${quarter}` : String(period || '--');
}

function isExchangeTradedFund(code, name = '') {
  const s = String(name || '');
  // 519 开放式份额及 ETF 联接按基金净值核对，不能按交易所 ETF 收盘价估算。
  if (/^519/.test(String(code)) || /联接/.test(s)) return false;
  if (/LOF|ETF/i.test(s)) return true;
  return /^(51(?!9)|56|58|15|16|18)/.test(String(code));
}

async function loadOpenFundFlowRaw() {
  return cached('openfundflow:raw', 6 * 60 * 60 * 1000, async () => {
    const period = await getGmbdLatestPeriod();
    const first = await fetchGmbdPage(period, 1);
    if (!first.data.length) throw new Error('基金季度规模数据暂不可用');
    const pageCount = Math.max(1, Math.ceil(first.record / 2000));
    const rest = pageCount > 1
      ? await mapLimit(Array.from({ length: pageCount - 1 }, (_, i) => i + 2), 4, (page) => fetchGmbdPage(period, page))
      : [];
    const rows = [...first.data, ...rest.flatMap((p) => p.data)];
    const toNum = (v) => {
      const s = String(v == null ? '' : v).replace(/,/g, '').trim();
      if (!s) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const map = new Map();
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [code, name, subRaw, redRaw, shareRaw, sizeRaw] = row;
      if (!code || !name) continue;
      // 场外口径：剔除 ETF / LOF 等场内基金，保留 ETF 联接基金。
      if (isExchangeTradedFund(code, name)) continue;
      const sub = toNum(subRaw);
      const red = toNum(redRaw);
      const share = toNum(shareRaw);
      const size = toNum(sizeRaw);
      if (![sub, red, share, size].every((v) => v !== null)) continue;
      if (share <= 0 || size <= 0) continue;
      const nav = size / share;
      if (!Number.isFinite(nav) || nav <= 0 || nav > 50) continue;
      const netShare = sub - red;
      map.set(String(code), {
        code: String(code),
        name: String(name),
        category: openFundCategory(name),
        subYi: round(sub, 2),
        redYi: round(red, 2),
        netShareYi: round(netShare, 2),
        nav: round(nav, 3),
        netYi: round(netShare * nav, 2),
        sizeYi: round(size, 2),
      });
    }
    return {
      period,
      periodLabel: gmbdPeriodLabel(period),
      items: [...map.values()],
      updatedAt: Date.now(),
    };
  });
}

async function getOpenFundFlow(category = 'all', limit = 50) {
  const cat = OPEN_FUND_CATEGORIES.has(category) ? category : 'all';
  const n = Math.min(100, Math.max(10, Number(limit) || 50));
  const raw = await loadOpenFundFlowRaw();
  const items = cat === 'all' ? raw.items : raw.items.filter((x) => x.category === cat);
  const inflow = items.filter((x) => x.netYi > 0).sort((a, b) => b.netYi - a.netYi);
  const outflow = items.filter((x) => x.netYi < 0).sort((a, b) => a.netYi - b.netYi);
  const sum = (rows) => round(rows.reduce((s, x) => s + x.netYi, 0), 1);
  return {
    period: raw.period,
    periodLabel: raw.periodLabel,
    category: cat,
    sample: items.length,
    inflowCount: inflow.length,
    outflowCount: outflow.length,
    inflowTotal: sum(inflow),
    outflowTotal: sum(outflow),
    inflow: inflow.slice(0, n),
    outflow: outflow.slice(0, n),
    updatedAt: Date.now(),
  };
}

/* =========================================================
   场外基金每日代理榜（目标 ETF 实时主力流 × 规模占比）
   ========================================================= */
const FUND_PROVIDERS = [
  '华泰柏瑞', '易方达', '华夏', '嘉实', '南方', '广发', '天弘', '富国', '汇添富', '招商',
  '工银瑞信', '工银', '国泰', '鹏华', '银华', '建信', '中欧', '兴全', '兴证全球', '博时',
  '前海开源', '景顺长城', '交银施罗德', '交银', '大成', '万家', '国联安', '华安', '海富通',
  '平安', '兴业', '中银', '永赢', '国投瑞银', '泰康', '新华', '方正富邦', '中信保诚', '中信建投',
  '中金', '申万菱信', '东方', '光大保德信', '长城', '长盛', '诺安', '宝盈', '摩根', '中邮',
  '华商', '金鹰', '汇安', '创金合信', '西部利得', '圆信永丰', '中庚', '睿远', '泉果', '路博迈',
  '贝莱德', '施罗德', '联博', '摩根士丹利', '宏利', '安联', '惠理', '惠升', '国新国证',
  '华润元大', '兴华', '明亚', '易米', '百嘉', '东财', '西藏东财', '国寿安保', '泰达宏利',
  '中加', '中融', '国联', '国金', '国海', '华宝', '华富', '华泰', '汇丰晋信', '浙商',
  '德邦', '财通', '东海', '东吴', '国都', '恒越', '弘毅远方', '华宸未来', '汇泉', '江信',
  '九泰', '凯石', '民生加银', '南华', '前海联合', '人保资产', '瑞达', '上银', '尚正', '太平',
  '天治', '同泰', '先锋', '湘财', '新沃', '信达澳亚', '兴银', '益民', '英大', '友邦',
  '长安', '中航', '中科沃土', '朱雀', '博道', '博远', '淳厚', '达诚', '东方红', '东兴',
  '蜂巢', '富荣', '格林', '华泰保兴', '金信', '诺德', '中海', '中银证券', '国联证券',
  '长江资管', '国君资管', '海通资管', '浙商资管', '光证资管', '中泰资管', '银河金汇',
  '渤海汇金', '广发资管', '齐鲁资管', '国信证券', '平安证券', '申万宏源', '中信证券',
  '中金公司', '华融', '信达', '东方资产', '长城资产',
];

const FUND_THEME_ALIASES = {
  证券: ['券商'],
  券商: ['证券'],
  酒: ['白酒'],
  白酒: ['酒'],
  半导体: ['芯片'],
  芯片: ['半导体'],
  医疗: ['医药'],
  医药: ['医疗'],
  国防: ['军工'],
  军工: ['国防'],
  纳斯达克: ['纳指'],
  纳指: ['纳斯达克'],
  标普500: ['标普'],
  标普: ['标普500'],
  恒生: ['港股'],
  港股: ['恒生'],
  新能源: ['新能源车', '新能车'],
  新能源车: ['新能源'],
  人工智能: ['AI'],
  AI: ['人工智能'],
};

function normalizeFundTheme(name) {
  let s = String(name || '');
  for (const p of FUND_PROVIDERS) s = s.split(p).join('');
  s = s
    .replace(/ETF联接|ETF\s*联接|联接基金|联接|ETF/gi, '')
    .replace(/交易型开放式指数证券投资基金|证券投资基金|基金/g, '')
    .replace(/指数增强|指数|增强|发起式|LOF|QDII/gi, '')
    .replace(/人民币|美元|现汇|现钞|持有期|定期开放|定开|个月|年/g, '')
    .replace(/[（）()\s·\-—_,，]/g, '');
  s = s.replace(/[ABCEI]$/, '');
  return s;
}

function fundThemeVariants(token) {
  const out = new Set([token]);
  for (const [key, vals] of Object.entries(FUND_THEME_ALIASES)) {
    if (!token.includes(key)) continue;
    for (const v of vals) out.add(token.split(key).join(v));
  }
  return [...out].filter((v) => v.length >= 2);
}

async function fetchTencentEtfSizes(codes) {
  const list = [...new Set((codes || []).filter(Boolean))];
  const symbols = list
    .map((code) => (/^5/.test(code) ? `sh${code}` : /^(15|16|18)/.test(code) ? `sz${code}` : null))
    .filter(Boolean);
  if (!symbols.length) return new Map();
  const chunks = [];
  for (let i = 0; i < symbols.length; i += 50) chunks.push(symbols.slice(i, i + 50));
  const responses = await mapLimit(chunks, 2, async (chunk) => {
    const res = await fetch(`https://qt.gtimg.cn/q=${chunk.join(',')}`, {
      headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`腾讯行情 HTTP ${res.status}`);
    return new TextDecoder('gbk').decode(Buffer.from(await res.arrayBuffer()));
  });
  const map = new Map();
  for (const text of responses) {
    for (const line of String(text).split(';')) {
      const m = line.match(/v_(?:sh|sz)(\d{6})="([^"]*)"/);
      if (!m) continue;
      const fields = m[2].split('~');
      const total = num(fields[45]);
      const float = num(fields[44]);
      const sizeYi = total && total > 0 ? total : (float && float > 0 ? float : null);
      const price = num(fields[3]);
      if (sizeYi === null || sizeYi <= 0) continue;
      map.set(m[1], { sizeYi, price, name: fields[1] || '' });
    }
  }
  return map;
}

let etfFlowBlockedUntil = 0;
let push2hisChain = Promise.resolve();
let lastPush2hisAt = 0;

// push2his 对并发和频率很敏感：串行 + 至少 1.2 秒间隔，避免再次触发 IP 级限流。
function schedulePush2his(task) {
  const run = push2hisChain.then(async () => {
    const wait = Math.max(0, 1200 - (Date.now() - lastPush2hisAt));
    if (wait) await sleep(wait);
    lastPush2hisAt = Date.now();
    return task();
  });
  push2hisChain = run.catch(() => {});
  return run;
}

async function fetchEtfDailyFlow(code) {
  if (Date.now() < etfFlowBlockedUntil) throw new Error('ETF 每日资金流暂不可用');
  return cached(`etfdayflow:${code}`, 30 * 60 * 1000, async () => {
    const secid = fundSecid(code);
    if (!secid) return null;
    const url =
      'https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get' +
      `?lmt=2&klt=101&secid=${secid}&fields1=f1,f2,f3,f7` +
      '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61';
    return schedulePush2his(async () => {
      try {
        const res = await fetch(url, { headers: EM_HEADERS, signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`ETF 资金流 HTTP ${res.status}`);
        const json = await res.json();
        const lines = json?.data?.klines || [];
        const last = lines[lines.length - 1];
        if (!last) return null;
        const p = String(last).split(',');
        const main = num(p[1]);
        if (main === null) return null;
        return {
          date: p[0],
          mainYi: round(main / 1e8, 2),
          mainPct: num(p[6]),
        };
      } catch (err) {
        // 上游被限流时不要连续重试，30 分钟内直接快速失败。
        etfFlowBlockedUntil = Date.now() + 30 * 60 * 1000;
        throw err;
      }
    });
  });
}

async function getDailyProxyBoard(limit = 50) {
  // 此榜会逐只查询最多 20 只 ETF 的东财资金流，与资金全榜共用开关。
  if (!ETF_FLOW_ENABLED) return { disabled: true, unavailable: true, note: ETF_FLOW_NOTE,
    updatedAt: Date.now(), matched: 0, etfCount: 0, inflow: [], outflow: [], total: 0 };
  return cached('funddailproxy:v2', 5 * 60 * 1000, async () => {
    let etfUniverse;
    let openRaw;
    try {
      etfUniverse = await getEtfUniverse();
    } catch {
      return {
        unavailable: true,
        note: 'ETF 列表暂不可用，稍后重试',
        updatedAt: Date.now(),
        matched: 0,
        etfCount: 0,
        inflow: [],
        outflow: [],
        total: 0,
      };
    }
    try {
      openRaw = await loadOpenFundFlowRaw();
    } catch {
      return {
        unavailable: true,
        note: '场外基金季报规模暂不可用，稍后重试',
        updatedAt: Date.now(),
        matched: 0,
        etfCount: 0,
        inflow: [],
        outflow: [],
        total: 0,
      };
    }
    const etfs = (etfUniverse || [])
      .filter((x) => x.name && x.price !== null && x.category !== 'money' && x.category !== 'bond')
      .map((x) => ({ ...x, theme: normalizeFundTheme(x.name) }))
      .filter((x) => x.theme);
    const openFunds = (openRaw.items || [])
      .filter((x) => x.sizeYi > 0)
      .filter((x) => x.category === 'index' || /指数|ETF联接|联接/.test(x.name));

    const matched = [];
    for (const fund of openFunds) {
      const theme = normalizeFundTheme(fund.name);
      if (!theme) continue;
      let best = null;
      for (const etf of etfs) {
        for (const variant of fundThemeVariants(etf.theme)) {
          if (variant.length < 2) continue;
          const idx = theme.indexOf(variant);
          if (idx < 0) continue;
          const after = theme[idx + variant.length] || '';
          if (/\d$/.test(variant) && /\d/.test(after)) continue;
          const len = variant.length;
          if (!best || len > best.len || (len === best.len && (etf.amountYi || 0) > (best.etf.amountYi || 0))) {
            best = { etf, len };
          }
          break;
        }
      }
      if (best) matched.push({ fund, etf: best.etf });
    }
    if (!matched.length) {
      return {
        updatedAt: Date.now(),
        matched: 0,
        etfCount: 0,
        inflow: [],
        outflow: [],
        total: 0,
        note: '没有匹配到可用的目标 ETF',
      };
    }
    // 代理值按场外基金规模分摊，规模最大的基金决定榜单；限制候选数量，避免对上游发起过多请求。
    matched.sort((a, b) => b.fund.sizeYi - a.fund.sizeYi);
    const candidates = matched.slice(0, 200);
    const targetCodes = [...new Set(candidates.map((m) => m.etf.code))].slice(0, 20);
    const probe = await fetchEtfDailyFlow(targetCodes[0]).catch(() => null);
    if (!probe) {
      return {
        unavailable: true,
        note: '目标 ETF 规模或每日资金流暂不可用，稍后重试',
        updatedAt: Date.now(),
        matched: 0,
        etfCount: 0,
        inflow: [],
        outflow: [],
        total: 0,
      };
    }
    const [etfSizes, dailyFlows] = await Promise.all([
      fetchTencentEtfSizes(targetCodes).catch(() => new Map()),
      mapLimit(targetCodes, 2, (code) => fetchEtfDailyFlow(code).catch(() => null)),
    ]);
    const flowMap = new Map(targetCodes.map((code, i) => [code, dailyFlows[i]]));
    const rows = [];
    for (const { fund, etf } of candidates) {
      if (!flowMap.has(etf.code)) continue;
      const etfSize = etfSizes.get(etf.code);
      const flow = flowMap.get(etf.code);
      if (!etfSize || etfSize.sizeYi <= 0 || !flow || !Number.isFinite(flow.mainYi)) continue;
      const ratio = Math.max(0, Math.min(1, fund.sizeYi / etfSize.sizeYi));
      const proxyYi = flow.mainYi * ratio;
      if (!Number.isFinite(proxyYi) || Math.abs(proxyYi) < 0.001) continue;
      rows.push({
        code: fund.code,
        name: fund.name,
        category: fund.category,
        sizeYi: fund.sizeYi,
        targetCode: etf.code,
        targetName: etf.name,
        targetMainYi: flow.mainYi,
        targetPct: flow.mainPct,
        targetDate: flow.date,
        targetSizeYi: etfSize.sizeYi,
        ratio: round(ratio * 100, 2),
        proxyYi: round(proxyYi, 2),
      });
    }
    if (!rows.length) {
      return {
        unavailable: true,
        note: '目标 ETF 规模或每日资金流暂不可用，稍后重试',
        updatedAt: Date.now(),
        matched: 0,
        etfCount: 0,
        inflow: [],
        outflow: [],
        total: 0,
      };
    }
    const inflow = rows.filter((x) => x.proxyYi > 0).sort((a, b) => b.proxyYi - a.proxyYi);
    const outflow = rows.filter((x) => x.proxyYi < 0).sort((a, b) => a.proxyYi - b.proxyYi);
    const dates = rows.map((x) => x.targetDate).filter(Boolean).sort();
    return {
      updatedAt: Date.now(),
      matched: rows.length,
      etfCount: new Set(rows.map((x) => x.targetCode)).size,
      flowDate: dates[dates.length - 1] || null,
      inflow: inflow.slice(0, limit),
      outflow: outflow.slice(0, limit),
      inflowTotal: round(inflow.reduce((s, x) => s + x.proxyYi, 0), 1),
      outflowTotal: round(outflow.reduce((s, x) => s + x.proxyYi, 0), 1),
      total: rows.length,
    };
  });
}

async function getNews(limit = 40) {
  return cached(`news:${limit}`, 90000, async () => {
    const { data } = await runSource('news', [limit]);
    const sentiment = aggregateNews(data.items);
    return {
      items: sentiment.items,
      sentiment: {
        score: sentiment.score,
        label: sentiment.label,
        positive: sentiment.positive,
        negative: sentiment.negative,
      },
      source: data.source,
      ...(data.akshareInterface ? { akshareInterface: data.akshareInterface } : {}),
      updatedAt: Date.now(),
    };
  });
}

async function getSearch(query) {
  const q = String(query || '').trim();
  if (!q) return { items: [] };
  const url =
    'https://searchapi.eastmoney.com/api/suggest/get?input=' +
    encodeURIComponent(q) +
    '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=10';
  const json = await fetchJSON(url, 7000);
  const items = (json?.QuotationCodeTable?.Data || [])
    .filter((d) => d.QuoteID)
    .map((d) => ({
      code: d.Code,
      name: d.Name,
      secid: d.QuoteID,
      market: d.MktNum,
      type: d.SecurityTypeName,
      pinyin: d.PinYin,
      classify: d.Classify,
    }))
    .sort((a, b) => (a.classify === 'AStock' ? -1 : 0) - (b.classify === 'AStock' ? -1 : 0));
  return { items };
}

async function getStock(secid, risk = 'balanced', fqt = 0) {
  const fq = [0, 1, 2].includes(Number(fqt)) ? Number(fqt) : 0;
  const lvl = normalizeRisk(risk);
  return cached(`stock:${secid}:${lvl}:fq${fq}`, 30000, async () => {
    const [quotes, kline] = await Promise.all([
      fetchQuoteList([secid], 'stock'),
      getKline(secid, 101, 160, fq),
    ]);
    const quote = quotes[0];
    if (!quote) throw new Error('未找到该标的');
    if (quote.main === null || quote.main === undefined) {
      // 腾讯 / 新浪快照不含主力净流入，个股详情页单独补一次新浪当日资金结构。
      try {
        const flow = await sinaStockFlow(secid);
        if (flow && flow.snapshot) {
          quote.main = Math.round(flow.snapshot.main * 1e8);
          quote.mainYi = flow.snapshot.main;
          quote.mainPct = null;
          quote.flowSnapshot = flow.snapshot;
          quote.flowSource = 'sina';
        }
      } catch { /* 忽略，详情页仍展示价格数据 */ }
    }
    kline.name = quote.name || kline.name;
    kline.code = quote.code || kline.code;
    const result = watchAdvice(quote,kline,{risk:lvl,holidays:loadPaperHolidays(),adjusted:fq!==0});
    return { quote, kline, ...result, updatedAt: Date.now() };
  });
}

async function getWatchlist(secids, risk = 'balanced', phase = '') {
  // 首屏请求只取报价，随后分批补评分。保留旧客户端一次性请求的兼容返回。
  const lvl = normalizeRisk(risk);
  const unique = [...new Set(secids.filter(Boolean))].slice(0, 200);
  if (!unique.length) return { items: [], updatedAt: Date.now() };
  const quotes = await paperSweep.quoteBatch(paperQuotes)(unique);
  if (!quotes.length) throw Object.assign(new Error('未收到自选报价'), {status:503});
  if (phase === 'quotes') return { items: quotes.map(quote => ({ quote })), updatedAt: Date.now() };
  const adviceSecids = new Set(unique.slice(0, 60));
  const holidays = loadPaperHolidays();
  const score = async quote => {
    if (!adviceSecids.has(quote.secid)) return { quote, advice: null };
    try {
      const kline = await getKline(quote.secid, 101, 120);
      return {quote,...watchAdvice(quote,kline,{risk:lvl,holidays})};
    } catch {
      return { quote, advice: null, reason:'日线暂不可用' };
    }
  };
  const settled = phase==='scores' ? await collectWatchScores(quotes,score) : await mapLimit(quotes,6,score);
  return { items: settled, updatedAt: Date.now() };
}

async function getAdvice(risk = 'balanced') {
  const lvl = normalizeRisk(risk); // v2.33.0：白名单 + LRU（以前可被任意 risk 字符串灌缓存）
  return cached(`advice:${lvl}`, 120000, async () => {
    const fallbackSectors = { type: 'industry', total: 0, items: [], inflowCount: 0, outflowCount: 0, netInflow: 0 };
    const fallbackNews = { items: [], sentiment: { score: 0, label: '中性', positive: 0, negative: 0 } };
    const [overview, sse, szse, cyb, hs300, sectors, news] = await Promise.all([
      getOverview(),
      getKline('1.000001', 101, 180).catch(() => null),
      getKline('0.399001', 101, 180).catch(() => null),
      getKline('0.399006', 101, 180).catch(() => null),
      getKline('1.000300', 101, 180).catch(() => null),
      getSectors('industry').catch(() => fallbackSectors),
      getNews(40).catch(() => fallbackNews),
    ]);
    return marketAdvice({
      overview: { ...overview, risk: lvl },
      klines: { sse, szse, cyb, hs300 },
      sectors,
      news,
    });
  });
}

/* =========================================================
   智能策略 · 作战中心
   涨停池 / 板块确认 / 资金异动 / 连板梯队 / 十日异动 / 时间轴
   ========================================================= */
const PUSH2EX_BASE = 'https://push2ex.eastmoney.com';
const POOL_UT = '7eea3edcaed734bea9cbfc24409ed989';
const BATTLE_STOCK_FS = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048';
const BATTLE_MOVE_FIELDS = 'f2,f3,f4,f5,f6,f8,f10,f11,f12,f13,f14,f15,f16,f17,f18,f22,f62,f100,f184';

// 东方财富 clist 在部分网络环境会被上游直接拒绝；失败后短时冷却，
// 后续请求直接用新浪 / 腾讯回退，避免每次刷新都重试 4 次、拖慢整页。
let clistCoolingUntil = 0;
async function clistJSON(url, timeout = 12000) {
  if (Date.now() < clistCoolingUntil) throw new Error('东方财富 clist 冷却中');
  try {
    return await fetchJSON(url, timeout);
  } catch (err) {
    clistCoolingUntil = Date.now() + 3 * 60 * 1000;
    throw err;
  }
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// 作战中心的交易日 key：返回 YYYYMMDD（紧凑格式，供东财涨停池 / 日期回退使用）。
// 注意不要与使用统计的 statsDateKey 混用：后者返回 YYYY-MM-DD，重名会让涨停池日期解析失败。
function battleDateKey(offsetDays = 0) {
  const p = zonedParts('Asia/Shanghai');
  const d = new Date(`${p.date}T12:00:00+08:00`);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

function shiftDateKey(key, days) {
  const text = String(key || '');
  const d = new Date(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T12:00:00+08:00`);
  if (Number.isNaN(d.getTime())) throw new Error(`shiftDateKey 收到非法日期: "${text}"`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

function dateKeyText(key) {
  const s = String(key || '');
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s;
}

function clockText(value) {
  const s = String(value || '0').padStart(6, '0');
  if (!/^\d{6}$/.test(s) || s === '000000') return '--';
  return `${s.slice(0, 2)}:${s.slice(2, 4)}`;
}

function clockMinutes(value) {
  const s = String(value || '0').padStart(6, '0');
  if (!/^\d{6}$/.test(s)) return null;
  return Number(s.slice(0, 2)) * 60 + Number(s.slice(2, 4));
}

function limitRatioOf(code, name) {
  const c = String(code || '');
  const n = String(name || '');
  if (/^(N|C)/.test(n)) return null;
  // v2.27.0：跟踪创业板 / 科创板的场内 ETF 涨跌幅 20%（159xxx 创业板 ETF、588xxx 科创板 ETF）
  if (/^(159|588)\d{3}$/.test(c)) return 0.2;
  if (/ST/i.test(n)) return /^(30|68)/.test(c) ? 0.2 : 0.05;
  if (/^(30|68)/.test(c)) return 0.2;
  if (/^[489]/.test(c)) return 0.3;
  return 0.1;
}

async function fetchPoolRaw(kind, dateKey) {
  const sort = kind === 'DT' ? 'fund:asc' : 'fbt:asc';
  const url =
    `${PUSH2EX_BASE}/getTopic${kind}Pool?ut=${POOL_UT}&dpt=wz.ztzt` +
    `&Pageindex=0&pagesize=500&sort=${sort}&date=${dateKey}`;
  const json = await fetchJSON(url, 12000);
  const data = json && json.data;
  return {
    date: data && data.qdate ? String(data.qdate) : dateKey,
    total: data && Number(data.tc) ? Number(data.tc) : 0,
    pool: data && Array.isArray(data.pool) ? data.pool : [],
  };
}

function normalizePoolItem(r, kind) {
  const price = num(r.p);
  const fbt = num(r.fbt);
  const lbt = num(r.lbt);
  return {
    code: String(r.c || ''),
    market: Number(r.m),
    secid: `${r.m}.${r.c}`,
    name: r.n || '',
    price: price === null ? null : round(price / 1000, 2),
    pct: round(num(r.zdp), 2),
    amountYi: num(r.amount) === null ? null : round(num(r.amount) / 1e8, 2),
    floatCapYi: num(r.ltsz) === null ? null : round(num(r.ltsz) / 1e8, 1),
    turnover: round(num(r.hs), 2),
    boards: Number(r.lbc) || 1,
    firstSeal: clockText(fbt),
    firstMin: clockMinutes(fbt),
    lastSeal: clockText(lbt),
    lastMin: clockMinutes(lbt),
    sealFundYi: num(r.fund) === null ? null : round(num(r.fund) / 1e8, 2),
    breakCount: Number(r.zbc) || 0,
    statDays: r.zttj && Number(r.zttj.days) ? Number(r.zttj.days) : null,
    statBoards: r.zttj && Number(r.zttj.ct) ? Number(r.zttj.ct) : null,
    industry: r.hybk || '',
    days: Number(r.days) || null,
    oneWord: kind === 'ZT' && fbt !== null && fbt <= 92500 && (Number(r.zbc) || 0) === 0,
    kind,
  };
}

let poolDateHint = '';

async function getPools() {
  return cached('battle:pools', 15000, async () => {
    const today = battleDateKey();
    let dateKey = poolDateHint || today;
    let zt = null;
    for (let i = 0; i < 10; i += 1) {
      try {
        zt = await fetchPoolRaw('ZT', dateKey);
      } catch {
        zt = null;
      }
      if (zt && zt.pool.length) break;
      dateKey = shiftDateKey(dateKey, -1);
    }
    if (!zt) zt = { date: dateKey, total: 0, pool: [] };
    const realDate = zt.date || dateKey;
    poolDateHint = realDate;
    const [zb, dt] = await Promise.all([
      fetchPoolRaw('ZB', realDate).catch(() => ({ date: realDate, total: 0, pool: [] })),
      fetchPoolRaw('DT', realDate).catch(() => ({ date: realDate, total: 0, pool: [] })),
    ]);
    const ztItems = zt.pool.map((r) => normalizePoolItem(r, 'ZT')).sort((a, b) => b.boards - a.boards || (a.firstMin || 9999) - (b.firstMin || 9999));
    const zbItems = zb.pool.map((r) => normalizePoolItem(r, 'ZB')).sort((a, b) => (a.firstMin || 9999) - (b.firstMin || 9999));
    const dtItems = dt.pool.map((r) => normalizePoolItem(r, 'DT')).sort((a, b) => (a.lastMin || 9999) - (b.lastMin || 9999));
    const maxBoards = ztItems.reduce((m, x) => Math.max(m, x.boards || 1), 0);
    const breakRate = zt.total + zb.total ? zb.total / (zt.total + zb.total) : 0;
    return {
      dateKey: realDate,
      date: dateKeyText(realDate),
      updatedAt: Date.now(),
      zt: { total: zt.total || ztItems.length, items: ztItems },
      zb: { total: zb.total || zbItems.length, items: zbItems },
      dt: { total: dt.total || dtItems.length, items: dtItems },
      maxBoards,
      breakRate: round(breakRate * 100, 1),
    };
  });
}

function sealHistogram(pools) {
  const bins = [{ label: '竞价', min: 565, max: 570 }];
  for (let m = 570; m < 900; m += 30) {
    if (m >= 690 && m < 780) continue; // 午间休市不产生封板事件
    bins.push({ label: `${String(Math.floor(m / 60)).padStart(2, '0')}:${m % 60 === 0 ? '00' : '30'}`, min: m, max: m + 30 });
  }
  const rows = bins.map((b) => ({ ...b, sealed: 0, broken: 0 }));
  const place = (min, field) => {
    if (min === null || !Number.isFinite(min)) return;
    const idx = rows.findIndex((b) => min >= b.min && min < b.max);
    if (idx >= 0) rows[idx][field] += 1;
  };
  for (const item of pools.zt.items) place(item.firstMin, 'sealed');
  for (const item of pools.zb.items) place(item.firstMin, 'broken');
  return { bins: rows, updatedAt: Date.now() };
}

/* ---------- 集合竞价开盘分布（按交易日缓存一份全市场快照） ---------- */
const auctionState = { key: '', running: false, done: 0, totalPages: 0, scanned: 0, data: null, updatedAt: 0, error: null };
const AUCTION_FILE = (key) => path.join(__dirname, 'data', `auction-${key}.json`);

async function fetchAuctionPage(page) {
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=' + page +
    '&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3&fs=' + BATTLE_STOCK_FS +
    '&fields=f2,f3,f12,f13,f14,f17,f18';
  const json = await clistJSON(url, 15000);
  return {
    total: Number(json?.data?.total) || 0,
    diff: Array.isArray(json?.data?.diff) ? json.data.diff : [],
  };
}

async function fetchSinaHSPage(page) {
  const url =
    'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData' +
    `?page=${page}&num=100&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=page`;
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://finance.sina.com.cn/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`新浪全市场 HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  return rows.map((d) => ({
    f12: String(d.code || (d.symbol || '').slice(2)),
    f13: String(d.symbol || '').startsWith('sh') ? 1 : 0,
    f14: d.name || '',
    f17: num(d.open),
    f18: num(d.settlement),
    f2: num(d.trade),
    f3: num(d.changepercent),
  }));
}

function computeAuction(rows) {
  const defs = [
    { key: 'ge7', label: '≥7%', tone: 'up', test: (g) => g >= 7 },
    { key: '3to7', label: '3~7%', tone: 'up', test: (g) => g >= 3 && g < 7 },
    { key: '1to3', label: '1~3%', tone: 'up', test: (g) => g >= 1 && g < 3 },
    { key: '0to1', label: '0~1%', tone: 'up', test: (g) => g > 0 && g < 1 },
    { key: 'flat', label: '平开', tone: 'flat', test: (g) => g === 0 },
    { key: 'm1to0', label: '0~-1%', tone: 'down', test: (g) => g < 0 && g > -1 },
    { key: 'm3tom1', label: '-1~-3%', tone: 'down', test: (g) => g <= -1 && g > -3 },
    { key: 'm7tom3', label: '-3~-7%', tone: 'down', test: (g) => g <= -3 && g > -7 },
    { key: 'lem7', label: '≤-7%', tone: 'down', test: (g) => g <= -7 },
  ];
  const buckets = defs.map((d) => ({ ...d, count: 0 }));
  let total = 0;
  let highOpen = 0;
  let lowOpen = 0;
  let flat = 0;
  let limitUpOpen = 0;
  let limitDownOpen = 0;
  let gapSum = 0;
  const seen = new Set();
  for (const d of rows) {
    const code = String(d.f12 || '');
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const open = num(d.f17);
    const prevClose = num(d.f18);
    const name = d.f14 || '';
    if (open === null || prevClose === null || open <= 0 || prevClose <= 0) continue;
    const gap = round(((open - prevClose) / prevClose) * 100, 2);
    total += 1;
    gapSum += gap;
    if (gap > 0) highOpen += 1;
    else if (gap < 0) lowOpen += 1;
    else flat += 1;
    const bucket = buckets.find((b) => b.test(gap));
    if (bucket) bucket.count += 1;
    const ratio = limitRatioOf(code, name);
    if (ratio) {
      const up = Math.round(prevClose * (1 + ratio) * 100) / 100;
      const down = Math.round(prevClose * (1 - ratio) * 100) / 100;
      if (open >= up - 0.005) limitUpOpen += 1;
      if (open <= down + 0.005) limitDownOpen += 1;
    }
  }
  return {
    buckets,
    total,
    highOpen,
    lowOpen,
    flat,
    limitUpOpen,
    limitDownOpen,
    avgGap: total ? round(gapSum / total, 2) : null,
    updatedAt: Date.now(),
    pending: false,
  };
}

function startAuctionScan(key) {
  if (auctionState.running) return;
  auctionState.key = key;
  auctionState.running = true;
  auctionState.done = 0;
  auctionState.totalPages = 0;
  auctionState.scanned = 0;
  auctionState.data = null;
  auctionState.error = null;
  (async () => {
    try {
      let rows = [];
      try {
        const first = await fetchAuctionPage(1);
        if (!first.total || !first.diff.length) throw new Error('东方财富 clist 返回空快照');
        const totalPages = Math.max(1, Math.ceil(first.total / 100));
        auctionState.totalPages = totalPages;
        rows.push(...first.diff);
        auctionState.done = 1;
        auctionState.scanned = rows.length;
        const pages = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
        await mapLimit(pages, 4, async (page) => {
          try {
            const got = await fetchAuctionPage(page);
            rows.push(...got.diff);
          } catch { /* 单页失败时少一条样本，不阻断整体分布 */ }
          auctionState.done += 1;
          auctionState.scanned = rows.length;
        });
      } catch {
        // 东方财富 clist 在部分网络环境会被上游拒绝；改用新浪沪深 A 股全量分页。
        const pages = Array.from({ length: 70 }, (_, i) => i + 1);
        auctionState.totalPages = pages.length;
        await mapLimit(pages, 4, async (page) => {
          try {
            const got = await fetchSinaHSPage(page);
            if (got.length) rows.push(...got);
          } catch { /* 单页失败忽略 */ }
          auctionState.done += 1;
          auctionState.scanned = rows.length;
        });
      }
      const data = computeAuction(rows);
      data.scanned = auctionState.scanned;
      data.totalPages = auctionState.totalPages;
      data.savedAt = Date.now();
      auctionState.data = data;
      auctionState.updatedAt = Date.now();
      try {
        fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
        fs.writeFileSync(AUCTION_FILE(key), JSON.stringify(data));
      } catch { /* 忽略磁盘写入失败 */ }
    } catch (err) {
      auctionState.error = err.message;
    } finally {
      auctionState.running = false;
    }
  })();
}

async function ensureAuction(key) {
  if (!key) return { pending: true, progress: 0 };
  if (auctionState.key === key) {
    if (auctionState.data) return { ...auctionState.data, pending: false };
    if (auctionState.running) {
      const progress = auctionState.totalPages
        ? Math.round((auctionState.done / auctionState.totalPages) * 100)
        : 0;
      return {
        pending: true,
        progress,
        scanned: auctionState.scanned,
        totalPages: auctionState.totalPages,
        error: auctionState.error,
      };
    }
  }
  if (auctionState.running) {
    return {
      pending: true,
      progress: auctionState.totalPages
        ? Math.round((auctionState.done / auctionState.totalPages) * 100)
        : 0,
      scanned: auctionState.scanned,
      totalPages: auctionState.totalPages,
    };
  }
  auctionState.key = key;
  auctionState.data = null;
  try {
    const raw = fs.readFileSync(AUCTION_FILE(key), 'utf8');
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.buckets)) {
      auctionState.data = { ...data, pending: false };
      auctionState.updatedAt = data.savedAt || Date.now();
      return auctionState.data;
    }
  } catch { /* 无缓存时后台扫全市场 */ }
  startAuctionScan(key);
  return { pending: true, progress: 0, scanned: 0, totalPages: 0 };
}

/* ---------- 板块确认 ---------- */
const SECTOR_MEMBER_FILE = path.join(__dirname, 'data', 'sector-members.json');
let memberCache = null;
let memberSaveTimer = null;
const memberScan = { running: false, done: 0, total: 0, queue: new Map(), lastAt: 0, lastError: null };

function loadMemberCache() {
  if (memberCache) return memberCache;
  memberCache = { updatedAt: Date.now(), map: {} };
  try {
    const raw = fs.readFileSync(SECTOR_MEMBER_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.map && typeof parsed.map === 'object') memberCache = parsed;
  } catch { /* 首次运行没有缓存 */ }
  return memberCache;
}

function persistMemberCache(force = false) {
  if (!force && memberSaveTimer) return;
  memberSaveTimer = setTimeout(() => {
    memberSaveTimer = null;
    try {
      memberCache.updatedAt = Date.now();
      fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
      fs.writeFileSync(SECTOR_MEMBER_FILE, JSON.stringify(memberCache));
    } catch { /* 忽略磁盘写入失败 */ }
  }, 1200);
}

async function fetchBoardMembersPage(code, page, fields = 'f12,f13,f14,f3') {
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=' + page +
    '&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3' +
    `&fs=b:${encodeURIComponent(code)}&fields=${fields}`;
  const json = await clistJSON(url, 12000);
  return {
    total: Number(json?.data?.total) || 0,
    diff: Array.isArray(json?.data?.diff) ? json.data.diff : [],
  };
}

async function fetchBoardTopMembers(code, name, type = 'concept') {
  try {
    const got = await fetchBoardMembersPage(code, 1);
    const items = got.diff
      .map((d) => ({ code: String(d.f12 || ''), market: Number(d.f13), name: d.f14 || '', pct: num(d.f3) }))
      .filter((d) => d.code);
    if (items.length) return { total: got.total, items, at: Date.now(), source: 'eastmoney' };
  } catch { /* 东方财富 clist 被拒时回退到新浪板块节点 */ }
  const node = await findSinaNode(type, name);
  if (!node) return { total: 0, items: [], at: Date.now(), source: 'none' };
  const items = await fetchSinaNodeMembers(node.node, Math.min(node.count, 100));
  return {
    total: node.count,
    items: items.slice(0, 100),
    at: Date.now(),
    source: 'sina',
    node: node.node,
  };
}

let sinaNodeCache = { at: 0, industry: new Map(), concept: new Map() };

async function fetchGbkText(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://finance.sina.com.cn/' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`新浪接口 HTTP ${res.status}`);
  return new TextDecoder('gbk').decode(Buffer.from(await res.arrayBuffer()));
}

async function getSinaNodeMap(type) {
  const key = type === 'industry' ? 'industry' : 'concept';
  if (Date.now() - sinaNodeCache.at < 3600000 && sinaNodeCache[key].size) return sinaNodeCache[key];
  const url = key === 'concept'
    ? 'https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class'
    : 'https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php';
  const text = await fetchGbkText(url);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('新浪板块清单格式异常');
  const json = JSON.parse(text.slice(start, end + 1));
  const map = new Map();
  for (const [node, raw] of Object.entries(json)) {
    const f = String(raw).split(',');
    if (!f[1]) continue;
    map.set(f[1], { node, name: f[1], count: Number(f[2]) || 0 });
  }
  sinaNodeCache[key] = map;
  sinaNodeCache.at = Date.now();
  return map;
}

async function findSinaNode(type, name) {
  let map;
  try {
    map = await getSinaNodeMap(type);
  } catch {
    return null;
  }
  if (map.has(name)) return map.get(name);
  const norm = (s) => String(s || '').replace(/概念|板块|指数|\s+/g, '');
  const target = norm(name);
  for (const [key, node] of map) {
    if (norm(key) === target) return node;
  }
  for (const [key, node] of map) {
    const k = norm(key);
    if (k && (k.includes(target) || target.includes(k))) return node;
  }
  return null;
}

async function fetchSinaNodeMembers(node, totalCount) {
  const pages = Math.max(1, Math.min(8, Math.ceil((Number(totalCount) || 100) / 100)));
  const batches = await mapLimit(Array.from({ length: pages }, (_, i) => i + 1), 2, async (page) => {
    const url =
      'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData' +
      `?page=${page}&num=100&sort=changepercent&asc=0&node=${encodeURIComponent(node)}&symbol=&_s_r_a=page`;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://finance.sina.com.cn/' },
        signal: AbortSignal.timeout(12000),
      });
      const rows = await res.json();
      if (!Array.isArray(rows)) return [];
      return rows.map((d) => {
        const symbol = String(d.symbol || '');
        return {
          code: String(d.code || symbol.slice(2)),
          market: symbol.startsWith('sh') ? 1 : 0,
          name: d.name || '',
          pct: num(d.changepercent),
        };
      });
    } catch {
      return [];
    }
  });
  const seen = new Set();
  return batches.flat().filter((x) => x.code && !seen.has(x.code) && seen.add(x.code));
}

function memberEntry(code) {
  const cache = loadMemberCache();
  const entry = cache.map[code];
  if (!entry || !Array.isArray(entry.items)) return null;
  if (Date.now() - (entry.at || 0) > 7 * 24 * 3600 * 1000) return null;
  return entry;
}

function queueMemberScan(boards) {
  const cache = loadMemberCache();
  for (const b of boards) {
    if (!b || !b.code || memberEntry(b.code)) continue;
    memberScan.queue.set(b.code, { code: b.code, name: b.name, type: b.type || 'concept' });
  }
  if (!memberScan.running && memberScan.queue.size) runMemberScan();
}

async function runMemberScan() {
  if (memberScan.running) return;
  if (Date.now() - memberScan.lastAt < 120000 && memberScan.done > 0 && memberScan.queue.size) {
    // 刚结束一轮扫描仍失败时，避免每次刷新都重试上游。
    memberScan.queue.clear();
    return;
  }
  memberScan.running = true;
  memberScan.total = memberScan.queue.size;
  memberScan.done = 0;
  const list = [...memberScan.queue.values()];
  memberScan.queue.clear();
  const cache = loadMemberCache();
  await mapLimit(list, 2, async (board) => {
    try {
      const got = await fetchBoardTopMembers(board.code, board.name, board.type);
      if (got.items.length) cache.map[board.code] = got;
    } catch (err) {
      memberScan.lastError = err.message;
    }
    memberScan.done += 1;
    if (memberScan.done % 10 === 0) persistMemberCache();
    await sleep(90);
  });
  memberScan.running = false;
  memberScan.lastAt = Date.now();
  persistMemberCache(true);
  if (memberScan.queue.size) runMemberScan();
}

async function fetchTopBoards(type, limit = 100) {
  // 板块清单沿用项目已有的 ulist 批量接口（行业/概念全量），避免 clist 的
  // fs=m:90+t:2 在部分网络环境下被上游拒绝；再按成交额取流动性最好的板块。
  const data = await getSectors(type);
  const NON_THEMATIC = /昨日|今日|最近|连板|涨停|跌停|炸板|新高|新低|热股|趋势股|基金|重仓|融资融券|沪股通|深股通|陆股通|MSCI|标普|富时|HS300|上证|深证|中证|沪深300|科创50|创业板|大盘|中盘|小盘|微盘|次新|破净|茅指数|宁组合|行业龙头|权重股|机构|社保|QFII|北向|预盈|预亏|业绩|高送转|股权激励|回购|增持|减持|解禁|定增|转债|AB股|B股|H股|同花顺|东方财富|证金|汇金|参股|风格|标准普尔|央视50/;
  const pool = type === 'concept' ? (data.items || []).filter((s) => !NON_THEMATIC.test(s.name)) : (data.items || []);
  const items = pool
    .slice()
    .sort((a, b) => (b.amountYi || 0) - (a.amountYi || 0))
    .slice(0, limit)
    .map((s) => ({
      ...s,
      type,
      mainYi: Number.isFinite(s.main) ? s.main : 0,
      superYi: Number.isFinite(s.super) ? s.super : 0,
      lead: s.lead || '',
      leadPct: s.leadPct === undefined ? null : s.leadPct,
    }));
  return { total: data.total || items.length, items, source: data.source || 'eastmoney' };
}

function percentileScores(values) {
  const n = values.length;
  const scores = new Array(n).fill(50);
  if (n < 2) return scores;
  const valid = values
    .map((v, i) => ({ v: Number(v), i }))
    .filter((x) => Number.isFinite(x.v))
    .sort((a, b) => a.v - b.v);
  if (valid.length < 2) return scores;
  let i = 0;
  while (i < valid.length) {
    let j = i;
    while (j + 1 < valid.length && valid[j + 1].v === valid[i].v) j += 1;
    const score = Math.round((((i + j) / 2) / (valid.length - 1)) * 100);
    for (let k = i; k <= j; k += 1) scores[valid[k].i] = score;
    i = j + 1;
  }
  return scores;
}

function sectorStatusOf(score) {
  if (score >= 78) return { key: 'strong', label: '强确认', tone: 'up' };
  if (score >= 62) return { key: 'confirmed', label: '已确认', tone: 'up' };
  if (score >= 45) return { key: 'watch', label: '观察中', tone: 'flat' };
  return { key: 'pending', label: '待确认', tone: 'down' };
}

function normBoardName(name) {
  return String(name || '')
    .replace(/[ⅡⅢⅣⅤ]/g, '')
    .replace(/概念|板块|指数|_/g, '')
    .replace(/\s+/g, '');
}

/* 概念板块没有免费的成分股全量表可用时，用涨停股的 F10“所属板块”反推涨停家数：
   一次只抓当日涨停池（约 50 只），比扫 200 个板块的成分股更轻，也更稳定。 */
const conceptZtCache = { dateKey: '', at: 0, map: new Map(), members: new Map(), ok: 0, failed: 0 };

async function getConceptZtCounts(pools) {
  if (conceptZtCache.dateKey === pools.dateKey && Date.now() - conceptZtCache.at < 600000) {
    return conceptZtCache;
  }
  const map = new Map();
  const members = new Map();
  let ok = 0;
  let failed = 0;
  await mapLimit(pools.zt.items, 4, async (item) => {
    const prefix = item.market === 1 ? 'SH' : /^[489]/.test(item.code) ? 'BJ' : 'SZ';
    try {
      const json = await fetchJSON(
        `https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=${prefix}${item.code}`,
        10000,
      );
      const rows = Array.isArray(json?.ssbk) ? json.ssbk : [];
      if (rows.length) ok += 1;
      for (const r of rows) {
        const key = normBoardName(r.BOARD_NAME);
        if (!key) continue;
        map.set(key, (map.get(key) || 0) + 1);
        if (!members.has(key)) members.set(key, []);
        const arr = members.get(key);
        if (!arr.some((x) => x.code === item.code)) {
          arr.push({
            code: item.code,
            market: item.market,
            secid: item.secid,
            name: item.name,
            pct: item.pct,
            boards: item.boards,
          });
        }
      }
    } catch {
      failed += 1;
    }
  });
  conceptZtCache.dateKey = pools.dateKey;
  conceptZtCache.at = Date.now();
  conceptZtCache.map = map;
  conceptZtCache.members = members;
  conceptZtCache.ok = ok;
  conceptZtCache.failed = failed;
  return conceptZtCache;
}

async function buildSectorConfirm() {
  const [industry, conceptRaw, pools] = await Promise.all([
    fetchTopBoards('industry', 100).catch(() => ({ total: 0, items: [] })),
    fetchTopBoards('concept', 120).catch(() => ({ total: 0, items: [] })),
    getPools(),
  ]);
  // 行业板块约 90 个，用概念板块补足到 200 个，保证“行业 + 概念 200 个板块”的口径。
  const concept = {
    ...conceptRaw,
    items: conceptRaw.items.slice(0, Math.max(0, 200 - industry.items.length)),
  };
  const rows = [...industry.items, ...concept.items];
  const conceptZt = await getConceptZtCounts(pools).catch(() => ({ map: new Map(), ok: 0 }));
  const ztItems = pools.zt.items;
  const ztSet = new Set(ztItems.map((x) => x.code));
  const ztByIndustry = new Map();
  const ztLeadByIndustry = new Map();
  for (const item of ztItems) {
    const key = normBoardName(item.industry);
    if (!key) continue;
    ztByIndustry.set(key, (ztByIndustry.get(key) || 0) + 1);
    const cur = ztLeadByIndustry.get(key);
    if (!cur || (item.boards || 1) > (cur.boards || 1)) ztLeadByIndustry.set(key, item);
  }
  for (const row of rows) {
    const boardKey = normBoardName(row.name);
    const entry = memberEntry(row.code);
    if (entry) {
      row.zt = entry.items.reduce((n, x) => n + (ztSet.has(x.code) ? 1 : 0), 0);
      row.ztScanned = true;
      row.ztSource = 'members';
    } else if (row.type === 'industry') {
      row.zt = ztByIndustry.get(boardKey) || 0;
      row.ztScanned = true;
      row.ztSource = 'industry';
    } else if (conceptZt.ok > 0) {
      row.zt = conceptZt.map.get(boardKey) || 0;
      row.ztScanned = true;
      row.ztSource = 'f10';
    } else {
      row.zt = null;
      row.ztScanned = false;
    }
    let lead = row.type === 'industry' ? ztLeadByIndustry.get(boardKey) : null;
    if (!lead && row.type === 'concept' && conceptZt.members && conceptZt.members.get(boardKey)) {
      lead = conceptZt.members.get(boardKey).slice().sort((a, b) => (b.boards || 1) - (a.boards || 1))[0];
    }
    if (!lead && entry && entry.items.length) lead = entry.items[0];
    row.lead = lead ? lead.name : '';
    row.leadPct = lead ? lead.pct : null;
    row.breadth = Number(row.up) + Number(row.down) > 0 ? Number(row.up) / (Number(row.up) + Number(row.down)) : null;
  }
  const withZt = rows.filter((x) => x.zt !== null);
  const pctScores = percentileScores(rows.map((x) => x.pct));
  const flowScores = percentileScores(rows.map((x) => x.mainYi));
  const breadthScores = percentileScores(rows.map((x) => x.breadth));
  const ztScoresFull = percentileScores(rows.map((x) => (x.zt === null ? 0 : x.zt)));
  rows.forEach((row, i) => {
    const ztKnown = row.zt !== null;
    const weights = ztKnown
      ? { pct: 0.28, flow: 0.32, breadth: 0.18, zt: 0.22 }
      : { pct: 0.36, flow: 0.41, breadth: 0.23, zt: 0 };
    const score = Math.round(
      pctScores[i] * weights.pct +
      flowScores[i] * weights.flow +
      breadthScores[i] * weights.breadth +
      ztScoresFull[i] * weights.zt,
    );
    row.score = score;
    row.status = sectorStatusOf(score);
    row.ztScore = ztKnown ? ztScoresFull[i] : null;
    row.pctScore = pctScores[i];
    row.flowScore = flowScores[i];
    row.breadthScore = breadthScores[i];
  });
  rows.sort((a, b) => b.score - a.score || b.mainYi - a.mainYi);
  rows.forEach((row, i) => { row.rank = i + 1; });
  const counts = { strong: 0, confirmed: 0, watch: 0, pending: 0 };
  for (const row of rows) counts[row.status.key] += 1;
  return {
    items: rows,
    summary: {
      total: rows.length,
      industry: industry.items.length,
      concept: concept.items.length,
      ...counts,
      confirmed: counts.strong + counts.confirmed,
    },
    universe: {
      industryTotal: industry.total,
      conceptTotal: concept.total,
      scannedMembers: Object.keys(loadMemberCache().map).length,
      conceptZtStocks: conceptZt.ok,
      ztScanned: withZt.filter((x) => x.ztScanned).length,
    },
    updatedAt: Date.now(),
  };
}

function memberScanSnapshot() {
  const cachedCount = Object.keys(loadMemberCache().map).length;
  return {
    running: memberScan.running,
    done: memberScan.done,
    total: memberScan.total,
    progress: memberScan.total ? Math.round((memberScan.done / memberScan.total) * 100) : 0,
    cached: cachedCount,
    error: memberScan.lastError,
  };
}

async function getSectorConfirm() {
  const data = await cached('battle:sectors', 15000, buildSectorConfirm);
  return { ...data, scan: memberScanSnapshot() };
}

/* ---------- 资金异动 ---------- */
const moveHist = new Map();
const moveAlertState = new Map();
let battlePoolSets = { dateKey: '', zt: new Set(), zb: new Set() };
const alertLog = [];
const alertKeys = new Set();
let alertSeq = 0;
let alertSeededDate = '';

/* ---- 事件流落盘（v2.33.0）----
   以前 alertLog 只在内存里，而且只有人打开「作战中心 / 资金异动」才会 seed + 生成：
   没人开页面就一条事件都没有，重启直接清空，事后没法复盘「那天警报了几次」。
   现在按交易日落 data/alerts-YYYY-MM-DD.json（只保留当天，240 条上限不变），
   并由主循环在盘中定时「预热」一次，保证不开页面也在积累。 */
const ALERT_LOG_MAX = 240;
let alertLogFile = '';
let alertSaveTimer = null;
let alertLogDirty = false;

function alertLogPathOf(dateKey) {
  return path.join(__dirname, 'data', `alerts-${String(dateKey || '').slice(0, 10)}.json`);
}

function loadAlertLog(dateKey) {
  const key = String(dateKey || shanghaiToday()).slice(0, 10);
  if (alertLogFile === key) return;
  alertLogFile = key;
  alertLog.length = 0;
  alertKeys.clear();
  alertSeq = 0;
  try {
    const raw = JSON.parse(fs.readFileSync(alertLogPathOf(key), 'utf8'));
    const items = Array.isArray(raw && raw.items) ? raw.items : [];
    for (const it of items.slice(0, ALERT_LOG_MAX)) {
      if (!it || !it.id) continue;
      alertLog.push(it);
      alertSeq = Math.max(alertSeq, Number(it.id) || 0);
      if (it.type && it.code) alertKeys.add(`${it.dateKey || ''}:${it.type}:${it.code}:${it.dedupe || it.text}`);
    }
  } catch { /* 没有当天文件 / 解析失败：从空事件流开始 */ }
}

function scheduleAlertLogSave() {
  alertLogDirty = true;
  if (alertSaveTimer) return;
  alertSaveTimer = setTimeout(() => { alertSaveTimer = null; flushAlertLog(); }, 5000);
  if (typeof alertSaveTimer.unref === 'function') alertSaveTimer.unref();
}

function flushAlertLog() {
  if (!alertLogDirty || !alertLogFile) return;
  alertLogDirty = false;
  try {
    const file = alertLogPathOf(alertLogFile);
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ date: alertLogFile, count: alertLog.length, items: alertLog }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    console.log(`  [alerts] 事件流落盘失败：${err.message}`);
  }
}

// 启动即恢复当天事件流：重启后不再是「今天 0 条」
loadAlertLog(shanghaiToday());

function alertTimestamp(dateText, timeText) {
  const d = String(dateText || '').slice(0, 10);
  const t = /^\d{2}:\d{2}$/.test(String(timeText || '')) ? timeText : '09:30';
  const ts = Date.parse(`${d}T${t}:00+08:00`);
  return Number.isFinite(ts) ? ts : Date.now();
}

function pushAlert(alert) {
  const key = `${alert.dateKey || ''}:${alert.type}:${alert.code}:${alert.dedupe || alert.text}`;
  if (alertKeys.has(key)) return;
  // v2.33.0：跨交易日先切文件，避免昨天的事件混进今天
  loadAlertLog(alert.dateKey || shanghaiToday());
  alertKeys.add(key);
  if (alertKeys.size > 800) alertKeys.clear();
  alertSeq += 1;
  alertLog.unshift({ id: alertSeq, ...alert });
  if (alertLog.length > ALERT_LOG_MAX) alertLog.length = ALERT_LOG_MAX;
  scheduleAlertLogSave();
}

function seedAlerts(pools) {
  if (alertSeededDate === pools.dateKey) return;
  alertSeededDate = pools.dateKey;
  const events = [];
  for (const x of pools.zt.items) {
    if (x.lastMin !== null && x.lastMin !== x.firstMin && x.breakCount > 0) {
      events.push({ min: x.lastMin, type: 'reseal', tone: 'up', code: x.code, secid: x.secid, name: x.name, text: `回封 · ${x.boards}板 · 封单 ${x.sealFundYi === null ? '--' : x.sealFundYi.toFixed(2) + '亿'}`, time: x.lastSeal });
    } else {
      events.push({ min: x.firstMin, type: 'seal', tone: 'up', code: x.code, secid: x.secid, name: x.name, text: `封板 · ${x.boards > 1 ? x.boards + '连板' : '首板'} · 封单 ${x.sealFundYi === null ? '--' : x.sealFundYi.toFixed(2) + '亿'}`, time: x.firstSeal });
    }
  }
  for (const x of pools.zb.items) {
    events.push({ min: x.firstMin, type: 'break', tone: 'down', code: x.code, secid: x.secid, name: x.name, text: `炸板 · 炸板 ${x.breakCount} 次 · 现 ${x.pct === null ? '--' : x.pct.toFixed(2) + '%'}`, time: x.firstSeal });
  }
  for (const x of pools.dt.items) {
    events.push({ min: x.lastMin || x.firstMin, type: 'limitdown', tone: 'down', code: x.code, secid: x.secid, name: x.name, text: `跌停 · 封单 ${x.sealFundYi === null ? '--' : Math.abs(x.sealFundYi).toFixed(2) + '亿'}`, time: x.lastSeal });
  }
  events.sort((a, b) => (b.min || 0) - (a.min || 0));
  for (const ev of events.slice(0, 60)) {
    pushAlert({
      type: ev.type,
      tone: ev.tone,
      code: ev.code,
      secid: ev.secid,
      name: ev.name,
      text: ev.text,
      time: ev.time,
      dateKey: pools.dateKey,
      at: alertTimestamp(pools.date, ev.time),
      seed: true,
      dedupe: `${ev.type}:${ev.time}`,
    });
  }
}

function updatePoolSets(pools) {
  if (battlePoolSets.dateKey === pools.dateKey) return;
  battlePoolSets = {
    dateKey: pools.dateKey,
    zt: new Set(pools.zt.items.map((x) => x.code)),
    zb: new Set(pools.zb.items.map((x) => x.code)),
    dt: new Set(pools.dt.items.map((x) => x.code)),
  };
}

async function fetchMarketRank(fid, po, limit = 50) {
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=' + limit + '&po=' + po +
    '&np=1&fltt=2&invt=2&fid=' + fid + '&fs=' + BATTLE_STOCK_FS +
    '&fields=' + BATTLE_MOVE_FIELDS;
  const json = await clistJSON(url, 12000);
  return (json?.data?.diff || []).map((d) => normalizeMoveRow(d));
}

async function fetchTencentSpeed(limit = 120) {
  const url =
    'https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList' +
    `?board_code=aStock&sort_type=speed&direct=down&offset=0&count=${Math.min(300, limit)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://gu.qq.com/' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error(`腾讯涨速榜 HTTP ${res.status}`);
  const json = await res.json();
  const rows = json?.data?.rank_list || [];
  return rows.map((r) => {
    const symbol = String(r.code || '');
    const code = symbol.replace(/^(sh|sz|bj)/, '');
    const market = symbol.startsWith('sh') ? 1 : 0;
    const price = num(r.zxj);
    const pct = num(r.zdf);
    const mainWan = num(r.zljlr);
    const prevClose = price !== null && pct !== null && pct > -100
      ? round(price / (1 + pct / 100), 2)
      : null;
    return {
      group: 'stock',
      secid: `${market}.${code}`,
      code,
      market,
      name: r.name || '',
      price,
      pct,
      change: num(r.zd),
      open: null,
      high: null,
      low: null,
      prevClose,
      volume: num(r.volume),
      amount: null,
      amountYi: null,
      turnover: num(r.hsl),
      pe: null,
      mktCap: null,
      mktCapYi: null,
      main: mainWan === null ? null : mainWan * 10000,
      mainYi: mainWan === null ? null : round(mainWan / 10000, 2),
      mainPct: null,
      industry: '',
      volumeRatio: num(r.lb),
      speed: num(r.speed),
      fiveMin: num(r.speed),
      tenDayPct: num(r.zdf_d10),
    };
  }).filter((q) => q.code && q.price !== null);
}

async function fetchMoveLists() {
  try {
    const [inflow, outflow, speed, gain] = await Promise.all([
      fetchMarketRank('f62', 1),
      fetchMarketRank('f62', 0),
      fetchMarketRank('f22', 1),
      fetchMarketRank('f3', 1),
    ]);
    if (inflow.length || outflow.length || speed.length || gain.length) {
      return { inflow, outflow, speed, gain, source: 'eastmoney' };
    }
    clistCoolingUntil = Date.now() + 3 * 60 * 1000;
  } catch { /* 回退到新浪资金榜 + 腾讯涨速榜 */ }
  const [inflow, outflow, gain, speed] = await Promise.all([
    getRank('inflow', 50).catch(() => ({ items: [] })),
    getRank('outflow', 50).catch(() => ({ items: [] })),
    getRank('gain', 50).catch(() => ({ items: [] })),
    fetchTencentSpeed(120).catch(() => []),
  ]);
  return {
    inflow: inflow.items || [],
    outflow: outflow.items || [],
    gain: gain.items || [],
    speed,
    source: 'sina/tencent',
  };
}

function normalizeMoveRow(d) {
  const q = normalizeQuote(d, 'stock');
  return {
    ...q,
    volumeRatio: num(d.f10),
    speed: num(d.f22),
    fiveMin: num(d.f11),
    high: num(d.f15),
    low: num(d.f16),
  };
}

function sampleBefore(hist, ts) {
  if (!hist || !hist.length) return null;
  let found = null;
  for (const s of hist) {
    if (s.at <= ts) found = s;
    else break;
  }
  return found;
}

function moveLimitDistance(q) {
  const ratio = limitRatioOf(q.code, q.name);
  if (!ratio || !isFinite(q.prevClose) || !isFinite(q.price) || q.prevClose <= 0 || q.price <= 0) {
    return { distance: null, limitUp: null };
  }
  const limitUp = Math.round(q.prevClose * (1 + ratio) * 100) / 100;
  return { distance: round(Math.max(0, ((limitUp - q.price) / q.price) * 100), 2), limitUp };
}

function buildMoveItem(q, pools, now) {
  if ((!Number.isFinite(q.prevClose) || q.prevClose <= 0) && Number.isFinite(q.price) && Number.isFinite(q.pct) && q.pct > -100) {
    q.prevClose = round(q.price / (1 + q.pct / 100), 2);
  }
  const hist = moveHist.get(q.secid) || [];
  const s1 = sampleBefore(hist, now - 60000);
  const s5 = sampleBefore(hist, now - 300000);
  const s3 = sampleBefore(hist, now - 180000);
  const delta1m = s1 && Number.isFinite(q.mainYi) && Number.isFinite(s1.main) ? round(q.mainYi - s1.main, 2) : null;
  const delta5m = s5 && Number.isFinite(q.mainYi) && Number.isFinite(s5.main) ? round(q.mainYi - s5.main, 2) : null;
  const pulse5m = s5 && Number.isFinite(q.pct) && Number.isFinite(s5.pct) ? round(q.pct - s5.pct, 2) : null;
  const prior = s1 && s3 ? round(s1.main - s3.main, 2) : null;
  const accel = delta1m !== null && prior !== null && prior > 0.02 && delta1m > 0 ? round(delta1m / prior, 2) : null;
  const { distance, limitUp } = moveLimitDistance(q);
  const inZt = pools.zt.items.find((x) => x.code === q.code);
  const inZb = pools.zb.items.find((x) => x.code === q.code);
  const inDt = pools.dt.items.find((x) => x.code === q.code);
  const state = inZt ? '封板' : inZb ? '炸板' : inDt ? '跌停' : distance !== null && distance <= 2 ? '逼近涨停' : '';
  const lastSealMin = inZt ? inZt.lastMin || inZt.firstMin : inZb ? inZb.firstMin : null;
  const tail = (lastSealMin !== null && lastSealMin >= 870) || (zonedParts('Asia/Shanghai').minutes >= 870 && zonedParts('Asia/Shanghai').minutes <= 900 && (pulse5m || 0) > 0.6);
  const tags = [];
  if (inZt) tags.push('封板');
  if (inZb) tags.push('炸板');
  if (inDt) tags.push('跌停');
  if (!inZt && distance !== null && distance <= 2) tags.push('逼近涨停');
  if ((Number.isFinite(delta1m) && delta1m >= 0.1) || (Number.isFinite(q.mainYi) && q.mainYi >= 0.5)) tags.push('主力抢筹');
  if (accel !== null && accel >= 1.5) tags.push('流入加速');
  if ((Number.isFinite(pulse5m) && pulse5m >= 0.8) || (Number.isFinite(q.speed) && q.speed >= 1.2)) tags.push('急速拉升');
  if (Number.isFinite(q.volumeRatio) && q.volumeRatio >= 1.5 && Number.isFinite(q.pct) && q.pct >= 3) tags.push('放量突破');
  if (Number.isFinite(q.mainYi) && q.mainYi <= -0.5) tags.push('主力流出');
  if (tail) tags.push('尾盘异动');

  const reasons = [];
  if (Number.isFinite(q.mainYi)) reasons.push(`主力净流入 ${q.mainYi >= 0 ? '+' : ''}${q.mainYi.toFixed(2)} 亿`);
  if (Number.isFinite(delta1m)) reasons.push(`1 分钟增量 ${delta1m >= 0 ? '+' : ''}${delta1m.toFixed(2)} 亿`);
  if (Number.isFinite(accel)) reasons.push(`流入加速 ${accel.toFixed(2)}×`);
  if (Number.isFinite(pulse5m)) reasons.push(`5 分钟脉冲 ${pulse5m >= 0 ? '+' : ''}${pulse5m.toFixed(2)}%`);
  if (Number.isFinite(q.volumeRatio)) reasons.push(`量比 ${q.volumeRatio.toFixed(2)}`);
  if (Number.isFinite(distance)) reasons.push(`距涨停 ${distance.toFixed(2)}%`);
  if (inZt) reasons.push(`封单 ${inZt.sealFundYi === null ? '--' : inZt.sealFundYi.toFixed(2) + ' 亿'} · 首封 ${inZt.firstSeal}`);
  if (inZb) reasons.push(`炸板 ${inZb.breakCount} 次`);
  if (state) reasons.push(state);

  let score = 0;
  if (Number.isFinite(q.mainYi)) score += Math.min(30, Math.abs(q.mainYi) * 4);
  if (Number.isFinite(delta1m)) score += Math.min(24, Math.abs(delta1m) * 24);
  if (Number.isFinite(q.pct)) score += Math.min(18, Math.abs(q.pct) * 2);
  if (Number.isFinite(q.volumeRatio)) score += Math.min(9, q.volumeRatio * 3);
  if (Number.isFinite(pulse5m)) score += Math.min(14, Math.abs(pulse5m) * 7);
  if (Number.isFinite(accel)) score += Math.min(12, accel * 4);
  if (state) score += 18;
  if (tail) score += 8;
  score = Math.round(clamp(score, 0, 100));
  const grade = score >= 70 ? 'A' : score >= 50 ? 'B' : score >= 30 ? 'C' : 'D';

  hist.push({ at: now, main: Number.isFinite(q.mainYi) ? q.mainYi : null, pct: Number.isFinite(q.pct) ? q.pct : null });
  while (hist.length && hist[0].at < now - 15 * 60000) hist.shift();
  moveHist.set(q.secid, hist);

  return {
    ...q,
    delta1m,
    delta5m,
    pulse5m,
    accel,
    distance,
    limitUp,
    volumeRatio: q.volumeRatio,
    state,
    tail,
    tags,
    reasons,
    score,
    grade,
    boards: inZt ? inZt.boards : null,
    sealFundYi: inZt ? inZt.sealFundYi : null,
    firstSeal: inZt ? inZt.firstSeal : inZb ? inZb.firstSeal : null,
    breakCount: inZb ? inZb.breakCount : inZt ? inZt.breakCount : 0,
    statDays: inZt ? inZt.statDays : null,
    statBoards: inZt ? inZt.statBoards : null,
  };
}

function generateLiveAlerts(items, pools, now) {
  const dateKey = pools.dateKey;
  for (const q of items) {
    const prev = moveAlertState.get(q.secid);
    const liveBase = {
      code: q.code,
      secid: q.secid,
      name: q.name,
      time: new Date(now).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 5),
      dateKey,
      at: now,
      seed: false,
    };
    if (prev) {
      if (q.pct !== null && prev.pct !== null && q.pct - prev.pct >= 1.5) {
        pushAlert({ ...liveBase, type: 'pulse', tone: 'up', text: `5 分钟急速拉升 +${(q.pct - prev.pct).toFixed(2)}%`, dedupe: `pulse:${Math.floor(now / 120000)}` });
      }
      if (q.mainYi !== null && prev.main !== null && q.mainYi - prev.main >= 0.3) {
        pushAlert({ ...liveBase, type: 'inflow', tone: 'up', text: `主力抢筹 +${(q.mainYi - prev.main).toFixed(2)} 亿`, dedupe: `inflow:${Math.floor(now / 180000)}` });
      }
    }
    moveAlertState.set(q.secid, { pct: q.pct, main: q.mainYi, at: now });
  }
  if (battlePoolSets.dateKey === dateKey) {
    for (const item of pools.zt.items) {
      if (!battlePoolSets.zt.has(item.code)) {
        pushAlert({ type: 'seal', tone: 'up', code: item.code, secid: item.secid, name: item.name, text: `封板 · ${item.boards}板 · 封单 ${item.sealFundYi === null ? '--' : item.sealFundYi.toFixed(2) + '亿'}`, time: item.lastSeal !== '--' ? item.lastSeal : item.firstSeal, dateKey, at: now, seed: false, dedupe: 'seal' });
      }
    }
    for (const item of pools.zb.items) {
      if (!battlePoolSets.zb.has(item.code)) {
        pushAlert({ type: 'break', tone: 'down', code: item.code, secid: item.secid, name: item.name, text: `炸板 · 炸板 ${item.breakCount} 次`, time: item.firstSeal, dateKey, at: now, seed: false, dedupe: 'break' });
      }
    }
  }
  battlePoolSets = {
    dateKey,
    zt: new Set(pools.zt.items.map((x) => x.code)),
    zb: new Set(pools.zb.items.map((x) => x.code)),
    dt: new Set(pools.dt.items.map((x) => x.code)),
  };
}

async function getMoneyMoves() {
  return cached('battle:moves', 12000, async () => {
    const pools = await getPools();
    const board = await fetchMoveLists();
    const { inflow, outflow, speed, gain } = board;
    const now = Date.now();
    seedAlerts(pools);
    const map = new Map();
    for (const q of [...inflow, ...outflow, ...speed, ...gain]) {
      if (!q || !q.secid || map.has(q.secid)) continue;
      map.set(q.secid, buildMoveItem(q, pools, now));
    }
    const items = [...map.values()];
    const bySecid = new Map(items.map((x) => [x.secid, x]));
    const seq = (list, sorter) => {
      const ids = [];
      for (const q of list) if (q && bySecid.has(q.secid) && !ids.includes(q.secid)) ids.push(q.secid);
      return ids;
    };
    const lists = {
      inflow: seq(inflow),
      outflow: seq(outflow),
      speed: seq(speed),
      gain: seq(gain),
      all: [...items].sort((a, b) => b.score - a.score).map((x) => x.secid),
    };
    const top = [...items].sort((a, b) => b.score - a.score || Math.abs(b.mainYi || 0) - Math.abs(a.mainYi || 0)).slice(0, 12);
    generateLiveAlerts(top, pools, now);
    const counts = {
      inflow: lists.inflow.length,
      outflow: lists.outflow.length,
      speed: lists.speed.length,
      gain: lists.gain.length,
    };
    return {
      items,
      lists,
      top,
      counts,
      updatedAt: now,
      source: board.source,
      alerts: alertLog.slice(0, 40),
      summary: {
        inflowTop: items.filter((x) => x.mainYi > 0).sort((a, b) => b.mainYi - a.mainYi).slice(0, 3),
        outflowTop: items.filter((x) => x.mainYi < 0).sort((a, b) => a.mainYi - b.mainYi).slice(0, 3),
      },
    };
  });
}

/* ---------- 作战总览 ---------- */
/* v2.33.0：盘中预热「作战中心」
   警报事件流（alertLog）与 KPI「警报 N 条」都挂在 getBattle 里生成，
   以前只有用户打开页面才会跑：没人看 = 当天没有任何事件，重启 = 清空。
   主循环每分钟调一次，内部 30 秒节流 + 只在交易时段跑。 */
let battleWarmAt = 0;
async function battleWarmTick() {
  const minutes = zonedParts('Asia/Shanghai').minutes;
  if (!(minutes >= 9 * 60 + 15 && minutes <= 15 * 60 + 5)) return { skipped: 'off-hours' };
  if (Date.now() - battleWarmAt < 30 * 1000) return { skipped: 'throttled' };
  battleWarmAt = Date.now();
  try {
    await getBattle();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

async function getBattle() {
  return cached('battle:overview', 10000, async () => {
    const [overview, pools, sectors, moves] = await Promise.all([
      getOverview(),
      getPools(),
      getSectorConfirm().catch(() => ({ items: [], summary: { total: 0, confirmed: 0, strong: 0 }, scan: {} })),
      getMoneyMoves().catch(() => ({ items: [], top: [], counts: {}, alerts: [] })),
    ]);
    seedAlerts(pools);
    const auction = await ensureAuction(pools.dateKey);
    const cn = overview.cn || [];
    const indices = ['000001', '399001', '399006', '000300'].map((code) => {
      const q = cn.find((x) => x.code === code);
      if (!q) return null;
      return {
        code,
        name: (q.name || '').replace('指数', ''),
        price: q.price,
        pct: q.pct,
        change: q.change,
        amountYi: q.amountYi,
      };
    }).filter(Boolean);
    const sse = cn.find((x) => x.code === '000001');
    const szse = cn.find((x) => x.code === '399001');
    const totalAmountYi = (sse && sse.amountYi ? sse.amountYi : 0) + (szse && szse.amountYi ? szse.amountYi : 0);
    const breadth = overview.breadth || { up: null, down: null, flat: null, available: false };
    const upRatio = breadth.available && breadth.up + breadth.down > 0 ? breadth.up / (breadth.up + breadth.down) : 0.5;
    const dt = pools.dt.total;
    const zt = pools.zt.total;
    let temp = 50;
    temp += clamp(((zt - dt) / Math.max(8, zt + dt)) * 22, -22, 22);
    temp += clamp((pools.maxBoards - 2) * 4, -8, 16);
    temp -= clamp(((pools.breakRate / 100) - 0.25) * 50, -5, 20);
    temp += clamp((upRatio - 0.5) * 60, -15, 15);
    temp += clamp((sse && sse.pct ? sse.pct : 0) * 8, -10, 10);
    temp = Math.round(clamp(temp, 0, 100));
    const tempLabel = temp >= 78 ? '炽热' : temp >= 62 ? '偏暖' : temp >= 45 ? '中性' : temp >= 32 ? '偏冷' : '冰点';
    const tempTone = temp >= 62 ? 'up' : temp < 45 ? 'down' : 'flat';
    const leader = pools.zt.items[0] || null;
    const kpis = [
      { key: 'zt', label: '涨停', value: zt, unit: '家', sub: `封板率 ${zt + pools.zb.total ? Math.round((zt / (zt + pools.zb.total)) * 100) : 0}%`, tone: 'up' },
      { key: 'dt', label: '跌停', value: dt, unit: '家', sub: `炸板 ${pools.zb.total} 家`, tone: dt > 10 ? 'down' : 'flat' },
      { key: 'breakRate', label: '炸板率', value: pools.breakRate, unit: '%', sub: '炸板 / 触板', tone: pools.breakRate >= 30 ? 'down' : pools.breakRate >= 20 ? 'flat' : 'up' },
      { key: 'maxBoard', label: '最高板', value: pools.maxBoards, unit: '板', sub: leader ? leader.name : '暂无连板', tone: 'up' },
      { key: 'confirmed', label: '确认板块', value: sectors.summary ? sectors.summary.confirmed || 0 : 0, unit: '个', sub: `强确认 ${sectors.summary ? sectors.summary.strong || 0 : 0} 个`, tone: 'up' },
      { key: 'alerts', label: '警报', value: alertLog.length, unit: '条', sub: '封板 / 炸板 / 脉冲', tone: alertLog.some((a) => a.tone === 'down') ? 'down' : 'flat' },
    ];
    const mainline = (sectors.items || []).filter((x) => x.status && x.status.key !== 'pending').slice(0, 6);
    const sealGrid = sealHistogram(pools);
    const lastSealItems = pools.zt.items
      .filter((x) => (x.lastMin || x.firstMin || 0) >= 870)
      .slice(0, 5)
      .map((x) => ({ name: x.name, code: x.code, boards: x.boards, time: x.lastSeal, sealFundYi: x.sealFundYi }));
    return {
      date: pools.date,
      dateKey: pools.dateKey,
      updatedAt: Date.now(),
      indices,
      totalAmountYi: round(totalAmountYi, 1),
      breadth,
      upRatio: round(upRatio * 100, 1),
      kpis,
      temp: { score: temp, label: tempLabel, tone: tempTone },
      tempDims: [
        { label: '涨跌停对比', score: Math.round(clamp(50 + ((zt - dt) / Math.max(8, zt + dt)) * 50, 0, 100)) },
        { label: '连板高度', score: Math.round(clamp(pools.maxBoards * 16, 0, 100)) },
        { label: '封板质量', score: Math.round(clamp(100 - pools.breakRate * 1.8, 0, 100)) },
        { label: '市场宽度', score: Math.round(upRatio * 100) },
      ],
      pools: {
        ztTotal: zt,
        zbTotal: pools.zb.total,
        dtTotal: dt,
        maxBoards: pools.maxBoards,
        breakRate: pools.breakRate,
        leader: leader ? { name: leader.name, code: leader.code, boards: leader.boards } : null,
        tailSeal: lastSealItems,
      },
      counts: { zt, zb: pools.zb.total, dt, confirmed: sectors.summary ? sectors.summary.confirmed || 0 : 0 },
      sealGrid,
      auction,
      mainline,
      movesTop: (moves.top || []).slice(0, 8),
      movesCounts: moves.counts || {},
      alerts: alertLog.slice(0, 30),
      source: overview.source,
      stale: Boolean(overview.stale),
    };
  });
}

async function getLadder() {
  const pools = await getPools();
  // 只渲染“最高板 → 首板”之间实际存在的档位，避免空档把首板挤到屏幕外。
  const top = Math.max(1, pools.maxBoards || 1);
  const levels = [];
  for (let b = top; b >= 1; b -= 1) {
    levels.push({
      boards: b,
      label: b === 1 ? '首板' : `${b}板`,
      items: pools.zt.items.filter((x) => (x.boards || 1) === b),
    });
  }
  return {
    date: pools.date,
    dateKey: pools.dateKey,
    updatedAt: Date.now(),
    maxBoards: pools.maxBoards,
    levels,
    broken: pools.zb.items,
    limitDown: pools.dt.items,
    stats: {
      zt: pools.zt.total,
      zb: pools.zb.total,
      dt: pools.dt.total,
      breakRate: pools.breakRate,
    },
  };
}

function sampleTimeline(events, limit) {
  if (events.length <= limit) return events;
  const picked = [];
  const step = events.length / limit;
  for (let i = 0; i < limit; i += 1) picked.push(events[Math.floor(i * step)]);
  const last = events[events.length - 1];
  if (picked[picked.length - 1] !== last) picked[picked.length - 1] = last;
  return picked;
}

async function getTimelineData() {
  const pools = await getPools();
  const events = [];
  for (const x of pools.zt.items) {
    if (x.firstMin !== null) {
      events.push({
        t: x.firstSeal,
        min: x.firstMin,
        kind: 'seal',
        tone: 'up',
        label: '封板',
        name: x.name,
        code: x.code,
        secid: x.secid,
        detail: `${x.boards > 1 ? x.boards + '连板' : '首板'} · 封单 ${x.sealFundYi === null ? '--' : x.sealFundYi.toFixed(2) + '亿'}`,
      });
    }
    if (x.lastMin !== null && x.firstMin !== null && x.lastMin !== x.firstMin && x.breakCount > 0) {
      events.push({
        t: x.lastSeal,
        min: x.lastMin,
        kind: 'reseal',
        tone: 'up',
        label: '回封',
        name: x.name,
        code: x.code,
        secid: x.secid,
        detail: `炸板 ${x.breakCount} 次后回封`,
      });
    }
    if (x.breakCount > 0 && x.firstMin !== null) {
      events.push({
        t: x.firstSeal,
        min: x.firstMin,
        kind: 'touch',
        tone: 'gold',
        label: '触板',
        name: x.name,
        code: x.code,
        secid: x.secid,
        detail: `盘中炸板 ${x.breakCount} 次`,
      });
    }
  }
  for (const x of pools.zb.items) {
    if (x.firstMin === null) continue;
    events.push({
      t: x.firstSeal,
      min: x.firstMin,
      kind: 'break',
      tone: 'down',
      label: '炸板',
      name: x.name,
      code: x.code,
      secid: x.secid,
      detail: `炸板 ${x.breakCount} 次 · 现 ${x.pct === null ? '--' : x.pct.toFixed(2) + '%'}`,
    });
  }
  for (const x of pools.dt.items) {
    const min = x.lastMin || x.firstMin;
    if (min === null) continue;
    events.push({
      t: x.lastSeal !== '--' ? x.lastSeal : x.firstSeal,
      min,
      kind: 'limitdown',
      tone: 'down',
      label: '跌停',
      name: x.name,
      code: x.code,
      secid: x.secid,
      detail: `跌停封单 ${x.sealFundYi === null ? '--' : Math.abs(x.sealFundYi).toFixed(2) + '亿'}`,
    });
  }
  events.sort((a, b) => (a.min - b.min) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
  const sampled = sampleTimeline(events, 120);
  const counts = sampled.reduce((m, e) => { m[e.kind] = (m[e.kind] || 0) + 1; return m; }, {});
  return {
    date: pools.date,
    dateKey: pools.dateKey,
    startMin: 565,
    endMin: 900,
    events: sampled,
    totalEvents: events.length,
    counts,
    updatedAt: Date.now(),
  };
}

/* ---------- 十日异动 ---------- */
const tenDayCache = new Map();
let tenDayJob = null;

async function fetchSinaDailyK(secid, days = 15) {
  const symbol = sinaAshareSymbol(secid);
  if (!symbol) return null;
  return cached(`sinaday:${secid}:${days}`, 300000, async () => {
    const url =
      'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData' +
      `?symbol=${symbol}&scale=240&ma=no&datalen=${days + 2}`;
    const text = await fetchSinaText(url);
    let rows;
    try { rows = JSON.parse(text); } catch { return null; }
    if (!Array.isArray(rows) || !rows.length) return null;
    return rows
      .map((r) => ({
        d: r.day,
        o: num(r.open),
        c: num(r.close),
        h: num(r.high),
        l: num(r.low),
        v: num(r.volume),
      }))
      .filter((r) => r.d && r.c !== null);
  });
}

async function fetchSinaFlowHistory(secid, days = 14) {
  const symbol = sinaAshareSymbol(secid);
  if (!symbol || symbol.startsWith('bj')) return null;
  return cached(`sinaflow:${secid}:${days}`, 600000, async () => {
    const url =
      'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_zjlrqs' +
      `?page=1&num=${days}&sort=opendate&asc=0&daima=${symbol}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': EM_HEADERS['User-Agent'], Referer: 'https://finance.sina.com.cn/' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const rows = await res.json();
    if (!Array.isArray(rows)) return null;
    return rows.map((r) => ({
      date: r.opendate,
      mainYi: num(r.netamount) === null ? null : round(num(r.netamount) / 1e8, 2),
      pct: num(r.changeratio) === null ? null : round(num(r.changeratio) * 100, 2),
    }));
  });
}

async function buildTenDayUniverse() {
  const [pools, moves, gain, loss] = await Promise.all([
    getPools(),
    getMoneyMoves().catch(() => ({ items: [] })),
    getRank('gain', 40).catch(() => ({ items: [] })),
    getRank('loss', 40).catch(() => ({ items: [] })),
  ]);
  const map = new Map();
  const add = (q, source) => {
    if (!q) return;
    const secid = q.secid || (q.market !== undefined && q.code ? `${q.market}.${q.code}` : null);
    if (!secid || map.has(secid)) return;
    if (!/^\d+\.\d{6}$/.test(secid)) return;
    const code = q.code || secid.split('.')[1];
    const market = Number(secid.split('.')[0]);
    if (market === 1 && !/^(60|68)/.test(code)) return;
    if (market === 0 && !/^(00|30|8|4|9)/.test(code)) return;
    map.set(secid, { secid, code, name: q.name || '', industry: q.industry || '', pct: q.pct, source });
  };
  for (const x of pools.zt.items) add(x, '涨停');
  for (const x of pools.zb.items) add(x, '炸板');
  for (const x of pools.dt.items) add(x, '跌停');
  for (const x of moves.items || []) add(x, '异动');
  for (const x of gain.items || []) add(x, '涨幅');
  for (const x of loss.items || []) add(x, '跌幅');
  return [...map.values()].slice(0, 180);
}

async function runTenDayJob(job) {
  const universe = await buildTenDayUniverse();
  job.total = universe.length;
  const dateKey = poolDateHint || battleDateKey();
  const rows = [];
  await mapLimit(universe, 4, async (stock) => {
    try {
      const [kline, flow] = await Promise.all([
        fetchSinaDailyK(stock.secid, 15).catch(() => null),
        fetchSinaFlowHistory(stock.secid, 14).catch(() => null),
      ]);
      if (kline && kline.length >= 3) {
        const candles = kline.slice(-11);
        const last = candles[candles.length - 1];
        const baseIdx = Math.max(0, candles.length - 11);
        const base = candles[baseIdx] || candles[0];
        const window = candles.slice(-10);
        const closes = window.map((c) => c.c);
        const cumPct = base && base.c ? round(((last.c - base.c) / base.c) * 100, 2) : null;
        let upDays = 0;
        let downDays = 0;
        for (let i = candles.length - 1; i > 0; i -= 1) {
          const pct = ((candles[i].c - candles[i - 1].c) / candles[i - 1].c) * 100;
          if (pct > 0.05) {
            if (downDays) break;
            upDays += 1;
          } else if (pct < -0.05) {
            if (upDays) break;
            downDays += 1;
          } else break;
        }
        const limitPct = limitRatioOf(stock.code, stock.name);
        const limitCount = limitPct
          ? candles.slice(1).filter((c, i) => ((c.c - candles[i].c) / candles[i].c) * 100 >= limitPct * 100 - 0.4).length
          : 0;
        const maxDay = candles.slice(1).reduce((m, c, i) => {
          const pct = ((c.c - candles[i].c) / candles[i].c) * 100;
          return Math.max(m, pct);
        }, -999);
        const vols = candles.map((c) => c.v || 0).filter((v) => v > 0);
        const recentVol = vols.slice(-5).reduce((a, b) => a + b, 0) / Math.max(1, vols.slice(-5).length);
        const priorVol = vols.slice(-10, -5).reduce((a, b) => a + b, 0) / Math.max(1, vols.slice(-10, -5).length);
        const volRatio = priorVol > 0 ? round(recentVol / priorVol, 2) : null;
        let flowStreak = 0;
        let flowSum = 0;
        if (Array.isArray(flow)) {
          for (const f of flow.slice(0, 10)) {
            if (f.mainYi === null) break;
            flowSum += f.mainYi;
            if (f.mainYi > 0) flowStreak += 1;
            else break;
          }
        }
        const latestPct = candles.length > 1
          ? round(((last.c - candles[candles.length - 2].c) / candles[candles.length - 2].c) * 100, 2)
          : null;
        rows.push({
          ...stock,
          price: last.c,
          latestPct,
          cumPct,
          upDays,
          downDays,
          limitCount,
          maxDay: round(maxDay, 2),
          volRatio,
          flowStreak,
          flowSumYi: round(flowSum, 2),
          spark: closes,
          startDate: window[0] && window[0].d,
          endDate: last.d,
        });
      }
    } catch { /* 单只失败不阻断整体扫描 */ }
    job.done += 1;
  });
  const dir = job.dir;
  rows.sort((a, b) => (dir === 'down' ? (a.cumPct || 0) - (b.cumPct || 0) : (b.cumPct || 0) - (a.cumPct || 0)));
  const data = {
    dir,
    date: dateKeyText(dateKey),
    scanned: rows.length,
    universe: universe.length,
    items: rows.slice(0, 80),
    updatedAt: Date.now(),
    note: '扫描池 = 涨停/炸板/跌停 + 涨幅/跌幅榜 + 资金异动；日线来自新浪，资金流来自新浪每日资金流。',
  };
  tenDayCache.set(`${dateKey}:${dir}`, { at: Date.now(), data });
  return data;
}

async function getTenDay(dir = 'up', force = false) {
  const pools = await getPools().catch(() => null);
  const dateKey = pools ? pools.dateKey : battleDateKey();
  const key = `${dateKey}:${dir}`;
  if (tenDayJob) {
    return {
      pending: true,
      progress: {
        done: tenDayJob.done,
        total: tenDayJob.total,
        progress: tenDayJob.total ? Math.round((tenDayJob.done / tenDayJob.total) * 100) : 0,
        dir: tenDayJob.dir,
      },
    };
  }
  const hit = tenDayCache.get(key);
  if (hit && !force && Date.now() - hit.at < 600000) {
    return { ...hit.data, pending: false, cached: true };
  }
  const job = { key, dir, done: 0, total: 0, startedAt: Date.now() };
  tenDayJob = job;
  runTenDayJob(job)
    .catch((err) => {
      tenDayCache.set(key, {
        at: Date.now(),
        data: { dir, date: dateKeyText(dateKey), scanned: 0, universe: 0, items: [], error: err.message, note: '扫描失败，请稍后重试。' },
      });
    })
    .finally(() => {
      if (tenDayJob === job) tenDayJob = null;
    });
  return { pending: true, progress: { done: 0, total: 0, progress: 0, dir } };
}

/* ---------- 板块导出 ---------- */
async function fetchBoardAllMembers(code, name, type = 'concept') {
  try {
    const first = await fetchBoardMembersPage(code, 1, 'f12,f13,f14,f3');
    const total = first.total;
    const pages = Math.max(1, Math.ceil(total / 100));
    const rest = [];
    if (pages > 1) {
      const got = await mapLimit(Array.from({ length: pages - 1 }, (_, i) => i + 2), 3, (page) =>
        fetchBoardMembersPage(code, page, 'f12,f13,f14,f3').catch(() => ({ total, diff: [] })));
      for (const g of got) rest.push(...g.diff);
    }
    const all = [...first.diff, ...rest]
      .map((d) => ({ code: String(d.f12 || ''), market: Number(d.f13), name: d.f14 || '' }))
      .filter((x) => /^\d{6}$/.test(x.code));
    if (all.length) {
      const seen = new Set();
      return all.filter((x) => (seen.has(x.code) ? false : (seen.add(x.code), true)));
    }
  } catch { /* 回退新浪板块节点 */ }
  const node = await findSinaNode(type, name);
  if (!node) return [];
  return fetchSinaNodeMembers(node.node, node.count);
}

function ztMembersForBoard(pools, conceptZt, name, type) {
  const key = normBoardName(name);
  if (type === 'concept' && conceptZt && conceptZt.members) {
    return conceptZt.members.get(key) || [];
  }
  return pools.zt.items
    .filter((x) => normBoardName(x.industry) === key)
    .map((x) => ({ code: x.code, market: x.market, secid: x.secid, name: x.name, pct: x.pct, boards: x.boards }));
}

async function getSectorMembers(code, name = '', type = 'concept', full = false) {
  const members = await fetchBoardAllMembers(code, name, type);
  if (members.length) {
    return {
      code,
      name,
      type,
      total: members.length,
      items: full ? members : members.slice(0, 120),
      source: memberEntry(code) ? 'members' : 'live',
      partial: false,
      updatedAt: Date.now(),
      note: '',
    };
  }
  // 东方财富成分股接口被限流时，先展示该板块当日的涨停成员，避免展开后空白。
  const pools = await getPools();
  const conceptZt = type === 'concept' ? await getConceptZtCounts(pools).catch(() => null) : null;
  const fallback = ztMembersForBoard(pools, conceptZt, name, type);
  return {
    code,
    name,
    type,
    total: fallback.length,
    items: full ? fallback : fallback.slice(0, 120),
    source: 'zt',
    partial: true,
    updatedAt: Date.now(),
    note: fallback.length
      ? '成分股全量接口暂不可用，先展示本板块当日涨停成员；稍后可重试或仅导出这些涨停股。'
      : '成分股接口暂不可用，可稍后重试。',
  };
}

async function getSectorExport(code) {
  const sectors = await getSectorConfirm().catch(() => ({ items: [] }));
  const board = (sectors.items || []).find((x) => x.code === code);
  const name = board ? board.name : code;
  const type = board ? board.type : 'concept';
  const data = await getSectorMembers(code, name, type, true);
  const members = data.items || [];
  if (!members.length) throw new Error('没有取到该板块成分股，请稍后重试');
  const lines = members.map((m) => {
    const prefix = m.market === 1 ? '1' : /^[489]/.test(m.code) ? '2' : '0';
    return `${prefix}${m.code}`;
  });
  return {
    code,
    name,
    count: members.length,
    partial: Boolean(data.partial),
    content: lines.join('\r\n'),
    filename: `${name.replace(/[\\/:*?"<>|]/g, '')}_${code}.blk`,
    note: data.partial
      ? '成分股全量接口暂不可用，本文件仅包含当日涨停成员；可稍后重试导出完整成分股。'
      : '通达信板块文件：T0002/blocknew/*.blk；每行“市场前缀+代码”，1=沪市，0=深市，2=北交所。',
    updatedAt: Date.now(),
  };
}

/* =========================================================
   数据源注册与切换
   ========================================================= */
function sourceSummary(caps = ['quotes']) {
  try {
    const st = sourceStatus();
    return caps
      .map((key) => {
        const cap = st.capabilities.find((c) => c.key === key);
        if (!cap || !cap.active) return null;
        return `${cap.label}: ${sourceLabel(cap.active)}`;
      })
      .filter(Boolean)
      .join(' · ');
  } catch {
    return '';
  }
}

async function emSectorConstituents(code) {
  if (!/^BK\d+$/i.test(code)) throw Object.assign(new Error('非东财板块代码'), { soft: true });
  const fields = 'f2,f3,f6,f12,f13,f14,f62,f100,f184';
  const url =
    'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=20&po=1&np=1&fltt=2&invt=2' +
    `&fid=f62&fs=b:${encodeURIComponent(code)}&fields=${fields}`;
  const json = await fetchJSON(url);
  return {
    code,
    items: (json?.data?.diff || []).map((d) => normalizeQuote(d, 'stock')),
    source: 'eastmoney',
    updatedAt: Date.now(),
  };
}

// 新浪口径只取一页展示。东财代码必须在本地清单中找到名称且与同类新浪板块完全匹配。
async function sinaSectorConstituents(code) {
  let node;
  if (/^(new|gn)_[a-z0-9_]+$/i.test(code)) {
    const map = await getSinaNodeMap(code.startsWith('new_') ? 'industry' : 'concept');
    node = [...map.values()].find(x => x.node === code);
  } else if (/^BK\d+$/i.test(code)) {
    const boards = await getBoards();
    for (const type of ['industry', 'concept']) {
      const board = boards[type]?.find(x => x.code === code);
      if (board) {
        node = (await getSinaNodeMap(type)).get(board.name);
        break;
      }
    }
  }
  if (!node || !/^(new|gn)_[a-z0-9_]+$/i.test(node.node)) {
    throw Object.assign(new Error('新浪没有同名板块'), { soft: true });
  }
  return cached('sina-sector-detail:' + node.node, 60000, async () => {
    const rows = await datacenter.sinaMarketPage(1, 20, 'changepercent', 0, node.node);
    const items = rows.filter(x => /^(sh|sz|bj)\d{6}$/.test(x.symbol) && x.symbol.slice(2) === x.code &&
      x.price > 0 && Number.isFinite(x.pct)).map(x => ({
      secid: (x.symbol.startsWith('sh') ? '1.' : '0.') + x.code, code: x.code, name: x.name,
      pct: x.pct, price: x.price, amountYi: x.amountYi, mainYi: null,
    }));
    return { code, items, source: 'sina', partial: true, updatedAt: Date.now(),
      note: '新浪同名板块 · 按涨幅排序，最多 20 只。成分范围可能与东财不同。' };
  });
}

registerSource(
  'quotes',
  {
    eastmoney: (secids, group) => emQuotes(secids, group),
    tencent: (secids, group) => tencentQuotes(secids, group),
    ths: (secids, group) => thsQuotes(secids, group),
    sina: (secids, group) => sinaQuotes(secids, group),
  },
  [GROUPS.cn, 'cn'],
);

registerSource(
  'sectors',
  {
    eastmoney: (type) => emSectors(type),
    sina: (type) => sinaSectors(type),
  },
  ['industry'],
);

registerSource(
  'stockFlow',
  {
    eastmoney: (secid) => emStockFlow(secid),
    sina: (secid) => sinaStockFlow(secid),
  },
  ['1.600519'], // 按个股探测，避免用新浪未覆盖的指数来判断个股接口健康度
);

registerSource(
  'etfFlow',
  {
    eastmoney: (type, limit, category) => buildEtfFlow(type, limit, category),
  },
  ['inflow', 50, 'all'],
);

registerSource(
  'rank',
  {
    sina: (type, limit) => sinaRank(type, limit),
    eastmoney: (type, limit) => emRank(type, limit),
  },
  ['gain', 20],
);

registerSource(
  'news',
  {
    eastmoney: (limit) => emNews(limit),
    sina: (limit) => sinaNews(limit),
    ...(akshare.enabled ? { akshare: akshare.news } : {}),
  },
  [40],
);

if (akshare.enabled) {
  registerSource('kline', { akshare: akshare.kline }, ['1.600519', 101, 30, 0]);
  registerSource('minute', { akshare: akshare.kline }, ['1.000300', 5, 48, 0]);
  registerSource('fund', { akshare: akshare.nav }, ['110011', 1]);
  registerSource('sectorPeriod', { akshare: akshare.sectorPeriod }, ['industry', 1]);
}

registerSource(
  'sectorDetail',
  {
    eastmoney: (code) => emSectorConstituents(code),
    sina: (code) => sinaSectorConstituents(code),
  },
  ['BK1041'],
);

function applySourceConfig(req, q) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const mode = body.mode || q.get('mode') || '';
  const strictRaw = body.strict !== undefined ? body.strict : q.get('strict');
  const overrides = {};
  if (body.cap && body.provider) overrides[body.cap] = body.provider;
  if (body.overrides && typeof body.overrides === 'object') Object.assign(overrides, body.overrides);
  for (const cap of SOURCE_CAPABILITIES) {
    const v = q.get(cap.key);
    if (v) overrides[cap.key] = v;
  }
  const doReset = body.reset === true || body.reset === '1' || q.get('reset') === '1';
  const patch = {};
  if (mode) {
    if (!['auto', 'eastmoney', 'tencent', 'ths', 'sina'].includes(mode)) throw new Error('不支持的数据源模式');
    patch.mode = mode;
  }
  if (strictRaw !== undefined && strictRaw !== null && strictRaw !== '') {
    patch.strict = strictRaw === true || strictRaw === '1' || strictRaw === 'true';
  }
  if (doReset) {
    patch.mode = 'auto';
    patch.strict = false;
    patch.overrides = {};
  } else if (Object.keys(overrides).length) {
    patch.overrides = overrides;
  }
  const config = saveSourceConfig(patch, { replaceOverrides: doReset });
  for (const key of cache.keys()) {
    if (/^(overview|sectors|sectorperiod|sectorulist|flow|rank|news|watchlist|fundwatch|funddetail|fundmetrics|fundpnl|kline|intraday)(:|$)/.test(key)) cache.delete(key);
  }
  return { ok: true, config, status: sourceStatus() };
}

/* =========================================================
   微信定时推送（基金持仓策略）
   实现已外移到 src/services/push.js（P2）：配置归一化、报告生成、渠道发送、时段调度、/api/push/* 路由。
   这里只注入依赖，并把 server.js 自己用到的入口接回来。
   ========================================================= */
const { createPushService } = require('./src/services/push');

// 持仓策略按天记录要先读「当前策略参数」，而参数又由策略日志持久化 ——
// 用一层闭包把循环依赖解开：push 需要时再去问 strategyLogRef。
let strategyLogRef = null;

const pushService = createPushService({
  store: dataStore,
  loadUsers,
  loadPortfolio,
  savePortfolio,
  requireAdmin,
  currentUser,
  sanitizePortfolio,
  market: { getFundWatch, shanghaiToday, getOverview, getKline },
  getStrategyRules: () => (strategyLogRef ? strategyLogRef.getRules() : null),
  // v2.24.0：量化实时预测（给持仓行挂 quant）。函数声明会被提升，这里先引用，运行时才调用。
  enrichRows: quantEnrichRows,
  warmPaper: day => prepareFundPaper(day),
  collectPaper: port => prepareFundPaper(port.today, port),
  reviewPush: input => strategyLogRef.reviewPush(input),
  preparePushRecord: (port, options) => strategyLogRef.preparePushRecord(port, options),
});
const { loadPushConfig, pushChannelLabel, runPushTick, handlePushApi } = pushService;

/* ---------------------------------------------------------
   持仓策略按天记录 + 次日评价（2026-11-17）
   存储 data/strategy-log.json（data/ 不进推送包，线上各算各的）。
   分组口径直接复用 pushService.classifyPortfolio，避免两套规则漂移。
   --------------------------------------------------------- */
const { createStrategyLog } = require('./src/services/strategy-log');
const strategyLog = createStrategyLog({
  // 存储走 dataStore：SQLite 模式进 strategy_records/strategy_meta 两张表，
  // JSON 模式回落到 data/strategy-log.json（兼容旧数据）。
  strategyStore: {
    loadRecords: dataStore.loadStrategyRecords,
    saveRecord: dataStore.saveStrategyRecord,
    loadMeta: dataStore.loadStrategyMeta,
    saveMeta: dataStore.saveStrategyMeta,
  },
  collectPortfolio: pushService.collectPortfolio,
  currentHoldings: primaryFundHoldings,
  // 可选的本机分时研究参数，只有名单及研究口径相符时才做对照，不获实盘资格。
  basketSeed: dataStore.readJsonFile(path.join(__dirname,'data','fund-add-trial.json'),null),
  strategySlot: () => loadPushConfig().slots.find(s => s.key === 'strategy')?.time,
  holidaysOf: loadPaperHolidays,
  classifyPortfolio: pushService.classifyPortfolio,
  normalizeStrategyRules: pushService.normalizeStrategyRules,
  defaultRules: pushService.DEFAULT_STRATEGY_RULES,
  todayKey: shanghaiToday,
  // 15:00 冻结估值：补记口径修正用（late + 旧净值口径的记录回填估值）
  getFrozenEstimate: (code, date) => frozenFundEstimateOn(date, code),
  // 市场氛围：A 股指数/涨跌家数/成交/主力 + 隔夜外围，用于多维评分
  collectMarketContext: pushService.collectMarketContext,
  // 历史回测（v2.9.0）：净值序列 / 逐日 15:00 估值重建 / ETF 日线 / 技术评分 / 市场氛围
  getFundPnlSeries,
  canWrite: () => writerGate.allowed(true),
  getQdiiBasic: async code => {
    const info = await cached('qdii-basic:' + code, 86400000, () => fetchFundBasic(code));
    return info?.stale || String(info?.FCODE) !== code ? null : info;
  },
  getQdiiCalendar: async () => {
    const [candles,indices] = await Promise.all([
      fetchEastmoneyKline('1.000001',101,3,0), fetchQuoteList(['1.000001'],'qdii'),
    ]);
    return {candles, quote:indices.find(q=>q.secid==='1.000001'), holidays:loadPaperHolidays()};
  },
  getQdiiNav: async code => {
    // 真实留存不读 6 小时盈亏缓存。涨跌只用正式披露值，不从拆分、分红前后价格倒推。
    return require('./src/services/qdii-nav').qdiiNav(code, 320, fetchFundJSON, fetchFundNav);
  },
  estimateFundHistPctBatch,
  getKline,
  stockAdvice,
  buildMarketContext: pushService.buildMarketContext,
  isEtfLike,
  fundSecid,
});
strategyLogRef = strategyLog;

function primaryFundHoldings() {
  const primary = loadUsers().users.find(u => u.primary);
  if (!primary) return [];
  const portfolio = loadPortfolio(primary);
  const names = new Map((portfolio.funds || []).map(f => [String(f.code), f.name]));
  return Object.entries(portfolio.holdings || {}).filter(([, h]) => Number(h?.shares) > 0)
    .map(([code, h]) => ({ code, name:names.get(code) || '', held:true, shares:h.shares, cost:h.cost,
      type:isEtfLike(code, '') ? 'etf' : 'open' }));
}

// 与基金概率模型分别控制。只共享模拟盘的行情、交易日历与只读模型代码。
const fundPaperData = require('./src/services/fund-paper-data').createFundPaperData({
  profileFor:fetchFundHoldingsProfile, routeFor:fundEstimateRoute, isQdii:isQdiiFund,
  historyFor:(id, days) => getKline(id, 101, days), quotesFor:ids => paperQuotes(ids),
  holidaysOf:loadPaperHolidays, corporateOf:loadCorporateEvents, limitRatio:paperLimitRatio,
});

function prepareFundPaper(day, port) {
  const meta = dataStore.loadStrategyMeta();
  if (meta.paperMode === 'off') return null;
  const delayed = (meta.qdii?.items || []).map(r => r.code);
  return port ? fundPaperData.collect(port.heldRows, day, delayed)
    : fundPaperData.warm(primaryFundHoldings(), day, delayed);
}

/* ---------------------------------------------------------
   量化实时预测（v2.24.0）
   ---------------------------------------------------------
   只有「用户打开量化 + 模型样本外达标」时 strategyLog.getQuantModel() 才返回模型；
   否则 quantEnrichRows 直接原样返回持仓行，策略行为与 v2.24.0 完全一致。

   bar 口径与回测一致：
   - 场内 ETF：真实日线（含当日）；
   - 场外基金：净值序列（T-1）+ 当日 15:00 估值那一根；
   60 秒进程内缓存，避免 14:30 推送 / 页面刷新时反复打行情接口。
   --------------------------------------------------------- */
const { isFinalEtfBar, predictLive: quantPredictLive } = require('./src/services/strategy-quant');
const QUANT_BARS_TTL = 60 * 1000;
const quantBarsCache = new Map();

async function quantBarsOf(code, decisionPct, navDate) {
  const key = String(code || '');
  if (!key) return [];
  const now = Date.now();
  const today = shanghaiToday();
  const hit = quantBarsCache.get(key);
  if (hit && hit.today === today && hit.pct === decisionPct && hit.navDate === navDate && now - hit.at < QUANT_BARS_TTL) return hit.bars;
  let bars = [];
  try {
    if (isEtfLike(key, '')) {
      const secid = fundSecid(key);
      if (secid) {
        const k = await getKline(secid, 101, 140);
        if (k.stale) return [];
        bars = ((k && k.candles) || [])
          .map((c) => ({
            d: String(c.d || '').slice(0, 10),
            o: num(c.o), h: num(c.h), l: num(c.l), c: num(c.c), v: num(c.v),
          }))
          .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0);
      }
    } else {
      const series = await getFundPnlSeries([key], 160, { index: false, strategy: true });
      const points = (series && series.items && series.items[0] && series.items[0].points) || [];
      bars = openDecisionBars(points, today, decisionPct, navDate);
    }
  } catch {
    bars = [];
  }
  if (bars.at(-1)?.d !== today) return [];
  quantBarsCache.set(key, { at: now, bars, today, pct: decisionPct, navDate });
  return bars;
}

let quantMarketCache = { at: 0, bars: [] };
async function quantMarketBars() {
  const now = Date.now();
  if (quantMarketCache.bars.at(-1)?.d === shanghaiToday() && now - quantMarketCache.at < 5 * 60 * 1000) return quantMarketCache.bars;
  let bars = [];
  try {
    const k = await getKline('1.000001', 101, 160);
    if (k.stale) return [];
    bars = ((k && k.candles) || [])
      .map((c) => ({
        d: String(c.d || '').slice(0, 10),
        o: num(c.o), h: num(c.h), l: num(c.l), c: num(c.c), v: num(c.v),
      }))
      .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0);
  } catch {
    bars = [];
  }
  quantMarketCache = { at: now, bars };
  return bars;
}

/** 给持仓行挂量化概率；任何异常都返回原行（等价于未启用） */
async function quantEnrichRows(rows, {today=shanghaiToday()}={}) {
  try {
    const model = strategyLogRef ? strategyLogRef.getQuantModel(rows) : null;
    if (!model || !Array.isArray(rows) || !rows.length) return rows;
    const marketBars = await quantMarketBars();
    const rowByCode = new Map();
    for (const r of rows) {
      if (r && r.code !== undefined) rowByCode.set(String(r.code), r);
    }
    return await quantPredictLive({
      asOf:today,
      rows,
      model,
      marketBars,
      barsOf: code => {
        if (model.delayed?.includes(String(code))) return [];
        const row = rowByCode.get(String(code));
        return quantBarsOf(code, row?.decisionPct, row?.navDate);
      },
    });
  } catch {
    return rows;
  }
}

/* =========================================================
   账号体系：注册 / 登录 / 会话
   - data/users.json         账号表（scrypt 加盐哈希，不存明文密码）
   - data/sessions.json      会话 token（30 天，重启不掉线）
   - data/userdata/<id>.json 每个账号自己的自选基金与持仓
   第一个注册的账号是主账号：它的持仓同时镜像到 data/push-config.json，
   保证 14:30 / 19:30 的推送用的持仓与页面看到的一致；后注册的账号数据互相隔离。
   ========================================================= */
const USERDATA_DIR = path.join(__dirname, 'data', 'userdata');
const PUSH_FILE = path.join(__dirname, 'data', 'push-config.json');
const SESSION_COOKIE = 'gp_sid';
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const LOGIN_FAIL_LIMIT = 5;
const LOGIN_FAIL_WINDOW = 10 * 60 * 1000;
const loginFails = new Map();
const registerAttempts = new Map();
const REGISTER_WINDOW = 60 * 60 * 1000;
const REGISTER_LIMIT = 5;
// 不需要登录就能访问的接口：登录页本身、健康检查。
const PUBLIC_API = new Set([
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/logout',
  '/api/auth/me',
  '/api/auth/password',
  '/api/health',
]);
// 角色等级：super（超级管理员）> admin（管理员）> user（普通用户）
const ROLE_RANK = { user: 0, admin: 1, super: 2 };

function roleOf(user) {
  if (!user) return 'user';
  if (user.role === 'super' || user.role === 'admin' || user.role === 'user') return user.role;
  return user.primary ? 'admin' : 'user';
}

function isAdminUser(user) {
  return ROLE_RANK[roleOf(user)] >= ROLE_RANK.admin;
}

function isSuperUser(user) {
  return roleOf(user) === 'super';
}

// 通用 JSON 文件读写已收敛到 lib/store.js；行情缓存（boards / us-sessions / 板块成分）仍走文件。
const readJsonSafe = dataStore.readJsonFile;
const writeJsonSafe = dataStore.writeJsonFile;

// 账号：STORE=json 读写 users.json；STORE=sqlite 读写 users 表（角色补全在 store 内完成）。
function loadUsers() {
  return dataStore.loadUsers();
}

function saveUsers(store) {
  dataStore.saveUsers(store);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function verifyPassword(password, salt, hash) {
  const got = Buffer.from(hashPassword(password, salt), 'hex');
  const want = Buffer.from(String(hash || ''), 'hex');
  if (!got.length || got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

/**
 * 异步版口令校验（v2.33.0）
 *
 * scrypt 默认参数在弱机上要几十毫秒。登录接口以前用同步版，
 * 命中真实账号时会把整个事件循环卡住（同时段所有行情请求一起延迟）。
 * 这里走 crypto.scrypt 的回调（线程池），登录链路改成 await 它。
 * 注册 / 改密的加密仍用同步版——那是低频操作，且只在自己提交时发生。
 */
function verifyPasswordAsync(password, salt, hash) {
  return new Promise((resolve) => {
    let want;
    try {
      want = Buffer.from(String(hash || ''), 'hex');
    } catch {
      return resolve(false);
    }
    if (!want.length) return resolve(false);
    crypto.scrypt(String(password), String(salt), 64, (err, got) => {
      if (err || !got || got.length !== want.length) return resolve(false);
      try {
        resolve(crypto.timingSafeEqual(got, want));
      } catch {
        resolve(false);
      }
    });
  });
}


function loadSessions() {
  return dataStore.loadSessions();
}

function saveSessions(store) {
  dataStore.saveSessions(store);
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      out[key] = part.slice(i + 1).trim();
    }
  }
  return out;
}

// 没有任何会话令牌时返回 null；过期会话顺手清掉。
// v2.8.0：除 expiresAt 外，还要求「会话创建日 === 今天（上海时区）」，跨 0 点即失效。
function currentUser(req) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (!token) return null;
  const sessions = loadSessions();
  const session = sessions[sessionKey(token)];
  if (!session || !session.userId) return null;
  if (!(Number(session.expiresAt) > Date.now())) {
    delete sessions[sessionKey(token)];
    saveSessions(sessions);
    return null;
  }
  // v2.9.0：勾选「7 天免登录」的会话跳过跨日失效，靠 expiresAt 兜底（7 天）。
  if (!session.remember) {
    const loginDay = shanghaiDayOf(session.createdAt);
    if (!loginDay || loginDay !== zonedParts('Asia/Shanghai').date) {
      delete sessions[sessionKey(token)];
      saveSessions(sessions);
      return null;
    }
  }
  const user = loadUsers().users.find((u) => u.id === session.userId);
  return user || null;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    primary: !!user.primary,
    role: roleOf(user),
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt || null,
    loginCount: Number(user.loginCount) || 0,
  };
}

// 需要管理员权限的接口统一用这个校验（admin / super 都通过）
function requireAdmin(req) {
  const user = currentUser(req);
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  if (!isAdminUser(user)) throw Object.assign(new Error('需要管理员权限'), { status: 403 });
  return user;
}

// 只有超级管理员（以及超级管理员创建的 admin）能进入的后台能力用这个
function requireSuper(req) {
  const user = currentUser(req);
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  if (!isSuperUser(user)) throw Object.assign(new Error('需要超级管理员权限'), { status: 403 });
  return user;
}

// 改密码 / 强制下线后，让该账号所有旧会话立即失效。
function invalidateUserSessions(userId) {
  const sessions = loadSessions();
  let changed = false;
  for (const [token, session] of Object.entries(sessions)) {
    if (session && session.userId === userId) {
      delete sessions[token];
      changed = true;
    }
  }
  if (changed) saveSessions(sessions);
  return changed;
}

const REMEMBER_DAYS = 7;
const REMEMBER_TTL = REMEMBER_DAYS * 24 * 3600 * 1000;

/**
 * 建会话。
 * - 默认（v2.8.0 口径）：到下一个上海 0 点就失效，第二天必须重新登录，
 *   这样后台「登录记录」才是真实的每日登录。
 * - remember（v2.9.0）：勾选「7 天免登录」，跳过 0 点失效、Cookie 给 7 天；
 *   改密 / 强制下线仍会让它立刻失效（invalidateUserSessions）。
 */
function issueSession(req, res, user, { remember = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  const now = Date.now();
  const toMidnight = secondsToShanghaiMidnight();
  for (const [k, v] of Object.entries(sessions)) {
    if (!v || !(Number(v.expiresAt) > now)) delete sessions[k];
  }
  const ttlSec = remember ? REMEMBER_DAYS * 86400 : toMidnight;
  sessions[sessionKey(token)] = {
    userId: user.id,
    expiresAt: remember ? now + REMEMBER_TTL : Math.min(now + SESSION_TTL, now + toMidnight * 1000),
    createdAt: now,
    ...(remember ? { remember: true } : {}),
  };
  saveSessions(sessions);
  res.setHeader('Set-Cookie', sessionCookie(req, token, ttlSec));
}

function dropSession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) {
    const sessions = loadSessions();
    delete sessions[sessionKey(token)];
    saveSessions(sessions);
  }
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
}

function userDataFile(userId) {
  return path.join(USERDATA_DIR, `${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

function loadPortfolio(user) {
  return dataStore.loadPortfolio(user);
}

const watchHistory = require('./src/services/watch-history');
function loadWatchTimeline(user) {
  const rows = dataStore.loadUserExtra(user.id, watchHistory.KEY, null);
  if (Array.isArray(rows)) return rows;
  const dir = portfolioHistoryDir(user.id);
  const docs = listPortfolioSnapshots(user.id).map(rev => readJsonSafe(path.join(dir, rev + '.json'), null));
  return watchHistory.fromSnapshots(user.id, docs, Date.now());
}

function savePortfolio(user, portfolio) {
  let extra;
  if (isAdminUser(user)) {
    const rows = loadWatchTimeline(user);
    const next = watchHistory.append(rows, portfolio.watchlist, Date.now());
    if (next !== rows) extra = {key:watchHistory.KEY,value:next};
  }
  dataStore.savePortfolio(user, portfolio, {extra});
}

// 迁移旧版最多 20 份组合快照。当前自选从真实观察时点生效，不用今天的名单填补过去。
function seedWatchHistory() {
  if (!paperQuantDeps.writable()) return;
  for (const user of (loadUsers().users || []).filter(isAdminUser)) {
    const existing = dataStore.loadUserExtra(user.id, watchHistory.KEY, null);
    const rows = existing || loadWatchTimeline(user);
    const list = loadPortfolio(user).watchlist;
    if (!rows.length && !list.length) continue;
    const next = watchHistory.append(rows, list, Date.now());
    if (existing !== next) dataStore.saveUserExtra(user.id, watchHistory.KEY, next);
  }
}

// v2.10.7：旧版本（v2.10.0 之前）没有记录建仓日。老持仓与后台恢复的老记录
// 统一按 2026-11-01 作为建仓日（用户 2026-11-22 要求），盈亏日历 / 统计都按它裁剪。
const LEGACY_ADDED_AT = dataStore.LEGACY_ADDED_AT;

/* ---------------------------------------------------------
   持仓写入审计与快照（v2.9.2）
   ---------------------------------------------------------
   背景：2026-11-19 用户调整过的持仓没有出现在本机服务端，事后无从追溯。
   现在每次写入都做两件事：
   1) data/portfolio-writes.jsonl 追加一行（谁、什么时候、从哪个 IP、改了什么）；
   2) data/portfolio-history/<userId>/<rev>.json 留一份快照（最近 20 份），
      后台可以按时间回滚。两边都是运行时数据，不进仓库。
   --------------------------------------------------------- */
const PORTFOLIO_AUDIT_FILE = path.join(__dirname, 'data', 'portfolio-writes.jsonl');
const PORTFOLIO_HISTORY_DIR = path.join(__dirname, 'data', 'portfolio-history');
const PORTFOLIO_AUDIT_MAX_LINES = 1000;

function portfolioRevOf(user) {
  return dataStore.portfolioRevision(user);
}

function portfolioCounts(doc) {
  const holdings = (doc && doc.holdings) || {};
  const extras = Array.isArray(doc && doc.portfolios) ? doc.portfolios.filter((g) => g && !g.isDefault) : [];
  return {
    funds: Array.isArray(doc && doc.funds) ? doc.funds.length : 0,
    holdings: Object.values(holdings).filter((h) => h && Number(h.shares) > 0).length,
    watchlist: Array.isArray(doc && doc.watchlist) ? doc.watchlist.length : 0,
    // v2.10.0：额外组合数（不含主持仓）
    groups: extras.length,
  };
}

/** 变更摘要：哪只基金的份额/成本从多少变成多少（最多 50 条） */
function diffPortfolioHoldings(before, after) {
  const a = (before && before.holdings) || {};
  const b = (after && after.holdings) || {};
  const out = [];
  for (const code of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[code] || null;
    const y = b[code] || null;
    const xs = x ? Number(x.shares) || 0 : 0;
    const ys = y ? Number(y.shares) || 0 : 0;
    const xc = x ? Number(x.cost) || 0 : 0;
    const yc = y ? Number(y.cost) || 0 : 0;
    if (xs === ys && Math.abs(xc - yc) < 1e-9) continue;
    out.push({ code, from: xs, to: ys });
  }
  return out.slice(0, 50);
}

function portfolioHistoryDir(userId) {
  return path.join(PORTFOLIO_HISTORY_DIR, String(userId).replace(/[^a-zA-Z0-9_-]/g, ''));
}

function listPortfolioSnapshots(userId) {
  const dir = portfolioHistoryDir(userId);
  try {
    return fs.readdirSync(dir)
      .filter((f) => /^\d+\.json$/.test(f))
      .map((f) => Number(f.slice(0, -5)))
      .filter((n) => n > 0)
      .sort((x, y) => x - y);
  } catch {
    return [];
  }
}

function savePortfolioSnapshot(user, doc, meta) {
  if (!user || !user.id) return;
  const dir = portfolioHistoryDir(user.id);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // v2.10.0：快照同时保存额外组合，后台「恢复」才能把多份持仓一起回滚
    const extraGroups = (Array.isArray(doc.portfolios) ? doc.portfolios : [])
      .filter((g) => g && !g.isDefault)
      .map((g) => ({
        id: g.id,
        name: g.name,
        createdAt: Number(g.createdAt) || 0,
        updatedAt: Number(g.updatedAt) || 0,
        holdings: dataStore.publicPortfolioHoldings(g.holdings || {}),
      }));
    const pub = {
      funds: doc.funds || [],
      holdings: dataStore.publicHoldings(doc.holdings || {}),
      portfolios: extraGroups,
      watchlist: doc.watchlist || [],
    };
    const sig = JSON.stringify([pub.funds, pub.holdings, pub.portfolios, pub.watchlist]);
    const exists = listPortfolioSnapshots(user.id);
    const lastRev = exists[exists.length - 1];
    if (lastRev) {
      try {
        const prev = JSON.parse(fs.readFileSync(path.join(dir, `${lastRev}.json`), 'utf8'));
        const prevSig = JSON.stringify([
          prev.funds || [],
          dataStore.publicHoldings(prev.holdings || {}),
          prev.portfolios || [],
          prev.watchlist || [],
        ]);
        if (prevSig === sig) return; // 内容没变就不重复写
      } catch { /* 旧快照坏了就照写新的一份 */ }
    }
    // v2.10.0：同一毫秒内连续写两次（例如「建组合 + 存持仓」）时 rev 会相撞，
    // 相撞就顺延到下一个空闲编号，否则后一份快照会把前一份覆盖掉，后台就没法回滚了。
    let rev = Number(meta && meta.rev) || Date.now();
    let guard = 0;
    while (fs.existsSync(path.join(dir, `${rev}.json`)) && guard < 1000) {
      rev += 1;
      guard += 1;
    }
    fs.writeFileSync(path.join(dir, `${rev}.json`), JSON.stringify({
      savedAt: Date.now(),
      rev,
      action: (meta && meta.action) || 'save',
      source: (meta && meta.source) || 'web',
      user: { id: user.id, username: user.username || '' },
      ...pub,
    }, null, 2), 'utf8');
    const all = listPortfolioSnapshots(user.id);
    for (const old of all.slice(0, Math.max(0, all.length - 20))) {
      try { fs.unlinkSync(path.join(dir, `${old}.json`)); } catch { /* 删不掉不影响主流程 */ }
    }
  } catch { /* 快照失败不能影响正常保存 */ }
}

function appendPortfolioAudit(line) {
  try {
    fs.mkdirSync(path.dirname(PORTFOLIO_AUDIT_FILE), { recursive: true });
    fs.appendFileSync(PORTFOLIO_AUDIT_FILE, `${JSON.stringify(line)}\n`, 'utf8');
    const st = fs.statSync(PORTFOLIO_AUDIT_FILE);
    if (st.size > 512 * 1024) {
      const rows = fs.readFileSync(PORTFOLIO_AUDIT_FILE, 'utf8').split('\n').filter(Boolean);
      fs.writeFileSync(PORTFOLIO_AUDIT_FILE, `${rows.slice(-PORTFOLIO_AUDIT_MAX_LINES).join('\n')}\n`, 'utf8');
    }
  } catch { /* 审计失败不能影响正常保存 */ }
}

/** 记录一次持仓写入：审计行 + 快照（before/after 都用 loadPortfolio 的原始形态） */
function recordPortfolioWrite({ user, ip, action, before, after, rev, source } = {}) {
  const line = {
    at: Date.now(),
    userId: (user && user.id) || '',
    username: (user && user.username) || '',
    ip: ip || '',
    rev: Number(rev) || 0,
    action: action || 'save',
    source: source || 'web',
    counts: portfolioCounts(after),
    changed: diffPortfolioHoldings(before, after),
  };
  appendPortfolioAudit(line);
  savePortfolioSnapshot(user, after || {}, { rev: line.rev, action: line.action, source: line.source });
  // v2.10.3：任何写入路径里「之前持有、现在不持有」的条目都留档到回收站
  try {
    archiveDeletedHoldings({ user, before, after, rev: line.rev, action: line.action, source: line.source, ip });
  } catch { /* 留档失败不能影响持仓正常保存 */ }
  return line;
}

/* ---------------------------------------------------------
   持仓回收站（v2.10.3）
   ---------------------------------------------------------
   用户在「我的持仓」里删除某条持仓时，前端只写 shares=0 的墓碑；
   这里在每次写入的 before/after 里认出被删掉的条目，把删除前的
   份额 / 成本 / 建仓日 / 所在组合一起存进 user_extras['fund_holding_trash']。
   好处：逐条删除、持仓调整批量删除、删组合、恢复旧快照都会自动留档，
   前端不需要额外请求，也不会因为换设备/重装而丢。
   后台「持仓数据 → 持仓回收站」按原值恢复；如果该基金已经有新持仓，
   保留现有数据并跳过（不覆盖用户后来的操作）。
   --------------------------------------------------------- */
const HOLDING_TRASH_KEY = 'fund_holding_trash';
const HOLDING_TRASH_MAX = 500;
const HOLDING_TRASH_TTL = 365 * 86400000;

function holdingTrashStore(user) {
  if (!user || !user.id) return [];
  const raw = dataStore.loadUserExtra(user.id, HOLDING_TRASH_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((x) => x && x.id && x.code);
}

function saveHoldingTrashStore(user, list) {
  if (!user || !user.id) return [];
  const now = Date.now();
  const cleaned = (Array.isArray(list) ? list : [])
    .filter((x) => x && x.id && x.code && (!Number(x.deletedAt) || now - Number(x.deletedAt) <= HOLDING_TRASH_TTL))
    .sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0))
    .slice(0, HOLDING_TRASH_MAX);
  dataStore.saveUserExtra(user.id, HOLDING_TRASH_KEY, cleaned);
  return cleaned;
}

/* ---------------- 删除事件：按「被删的那个 TAB」汇总（v2.10.5） ----------------
 * 「我的持仓 · 收益与结构」里删掉一只基金或整个 TAB 时，后台只记录被删的那个 TAB：
 * 基金名称 / 代码 / 份额 / 成本 / 建仓日（funds = 本次删掉的），
 * 以及删除那一刻该 TAB 下的全部持仓（tabHoldings，用于按原状态恢复整个 TAB）。
 * 其它 TAB 的数据不会混进这条记录。
 */
const DELETION_EVENTS_KEY = 'fund_deletion_events';
const DELETION_EVENTS_MAX = 200;
const DELETION_EVENTS_TTL = 365 * 86400000;

function normalizeSnapshotFund(f) {
  if (!f || !f.code) return null;
  return {
    code: String(f.code),
    name: String(f.name || ''),
    type: f.type === 'etf' ? 'etf' : 'open',
    shares: Number(f.shares) || 0,
    cost: Number(f.cost) || 0,
    addedAt: Number(f.addedAt) || 0,
  };
}

function deletionEventStore(user) {
  if (!user || !user.id) return [];
  const raw = dataStore.loadUserExtra(user.id, DELETION_EVENTS_KEY, []);
  return Array.isArray(raw) ? raw.filter((x) => x && x.id && x.portfolioId) : [];
}

function saveDeletionEventStore(user, list) {
  if (!user || !user.id) return [];
  const now = Date.now();
  const cleaned = (Array.isArray(list) ? list : [])
    .filter((x) => x && x.id && x.portfolioId && Array.isArray(x.funds)
      && (!Number(x.deletedAt) || now - Number(x.deletedAt) <= DELETION_EVENTS_TTL))
    .sort((a, b) => (Number(b.deletedAt) || 0) - (Number(a.deletedAt) || 0))
    .slice(0, DELETION_EVENTS_MAX);
  dataStore.saveUserExtra(user.id, DELETION_EVENTS_KEY, cleaned);
  return cleaned;
}

/** 老版本只留了逐条删除记录（fund_holding_trash）的，读的时候补成 TAB 事件并落盘 */
function ensureDeletionEvents(user) {
  const trash = holdingTrashStore(user);
  const legacy = trash.filter((x) => !x.eventId);
  if (!legacy.length) return deletionEventStore(user);
  const events = deletionEventStore(user);
  const groups = new Map();
  for (const x of legacy) {
    const key = `${x.portfolioId || 'default'}|${Number(x.deletedAt) || 0}|${x.tabDeleted ? 1 : 0}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(x);
  }
  const stamp = Date.now();
  for (const [, entries] of groups) {
    const first = entries[0];
    const funds = entries.map((e) => normalizeSnapshotFund(e)).filter(Boolean);
    const tabHoldings = (Array.isArray(first.tabSnapshot) && first.tabSnapshot.length
      ? first.tabSnapshot
      : funds).map(normalizeSnapshotFund).filter(Boolean);
    const ev = {
      id: `dt${stamp.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      portfolioId: first.portfolioId || 'default',
      portfolioName: first.portfolioName || '',
      tabCreatedAt: 0,
      tabDeleted: Boolean(first.tabDeleted),
      funds,
      tabHoldings,
      tabHoldingCount: tabHoldings.length,
      trashIds: entries.map((e) => e.id),
      deletedAt: Number(first.deletedAt) || stamp,
      rev: Number(first.rev) || 0,
      action: first.action || 'save',
      source: first.source || '',
      ip: first.ip || '',
    };
    events.push(ev);
    for (const e of entries) e.eventId = ev.id;
  }
  saveHoldingTrashStore(user, trash);
  return saveDeletionEventStore(user, events);
}

/** 后台：删除历史（默认全部，含已恢复；只包含被删 TAB 的数据） */
function listDeletionEvents(user, { includeRestored = true } = {}) {
  if (!user) return [];
  const events = ensureDeletionEvents(user);
  const doc = loadPortfolio(user);
  const current = new Map();
  current.set('default', (doc && doc.holdings) || {});
  for (const g of (doc && doc.portfolios) || []) {
    if (g && !g.isDefault) current.set(g.id, g.holdings || {});
  }
  // 原 TAB 被删后用户又建了同名 TAB（新 id）：按名字也算「数据已经回来了」
  const idByName = new Map();
  for (const g of (doc && doc.portfolios) || []) {
    if (g && !g.isDefault && g.name) idByName.set(g.name, g.id);
  }
  const now = Date.now();
  let changed = false;
  for (const ev of events) {
    if (Number(ev.restoredAt)) continue;
    let map = current.get(ev.portfolioId || 'default') || {};
    if (!current.has(ev.portfolioId || 'default') && ev.portfolioName && idByName.has(ev.portfolioName)) {
      map = current.get(idByName.get(ev.portfolioName)) || {};
    }
    const funds = Array.isArray(ev.funds) ? ev.funds : [];
    if (!funds.length) continue;
    // 用户后来又加回来了（手动补录 / 从服务端恢复 / 快照回滚），状态改成已恢复
    const allBack = funds.every((f) => Number((map[f.code] || {}).shares) > 0);
    if (allBack) {
      ev.restoredAt = now;
      ev.restoredBy = 'detected';
      ev.restoredInto = ev.portfolioId || 'default';
      changed = true;
    }
  }
  if (changed) saveDeletionEventStore(user, events);
  const list = includeRestored ? events : events.filter((ev) => !Number(ev.restoredAt));
  return list.map((ev) => {
    const funds = (Array.isArray(ev.funds) ? ev.funds : []).map(normalizeSnapshotFund).filter(Boolean);
    const tabHoldings = (Array.isArray(ev.tabHoldings) ? ev.tabHoldings : []).map(normalizeSnapshotFund).filter(Boolean);
    return {
      id: ev.id,
      portfolioId: ev.portfolioId || 'default',
      portfolioName: ev.portfolioName || (ev.portfolioId === 'default' ? '主持仓' : ''),
      tabCreatedAt: Number(ev.tabCreatedAt) || 0,
      tabDeleted: Boolean(ev.tabDeleted),
      deletedAt: Number(ev.deletedAt) || 0,
      rev: Number(ev.rev) || 0,
      action: ev.action || 'save',
      source: ev.source || '',
      ip: ev.ip || '',
      funds,
      tabHoldings,
      tabHoldingCount: tabHoldings.length || funds.length,
      restoredAt: Number(ev.restoredAt) || 0,
      restoredInto: ev.restoredInto || '',
      restoredBy: ev.restoredBy || '',
    };
  });
}

/**
 * 后台：按删除事件把整个 TAB 恢复回原状态（v2.10.5）
 * 只写回被删的那个 TAB；原样保留每只基金的建仓日，所以盈亏统计仍从原建仓日开始，
 * 不会把建仓之前的历史净值算进来。已有持仓的基金跳过，不覆盖后来的操作。
 */
function restoreDeletionEvent({ user, id, ip } = {}) {
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const wantedId = String(id || '');
  if (!wantedId) throw Object.assign(new Error('请选择要恢复的删除记录'), { status: 400 });
  ensureDeletionEvents(user);
  const events = deletionEventStore(user);
  const ev = events.find((x) => String(x.id) === wantedId);
  if (!ev) throw Object.assign(new Error('没有这条删除记录'), { status: 404 });
  const source = (Array.isArray(ev.tabHoldings) && ev.tabHoldings.length ? ev.tabHoldings : ev.funds) || [];
  const snapshot = source.map(normalizeSnapshotFund).filter((f) => f && f.shares > 0);
  if (!snapshot.length) throw Object.assign(new Error('这条记录没有可恢复的持仓'), { status: 400 });

  const before = loadPortfolio(user);
  const now = Date.now();
  const doc = {
    funds: (before.funds || []).slice(),
    holdings: { ...(before.holdings || {}) },
    watchlist: (before.watchlist || []).slice(),
    portfolios: (before.portfolios || [])
      .filter((g) => g && !g.isDefault)
      .map((g) => ({ ...g, holdings: { ...(g.holdings || {}) } })),
  };
  const portfolioId = ev.portfolioId || 'default';
  let existingGroup = portfolioId === 'default'
    ? null
    : doc.portfolios.find((g) => g.id === portfolioId) || null;
  // 原 TAB 被删后用户又手动建了同名 TAB：直接并进去，别再建一个「TEST-2」
  if (!existingGroup && portfolioId !== 'default' && ev.portfolioName) {
    const sameName = doc.portfolios.filter((g) => g.name === ev.portfolioName);
    if (sameName.length === 1) existingGroup = sameName[0];
  }
  const baseMap = portfolioId === 'default'
    ? doc.holdings
    : (existingGroup ? existingGroup.holdings : {});
  const toRestore = [];
  const skipped = [];
  for (const f of snapshot) {
    const cur = baseMap[f.code];
    if (cur && Number(cur.shares) > 0) {
      skipped.push({ code: f.code, status: 'exists' });
      continue;
    }
    toRestore.push(f);
  }
  if (!toRestore.length) {
    // 数据本来就都在：只更新状态，避免用户以为没点到
    ev.restoredAt = now;
    ev.restoredBy = 'admin';
    ev.restoredInto = portfolioId;
    saveDeletionEventStore(user, events);
    return {
      ok: true,
      restored: 0,
      skipped,
      portfolioId,
      portfolioName: ev.portfolioName || (portfolioId === 'default' ? '主持仓' : ''),
      recreated: false,
      message: '这个 TAB 下的持仓现在都还在，没有需要恢复的条目',
    };
  }
  const entryOf = (f) => ({
    shares: f.shares,
    cost: f.cost,
    updatedAt: now,
    // 建仓日原样保留；老记录没有建仓日的统一按 2026-11-01 算（v2.10.7），
    // 而不是「恢复时刻」——老数据本来就在更早之前建的仓。
    addedAt: f.addedAt > 0 ? f.addedAt : LEGACY_ADDED_AT,
  });
  let targetId = portfolioId;
  let targetName = ev.portfolioName || (portfolioId === 'default' ? '主持仓' : '组合');
  let recreated = false;
  if (portfolioId === 'default') {
    for (const f of toRestore) doc.holdings[f.code] = entryOf(f);
    targetId = 'default';
    targetName = '主持仓';
  } else if (existingGroup) {
    for (const f of toRestore) existingGroup.holdings[f.code] = entryOf(f);
    existingGroup.updatedAt = now;
    targetId = existingGroup.id;
    targetName = existingGroup.name;
  } else {
    const baseName = String(ev.portfolioName || '').trim().slice(0, 17) || '恢复的组合';
    let name = baseName;
    let n = 2;
    const used = new Set(doc.portfolios.map((g) => g.name));
    while (used.has(name) && n < 100) {
      name = `${baseName}-${n}`;
      n += 1;
    }
    const createdAt = Number(ev.tabCreatedAt) > 0 ? Number(ev.tabCreatedAt) : now;
    const group = { id: makeGroupId(doc.portfolios), name, createdAt, updatedAt: now, holdings: {} };
    for (const f of toRestore) group.holdings[f.code] = entryOf(f);
    doc.portfolios.push(group);
    targetId = group.id;
    targetName = group.name;
    recreated = true;
  }
  savePortfolio(user, doc);
  ev.restoredAt = now;
  ev.restoredBy = 'admin';
  ev.restoredInto = targetId;
  saveDeletionEventStore(user, events);
  // 同步旧的逐条回收站记录，避免两处状态不一致
  const trash = holdingTrashStore(user);
  let trashChanged = false;
  const codes = new Set(toRestore.map((f) => f.code));
  for (const x of trash) {
    if (Number(x.restoredAt)) continue;
    if (String(x.portfolioId || 'default') !== String(portfolioId)) continue;
    if (!codes.has(String(x.code))) continue;
    x.restoredAt = now;
    x.restoredInto = targetId;
    x.restoredBy = 'admin';
    trashChanged = true;
  }
  if (trashChanged) saveHoldingTrashStore(user, trash);
  const after = loadPortfolio(user);
  recordPortfolioWrite({
    user, ip, action: 'deletion-restore', before, after, rev: portfolioRevOf(user), source: 'admin:deletion',
  });
  return {
    ok: true,
    restored: toRestore.length,
    skipped,
    portfolioId: targetId,
    portfolioName: targetName,
    recreated,
    message: `已把「${targetName}」的 ${toRestore.length} 只持仓按删除时的状态恢复${skipped.length ? `，${skipped.length} 只已有持仓被跳过` : ''}${recreated ? '（原 TAB 已删除，已按原名称重建）' : ''}`,
  };
}



/** before/after 里所有组合的持仓对比，找出被删除的条目并入档 */
function archiveDeletedHoldings({ user, before, after, rev, action, source, ip } = {}) {
  if (!user || !user.id || !before) return [];
  const afterMap = new Map();
  afterMap.set('default', { name: '主持仓', holdings: (after && after.holdings) || {} });
  for (const g of (after && after.portfolios) || []) {
    if (g && !g.isDefault) afterMap.set(g.id, { name: g.name || '', holdings: g.holdings || {} });
  }
  const fundMeta = new Map();
  for (const f of [...((before && before.funds) || []), ...((after && after.funds) || [])]) {
    if (f && f.code) fundMeta.set(String(f.code), f);
  }
  const now = Date.now();
  const found = [];
  // v2.10.4：每条删除记录都带上「当时这个 TAB 下的全部持仓」快照，
  // 后台既能看到组合名 + 该 TAB 的基金 / 份额，也能一键恢复整个 TAB。
  const tabSnapshotCache = new Map();
  const snapshotOf = (portfolioId, holdings) => {
    if (tabSnapshotCache.has(portfolioId)) return tabSnapshotCache.get(portfolioId);
    const rows = Object.entries(holdings || {})
      .filter(([, v]) => Number(v && v.shares) > 0)
      .map(([code, v]) => {
        const meta = fundMeta.get(String(code)) || {};
        return {
          code: String(code),
          name: String(meta.name || ''),
          type: meta.type === 'etf' ? 'etf' : 'open',
          shares: Number(v.shares) || 0,
          cost: Number(v.cost) || 0,
          addedAt: Number(v.addedAt) > 0 ? Number(v.addedAt) : 0,
        };
      })
      .sort((a, b) => b.shares - a.shares)
      .slice(0, 60);
    tabSnapshotCache.set(portfolioId, rows);
    return rows;
  };
  const inspect = (portfolioId, portfolioName, holdings, tabCreatedAt = 0) => {
    const next = afterMap.get(portfolioId);
    const nextHoldings = (next && next.holdings) || {};
    // 组合整体被删除时，after 里已经没有这个组合 → tabDeleted
    const tabDeleted = !afterMap.has(portfolioId);
    for (const [code, v] of Object.entries(holdings || {})) {
      const shares = Number(v && v.shares) || 0;
      if (shares <= 0) continue; // 本来就是墓碑，不是这次删的
      const kept = nextHoldings[code];
      if (kept && Number(kept.shares) > 0) continue; // 还持有 / 只是改了份额
      const meta = fundMeta.get(String(code)) || {};
      const tabSnapshot = snapshotOf(portfolioId, holdings);
      found.push({
        id: `ht${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        code: String(code),
        name: String(meta.name || ''),
        type: meta.type === 'etf' ? 'etf' : 'open',
        portfolioId,
        portfolioName: portfolioName || '',
        tabCreatedAt: Number(tabCreatedAt) || 0,
        shares,
        cost: Number(v && v.cost) || 0,
        addedAt: Number(v && v.addedAt) > 0 ? Number(v.addedAt) : 0,
        // 删除时该 TAB 下的全部持仓（含刚删的这只），后台用于展示与「恢复整组」
        tabSnapshot,
        tabHoldingCount: tabSnapshot.length,
        tabDeleted,
        deletedAt: now,
        rev: Number(rev) || 0,
        action: action || 'save',
        source: source || '',
        ip: ip || '',
      });
    }
  };
  inspect('default', '主持仓', before.holdings || {}, 0);
  // 组合被整份删除时，它下面的每一条持仓也一并留档
  for (const g of before.portfolios || []) {
    if (g && !g.isDefault) inspect(g.id, g.name || '', g.holdings || {}, g.createdAt);
  }
  if (!found.length) return [];
  const list = holdingTrashStore(user);
  const added = [];
  for (const entry of found) {
    // 同一只基金 + 同一组合在极短时间内只留一条（防止重复保存导致重复入档）
    const dup = list.some((x) => x.code === entry.code
      && x.portfolioId === entry.portfolioId
      && !Number(x.restoredAt)
      && Math.abs((Number(x.deletedAt) || 0) - now) < 3000);
    if (!dup) {
      list.push(entry);
      added.push(entry);
    }
  }
  if (added.length) {
    // v2.10.5：按「被删的那个 TAB」汇总成一条删除事件，后台按它展示详情与恢复
    const events = deletionEventStore(user);
    const byTab = new Map();
    for (const entry of added) {
      if (!byTab.has(entry.portfolioId)) byTab.set(entry.portfolioId, []);
      byTab.get(entry.portfolioId).push(entry);
    }
    const stamp = Date.now();
    for (const [portfolioId, entries] of byTab) {
      const first = entries[0];
      const funds = entries.map((e) => normalizeSnapshotFund(e)).filter(Boolean);
      const tabHoldings = (Array.isArray(first.tabSnapshot) && first.tabSnapshot.length ? first.tabSnapshot : funds)
        .map(normalizeSnapshotFund)
        .filter(Boolean);
      const ev = {
        id: `dt${stamp.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        portfolioId,
        portfolioName: first.portfolioName || '',
        tabCreatedAt: Number(first.tabCreatedAt) || 0,
        tabDeleted: Boolean(first.tabDeleted),
        funds,
        tabHoldings,
        tabHoldingCount: tabHoldings.length,
        trashIds: entries.map((e) => e.id),
        deletedAt: now,
        rev: Number(rev) || 0,
        action: action || 'save',
        source: source || '',
        ip: ip || '',
      };
      events.push(ev);
      // 标记逐条回收站记录已被这条事件覆盖，避免下次读时又被补成一条重复事件
      for (const e of entries) e.eventId = ev.id;
    }
    saveDeletionEventStore(user, events);
  }
  saveHoldingTrashStore(user, list);
  return found;
}

/** 后台：某账号的持仓回收站（默认只看待恢复的） */
function listHoldingTrash(user, { includeRestored = false } = {}) {
  const list = holdingTrashStore(user);
  const filtered = includeRestored ? list : list.filter((x) => !Number(x.restoredAt));
  return filtered.map((x) => {
    const tabSnapshot = Array.isArray(x.tabSnapshot)
      ? x.tabSnapshot
          .filter((f) => f && f.code)
          .map((f) => ({
            code: String(f.code),
            name: String(f.name || ''),
            type: f.type === 'etf' ? 'etf' : 'open',
            shares: Number(f.shares) || 0,
            cost: Number(f.cost) || 0,
            addedAt: Number(f.addedAt) || 0,
          }))
      : [];
    return {
      id: x.id,
      code: x.code,
      name: x.name || '',
      type: x.type === 'etf' ? 'etf' : 'open',
      portfolioId: x.portfolioId || 'default',
      portfolioName: x.portfolioName || (x.portfolioId === 'default' ? '主持仓' : ''),
      shares: Number(x.shares) || 0,
      cost: Number(x.cost) || 0,
      addedAt: Number(x.addedAt) || 0,
      deletedAt: Number(x.deletedAt) || 0,
      rev: Number(x.rev) || 0,
      action: x.action || 'save',
      source: x.source || '',
      ip: x.ip || '',
      // v2.10.4：删除时该 TAB 下的全部持仓 + 组合是否被整体删除
      tabSnapshot,
      tabHoldingCount: tabSnapshot.length,
      tabDeleted: Boolean(x.tabDeleted),
      restoredAt: Number(x.restoredAt) || 0,
      restoredInto: x.restoredInto || '',
      restoredBy: x.restoredBy || '',
    };
  });
}

/** 后台：按原值恢复选中的持仓（组合还在就回原组合，组合被删了回主持仓） */
function restoreHoldingTrash({ user, ids = [], ip } = {}) {
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '')).filter(Boolean));
  if (!wanted.size) throw Object.assign(new Error('请选择要恢复的持仓'), { status: 400 });
  const list = holdingTrashStore(user);
  const picked = list.filter((x) => wanted.has(String(x.id)) && !Number(x.restoredAt));
  if (!picked.length) throw Object.assign(new Error('没有可恢复的持仓记录（可能已经恢复过）'), { status: 404 });
  const before = loadPortfolio(user);
  const now = Date.now();
  const doc = {
    funds: (before.funds || []).slice(),
    holdings: { ...(before.holdings || {}) },
    watchlist: (before.watchlist || []).slice(),
    portfolios: (before.portfolios || [])
      .filter((g) => g && !g.isDefault)
      .map((g) => ({ ...g, holdings: { ...(g.holdings || {}) } })),
  };
  const results = [];
  for (const entry of picked) {
    let target = doc.holdings;
    let targetId = 'default';
    if (entry.portfolioId && entry.portfolioId !== 'default') {
      const group = doc.portfolios.find((g) => g.id === entry.portfolioId);
      if (group) {
        target = group.holdings;
        targetId = group.id;
        group.updatedAt = now;
      }
    }
    const cur = target[entry.code];
    if (cur && Number(cur.shares) > 0) {
      results.push({ id: entry.id, code: entry.code, status: 'exists' });
      continue;
    }
    target[entry.code] = {
      shares: Number(entry.shares) || 0,
      cost: Number(entry.cost) || 0,
      updatedAt: now,
      addedAt: Number(entry.addedAt) > 0 ? Number(entry.addedAt) : LEGACY_ADDED_AT,
    };
    entry.restoredAt = now;
    entry.restoredInto = targetId;
    results.push({ id: entry.id, code: entry.code, status: 'restored', portfolioId: targetId, portfolioName: targetId === 'default' ? '主持仓' : (entry.portfolioName || '') });
  }
  const restoredCount = results.filter((r) => r.status === 'restored').length;
  if (restoredCount) {
    savePortfolio(user, doc);
    const after = loadPortfolio(user);
    recordPortfolioWrite({
      user, ip, action: 'trash-restore', before, after, rev: portfolioRevOf(user), source: 'admin:trash',
    });
  }
  saveHoldingTrashStore(user, list);
  return {
    ok: true,
    restored: restoredCount,
    skipped: results.filter((r) => r.status !== 'restored'),
    results,
    message: restoredCount
      ? `已恢复 ${restoredCount} 条持仓${results.some((r) => r.status === 'exists') ? `，${results.filter((r) => r.status === 'exists').length} 条因已有新持仓被跳过` : ''}`
      : '这些持仓现在都还在，没有需要恢复的条目',
  };
}


/**
 * 后台：按「删除时该 TAB 的持仓快照」整组恢复（v2.10.4）
 * ---------------------------------------------------------------
 * 用户在客户端删掉一条持仓时，归档里同时留了那一刻该组合（TAB）的全部持仓。
 * 这里把快照里的基金逐只写回原组合；组合已被删除的，按原名称重建一个组合再写。
 * 现在已经有持仓的基金跳过（不覆盖用户后来的操作）。
 */
function restoreHoldingTab({ user, id, ip } = {}) {
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const wantedId = String(id || '');
  if (!wantedId) throw Object.assign(new Error('请选择要恢复的删除记录'), { status: 400 });
  const list = holdingTrashStore(user);
  const entry = list.find((x) => String(x.id) === wantedId);
  if (!entry) throw Object.assign(new Error('没有这条删除记录'), { status: 404 });
  const snapshot = (Array.isArray(entry.tabSnapshot) ? entry.tabSnapshot : [])
    .filter((f) => f && f.code && Number(f.shares) > 0)
    .map((f) => ({
      code: String(f.code),
      shares: Number(f.shares) || 0,
      cost: Number(f.cost) || 0,
      addedAt: Number(f.addedAt) > 0 ? Number(f.addedAt) : 0,
    }));
  if (!snapshot.length) {
    throw Object.assign(new Error('这条记录没有保存当时的 TAB 持仓快照（旧版本记录），请用「恢复」逐条恢复'), { status: 400 });
  }
  const before = loadPortfolio(user);
  const now = Date.now();
  const doc = {
    funds: (before.funds || []).slice(),
    holdings: { ...(before.holdings || {}) },
    watchlist: (before.watchlist || []).slice(),
    portfolios: (before.portfolios || [])
      .filter((g) => g && !g.isDefault)
      .map((g) => ({ ...g, holdings: { ...(g.holdings || {}) } })),
  };
  const portfolioId = entry.portfolioId || 'default';
  const existingGroup = portfolioId === 'default'
    ? null
    : doc.portfolios.find((g) => g.id === portfolioId) || null;
  const baseMap = portfolioId === 'default'
    ? doc.holdings
    : (existingGroup ? existingGroup.holdings : {});
  const toRestore = [];
  const skipped = [];
  for (const f of snapshot) {
    const cur = baseMap[f.code];
    if (cur && Number(cur.shares) > 0) {
      skipped.push({ code: f.code, status: 'exists' });
      continue;
    }
    toRestore.push(f);
  }
  if (!toRestore.length) {
    return {
      ok: true,
      restored: 0,
      skipped,
      portfolioId,
      portfolioName: entry.portfolioName || (portfolioId === 'default' ? '主持仓' : ''),
      createdGroup: false,
      message: '这个 TAB 下的持仓现在都还在，没有需要恢复的条目',
    };
  }
  const entryOf = (f) => ({
    shares: f.shares,
    cost: f.cost,
    updatedAt: now,
    addedAt: f.addedAt > 0 ? f.addedAt : LEGACY_ADDED_AT,
  });
  let targetId = portfolioId;
  let targetName = entry.portfolioName || (portfolioId === 'default' ? '主持仓' : '组合');
  let createdGroup = false;
  if (portfolioId === 'default') {
    for (const f of toRestore) doc.holdings[f.code] = entryOf(f);
    targetId = 'default';
    targetName = '主持仓';
  } else if (existingGroup) {
    for (const f of toRestore) existingGroup.holdings[f.code] = entryOf(f);
    existingGroup.updatedAt = now;
    targetId = existingGroup.id;
    targetName = existingGroup.name;
  } else {
    // 原组合已删除：按原名称重建（重名时加后缀），再把快照里的持仓写进去
    const baseName = String(entry.portfolioName || '').trim().slice(0, 17) || '恢复的组合';
    let name = baseName;
    let n = 2;
    const used = new Set(doc.portfolios.map((g) => g.name));
    while (used.has(name) && n < 100) {
      name = `${baseName}-${n}`;
      n += 1;
    }
    const group = {
      id: makeGroupId(doc.portfolios),
      name,
      createdAt: now,
      updatedAt: now,
      holdings: {},
    };
    for (const f of toRestore) group.holdings[f.code] = entryOf(f);
    doc.portfolios.push(group);
    targetId = group.id;
    targetName = group.name;
    createdGroup = true;
  }
  savePortfolio(user, doc);
  // 这次整组恢复写回去的基金，对应的删除记录一并标记为已恢复
  const restoredCodes = new Set(toRestore.map((f) => f.code));
  for (const x of list) {
    if (String(x.portfolioId || 'default') === String(portfolioId)
      && !Number(x.restoredAt)
      && restoredCodes.has(String(x.code))) {
      x.restoredAt = now;
      x.restoredInto = targetId;
      x.restoredBy = 'tab';
    }
  }
  saveHoldingTrashStore(user, list);
  const after = loadPortfolio(user);
  recordPortfolioWrite({
    user, ip, action: 'trash-restore-tab', before, after, rev: portfolioRevOf(user), source: 'admin:trash-tab',
  });
  return {
    ok: true,
    restored: toRestore.length,
    skipped,
    portfolioId: targetId,
    portfolioName: targetName,
    createdGroup,
    message: `已把「${targetName}」的 ${toRestore.length} 只持仓按删除时的快照恢复${skipped.length ? `，${skipped.length} 只已有持仓被跳过` : ''}${createdGroup ? '（原组合已删除，已按原名称重建）' : ''}`,
  };
}


/** 后台：某账号最近 N 次持仓快照（倒序，只给摘要，不含完整持仓） */
function listPortfolioHistory(userId, limit = 20) {
  const dir = portfolioHistoryDir(userId);
  const all = listPortfolioSnapshots(userId).slice().reverse().slice(0, Math.max(1, Math.min(50, Number(limit) || 20)));
  return all.map((rev) => {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(dir, `${rev}.json`), 'utf8'));
      const counts = portfolioCounts(snap);
      return {
        rev,
        savedAt: Number(snap.savedAt) || rev,
        action: snap.action || 'save',
        source: snap.source || '',
        username: (snap.user && snap.user.username) || '',
        counts,
        funds: counts.funds,
        holdings: counts.holdings,
      };
    } catch {
      return { rev, savedAt: rev, action: 'unknown', counts: { funds: 0, holdings: 0, watchlist: 0 } };
    }
  });
}

/** 后台：把某个账号恢复到某一版快照（墓碑/时间戳按恢复时刻重写，确保覆盖其它设备） */
function restorePortfolioSnapshot({ user, rev, ip } = {}) {
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const idx = Number(rev);
  if (!Number.isFinite(idx) || idx <= 0) throw Object.assign(new Error('快照版本不合法'), { status: 400 });
  const file = path.join(portfolioHistoryDir(user.id), `${Math.trunc(idx)}.json`);
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw Object.assign(new Error('该快照不存在或已过期'), { status: 404 });
  }
  const before = loadPortfolio(user);
  const now = Date.now();
  const holdings = {};
  for (const [code, v] of Object.entries(snap.holdings || {})) {
    const shares = Number(v && v.shares) || 0;
    if (shares <= 0) continue;
    const entry = { shares, cost: Number(v && v.cost) || 0, updatedAt: now };
    entry.addedAt = Number(v && v.addedAt) > 0 ? Number(v.addedAt) : LEGACY_ADDED_AT;
    holdings[code] = entry;
  }
  // v2.10.0：恢复额外组合（旧快照没有 portfolios 字段时 = 不动现有组合，避免误删）
  const extraGroups = Array.isArray(snap.portfolios)
    ? snap.portfolios
        .filter((g) => g && g.id && g.id !== 'default')
        .map((g) => {
          const groupHoldings = {};
          for (const [code, v] of Object.entries(g.holdings || {})) {
            const shares = Number(v && v.shares) || 0;
            if (shares <= 0) continue;
            const entry = { shares, cost: Number(v && v.cost) || 0, updatedAt: now };
            entry.addedAt = Number(v && v.addedAt) > 0 ? Number(v.addedAt) : LEGACY_ADDED_AT;
            groupHoldings[code] = entry;
          }
          return {
            id: g.id,
            name: g.name,
            createdAt: Number(g.createdAt) || now,
            updatedAt: now,
            holdings: groupHoldings,
          };
        })
    : null;
  const next = {
    funds: Array.isArray(snap.funds) ? snap.funds : [],
    holdings,
    watchlist: Array.isArray(snap.watchlist) ? snap.watchlist : [],
  };
  if (extraGroups) next.portfolios = extraGroups;
  savePortfolio(user, next);
  const after = loadPortfolio(user);
  const nextRev = portfolioRevOf(user);
  recordPortfolioWrite({
    user, ip, action: 'restore', before, after, rev: nextRev, source: `snapshot:${Math.trunc(idx)}`,
  });
  return { ok: true, rev: nextRev, restoredFrom: Math.trunc(idx), counts: portfolioCounts(after) };
}

/* ---------------------------------------------------------
   多份持仓组合（v2.10.0）
   ---------------------------------------------------------
   主持仓仍在 portfolio_holdings；额外组合在 user_extras['fund_portfolios']。
   这里只做三件事：新建 / 改名 / 删除（每步都写审计与快照）。
   返回统一的 portfolios 列表（holdings 已按对外形态脱敏）。
   --------------------------------------------------------- */
function publicPortfolioList(user, portfolio) {
  const doc = portfolio || loadPortfolio(user);
  const list = Array.isArray(doc.portfolios) ? doc.portfolios : [];
  return list.map((g) => ({
    id: g.id,
    name: g.name,
    isDefault: Boolean(g.isDefault),
    createdAt: Number(g.createdAt) || 0,
    updatedAt: Number(g.updatedAt) || 0,
    holdings: dataStore.publicPortfolioHoldings(g.holdings || {}),
  }));
}

function makeGroupId(existing = []) {
  const used = new Set(existing.map((g) => g.id));
  for (let i = 0; i < 200; i += 1) {
    const id = `p${Date.now().toString(36).slice(-5)}${i.toString(36)}`.slice(0, 16);
    if (!used.has(id)) return id;
  }
  return `p${Math.random().toString(36).slice(2, 10)}`;
}

function mutatePortfolioGroup({ user, action = 'create', id = '', name = '', ip } = {}) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const previousRev = portfolioRevOf(user);
  const before = loadPortfolio(user);
  const extras = (before.portfolios || []).filter((g) => !g.isDefault).map((g) => ({
    id: g.id,
    name: g.name,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
    holdings: g.holdings,
  }));
  const MAX = dataStore.PORTFOLIO_GROUPS_MAX || 12;
  const NAME_MAX = dataStore.PORTFOLIO_GROUP_NAME_MAX || 20;
  const cleanName = String(name || '').trim().slice(0, NAME_MAX);
  const target = extras.find((g) => g.id === String(id || ''));
  let next = extras;
  if (action === 'create') {
    if (!cleanName) throw Object.assign(new Error('请填写组合名称'), { status: 400 });
    if (extras.length + 1 >= MAX) throw Object.assign(new Error(`最多保存 ${MAX} 份持仓组合`), { status: 400 });
    if (extras.some((g) => g.name === cleanName) || cleanName === '主持仓') {
      throw Object.assign(new Error('组合名称已存在'), { status: 409 });
    }
    next = [...extras, {
      id: makeGroupId(extras),
      name: cleanName,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      holdings: {},
    }];
  } else if (action === 'rename') {
    if (!target) throw Object.assign(new Error('组合不存在'), { status: 404 });
    if (!cleanName) throw Object.assign(new Error('请填写组合名称'), { status: 400 });
    if (cleanName === '主持仓' || extras.some((g) => g.id !== target.id && g.name === cleanName)) {
      throw Object.assign(new Error('组合名称已存在'), { status: 409 });
    }
    next = extras.map((g) => (g.id === target.id ? { ...g, name: cleanName, updatedAt: Date.now() } : g));
  } else if (action === 'delete') {
    if (!target) throw Object.assign(new Error('组合不存在'), { status: 404 });
    next = extras.filter((g) => g.id !== target.id);
  } else {
    throw Object.assign(new Error('不支持的组合操作'), { status: 400 });
  }
  savePortfolio(user, {
    funds: before.funds || [],
    holdings: before.holdings || {},
    watchlist: before.watchlist || [],
    portfolios: next,
  });
  const after = loadPortfolio(user);
  const rev = portfolioRevOf(user) || 0;
  recordPortfolioWrite({
    user,
    ip,
    action: `group-${action}`,
    before,
    after,
    rev,
    source: 'web',
  });
  return { ok: true, previousRev, rev, portfolios: publicPortfolioList(user, after) };
}

/**
 * 本机 ⇄ 线上 NAS 持仓互通（v2.9.2）
 * 部署只同步代码、不动 NAS 的 data/，所以两边持仓是两套；这里用同一把 SSH 私钥，
 * 把某账号的持仓 JSON 推上去（NAS 上跑 scripts/portfolio-import.mjs）或拉回来。
 * 任何写入都会留审计与快照（recordPortfolioWrite），并且账号 ID 必须一致，防止串号。
 */
async function transferPortfolio({ direction = 'push', userId, mode = 'merge', dryRun = false, target = 'nas', actor, ip } = {}) {
  const users = loadUsers().users || [];
  const user = users.find((u) => String(u.id) === String(userId || ''))
    || users.find((u) => u.primary)
    || null;
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const dir = String(direction) === 'pull' ? 'pull' : 'push';
  // v2.17.0：互通目标可选 NAS / iMac（两台远端各自有独立的 data/）
  const dest = target === 'imac' ? 'imac' : 'nas';
  const engine = dest === 'imac' ? deployToImac : deployToNas;
  const destLabel = dest === 'imac' ? 'iMac' : 'NAS';
  const stamp = Date.now();
  const localFile = path.join(os.tmpdir(), `gp-portfolio-${user.id}-${dir}-${stamp}.json`);
  const remoteFile = `/tmp/gp-portfolio-${dir}-${stamp}.json`;
  const before = loadPortfolio(user);
  const base = {
    ok: true,
    direction: dir,
    target: dest,
    dryRun: Boolean(dryRun),
    mode: mode === 'replace' ? 'replace' : 'merge',
    user: { id: user.id, username: user.username || '' },
  };
  try {
    if (dir === 'push') {
      const doc = portfolioTransfer.buildPortfolioDoc({
        user,
        portfolio: before,
        source: { host: `${HOST}:${PORT}` },
        storeMode: STORE_MODE,
      });
      const counts = portfolioTransfer.summarizePortfolio(doc);
      fs.writeFileSync(localFile, JSON.stringify(doc, null, 2), 'utf8');
      if (dryRun) {
        return {
          ...base,
          counts,
          message: `预检：本机 基金 ${counts.funds} / 持仓 ${counts.holdings} / 组合 ${counts.groups} / 自选股 ${counts.watchlist}`,
        };
      }
      const res = await engine.pushPortfolio({ file: localFile, remoteFile, userId: user.id, mode: base.mode });
      recordPortfolioWrite({
        user, ip, action: `push-${dest}`, before, after: before, rev: portfolioRevOf(user), source: `transfer:push:${dest}`,
      });
      return {
        ...base,
        counts,
        remote: res,
        message: `已推送 持仓 ${counts.holdings} 只 / 组合 ${counts.groups} 份到 ${destLabel}（模式 ${base.mode}）`,
      };
    }
    const res = await engine.pullPortfolio({ file: localFile, remoteFile, userId: user.id });
    const doc = portfolioTransfer.validatePortfolioDoc(JSON.parse(fs.readFileSync(localFile, 'utf8')));
    if (String(doc.user.id) !== String(user.id)) {
      throw new Error(`${destLabel} 上的账号 ID 与本地不一致（${doc.user.id} ≠ ${user.id}），已中止以免串号`);
    }
    const countsIn = portfolioTransfer.summarizePortfolio(doc);
    if (dryRun) {
      return {
        ...base,
        counts: countsIn,
        remote: res,
        remoteExportedAt: doc.exportedAt || null,
        message: `预检：${destLabel} 上 基金 ${countsIn.funds} / 持仓 ${countsIn.holdings} / 组合 ${countsIn.groups} / 自选股 ${countsIn.watchlist}`,
      };
    }
    const next = portfolioTransfer.applyPortfolioImport(doc, before, { mode: base.mode });
    savePortfolio(user, next);
    const after = loadPortfolio(user);
    recordPortfolioWrite({
      user, ip, action: `pull-${dest}`, before, after, rev: portfolioRevOf(user), source: `transfer:pull:${dest}`,
    });
    return {
      ...base,
      counts: portfolioCounts(after),
      remote: res,
      remoteExportedAt: doc.exportedAt || null,
      message: `已从 ${destLabel} 拉取：持仓 ${portfolioCounts(after).holdings} 只（模式 ${base.mode}）`,
    };
  } finally {
    try { fs.unlinkSync(localFile); } catch { /* 临时文件删不掉不影响结果 */ }
  }
}

// 自选股票 / 自选基金 / 持仓的统一清洗：前端传什么都在这里收敛，避免脏数据落盘。
function sanitizePortfolio(body) {
  const now = Date.now();
  const funds = Array.isArray(body && body.funds)
    ? body.funds
        .slice(0, 30)
        .map((f) => ({
          code: String((f && f.code) || ''),
          name: String((f && f.name) || ''),
          type: f && f.type === 'etf' ? 'etf' : 'open',
        }))
        .filter((f) => f.code)
    : [];
  const holdings = sanitizeHoldingMap(body && body.holdings, now);
  // v2.10.0：多份持仓组合（不含主持仓；主持仓仍走 holdings 字段）
  const portfolios = sanitizePortfolioGroups(body && body.portfolios, now);
  const watchlist = Array.isArray(body && body.watchlist)
    ? body.watchlist
        .slice(0, 200)
        .map((w) => ({
          secid: String((w && w.secid) || ''),
          code: String((w && w.code) || ''),
          name: String((w && w.name) || '').slice(0, 40),
        }))
        .filter((w) => w.secid)
    : [];
  return { funds, holdings, portfolios, watchlist };
}

/** 一组持仓条目的清洗（主持仓与额外组合共用；v2.10.0 带 addedAt 建仓日） */
function sanitizeHoldingMap(raw, now = Date.now()) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const MIN_ADDED_AT = Date.UTC(2000, 0, 1);
  for (const [code, v] of Object.entries(raw)) {
    const shares = Number(v && v.shares);
    if (!String(code) || !Number.isFinite(shares) || shares < 0) continue;
    // updatedAt 参与多端合并：只接受合理区间（30 天前 ~ 5 分钟后），防止客户端时钟乱跳
    const rawTs = Number(v && v.updatedAt);
    const ts = Number.isFinite(rawTs) ? Math.min(now + 5 * 60 * 1000, Math.max(now - 30 * 86400000, rawTs)) : now;
    const entry = { shares, cost: Number(v && v.cost) || 0, updatedAt: ts };
    // 建仓日：只接受 2000 年以后、且不超过「现在 + 5 分钟」的值
    const rawAdded = Number(v && v.addedAt);
    if (shares > 0 && Number.isFinite(rawAdded) && rawAdded >= MIN_ADDED_AT) {
      entry.addedAt = Math.min(now + 5 * 60 * 1000, rawAdded);
    }
    // v2.16.0：自选基金加仓 / 减仓流水（只影响之后，不改历史收益）；store 落盘前还会再清洗一次
    if (Array.isArray(v && v.ops) && v.ops.length) {
      entry.ops = v.ops.slice(-100).map((o) => {
        const row = {
          id: String((o && o.id) || '').slice(0, 40),
          at: Number(o && o.at) || 0,
          type: o && o.type === 'reduce' ? 'reduce' : 'add',
          shares: Number(o && o.shares) || 0,
          nav: Number(o && o.nav) || 0,
          beforeShares: Number(o && o.beforeShares) || 0,
          afterShares: Number(o && o.afterShares) || 0,
        };
        const note = String((o && o.note) || '').slice(0, 60);
        if (note) row.note = note;
        return row;
      }).filter((o) => o.at > 0 && o.shares > 0);
      if (!entry.ops.length) delete entry.ops;
    }
    // shares === 0 是「删除墓碑」：让另一台设备也能把这一只删掉
    if (shares === 0) entry.removedAt = Number(v && v.removedAt) || ts;
    out[String(code)] = entry;
  }
  return out;
}

/** 额外组合的清洗：id 白名单格式、名称长度、最多 12 个；不支持用 'default' 冒充主持仓 */
function sanitizePortfolioGroups(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  const seen = new Set();
  for (const g of raw.slice(0, dataStore.PORTFOLIO_GROUPS_MAX || 12)) {
    const id = String((g && g.id) || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,19}$/.test(id) || id === 'default' || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String((g && g.name) || '').trim().slice(0, dataStore.PORTFOLIO_GROUP_NAME_MAX || 20) || '未命名组合',
      createdAt: Number(g && g.createdAt) || now,
      updatedAt: now,
      holdings: sanitizeHoldingMap(g && g.holdings, now),
    });
  }
  return out;
}

// 客户端地址：只有显式配置可信代理时才采信转发头，避免伪造 X-Forwarded-For 绕过限流。
//   TRUST_PROXY=cloudflare  Cloudflare 隧道：读 CF-Connecting-IP
//   TRUST_PROXY=1           自建 nginx / caddy：读 X-Forwarded-For 首段
function clientIp(req) {
  const socketAddr = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (TRUST_PROXY === 'cloudflare') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    return cf || socketAddr;
  }
  if (TRUST_PROXY === '1' || TRUST_PROXY === 'true') {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (fwd) return fwd;
  }
  return socketAddr;
}

// 登录限流按「IP + 用户名」记：换 IP 试同一个账号、换账号试同一个 IP 都会被累计。
function loginKey(req, username) {
  return `${clientIp(req)}|${String(username || '').trim().toLowerCase().slice(0, 64)}`;
}

/**
 * IP 维度的聚合键（v2.33.0）
 *
 * 目的：攻击者用一批随机用户名打登录接口时，只按 (ip, username) 记失败永远拦不住。
 * 但阈值必须比单账号高得多——同一个家庭/办公室 NAT 后面可能有多个人，
 * 本地自检脚本也会在同一 IP 上反复登录。所以：
 * - 单账号窗口内 5 次 → 锁 10 分钟（原有行为，保持不变）；
 * - 同一 IP 窗口内 30 次 → 才整体限流（防枚举，不影响正常多账号）。
 */
function loginKeyIp(req) {
  return `${clientIp(req)}|*`;
}

const LOGIN_FAIL_IP_LIMIT = 30;

const LOGIN_FAILS_MAX = 5000;
/**
 * 登录限流表上限（v2.33.0）
 * 以前这个 Map 只增不删：公网匿名请求用随机用户名狂打 /api/auth/login，
 * 每个用户名都会留一条记录，内存只涨不掉。这里做两件事：
 * 1) 优先清掉已经过了封锁期的条目；
 * 2) 仍然超上限就按插入顺序删最老的（Map 保序）。
 */
function pruneLoginFails(now = Date.now()) {
  if (loginFails.size <= LOGIN_FAILS_MAX) return;
  for (const [k, v] of loginFails) {
    if (!v || !(Number(v.until) > now)) loginFails.delete(k);
  }
  while (loginFails.size > LOGIN_FAILS_MAX) {
    const first = loginFails.keys().next();
    if (first.done) break;
    loginFails.delete(first.value);
  }
}


// 注册限流：同一 IP 一小时最多 5 次尝试（与登录限流分开统计）。
function registerAllowed(req) {
  const key = clientIp(req);
  const now = Date.now();
  const rec = registerAttempts.get(key);
  if (!rec || now - rec.since > REGISTER_WINDOW) {
    registerAttempts.set(key, { count: 1, since: now });
    return true;
  }
  rec.count = Number(rec.count || 0) + 1;
  return rec.count <= REGISTER_LIMIT;
}

/* =========================================================
   使用统计（2026-11-15）
   - data/stats.json：按天 × 账号记录请求数、字节流量、使用时长、页面访问
   - 登录 / 改密 / 强制下线等事件记在 logins（最多 2000 条）
   - 写入是防抖的：请求只改内存，3 秒后落盘，避免每请求写文件
   ========================================================= */
const STATS_FILE = path.join(__dirname, 'data', 'stats.json');
const STATS_KEEP_DAYS = 120;
const STATS_LOGIN_LIMIT = 2000;
const STATS_ONLINE_WINDOW = 5 * 60 * 1000;

// 使用统计的日期 key：返回 YYYY-MM-DD（与作战中心的 battleDateKey 区分开）。
function statsDateKey(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }
}

function lastDateKeys(days) {
  const count = Math.max(1, Math.min(STATS_KEEP_DAYS, Number(days) || 7));
  const out = [];
  const now = Date.now();
  for (let i = count - 1; i >= 0; i -= 1) out.push(statsDateKey(new Date(now - i * 86400000)));
  return out;
}

function loadStatsStore() {
  const raw = dataStore.loadStats();
  const store = { days: {}, logins: [] };
  if (raw && raw.days && typeof raw.days === 'object' && !Array.isArray(raw.days)) store.days = raw.days;
  if (raw && Array.isArray(raw.logins)) store.logins = raw.logins;
  const keep = new Set(lastDateKeys(STATS_KEEP_DAYS));
  for (const key of Object.keys(store.days)) {
    if (!keep.has(key)) delete store.days[key];
  }
  if (store.logins.length > STATS_LOGIN_LIMIT) store.logins = store.logins.slice(-STATS_LOGIN_LIMIT);
  return store;
}

const statsStore = loadStatsStore();
let statsFlushTimer = null;

function flushStats() {
  if (statsFlushTimer) {
    clearTimeout(statsFlushTimer);
    statsFlushTimer = null;
  }
  try {
    dataStore.saveStats(statsStore);
  } catch (err) {
    console.error('[STATS] 写入失败', err.message);
  }
}

function scheduleStatsSave() {
  if (statsFlushTimer) return;
  statsFlushTimer = setTimeout(() => {
    statsFlushTimer = null;
    try { dataStore.saveStats(statsStore); } catch { /* 下次再写 */ }
  }, 3000);
}

function ensureStat(dayKey, user, req) {
  if (!user || !user.id) return null;
  if (!statsStore.days[dayKey] || typeof statsStore.days[dayKey] !== 'object') statsStore.days[dayKey] = {};
  let entry = statsStore.days[dayKey][user.id];
  if (!entry || typeof entry !== 'object') {
    entry = { username: user.username || '', requests: 0, api: 0, assets: 0, bytes: 0, activeMs: 0, firstSeen: Date.now(), lastSeen: 0, logins: 0, views: {}, ips: {}, ua: '' };
    statsStore.days[dayKey][user.id] = entry;
  }
  entry.username = user.username || entry.username || '';
  if (req) {
    const ua = String(req.headers['user-agent'] || '').slice(0, 180);
    if (ua) entry.ua = ua;
    const ip = clientIp(req);
    entry.ips[ip] = (Number(entry.ips[ip]) || 0) + 1;
  }
  return entry;
}

function recordTraffic(req, bytes, kind) {
  const user = req && req.gpUser;
  const size = Number(bytes) || 0;
  if (!user || size <= 0) return;
  const entry = ensureStat(statsDateKey(), user, req);
  if (!entry) return;
  const isPing = String(req.gpPath || '') === '/api/activity/ping';
  if (!isPing) {
    entry.requests += 1;
    if (kind === 'api') entry.api += 1;
    else entry.assets += 1;
  }
  entry.bytes += size;
  entry.lastSeen = Date.now();
  scheduleStatsSave();
}

function recordLoginEvent(req, { user = null, username = '', ok = false, action = 'login', reason = '' } = {}) {
  statsStore.logins.push({
    at: Date.now(),
    userId: user ? user.id : null,
    username: username || (user && user.username) || '',
    ok: !!ok,
    action,
    reason: String(reason || '').slice(0, 120),
    ip: req ? clientIp(req) : '',
    ua: String((req && req.headers['user-agent']) || '').slice(0, 180),
  });
  if (statsStore.logins.length > STATS_LOGIN_LIMIT) statsStore.logins = statsStore.logins.slice(-STATS_LOGIN_LIMIT);
  if (user && ok && action === 'login') {
    const entry = ensureStat(statsDateKey(), user, req);
    if (entry) entry.logins += 1;
  }
  scheduleStatsSave();
}

function recordViewPing(req, user, view, activeSec, event) {
  const entry = ensureStat(statsDateKey(), user, req);
  if (!entry) return;
  entry.lastSeen = Date.now();
  const sec = Math.max(0, Math.min(180, Number(activeSec) || 0));
  if (sec) entry.activeMs += sec * 1000;
  const page = String(view || '').slice(0, 32);
  if (event === 'view' && page) entry.views[page] = (Number(entry.views[page]) || 0) + 1;
  scheduleStatsSave();
}

function statsForDayUser(dayKey, userId) {
  const day = statsStore.days[dayKey];
  return (day && day[userId]) || null;
}

function userStatsSummary(userId, days) {
  const out = { days: 0, requests: 0, bytes: 0, activeMs: 0, logins: 0, lastSeen: 0, views: {} };
  const keys = lastDateKeys(days);
  out.days = keys.length;
  for (const key of keys) {
    const entry = statsForDayUser(key, userId);
    if (!entry) continue;
    out.requests += Number(entry.requests) || 0;
    out.bytes += Number(entry.bytes) || 0;
    out.activeMs += Number(entry.activeMs) || 0;
    out.logins += Number(entry.logins) || 0;
    out.lastSeen = Math.max(out.lastSeen, Number(entry.lastSeen) || 0);
    for (const [view, count] of Object.entries(entry.views || {})) {
      out.views[view] = (Number(out.views[view]) || 0) + (Number(count) || 0);
    }
  }
  return out;
}

function topIpOf(entry) {
  const ips = Object.entries((entry && entry.ips) || {});
  if (!ips.length) return '';
  ips.sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0));
  return ips[0][0];
}

/* =========================================================
   HTTP 路由分发已外移到 src/http/routes.js（P2）
   handleAuth（登录相关）/ handleAdmin（后台）/ handleApi（行情与数据接口）
   这里只注入依赖，把三个入口接回来。
   ========================================================= */
const { createHttpRoutes } = require('./src/http/routes');

// 部署引擎：后台「部署到 NAS」板块用。只在本机开发环境（win32）可用，
// 在 NAS 上运行时 supported=false，接口会明确回「本机才有源文件」。
const { createDeployToNas } = require('./src/lib/nas-deploy');
// 部署引擎（2026-12-01）：后台「部署到 iMac」板块用。线上从 NAS 迁到 iMac 后，
// 代码要打进 Docker 镜像再切容器，所以是并行引擎；语义与 NAS 版一致。
const { createDeployToImac } = require('./src/lib/imac-deploy');
// 线上切换引擎（v2.20.0）：后台「线上切换」板块用，负责 NAS ⇄ iMac 的代码/数据/角色/隧道
// 四件事的原子化切换；容错接管在 scripts/role-agent.mjs（跑在线上机器自己身上）。
const { createSwitchover } = require('./src/lib/switchover');
/**
 * 可转债看板：数据中心的基本信息 + 腾讯实时报价拼在一起。
 * 报表本身没有行情字段，价格缺失时保留 null，由前端显示「--」，不拿发行价冒充现价。
 */
async function getConvertibleBoard(limit = 40) {
  const base = await datacenter.convertibleList({ limit });
  let quotes = {};
  try {
    quotes = await datacenter.convertibleQuotes(base.items.map((x) => x.code));
  } catch {
    quotes = {};
  }
  const items = base.items.map((x) => {
    const q = quotes[x.code] || null;
    return {
      ...x,
      price: q ? q.price : null,
      pct: q ? q.pct : null,
      prevClose: q ? q.prevClose : null,
      amountYi: q && q.amountWan !== null ? round(q.amountWan / 1e4, 2) : null,
    };
  });
  items.sort((a, b) => {
    const av = a.price === null ? -Infinity : a.price;
    const bv = b.price === null ? -Infinity : b.price;
    return bv - av;
  });
  return {
    items,
    count: items.length,
    quoteCount: items.filter((x) => x.price !== null).length,
    note: base.note,
    updatedAt: Date.now(),
  };
}

/**
 * 条件选股：基于新浪全市场快照（东财 clist 在本机被拒，见 datacenter 注释），
 * 扫描全市场后按条件过滤。结果缓存 10 分钟，避免每次点都重新扫 70 页。
 */
async function getScreener(params = {}) {
  const stocks = await datacenter.sinaAllStocks({ maxPages: Math.min(80, Number(params.pages) || 70) });
  const conds = {
    pctMin: params.pctMin, pctMax: params.pctMax,
    turnoverMin: params.turnoverMin, turnoverMax: params.turnoverMax,
    amountMinYi: params.amountMinYi, amountMaxYi: params.amountMaxYi,
    capMinYi: params.capMinYi, capMaxYi: params.capMaxYi,
    floatCapMinYi: params.floatCapMinYi, floatCapMaxYi: params.floatCapMaxYi,
    peMin: params.peMin, peMax: params.peMax,
    pbMin: params.pbMin, pbMax: params.pbMax,
    priceMin: params.priceMin, priceMax: params.priceMax,
    board: params.board || '',
    excludeSt: params.excludeSt !== false && params.excludeSt !== '0',
    sort: params.sort || 'pct',
    sortDir: params.sortDir === 'asc' ? 'asc' : 'desc',
  };
  const hit = datacenter.screenStocks(stocks, conds);
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 60));
  // 新浪 symbol 前缀决定市场：sh→1（沪）、sz→0（深）、bj→2（北交所）
  const marketOf = (symbol) => {
    const s = String(symbol || '');
    if (s.startsWith('sh')) return '1';
    if (s.startsWith('bj')) return '2';
    return '0';
  };
  return {
    items: hit.slice(0, limit).map((x) => ({
      code: x.code,
      secid: `${marketOf(x.symbol)}.${x.code}`,
      name: x.name,
      price: x.price,
      pct: x.pct,
      turnover: x.turnover,
      amountYi: x.amountYi,
      pe: x.pe,
      pb: x.pb,
      mktCapYi: x.mktCapYi,
      floatCapYi: x.floatCapYi,
    })),
    matched: hit.length,
    poolSize: stocks.length,
    scannedPages: Math.min(80, Number(params.pages) || 70),
    conds,
    note: '样本为新浪全市场快照（约 5000 只，指数与停牌股除外）；PE/PB 为负（亏损）时视为无法评估，需要 PE/PB 区间时会被剔除。',
    updatedAt: Date.now(),
  };
}

/* ---------------------------------------------------------
   条件选股 · 附加技术评分（v2.24.0）
   ---------------------------------------------------------
   选股列表本身只读一次全市场快照（70 页），没有逐只 K 线，所以给不了技术评分。
   这里提供一个独立入口：对当前列表里最多 20 只补算技术评分（与个股详情、自选股同一函数），
   60 秒缓存，避免反复打上游。评分口径与全站一致（50 起步 + 均线/RSI/MACD/量价/位置加减分）。
   --------------------------------------------------------- */
const SCREENER_SCORE_MAX = 20;
const screenerScoreCache = new Map(); // secid → { at, row }

async function scoreScreenerStocks(secids) {
  const list = [...new Set((Array.isArray(secids) ? secids : [])
    .map((s) => String(s || '').trim())
    .filter((s) => /^\d+\.[0-9A-Za-z]+$/.test(s)))]
    .slice(0, SCREENER_SCORE_MAX);
  if (!list.length) {
    return { ok: true, items: [], count: 0, note: `一次最多给 ${SCREENER_SCORE_MAX} 只补评分，请先筛选出结果` };
  }
  const rows = await mapLimit(list, 3, async (secid) => {
    const hit = screenerScoreCache.get(secid);
    if (hit && Date.now() - hit.at < 60 * 1000) return hit.row;
    let row;
    try {
      const k = await getKline(secid, 101, 150);
      const candles = ((k && k.candles) || [])
        .map((c) => ({
          d: String(c.d || '').slice(0, 10),
          o: num(c.o), h: num(c.h), l: num(c.l), c: num(c.c), v: num(c.v),
          pct: num(c.pct),
        }))
        .filter((c) => c.c > 0);
      if (candles.length < 20) throw new Error('K 线不足 20 根');
      const last = candles[candles.length - 1];
      const prev = candles[candles.length - 2];
      const pct = Number.isFinite(Number(last.pct))
        ? Number(last.pct)
        : (prev && prev.c > 0 ? ((last.c - prev.c) / prev.c) * 100 : 0);
      const advice = stockAdvice({ name: (k && k.name) || '', price: last.c, pct }, candles, { risk: 'balanced' });
      const ma20 = advice && advice.levels ? advice.levels.ma20 : null;
      row = {
        secid,
        score: advice && Number.isFinite(Number(advice.score)) ? Number(advice.score) : null,
        rating: (advice && advice.rating && advice.rating.label) || '',
        trend: (advice && advice.analysis && advice.analysis.trend) || '',
        ma20: Number.isFinite(Number(ma20)) ? Number(ma20) : null,
        aboveMa20: Number.isFinite(Number(ma20)) ? last.c >= Number(ma20) : null,
        pct,
        price: last.c,
      };
    } catch (err) {
      row = { secid, score: null, rating: '', trend: '', ma20: null, aboveMa20: null, error: (err && err.message) || '取数失败' };
    }
    screenerScoreCache.set(secid, { at: Date.now(), row });
    return row;
  });
  return {
    ok: true,
    items: rows.filter(Boolean),
    count: rows.filter(Boolean).length,
    note: '技术评分与个股详情、自选股同一口径（50 起步 + 均线/RSI/MACD/量价/位置）；一次最多 20 只，60 秒缓存。',
    updatedAt: Date.now(),
  };
}

/* =========================================================
   服务端预警（阶段 2.4，schema v3）
   ---------------------------------------------------------
   与前端同一套 v2 规则（price / pct / volume / ma / macd），区别是：
     - 规则存在服务端（user_extras.alerts），关掉页面也继续盯；
     - 命中后走已有推送通道（Server酱 / PushPlus / 企业微信 / webhook）；
     - 每条规则命中一次就置 active=false，不会重复轰炸。
   评估频率跟着主进程的 60 秒 tick 走；量比与趋势类才拉 K 线，且每轮最多 8 条，
   避免一个用户挂几十条均线预警把上游打爆。
   ========================================================= */
const ALERT_KINDS = ['price', 'pct', 'volume', 'ma', 'macd', 'holdingPct', 'accountPct', 'fundPct', 'fundProfitPct'];
const ALERT_KIND_LABEL = {
  price: '价格',
  pct: '涨跌幅',
  volume: '量比',
  ma: '均线穿越',
  macd: 'MACD 交叉',
  // v2.12.0：模拟盘持仓条件预警（复用同一套规则盒子 / 同一条推送通道）
  holdingPct: '持仓收益率',
  accountPct: '账户收益率',
  // v2.24.0：基金云端预警（当日估值涨跌 / 基金持仓收益率）
  fundPct: '基金当日涨跌',
  fundProfitPct: '基金持仓收益率',
};
const ALERT_OP_LABEL = { above: '突破', below: '跌破', golden: '金叉', dead: '死叉', up: '高于', down: '低于' };
const ALERT_KLINE_BUDGET = 8;
const PAPER_ALERT_KINDS = ['holdingPct', 'accountPct'];
const FUND_ALERT_KINDS = ['fundPct', 'fundProfitPct'];

function isTrendAlert(kind) {
  return kind === 'ma' || kind === 'macd';
}

/** 服务端侧的预警归一化（与 public/js/core.js 的 normalizeAlerts 同口径） */
/**
 * 预警文本净化（v2.33.0）
 * 规则名与代码会出现在推送通道（微信 Markdown / 企业微信 / webhook）里，
 * 以前不限长也不过滤，任何登录用户都能往管理员通道里塞任意 Markdown（钓鱼/刷屏）。
 */
function alertLabelOf(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[`*_#\[\]<>|\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/* 预警每日推送配额（v2.33.0）
   目的：① 防止通道被刷屏（一个账号配 100 条规则同时命中）；② 限制「任意登录用户
   都能往管理员微信通道写内容」的滥用面。超限不丢预警：只记录、不再推送。 */
const ALERT_PUSH_DAILY_MAX = 20;
const ALERT_PUSH_STAT_KEY = 'alert_push_stat';

function alertPushStatToday(user) {
  const raw = dataStore.loadUserExtra(user.id, ALERT_PUSH_STAT_KEY, null);
  const today = shanghaiToday();
  if (!raw || String(raw.date) !== today) return { date: today, count: 0 };
  return { date: today, count: Math.max(0, Number(raw.count) || 0) };
}

/** inc>0 时消耗配额并落库；返回 { allowed, used, cap } */
function alertPushQuota(user, inc = 0) {
  const stat = alertPushStatToday(user);
  const cap = ALERT_PUSH_DAILY_MAX;
  if (stat.count >= cap) return { allowed: false, used: stat.count, cap };
  if (inc > 0) {
    dataStore.saveUserExtra(user.id, ALERT_PUSH_STAT_KEY, {
      date: stat.date, count: stat.count + inc, updatedAt: Date.now(),
    });
  }
  return { allowed: true, used: stat.count, cap };
}

function normalizeServerAlerts(list) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach((raw, i) => {
    if (!raw) return;
    // v2.12.0：账户级预警（accountPct）没有标的，允许 secid 为空
    // v2.24.0：基金预警用 code（6 位基金代码）而不是 secid，也允许为空
    const kindRaw = raw.kind;
    if (!raw.secid && kindRaw !== 'accountPct' && !FUND_ALERT_KINDS.includes(kindRaw)) return;
    if (FUND_ALERT_KINDS.includes(kindRaw) && !String(raw.code || raw.secid || '').trim()) return;
    let kind = ALERT_KINDS.includes(kindRaw) ? kindRaw : 'price';
    let op = raw.op;
    let value = raw.value;
    if (!ALERT_KINDS.includes(kindRaw)) {
      op = raw.type === 'below' ? 'below' : 'above';
      value = Number(raw.price);
    }
    if (isTrendAlert(kind)) {
      op = op === 'dead' || op === 'below' ? 'dead' : 'golden';
      value = null;
    } else {
      op = op === 'below' ? 'below' : 'above';
      value = Number(value);
      if (!Number.isFinite(value)) return;
    }
    const secid = String(raw.secid || '');
    // v2.24.0：基金预警没有 secid，用 code（6 位基金代码）做标识
    const fundCode = FUND_ALERT_KINDS.includes(kind) ? String(raw.code || raw.secid || '') : '';
    const scope = FUND_ALERT_KINDS.includes(kind)
      ? 'fund'
      : (raw.scope === 'paper' || PAPER_ALERT_KINDS.includes(kind) ? 'paper' : 'stock');
    let id = raw.id ? String(raw.id) : `alert-${Date.now()}-${i}`;
    if (seen.has(id)) id = `${id}-${i}`;
    seen.add(id);
    out.push({
      id,
      secid,
      code: alertLabelOf(fundCode || (raw.code ? String(raw.code) : ''), 24),
      name: alertLabelOf(raw.name, 40),
      kind,
      op,
      value,
      scope,
      active: raw.active !== false,
      createdAt: Number(raw.createdAt) || Date.now(),
      triggeredAt: Number(raw.triggeredAt) || null,
      triggerNote: raw.triggerNote ? String(raw.triggerNote).slice(0, 120) : '',
      // v2.33.0：推送失败重试状态（失败不再直接丢预警）
      pushTries: Number(raw.pushTries) || 0,
      pushRetryAt: Number(raw.pushRetryAt) || 0,
      lastPushError: raw.lastPushError ? String(raw.lastPushError).slice(0, 200) : '',
    });
  });
  return out;
}

function alertConditionText(a) {
  const pctLike = PAPER_ALERT_KINDS.includes(a.kind) || FUND_ALERT_KINDS.includes(a.kind);
  const op = pctLike
    ? (a.op === 'below' ? '低于' : '高于')
    : (ALERT_OP_LABEL[a.op] || a.op);
  if (isTrendAlert(a.kind)) return `${ALERT_KIND_LABEL[a.kind]} ${op}`;
  const unit = a.kind === 'pct' || pctLike ? '%' : a.kind === 'volume' ? ' 倍' : '';
  return `${ALERT_KIND_LABEL[a.kind]} ${op} ${Number(a.value).toFixed(2)}${unit}`;
}

/** 读某个用户的预警盒（默认关闭：云端预警要显式打开）
 *  v2.12.0：key 可指定，模拟盘持仓预警存在 user_extras['paper_alerts']，与自选股预警分开存，
 *  避免两边规则混在一起互相覆盖（同一套评估 / 推送机制）。 */
function getAlertBox(user, key = 'alerts') {
  if (!user) return { enabled: false, items: [], updatedAt: null };
  const raw = dataStore.loadUserExtra(user.id, key, null);
  if (!raw || typeof raw !== 'object') return { enabled: false, items: [], updatedAt: null };
  return {
    enabled: raw.enabled === true,
    items: normalizeServerAlerts(raw.items),
    updatedAt: Number(raw.updatedAt) || null,
    lastPush: raw.lastPush || null,
  };
}

function saveAlertBox(user, box, key = 'alerts') {
  if (!user) return;
  const payload = {
    enabled: box.enabled === true,
    items: normalizeServerAlerts(box.items).slice(0, 100),
    updatedAt: Date.now(),
    lastPush: box.lastPush || null,
  };
  dataStore.saveUserExtra(user.id, key, payload);
  return payload;
}

const PAPER_ALERT_KEY = 'paper_alerts';

/** 模拟盘持仓条件预警盒（与自选股预警同一套规则/推送，只是单独存） */
function getPaperAlertBox(user) {
  const box = getAlertBox(user, PAPER_ALERT_KEY);
  return { ...box, items: box.items.map((a) => ({ ...a, scope: 'paper' })) };
}

function savePaperAlertBox(user, box) {
  return saveAlertBox(user, {
    enabled: box.enabled === true,
    items: normalizeServerAlerts((box.items || []).map((a) => ({ ...a, scope: 'paper' }))),
    lastPush: box.lastPush || null,
  }, PAPER_ALERT_KEY);
}

/* v2.24.0：基金云端预警（当日估值涨跌 / 基金持仓收益率）
   —— 与自选股、模拟盘预警共用同一套规则模型、评估循环与推送通道，只是单独存一份。 */
const FUND_ALERT_KEY = 'fund_alerts';

function getFundAlertBox(user) {
  const box = getAlertBox(user, FUND_ALERT_KEY);
  return { ...box, items: box.items.map((a) => ({ ...a, scope: 'fund' })) };
}

function saveFundAlertBox(user, box) {
  return saveAlertBox(user, {
    enabled: box.enabled === true,
    items: normalizeServerAlerts((box.items || []).map((a) => ({ ...a, scope: 'fund' }))),
    lastPush: box.lastPush || null,
  }, FUND_ALERT_KEY);
}

/** 统一预警中心：一次把三类预警（自选股 / 模拟盘 / 基金）交回前端，只读视图 */
function getAlertCenter(user) {
  const stock = getAlertBox(user);
  const paper = getPaperAlertBox(user);
  const fund = getFundAlertBox(user);
  const brief = (box, scope) => ({
    scope,
    enabled: box.enabled === true,
    updatedAt: box.updatedAt || null,
    lastPush: box.lastPush || null,
    total: box.items.length,
    active: box.items.filter((a) => a.active).length,
    items: box.items,
  });
  return {
    ok: true,
    stock: brief(stock, 'stock'),
    paper: brief(paper, 'paper'),
    fund: brief(fund, 'fund'),
    totalActive: stock.items.filter((a) => a.active).length
      + paper.items.filter((a) => a.active).length
      + fund.items.filter((a) => a.active).length,
    kindLabel: ALERT_KIND_LABEL,
    updatedAt: Date.now(),
  };
}

/** 单条规则判定：与前端 evalAlertRule 同口径（服务端要独立一份，不能 import 前端模块） */
function evalAlertRule(alert, quote, kline) {
  if (!alert) return { hit: false };
  const price = quote ? Number(quote.price) : NaN;
  const series = (kline && kline.series) || {};
  const candles = (kline && kline.candles) || [];
  if (alert.kind === 'price') {
    if (!Number.isFinite(price)) return { hit: false };
    const hit = alert.op === 'below' ? price <= alert.value : price >= alert.value;
    return { hit, price, note: `最新价 ${nf(price, 2)}` };
  }
  if (alert.kind === 'pct') {
    const pct = quote ? Number(quote.pct) : NaN;
    if (!Number.isFinite(pct)) return { hit: false };
    const hit = alert.op === 'below' ? pct <= alert.value : pct >= alert.value;
    return { hit, price, note: `涨跌幅 ${nf(pct, 2)}%` };
  }
  if (alert.kind === 'volume') {
    if (candles.length < 6) return { hit: false };
    const last = candles[candles.length - 1];
    const prev5 = candles.slice(-6, -1).map((c) => Number(c.v) || 0);
    const avg = prev5.reduce((s, v) => s + v, 0) / prev5.length;
    if (!avg) return { hit: false };
    const ratio = (Number(last.v) || 0) / avg;
    const hit = alert.op === 'below' ? ratio <= alert.value : ratio >= alert.value;
    return { hit, price, note: `量比 ${nf(ratio, 2)} 倍` };
  }
  if (alert.kind === 'ma') {
    const ma = series.ma20;
    if (!Array.isArray(ma) || candles.length < 2) return { hit: false };
    const n = candles.length;
    const c0 = Number(candles[n - 2].c);
    const c1 = Number(candles[n - 1].c);
    const m0 = Number(ma[n - 2]);
    const m1 = Number(ma[n - 1]);
    if (![c0, c1, m0, m1].every((v) => Number.isFinite(v))) return { hit: false };
    const hit = alert.op === 'dead' ? (c0 >= m0 && c1 < m1) : (c0 <= m0 && c1 > m1);
    return { hit, price, note: `收盘 ${nf(c1, 2)} / MA20 ${nf(m1, 2)}` };
  }
  if (alert.kind === 'macd') {
    const dif = series.dif;
    const dea = series.dea;
    if (!Array.isArray(dif) || !Array.isArray(dea) || dif.length < 2) return { hit: false };
    const n = dif.length;
    const d0 = Number(dif[n - 2]);
    const d1 = Number(dif[n - 1]);
    const e0 = Number(dea[n - 2]);
    const e1 = Number(dea[n - 1]);
    if (![d0, d1, e0, e1].every((v) => Number.isFinite(v))) return { hit: false };
    const hit = alert.op === 'dead' ? (d0 >= e0 && d1 < e1) : (d0 <= e0 && d1 > e1);
    return { hit, price, note: `DIF ${nf(d1, 2)} / DEA ${nf(e1, 2)}` };
  }
  return { hit: false };
}

/**
 * 评估一个用户的云端预警。返回本次触发的条数。
 * 只在「有启用规则」时被调用，避免给没开预警的用户发无谓请求。
 */
async function evaluateUserAlerts(user, opts = {}) {
  const stockBox = getAlertBox(user);
  const paperBox = getPaperAlertBox(user);
  const fundBox = getFundAlertBox(user);
  const active = [
    ...(stockBox.enabled ? stockBox.items.filter((a) => a.active) : []),
    ...(paperBox.enabled ? paperBox.items.filter((a) => a.active) : []),
    ...(fundBox.enabled ? fundBox.items.filter((a) => a.active) : []),
  ];
  if (!active.length) return 0;

  const paperAccount = active.some(a => PAPER_ALERT_KINDS.includes(a.kind)) ? getPaperAccount(user) : null;
  const held = active.some(a => a.kind === 'accountPct')
    ? Object.keys(paperAccount?.positions || {}).filter(id => paperAccount.positions[id].shares > 0) : [];
  const secids = [...new Set([...active.map(a => a.secid), ...held]
    .filter(s => /^\d+\.[0-9A-Za-z]+$/.test(String(s || ''))))];
  const getQuotes = opts.getQuotes || paperSweep.quoteBatch(paperQuotes);
  const quotes = await getQuotes(secids);
  const qmap = new Map(quotes.map(q => [q.secid, q]));

  /* v2.24.0：基金预警的数据准备（自选基金报价 + 当前持仓成本） */
  let fundMap = new Map();
  let fundHoldings = {};
  if (active.some((a) => FUND_ALERT_KINDS.includes(a.kind))) {
    const codes = [...new Set(active
      .filter((a) => FUND_ALERT_KINDS.includes(a.kind))
      .map((a) => String(a.code || ''))
      .filter(Boolean))];
    for (let i = 0; i < codes.length; i += 20) {
      try {
        const w = await getFundWatch(codes.slice(i, i + 20), 'balanced');
        for (const item of w?.items || []) fundMap.set(String(item.code), item);
      } catch { if (opts.stats) opts.stats.sourceErrors++; }
    }
    try {
      fundHoldings = loadPortfolio(user).holdings || {};
    } catch { fundHoldings = {}; }
  }
  // v2.12.0：持仓条件预警复用同一条推送通道，判定口径来自模拟盘账户（持仓收益率 / 账户收益率）
  const paperTotals = paperAccount && held.every(id => qmap.get(id)?.price > 0)
    ? paperLedger.accountTotals(paperAccount, qmap) : null;
  // 连续轮转趋势预警的日线预算，避免固定前八个占满每一轮。
  const trend = active.filter(a => a.kind === 'volume' || isTrendAlert(a.kind));
  const cursor = alertCursors.get(user.id) || 0;
  const scheduled = new Set(paperSweep.rotate(trend, cursor).slice(0, ALERT_KLINE_BUDGET));
  if (opts.push !== false && trend.length) alertCursors.set(user.id, (cursor + scheduled.size) % trend.length);
  if (opts.stats) {
    opts.stats.rules += active.length;
    opts.stats.deferred += trend.length - scheduled.size;
    for (const rule of trend) if (!scheduled.has(rule)) opts.latency?.defer(user.id,rule);
  }
  // 只预取当轮预算内的 K 线。四个账户共用四个取数槽，判定与推送仍按原先顺序。
  const scheduledLines = new Map();
  if (opts.getKline) for (const rule of scheduled) scheduledLines.set(rule,opts.getKline(rule.secid));
  let triggered = 0;
  let stockDirty = false;
  let paperDirty = false;
  let fundDirty = false;
  for (const alert of active) {
    const q = qmap.get(alert.secid) || null;
    let kline = null;
    let res = null;
    if (alert.kind === 'fundPct' || alert.kind === 'fundProfitPct') {
      const it = fundMap.get(String(alert.code || ''));
      if (!it) continue;
      if (alert.kind === 'fundPct') {
        // 只认「今天」的涨跌（估值 / 场内价 / 官方净值），拿不到就等下一轮
        if (it.pctKind === 'stale') continue;
        const pct = Number(it.pct);
        if (!Number.isFinite(pct)) continue;
        res = {
          hit: alert.op === 'below' ? pct <= Number(alert.value) : pct >= Number(alert.value),
          note: `当日 ${nf(pct, 2)}%（${it.pctLabel || it.pctKind || '估值'}，净值/估值日 ${it.navDate || it.date || '--'}）`,
        };
      } else {
        const h = fundHoldings[String(alert.code || '')];
        const cost = Number(h && h.cost);
        const price = Number(it.price);
        if (!(cost > 0) || !(price > 0)) continue;
        const pct = ((price - cost) / cost) * 100;
        res = {
          hit: alert.op === 'below' ? pct <= Number(alert.value) : pct >= Number(alert.value),
          note: `基金持仓收益率 ${nf(pct, 2)}%（现价 ${nf(price, 3)} / 成本 ${nf(cost, 3)}）`,
        };
      }
    } else if (alert.kind === 'holdingPct') {
      const pos = (paperAccount && paperAccount.positions[alert.secid]) || null;
      const price = Number(q && q.price);
      if (!pos || !(price > 0) || !(Number(pos.cost) > 0)) continue;
      const pct = ((price - Number(pos.cost)) / Number(pos.cost)) * 100;
      res = {
        hit: alert.op === 'below' ? pct <= Number(alert.value) : pct >= Number(alert.value),
        note: `持仓收益率 ${nf(pct, 2)}%（现价 ${nf(price, 3)} / 成本 ${nf(pos.cost, 3)} / ${nf(pos.shares, 0)} 股）`,
      };
    } else if (alert.kind === 'accountPct') {
      if (!paperTotals) continue;
      const pct = Number(paperTotals.profitPct);
      if (!Number.isFinite(pct)) continue;
      res = {
        hit: alert.op === 'below' ? pct <= Number(alert.value) : pct >= Number(alert.value),
        note: `账户累计收益率 ${nf(pct, 2)}%（总资产 ${nf(paperTotals.total, 0)} / 本金 ${nf(paperTotals.principal, 0)}）`,
      };
    } else {
      if (alert.kind === 'volume' || isTrendAlert(alert.kind)) {
        if (!scheduled.has(alert)) continue;
        opts.latency?.schedule(user.id,alert);
        try {
          kline = opts.getKline ? await scheduledLines.get(alert) : await getKline(alert.secid, 101, 120);
        } catch {
          kline = null;
        }
      }
      res = evalAlertRule(alert, q, kline);
    }
    if (!res.hit) continue;
    const nowTs = Date.now();
    // v2.33.0：上一次推送失败时按退避窗口重试，窗口内不重复推（以前失败也照样置已触发 → 预警被吞）
    if (Number(alert.pushRetryAt) > nowTs) continue;
    const srcBox = alert.scope === 'paper' ? paperBox : (alert.scope === 'fund' ? fundBox : stockBox);
    const isPaper = alert.scope === 'paper' || PAPER_ALERT_KINDS.includes(alert.kind);
    const isFund = alert.scope === 'fund' || FUND_ALERT_KINDS.includes(alert.kind);
    let pushOk = true;
    let quotaBlocked = false;
    if (opts.push !== false) {
      const msg = `${alert.name || alert.code || '模拟账户'} ${alertConditionText(alert)}${res.note ? ` · ${res.note}` : ''}`;
      // v2.33.0：每日推送配额。超限只记录触发、不再往通道写，避免刷屏与滥用。
      const quota = alertPushQuota(user, 0);
      if (!quota.allowed) {
        quotaBlocked = true;
        alert.triggerNote = `${res.note || ''}${res.note ? ' · ' : ''}已达每日推送上限（${quota.cap} 条），本条只记录未推送`.trim();
        srcBox.lastPush = { at: nowTs, ok: false, message: `每日推送上限（${quota.cap} 条）已达，已跳过推送` };
      } else {
      try {
        await pushService.sendPushMessage({
          title: `${isPaper ? '模拟持仓预警' : isFund ? '基金预警' : '预警'}触发 · ${alert.name || alert.code || '模拟账户'}`,
          content: [
            `### ${isPaper ? '模拟持仓条件预警触发' : isFund ? '基金云端预警触发' : '条件预警触发'}`,
            `- 标的：${alert.name || ''} ${alert.code || ''}`,
            `- 条件：${alertConditionText(alert)}`,
            `- ${res.note || ''}`,
            `- 触发时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
            `- 账号：${user.username || ''}`,
          ].join('\n'),
        });
        alertPushQuota(user, 1);
        srcBox.lastPush = { at: nowTs, ok: true, message: msg };
      } catch (err) {
        pushOk = false;
        const tries = (Number(alert.pushTries) || 0) + 1;
        alert.pushTries = tries;
        alert.lastPushError = String((err && err.message) || err).slice(0, 200);
        // 1 分钟 → 5 分钟 → 放弃（三次都没成功就按已触发处理，避免无限重推）
        const backoff = tries === 1 ? 60 * 1000 : tries === 2 ? 5 * 60 * 1000 : 0;
        alert.pushRetryAt = backoff ? nowTs + backoff : 0;
        alert.triggeredAt = nowTs;
        alert.triggerNote = `${res.note || ''}${res.note ? ' · ' : ''}推送失败（第 ${tries} 次）`.trim();
        srcBox.lastPush = { at: nowTs, ok: false, message: `${msg}（推送失败：${alert.lastPushError}）` };
        if (backoff) {
          triggered += 1;
          if (alert.scope === 'paper') paperDirty = true;
          else if (alert.scope === 'fund') fundDirty = true;
          else stockDirty = true;
          continue; // 保留 active=true，下一轮再试
        }
      }
      }
    }
    if (pushOk) {
      // 配额已满时 triggerNote 里带着「只记录未推送」的说明，不要被覆盖掉
      if (!quotaBlocked) alert.triggerNote = res.note || '';
      alert.active = false;
      alert.triggeredAt = nowTs;
    }
    alert.pushTries = 0;
    alert.pushRetryAt = 0;
    alert.lastPushError = '';
    triggered += 1;
    if (alert.scope === 'paper') paperDirty = true;
    else if (alert.scope === 'fund') fundDirty = true;
    else stockDirty = true;
  }

  if (stockDirty) {
    stockBox.items = normalizeServerAlerts(stockBox.items);
    saveAlertBox(user, stockBox);
  }
  if (paperDirty) {
    paperBox.items = normalizeServerAlerts(paperBox.items);
    savePaperAlertBox(user, paperBox);
  }
  if (fundDirty) {
    fundBox.items = normalizeServerAlerts(fundBox.items);
    saveFundAlertBox(user, fundBox);
  }
  return triggered;
}

/** 主进程 60 秒 tick 调它：遍历所有开了云端预警的用户 */
const alertCursors = new Map();
let alertsTicking = false, alertOffset = 0, alertStatus = null;
async function alertsTick() {
  if (alertsTicking) return;
  alertsTicking = true;
  try {
    // v2.12.0：自选股预警 + 模拟盘持仓预警各存一份，这里取并集一起评估
    const ownerSet = new Set();
    for (const key of ['alerts', PAPER_ALERT_KEY, FUND_ALERT_KEY]) {
      for (const id of dataStore.listUserExtraOwners(key)) ownerSet.add(String(id));
    }
    for (const id of alertCursors.keys()) if (!ownerSet.has(id)) alertCursors.delete(id);
    if (!ownerSet.size) { alertStatus=null; alertLatency.clear(); return; }
    if (readLocalRole()?.role==='standby' || paperStandbyCache.standby) { alertStatus={standby:true}; alertLatency.clear(); return; }
    const owners = paperSweep.rotate([...ownerSet], alertOffset++);
    const byId = new Map((dataStore.loadUsers().users || []).map(u => [String(u.id),u]));
    const stats = alertStatus = { at:Date.now(), owners:owners.length, checked:0, failed:0, rules:0,
      deferred:0, sourceErrors:0, triggered:0, running:true };
    const getQuotes = paperSweep.quoteBatch(paperQuotes,stats);
    const latency = alertLatency.start(stats);
    const daily = alertMetrics.sharedKline(id=>getKline(id,101,120),stats);
    let index = 0;
    async function checkNext() {
      while (index < owners.length) {
        const user = byId.get(owners[index++]);
        if (!user) continue;
        const done = latency.owner();
        try {
          stats.triggered += await evaluateUserAlerts(user,{getQuotes,getKline:daily,stats,latency});
          stats.checked++;
        } catch { stats.failed++; }
        finally { done(); }
      }
    }
    await Promise.all(Array.from({length:Math.min(4,owners.length)},checkNext));
    latency.finish();
    stats.ms = Date.now() - stats.at;
    stats.running = false;
  } finally {
    alertsTicking = false;
  }
}

/* =========================================================
   模拟交易（阶段 3.3，schema v3）
   ---------------------------------------------------------
   单账户、A 股规则口径：买入按最新价成交，卖出扣印花税；
   成交时把当日大盘评分一起记进 trades，便于回看「什么信号下做的这笔」。
   这里不是实盘，费用按常见档位估算，仅用于复盘。
   ========================================================= */
const PAPER_INITIAL = 1000000;
const PAPER_FEE_RATE = 0.00025; // 佣金万 2.5
const PAPER_FEE_MIN = 5;        // 最低 5 元
const PAPER_TAX_RATE = 0.0005;  // 卖出印花税万 5

/* ---------------------------------------------------------
   模拟盘全局配置（v2.9.0，data/paper-config.json）
   - initial：新账号与「重置」用的初始资金（已有账户保留自己的 initial，
     不然一改全局就会把所有人的历史盈亏抹平）
   - hiddenUserIds：不进排行榜的用户（管理员黑名单，用户自己仍可正常交易）
   --------------------------------------------------------- */
// SQLite 使用随库备份的配置和批次，在 JSON 模式保留原文件位置。
const PAPER_INITIAL_MIN = 10000;
const PAPER_INITIAL_MAX = 100000000;
// v2.12.0：费率与交易规则都做成后台可配（默认值 = 之前写死的口径）
const PAPER_FEES_DEFAULT = { rate: 0.00025, min: 5, taxRate: 0.0005, slippageBps: 0, transferRate: 0 };
const PAPER_TRADING_DEFAULT = {
  t1: true, limitCheck: true, suspend: true, hoursCheck: true, gridMaxSteps: 2,
  // v2.27.0 仿真度开关（默认全关 = 与 v2.27.0 行为完全一致，后台可逐项打开）
  priceCage: false, // 价格笼子：创业 / 科创 ±2%、北交所 ±5%
  auction: false, // 集合竞价：09:15–09:30 / 14:57–15:00 不即时成交
  volumeCap: false, // 成交量上限：单笔最多吃掉当日成交额的一部分
  volumeCapPct: 10, // 成交量上限比例（%）
  limitQueue: false, // 涨停 / 跌停排队：封板期间挂单不成交
  slippageScale: false, // 规模感知滑点：委托额占成交额越大，滑点越大
  orderLimit: true, // 单笔申报上限按板块（科创板 10 万 / 创业板 30 万 / 其余 100 万股）
};
let paperConfigCache = { at: 0, val: null };

function sanitizePaperInitial(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return PAPER_INITIAL;
  return Math.min(PAPER_INITIAL_MAX, Math.max(PAPER_INITIAL_MIN, n));
}

/** 费率夹取：佣金率 0~1%、最低佣金 0~100 元、印花税 0~2%、滑点 0~100 个万分点 */
function sanitizePaperFees(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const pick = (v, def, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  };
  return {
    rate: pick(src.rate, PAPER_FEES_DEFAULT.rate, 0, 0.01),
    min: pick(src.min, PAPER_FEES_DEFAULT.min, 0, 100),
    taxRate: pick(src.taxRate, PAPER_FEES_DEFAULT.taxRate, 0, 0.02),
    slippageBps: Math.round(pick(src.slippageBps, PAPER_FEES_DEFAULT.slippageBps, 0, 100)),
    // v2.27.0：过户费（万分之 N，双边，只对 A 股股票；默认 0 = 不模拟）
    transferRate: pick(src.transferRate, PAPER_FEES_DEFAULT.transferRate, 0, 0.01),
  };
}

function sanitizePaperTrading(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const flag = (key) => (src[key] === undefined ? PAPER_TRADING_DEFAULT[key] : src[key] !== false);
  return {
    t1: flag('t1'),
    limitCheck: flag('limitCheck'),
    suspend: flag('suspend'),
    // v2.18.0：非交易时段禁止直接买卖（限价挂单不受限），默认开
    hoursCheck: flag('hoursCheck'),
    // v2.24.0：网格一次 tick 最多补几格（跳空跨多格时追价），1~10，默认 2
    gridMaxSteps: Math.min(10, Math.max(1, Math.floor(Number(src.gridMaxSteps) || PAPER_TRADING_DEFAULT.gridMaxSteps))),
    // v2.27.0：仿真度开关（默认全关，打开后更接近实盘）
    priceCage: flag('priceCage'),
    auction: flag('auction'),
    volumeCap: flag('volumeCap'),
    volumeCapPct: Math.min(100, Math.max(1, Math.floor(Number(src.volumeCapPct) || PAPER_TRADING_DEFAULT.volumeCapPct))),
    limitQueue: flag('limitQueue'),
    slippageScale: flag('slippageScale'),
    orderLimit: flag('orderLimit'),
  };
}

function sanitizePaperOrderRule(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const validDays = Math.floor(Number(src.validDays));
  return { validDays: Number.isFinite(validDays) ? Math.min(30, Math.max(1, validDays)) : 1 };
}

function normalizePaperConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hidden = Array.isArray(src.hiddenUserIds)
    ? [...new Set(src.hiddenUserIds.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 500)
    : [];
  // v2.11.0：增量资金批次记录（后台「增量资金」用，最近 20 条）
  const batches = (Array.isArray(src.capitalBatches) ? src.capitalBatches : [])
    .map((b) => ({
      batchId: String((b && b.batchId) || '').slice(0, 64),
      at: Number(b && b.at) || 0,
      amount: paperLedger.round2(b && b.amount),
      users: Math.max(0, Math.floor(Number(b && b.users) || 0)),
      total: paperLedger.round2(b && b.total),
      note: String((b && b.note) || '').slice(0, 60),
      by: String((b && b.by) || '').slice(0, 40),
      onlyTraded: !!(b && b.onlyTraded),
      failed: Number(b?.failed) || 0,
      ...(b?.pending ? {pending:true} : {}),
    }))
    .filter((b) => b.batchId && b.amount > 0 && b.at > 0)
    .slice(-20);
  return {
    initial: sanitizePaperInitial(src.initial),
    hiddenUserIds: hidden,
    capitalBatches: batches,
    // v2.12.0：费率 / 交易规则开关 / 委托有效期
    fees: sanitizePaperFees(src.fees),
    trading: sanitizePaperTrading(src.trading),
    order: sanitizePaperOrderRule(src.order),
    updatedAt: Number(src.updatedAt) || 0,
  };
}

/** 读全局模拟盘配置（5 秒进程内缓存；管理员保存后立刻刷新） */
function loadPaperConfig(force = false) {
  const now = Date.now();
  if (!force && paperConfigCache.val && now - paperConfigCache.at < 5000) return paperConfigCache.val;
  const val = normalizePaperConfig(dataStore.paper.config());
  paperConfigCache = { at: now, val };
  return val;
}

function savePaperConfig(patch = {}, job = null) {
  const cur = loadPaperConfig(true);
  const merged = {
    initial: patch.initial === undefined ? cur.initial : patch.initial,
    hiddenUserIds: patch.hiddenUserIds === undefined ? cur.hiddenUserIds : patch.hiddenUserIds,
    capitalBatches: patch.capitalBatches === undefined ? cur.capitalBatches : patch.capitalBatches,
    fees: patch.fees === undefined ? cur.fees : { ...cur.fees, ...patch.fees },
    trading: patch.trading === undefined ? cur.trading : { ...cur.trading, ...patch.trading },
    order: patch.order === undefined ? cur.order : { ...cur.order, ...patch.order },
  };
  const next = normalizePaperConfig(merged);
  next.updatedAt = Date.now();
  dataStore.paper.save(next, job);
  paperConfigCache = { at: Date.now(), val: next };
  return next;
}

/* ---------------------------------------------------------
   休市日清单（v2.24.0，data/paper-holidays.json）
   ---------------------------------------------------------
   法定节假日没有实时成交价，成交本来就靠行情兜住；但「交易时段」状态、
   「下次开盘」提示、定投排期只按工作日算，会把节假日误报成「交易中」。
   这里由管理员维护一份休市日清单，所有日期判断都会跳过它；清空即恢复旧行为。
   --------------------------------------------------------- */
const PAPER_HOLIDAYS_FILE = path.join(__dirname, 'data', 'paper-holidays.json');
let paperHolidayCache = { at: 0, val: null };

function sanitizePaperHolidays(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const v of list) {
    const k = String(v || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
    if (!out.includes(k)) out.push(k);
  }
  return out.sort().slice(0, 400);
}

function loadPaperHolidays(force = false) {
  const now = Date.now();
  if (!force && paperHolidayCache.val && now - paperHolidayCache.at < 5000) return paperHolidayCache.val;
  const val = sanitizePaperHolidays(readJsonSafe(PAPER_HOLIDAYS_FILE, []));
  paperHolidayCache = { at: now, val };
  return val;
}

function savePaperHolidays(list) {
  const val = sanitizePaperHolidays(list);
  writeJsonSafe(PAPER_HOLIDAYS_FILE, val);
  paperHolidayCache = { at: Date.now(), val };
  return val;
}

/* ---------------------------------------------------------
   分红除权事件（v2.12.0，data/paper-dividends.json）
   ---------------------------------------------------------
   模拟盘不接实时分红源（公开接口口径不稳），改由管理员录入事件：
   - exDate：除权除息日；cashPerShare：每股现金分红（元）；
   - shareRatio：每 10 股送转 N 股（1 = 10 送 1）；
   - 除权日当天给持仓账户入账（现金分红进现金、送转股增加股数、每股成本摊薄），
     已入账的事件按「事件 id + 标的」幂等，不会重复入账。
   --------------------------------------------------------- */
const PAPER_DIVIDENDS_FILE = path.join(__dirname, 'data', 'paper-dividends.json');
let paperDividendCache = { at: 0, val: null };

function loadCorporateEvents(force = false) {
  const now = Date.now();
  if (!force && paperDividendCache.val && now - paperDividendCache.at < 5000) return paperDividendCache.val;
  const val = paperAuto.sanitizeCorporateEvents(
    readJsonSafe(PAPER_DIVIDENDS_FILE, []),
  );
  paperDividendCache = { at: now, val };
  return val;
}

function saveCorporateEvents(list) {
  const val = paperAuto.sanitizeCorporateEvents(list);
  writeJsonSafe(PAPER_DIVIDENDS_FILE, val);
  paperDividendCache = { at: Date.now(), val };
  return val;
}

function addCorporateEvent(payload = {}) {
  const ev = paperAuto.sanitizeCorporateEvent(payload);
  if (!ev) throw Object.assign(new Error('分红事件不合法：需要标的、除权日，且分红/送转至少一项大于 0'), { status: 400 });
  const list = loadCorporateEvents(true);
  const dup = list.find((x) => x.secid === ev.secid && x.exDate === ev.exDate);
  if (dup) throw Object.assign(new Error('该标的在同一天已经有分红事件'), { status: 409 });
  return saveCorporateEvents([...list, ev]);
}

function removeCorporateEvent(id) {
  const key = String(id || '');
  const list = loadCorporateEvents(true);
  const next = list.filter((x) => String(x.id) !== key);
  if (next.length === list.length) throw Object.assign(new Error('分红事件不存在'), { status: 404 });
  return saveCorporateEvents(next);
}

/* ---------------------------------------------------------
   界面模块显隐（v2.10.0，data/ui-config.json）
   ---------------------------------------------------------
   用户反馈「场外资金流 / 每日代理 / ETF 资金流 / 股票型基金 / 债基」
   这些数据参考性不强，希望默认隐藏，并且能由后台控制。
   - 文件不存在 / 字段缺失都回退 DEFAULT_FUND_MODULES（5 个默认隐藏）；
   - 只认白名单键，非法值一律回退，避免把半个页面关掉；
   - 前端只做「显示/隐藏」，不删代码，后台随时可以打开。
   --------------------------------------------------------- */
const UI_CONFIG_FILE = path.join(__dirname, 'data', 'ui-config.json');
const FUND_MODULE_KEYS = ['sector', 'theme', 'dist', 'openfund', 'openflow', 'proxy', 'flow', 'stock', 'bond'];
const DEFAULT_FUND_MODULES = {
  sector: true,
  theme: true,
  dist: true,
  openfund: true,
  openflow: false,
  proxy: false,
  flow: false,
  stock: false,
  bond: false,
};
let uiConfigCache = { at: 0, val: null };

function normalizeFundModules(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_FUND_MODULES };
  for (const key of FUND_MODULE_KEYS) {
    if (typeof src[key] === 'boolean') out[key] = src[key];
  }
  return out;
}

function normalizeUiConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    fundModules: normalizeFundModules(src.fundModules),
    updatedAt: Number(src.updatedAt) || 0,
  };
}

/** 读界面配置（5 秒进程内缓存；管理员保存后立刻刷新） */
function loadUiConfig(force = false) {
  const now = Date.now();
  if (!force && uiConfigCache.val && now - uiConfigCache.at < 5000) return uiConfigCache.val;
  const val = normalizeUiConfig(readJsonSafe(UI_CONFIG_FILE, {}));
  uiConfigCache = { at: now, val };
  return val;
}

function saveUiConfig(patch = {}) {
  const cur = loadUiConfig(true);
  // 只提交部分键时按「当前值 + 补丁」合并，避免把没提交的模块重置成默认
  const merged = { ...cur.fundModules };
  if (patch.fundModules && typeof patch.fundModules === 'object' && !Array.isArray(patch.fundModules)) {
    for (const key of FUND_MODULE_KEYS) {
      if (typeof patch.fundModules[key] === 'boolean') merged[key] = patch.fundModules[key];
    }
  }
  const next = normalizeUiConfig({ fundModules: merged });
  next.updatedAt = Date.now();
  writeJsonSafe(UI_CONFIG_FILE, next);
  uiConfigCache = { at: Date.now(), val: next };
  return next;
}

/** 账本字段 + 自动化字段（委托/条件单/网格/定投/分红/权益快照/跟单）合成一份账户视图 */
function withPaperAutomation(account, raw) {
  const extra = paperAuto.normalizeAutomationFields(raw || account || {});
  return { ...account, ...extra, adminAuto: raw?.adminAuto || null };
}

function getPaperAccount(user) {
  const baseInitial = loadPaperConfig().initial;
  if (!user) return withPaperAutomation(paperLedger.normalizeAccount(null, { globalInitial: baseInitial }), null);
  const raw = dataStore.loadUserExtra(user.id, 'paper', null);
  // v2.11.0：归一化统一走 paper-ledger（老账户缺 realized / capital 时回退或回填）
  // v2.12.0：再加上委托 / 条件单 / 网格定投 / 分红入账 / 权益快照 / 跟单关系
  return withPaperAutomation(paperLedger.normalizeAccount(raw, { globalInitial: baseInitial }), raw);
}

// 单独更新快照时不重写归一化的持仓、成交、配置及 updatedAt。
function savePaperEquity(user, equity) {
  const raw = dataStore.loadUserExtra(user.id, 'paper', null);
  if (!raw) return false;
  dataStore.saveUserExtra(user.id, 'paper', { ...raw, equity: paperAuto.sanitizeEquity(equity) });
  return true;
}

function savePaperAccount(user, account, { touch = true } = {}) {
  if (!user) return null;
  const prevUpdatedAt = Number(account.updatedAt) || 0;
  const payload = {
    initial: Number(account.initial) || loadPaperConfig().initial,
    // 资金下限归零 + 2 位小数，避免浮点容差把 cash 写成 -0
    cash: Math.max(0, paperLedger.round2(account.cash)),
    positions: account.positions || {},
    trades: (account.trades || []).slice(-paperLedger.PAPER_TRADES_KEEP),
    realized: account.realized || {},
    capital: account.capital || { injected: 0, events: [] },
    // v2.12.0 自动化部分
    orders: paperAuto.sanitizeOrders(account.orders),
    conditions: paperAuto.sanitizeConditions(account.conditions),
    plans: paperAuto.sanitizePlans(account.plans),
    corporate: paperAuto.sanitizeCorporateApplied(account.corporate),
    equity: paperAuto.sanitizeEquity(account.equity),
    ...(account.equityCloseFrom ? { equityCloseFrom: account.equityCloseFrom } : {}),
    following: paperAuto.sanitizeFollows(account.following),
    followers: paperAuto.sanitizeFollowers(account.followers),
    allowFollow: account.allowFollow !== false,
    // 自动策略的开关、每日限额与累计盈亏随同一份账本提交。重置模拟盘也会清除策略。
    ...(account.adminAuto ? { adminAuto: account.adminAuto } : {}),
    updatedAt: touch ? Date.now() : prevUpdatedAt,
  };
  dataStore.saveUserExtra(user.id, 'paper', payload);
  return payload;
}

/**
 * 模拟盘取价（v2.9.2）
 * 只认真实成交价；没有成交价时按「昨收」估值（quote 已由 applyQuotePriceFallback 归一），
 * 连昨收都拿不到才退回成本价 —— 绝不把 0 当成现价，否则持仓市值 0、累计盈亏 -100%。
 * priceMode: live | prevClose | cost | missing
 */
function paperPriceOf(q, cost) {
  const price = Number(q && q.price);
  if (Number.isFinite(price) && price > 0) {
    return { price, priceMode: q && q.priceMode === 'prevClose' ? 'prevClose' : 'live' };
  }
  const c = Number(cost);
  if (Number.isFinite(c) && c > 0) return { price: c, priceMode: 'cost' };
  return { price: 0, priceMode: 'missing' };
}

/** 交易时段用的时钟：正常情况下就是当前时间；测试可用 GP_PAPER_CLOCK 固定 */
function paperSessionNow() {
  const n = Number(process.env.GP_PAPER_CLOCK);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

/** 模拟盘规则快照：v2.11.0 的三个旧字段（feeRate/feeMin/taxRate）保持兼容，
 *  v2.12.0 追加 fees（含滑点）/ trading（T+1、涨跌停、停牌开关）/ order（委托有效期）。 */
function paperRules(cfg = loadPaperConfig()) {
  return {
    feeRate: cfg.fees.rate,
    feeMin: cfg.fees.min,
    taxRate: cfg.fees.taxRate,
    fees: { ...cfg.fees },
    trading: { ...cfg.trading },
    order: { ...cfg.order },
  };
}

/** 单标的涨跌停比例（复用行情里的板块判断：主板 10% / 创业科创 20% / 北交所 30% / ST 5%） */
function paperLimitRatio(quote) {
  const ratio = limitRatioOf(quote && quote.code, quote && quote.name);
  const n = Number(ratio);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function paperLimitPrices(quote) {
  const prevClose = Number(quote && quote.prevClose);
  const ratio = paperLimitRatio(quote);
  if (!(prevClose > 0) || !(ratio > 0)) return { ratio: 0, limitUp: null, limitDown: null };
  // v2.27.0：涨跌停价按最小变动价位取整（场内基金 0.001、股票 0.01）
  const secid = String((quote && quote.secid) || '');
  return {
    ratio,
    limitUp: paperLedger.roundToTick(prevClose * (1 + ratio), secid),
    limitDown: paperLedger.roundToTick(prevClose * (1 - ratio), secid),
    tick: paperLedger.tickSizeOf(secid),
  };
}

/** 下单 / 撮合上下文：费率 + T+1 + 涨跌停/停牌开关 + 该标的的涨跌幅限制 + v2.27.0 仿真度开关 */
function paperCtxFor(quote, cfg = loadPaperConfig(), now = Date.now()) {
  const lim = paperLimitPrices(quote);
  const holidays = loadPaperHolidays();
  const trading = cfg.trading || {};
  return {
    now,
    todayKey: shanghaiToday(),
    fees: cfg.fees,
    t1: trading.t1 !== false,
    limitCheck: trading.limitCheck !== false,
    suspend: trading.suspend !== false,
    hoursCheck: trading.hoursCheck !== false && process.env.GP_PAPER_HOURS_DISABLE !== '1',
    sessionOpen: paperAuto.tradingSessionInfo(paperSessionNow(), holidays).open,
    quoteBlocked: !paperAuto.executableQuote(quote, paperSessionNow(), holidays),
    limitRatio: lim.ratio,
    tick: lim.tick || 0.01,
    // v2.24.0：定投排期要跳过休市日
    holidays,
    // v2.27.0：仿真度（默认全关，行为和 v2.27.0 一致）
    auctionOn: trading.auction === true,
    auction: paperAuto.auctionInfo(paperSessionNow(), holidays),
    volumeCap: trading.volumeCap === true,
    volumeCapPct: Number(trading.volumeCapPct) || 10,
    limitQueue: trading.limitQueue === true,
    priceCage: trading.priceCage === true,
  };
}

/** 这个账户有没有需要 tick 在跑的东西（没有就完全不取行情） */
function paperWorkState(account) {
  const hasOrders = (account.orders || []).some((o) => o.status === 'pending' || o.status === 'partial');
  const hasCond = (account.conditions || []).some((c) => c.status === 'active');
  const hasPlan = (account.plans || []).some((p) => p.status === 'active');
  return { hasOrders, hasCond, hasPlan, any: hasOrders || hasCond || hasPlan };
}

/**
 * 持仓行业表（v2.30.0）
 * ---------------------------------------------------------------
 * 行情里能带 industry 的只有东方财富（f100）；数据源降级到腾讯 / 新浪后
 * 这个字段就没了，以前的所有持仓会一起落到「未分类」。这里对缺行业的标的
 * 走独立的行业查询（本地缓存 → 东财 f127 → datacenter EM2016），
 * 查不到才记「未分类」，行情源切换不再影响行业分布。
 */
async function resolvePaperIndustries(secids, qmap) {
  const out = new Map();
  const need = [];
  for (const secid of secids || []) {
    const fromQuote = industryBook.normalizeIndustry((qmap && qmap.get(secid) || {}).industry);
    if (fromQuote) out.set(secid, fromQuote);
    else need.push(secid);
  }
  if (!need.length) return out;
  try {
    const got = await industryBook.lookup(need.map((secid) => ({ secid, code: String(secid).split('.')[1] || '' })));
    for (const secid of need) {
      const name = got && got[secid];
      if (name) out.set(secid, name);
    }
  } catch { /* 行业查不到就按未分类，不影响账户数据 */ }
  return out;
}

/** 模拟交易看板：账户 + 持仓（带现价/当日盈亏/已实现/可卖）+ 委托 + 条件单 + 网格定投 + 跟单 */
async function getPaper(user) {
  const account = getPaperAccount(user);
  const cfg = loadPaperConfig();
  const secids = Object.keys(account.positions);
  let quotes = [];
  if (secids.length) {
    try {
      quotes = await fetchQuoteList(secids, 'stock');
    } catch {
      quotes = [];
    }
  }
  const qmap = new Map((quotes || []).map((q) => [q.secid, q]));
  // v2.30.0：行业与行情解耦（腾讯 / 新浪行情没有行业字段，不能让整个行业分布掉进「未分类」）
  const industryOf = await resolvePaperIndustries(secids, qmap);
  const totals = paperLedger.accountTotals(account, qmap);
  const realized = paperLedger.realizedRows(account, qmap);
  const capital = account.capital || { injected: 0, events: [] };
  const today = shanghaiToday();
  const t1 = cfg.trading.t1 !== false;
  // v2.17.0：未结委托冻结（买入冻资金 / 卖出冻份额），可用资金与可卖股数都要扣掉
  const frozen = paperLedger.frozenOf(account, cfg.fees);
  const availableCash = Math.max(0, paperLedger.round2(totals.cash - frozen.cash));
  // v2.12.0：T+1 可卖股数（当日买入的部分）+ 涨跌停价位，一并给前端提示
  const positions = totals.positions.map((p) => {
    const pos = account.positions[p.secid] || {};
    const available = t1 ? paperLedger.availableShares(account, p.secid, today) : Number(p.shares);
    const frozenShares = Math.max(0, Math.floor(Number(frozen.shares[p.secid]) || 0));
    const usable = Math.max(0, Math.floor(available) - frozenShares);
    const lim = paperLimitPrices(qmap.get(p.secid));
    return {
      ...p,
      available: usable,
      locked: Math.max(0, Math.floor(Number(p.shares) - usable)),
      frozenShares,
      limitUp: lim.limitUp,
      limitDown: lim.limitDown,
      // v2.27.0：持仓分析要按行业分组（v2.30.0 起行业来自 resolvePaperIndustries，不再只看行情源）
      industry: industryOf.get(p.secid) || '未分类',
      quoteSource: qmap.get(p.secid)?.quoteSource || null,
    };
  });
  // v2.27.0：持仓分析（仓位占比 / 行业分布 / 集中度）
  const analysis = paperFlow.positionMix(positions, totals.total);
  const activeOrders = (account.orders || []).filter((o) => o.status === 'pending' || o.status === 'partial');
  const settledOrders = (account.orders || []).filter((o) => !(o.status === 'pending' || o.status === 'partial'));
  const orders = [
    ...activeOrders.map((o) => paperAuto.orderView(o, { todayKey: today })),
    ...settledOrders.slice(-20).reverse().map((o) => paperAuto.orderView(o, { todayKey: today })),
  ];
  const conditions = [
    ...(account.conditions || []).filter((c) => c.status === 'active'),
    ...(account.conditions || []).filter((c) => c.status !== 'active').slice(-10).reverse(),
  ];
  const period = paperAuto.periodStats({ account, totalNow: totals.total, todayKey: today });
  return {
    initial: totals.initial,
    // v2.11.0：增量资金不计入初始资金；本金 = initial + injected
    injected: totals.injected,
    principal: totals.principal,
    cash: totals.cash,
    // v2.17.0：可用资金 = 现金 - 未结买入委托冻结；总资产仍按现金全额计算
    availableCash,
    frozenCash: frozen.cash,
    marketValue: totals.marketValue,
    costValue: totals.costValue,
    total: totals.total,
    profit: totals.profit,
    profitPct: totals.profitPct,
    // 累计盈亏 = 持仓浮盈 + 已实现盈亏（卖出落袋 + 手续费），分开给出，
    // 这样「顶部累计盈亏」和「持仓浮盈合计」对不上时有明确解释。
    positionProfit: totals.positionProfit,
    realizedProfit: totals.realizedProfit,
    // 个股累计已实现（清仓后仍保留），供「个股累计收益」面板与持仓表「已实现」列
    realized,
    capital: { injected: capital.injected, events: capital.events.slice(-5).reverse() },
    // 盘中实时性：报价时刻 + 有多少只还在用昨收估值（开盘前 / 停牌）
    pricesAsOf: Date.now(),
    anyPrevClose: totals.anyPrevClose,
    prevCloseCount: totals.prevCloseCount,
    positions,
    trades: account.trades.slice(-50).reverse(),
    updatedAt: account.updatedAt,
    // v2.12.0：委托 / 条件单 / 网格定投 / 跟单 / 分红入账 / 周期收益
    orders,
    conditions,
    plans: (account.plans || []).map((p) => {
      // v2.24.0：按计划统计成交（成交带 planId），网格 / 定投都能看到「真赚了多少」
      const mine = (account.trades || []).filter((t) => t && String(t.planId || '') === String(p.id));
      const buys = mine.filter((t) => t.side === 'buy');
      const sells = mine.filter((t) => t.side === 'sell');
      const realized = paperLedger.round2(sells.reduce((s, t) => s + (Number(t.realized) || 0), 0));
      const buyShares = buys.reduce((s, t) => s + (Number(t.shares) || 0), 0);
      const sellShares = sells.reduce((s, t) => s + (Number(t.shares) || 0), 0);
      return {
        ...p,
        levels: p.kind === 'grid' ? paperAuto.gridLevels(p) : undefined,
        stats: {
          trades: mine.length,
          buys: buys.length,
          sells: sells.length,
          realized,
          buyShares,
          sellShares,
          lastAt: mine.length ? Number(mine[mine.length - 1].ts) || 0 : 0,
        },
      };
    }),
    followers: account.followers || [],
    following: account.following || [],
    allowFollow: account.allowFollow !== false,
    corporate: Object.values(account.corporate || {}).slice(-10).reverse(),
    periods: period,
    // v2.27.0：持仓分析（每只仓位占比 + 行业分布 + 集中度）
    analysis,
    // v2.12.0：持仓条件预警（和自选股预警同一套规则与推送，只是独立存储）
    alerts: (() => {
      const box = getPaperAlertBox(user);
      return { enabled: box.enabled, items: box.items, lastPush: box.lastPush };
    })(),
    rules: paperRules(cfg),
    // v2.18.0：交易时段（前端据此提示「休市只能挂限价单」并禁用市价买卖）
    tradingSession: {
      ...paperAuto.tradingSessionInfo(paperSessionNow(), loadPaperHolidays()),
      // v2.27.0：集合竞价阶段（后台打开 auction 时才参与撮合判断）
      auction: paperAuto.auctionInfo(paperSessionNow(), loadPaperHolidays()),
      auctionOn: cfg.trading.auction === true,
    },
  };
}

/**
 * 滑点（v2.27.0 起支持「规模感知」）
 * ---------------------------------------------------------------
 * fees.slippageBps 是固定滑点；打开 trading.slippageScale 后，再按
 * 「本笔委托额 / 当日成交额」的参与率叠加冲击成本：参与率 1% ≈ 额外 5bp，上限 50bp。
 * 这是纯模拟的经验系数（不接盘口深度），界面上会明确写「估算」。
 */
function paperSlippageBpsOf({ quote, amount, cfg = loadPaperConfig() } = {}) {
  return slippageBps({ quote, amount, cfg });
}

/**
 * 下单：市价立即成交 / 限价挂单（可部分成交，剩余留到到期或撤单）。
 * v2.11.0：行情/信号在锁外取，账户读-算-写在 withPaperLock 内串行；clientOrderId 幂等。
 * v2.12.0：涨跌停、停牌、T+1 强校验（后台可关）、滑点、委托记录、跟单分发。
 */
async function paperTrade(user, payload = {}) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  // v2.24.0：备用实例不接受模拟盘成交（切换窗口防重复撮合）
  const standby = paperWriteGuard();
  if (standby) throw standby;
  const secid = String(payload.secid || '');
  // v2.27.0：模拟盘只支持 A 股与场内基金（0./1. + 6 位），避免港美股代码被套用 A 股规则
  if (!/^[01]\.\d{6}$/.test(secid)) throw bad('模拟交易只支持 A 股与场内基金（6 位代码），港股 / 美股暂不支持');
  const side = payload.side === 'sell' ? 'sell' : 'buy';
  const orderType = payload.orderType === 'limit' ? 'limit' : 'market';
  const cfg = loadPaperConfig();
  // v2.18.0：交易时段规则放在服务端，批量 / 自动交易 / 跟单都绕不过去。
  // 非交易时段只能挂限价委托，市价单直接拒绝（批量操作逐笔调用这里，同样会被拒绝）。
  const session = paperAuto.tradingSessionInfo(paperSessionNow(), loadPaperHolidays());
  if (orderType === 'market' && cfg.trading.hoursCheck !== false && process.env.GP_PAPER_HOURS_DISABLE !== '1' && !session.open) {
    throw bad(`现在是休市时段（A 股 ${session.sessions}），不能直接买入/卖出；可以改用「限价委托」先挂单，开盘后自动撮合${session.nextOpenLabel ? `（下次开盘 ${session.nextOpenLabel}）` : ''}`);
  }
  // 比例下单（1/4、1/3、1/2、全部）与股数二选一；比例必须落在 (0,1]
  const ratioRaw = payload.ratio === undefined || payload.ratio === null || payload.ratio === ''
    ? null
    : Number(payload.ratio);
  const useRatio = ratioRaw !== null && Number.isFinite(ratioRaw);
  if (useRatio && !(ratioRaw > 0 && ratioRaw <= 1)) throw bad('买入/卖出比例需在 0~1 之间');
  const sharesInput = Math.floor(Number(payload.shares));
  if (!useRatio) {
    if (!Number.isFinite(sharesInput) || sharesInput <= 0) throw bad('股数必须是正整数');
    if (sharesInput > 1000000) throw bad('单笔股数过大');
  }
  // v2.27.0：单笔申报上限按板块（科创板限价 10 万 / 市价 5 万，创业板 30 万 / 15 万，其余 100 万）
  const shareCap = paperAuto.orderShareCapOf(secid, orderType);
  if (cfg.trading.orderLimit !== false && !useRatio && sharesInput > shareCap.max) {
    throw bad(`${shareCap.board}单笔${orderType === 'market' ? '市价' : '限价'}申报最多 ${nf(shareCap.max, 0)} 股`);
  }
  // v2.27.0：限价按最小变动价位取整（场内基金 0.001、股票 0.01），避免挂出 10.123456 这类价位
  const limitPriceRaw = Number(payload.limitPrice);
  const limitPriceInput = orderType === 'limit' ? paperLedger.roundToTick(limitPriceRaw, secid) : limitPriceRaw;
  if (orderType === 'limit' && !(limitPriceInput > 0)) throw bad('限价必须大于 0');
  const validDays = Number.isFinite(Number(payload.validDays))
    ? Math.min(30, Math.max(1, Math.floor(Number(payload.validDays))))
    : cfg.order.validDays;
  // v2.27.0：按板块取申报数量规则（主板 100 股整数倍 / 科创板 200 股起 / 北交所 100 股起）
  const lotRule = paperLedger.lotRuleOf(secid);
  const lot = lotRule.step;
  const clientOrderId = typeof payload.clientOrderId === 'string'
    ? payload.clientOrderId.trim().slice(0, 64) : '';

  const quotes = await fetchQuoteList([secid], 'stock');
  const quote = (quotes || []).find(q => q.secid === secid);
  if (!quote || !Number.isFinite(Number(quote.price)) || Number(quote.price) <= 0) {
    throw bad('取不到最新价，稍后再试');
  }
  // 市价单必须有实时成交价（开盘前 / 停牌的昨收价不能成交）；限价单允许挂上去等开盘
  if (orderType === 'market' && quote.priceMode && quote.priceMode !== 'live') {
    throw bad('开盘前 / 停牌暂无成交价；可以改用「限价委托」挂到开盘后');
  }
  const price = Number(quote.price);
  const lim = paperLimitPrices(quote);
  // 限价单的价位先按涨跌停带校验（明显越界直接拒绝，避免挂出一个永远不可能成交的价）
  if (orderType === 'limit' && cfg.trading.limitCheck !== false && lim.limitUp) {
    if (side === 'buy' && limitPriceInput > lim.limitUp) {
      throw bad(`限价不能高于涨停价 ${lim.limitUp} 元（昨收 ${Number(quote.prevClose)} 元，涨跌幅 ${(lim.ratio * 100).toFixed(0)}%）`);
    }
    if (side === 'sell' && limitPriceInput < lim.limitDown) {
      throw bad(`限价不能低于跌停价 ${lim.limitDown} 元（昨收 ${Number(quote.prevClose)} 元，涨跌幅 ${(lim.ratio * 100).toFixed(0)}%）`);
    }
  }
  // v2.27.0：价格笼子（创业板 / 科创板 ±2%、北交所 ±5%，基准价取最新成交价）
  if (orderType === 'limit' && cfg.trading.priceCage === true) {
    const cage = paperAuto.priceCageCheck({ secid, side, price: limitPriceInput, base: price, tick: lim.tick });
    if (cage.blocked) throw bad(cage.message);
  }
  // 当日大盘评分留痕：成交时的评分/评级一起存进记录（锁外取，避免占锁）
  let signal = null;
  try {
    const adv = await getAdvice('balanced');
    signal = { score: adv && adv.score, rating: adv && adv.rating ? adv.rating.label : null, asOf: adv && adv.asOf };
  } catch {
    signal = null;
  }
  const today = shanghaiToday();

  const applied = await withPaperLock(() => {
    const account = getPaperAccount(user);
    // 幂等：同一 clientOrderId 已经下过单，直接返回原委托/原成交（重试不再买第二次）
    if (clientOrderId) {
      const dupOrder = (account.orders || []).find((o) => o && o.clientOrderId === clientOrderId);
      const dupTrade = account.trades.find((t) => t && t.clientOrderId === clientOrderId);
      if (dupOrder) {
        if (String(dupOrder.secid) !== secid || String(dupOrder.side) !== side) {
          throw bad('这次委托的幂等标识已用于另一笔标的/方向，请关闭弹窗重新下单');
        }
        return { order: paperAuto.orderView(dupOrder, { todayKey: today }), trade: null, duplicate: true };
      }
      if (dupTrade) {
        if (String(dupTrade.secid) !== secid || String(dupTrade.side) !== side) {
          throw bad('这次委托的幂等标识已用于另一笔标的/方向，请关闭弹窗重新下单');
        }
        return { trade: dupTrade, order: null, duplicate: true };
      }
    }
    let shares = sharesInput;
    // v2.17.0：未结委托冻结（买入冻资金 / 卖出冻份额）。所有「可用」判断都要扣掉冻结部分。
    const frozen = paperLedger.frozenOf(account, cfg.fees);
    const availCash = Math.max(0, paperLedger.round2(Number(account.cash) - frozen.cash));
    // v2.27.0：打开「规模感知滑点」后，按本笔委托额占当日成交额的参与率叠加冲击成本
    const estAmount = useRatio ? Math.max(0, availCash * ratioRaw) : price * Math.max(0, sharesInput);
    const tradePrice = paperLedger.slippagePrice(price, side, {
      ...cfg.fees,
      slippageBps: paperSlippageBpsOf({ quote, amount: estAmount, cfg }),
    });
    const frozenSellShares = Math.max(0, Math.floor(Number(frozen.shares[secid]) || 0));
    const heldAll = cfg.trading.t1 !== false
      ? paperLedger.availableShares(account, secid, today)
      : Number((account.positions[secid] || {}).shares) || 0;
    const held = Math.max(0, Math.floor(heldAll) - frozenSellShares);
    const frozenCashTip = frozen.cash > 0 ? `；未结委托已冻结 ${nf(frozen.cash, 2)} 元` : '';
    if (useRatio) {
      if (side === 'buy') {
        // 留出佣金后再按整手向下取整，宁可少买一手也不让「全部」因为价格抖动而失败
        const max = paperLedger.maxBuyShares({ price: tradePrice, cash: availCash, lot, min: lotRule.min, fees: cfg.fees, secid });
        let want = Math.floor((availCash * ratioRaw) / (tradePrice * (1 + cfg.fees.rate)) / lot) * lot;
        if (want > max.shares) want = max.shares;
        if (want > 0 && want < lotRule.min) want = 0;
        if (want <= 0) {
          throw bad(max.shares > 0
            ? `可用资金不足（现价 ${nf(tradePrice, 3)} 元，最多可买 ${max.shares} 股${frozenCashTip}）`
            : `可用资金不足一手（现价 ${nf(tradePrice, 3)} 元，每手约 ${nf(tradePrice * lot, 0)} 元${frozenCashTip}）`);
        }
        shares = want;
      } else {
        if (held <= 0) {
          throw bad(frozenSellShares > 0
            ? `可卖股数已被未结卖出委托冻结（可卖 ${nf(heldAll, 0)} 股，冻结 ${nf(frozenSellShares, 0)} 股）`
            : cfg.trading.t1 !== false
              ? 'T+1：今天没有可卖持仓（当日买入的股数要隔日才能卖）'
              : '当前没有该标的的持仓');
        }
        const want = ratioRaw >= 1 ? held : Math.floor((held * ratioRaw) / lot) * lot;
        if (want <= 0) throw bad('持仓不足一手，可直接点「全部」卖出');
        shares = Math.min(want, held);
      }
    } else if (side === 'buy' && lotRule.step === lotRule.min && shares % lotRule.min !== 0) {
      // 主板 / 创业板 / 场内基金：100 股整数倍；科创板 / 北交所只校验下限（可 1 股递增）
      throw bad(`A 股 / 场内基金买入必须是 ${lotRule.min} 股的整数倍`);
    } else if (side === 'buy' && shares < lotRule.min) {
      throw bad(`买入需至少 ${lotRule.min} 股，之后可按 ${lotRule.step} 股递增`);
    } else if (side === 'sell' && lotRule.step > 1 && shares % lotRule.step !== 0) {
      // 卖出「全部」允许带零股清仓
      const heldNow = account.positions[secid];
      if (!heldNow || Number(heldNow.shares) !== shares) throw bad(`A 股卖出必须是 ${lotRule.step} 股的整数倍`);
    }
    // v2.27.0：比例下单算出来的股数同样受单笔申报上限约束（超了就按上限截断，而不是报错）
    if (cfg.trading.orderLimit !== false && shares > shareCap.max) shares = shareCap.max;
    // 市价单也要先校验冻结：否则同一笔钱会被两笔委托重复占用
    if (side === 'buy') {
      const need = paperLedger.buyCostOf(tradePrice * shares, cfg.fees, secid);
      if (need > availCash + 0.005) {
        const max = paperLedger.maxBuyShares({ price: tradePrice, cash: availCash, lot, min: lotRule.min, fees: cfg.fees, secid });
        throw bad(`可用资金不足（需要 ${nf(need, 2)} 元，可用 ${nf(availCash, 2)} 元${frozenCashTip}），最多可买 ${nf(max.shares, 0)} 股`);
      }
    } else if (shares > held) {
      const totalShares = Math.max(0, Math.floor(Number((account.positions[secid] || {}).shares) || 0));
      if (frozenSellShares > 0) {
        throw bad(`可卖股数不足：可卖 ${nf(heldAll, 0)} 股，其中 ${nf(frozenSellShares, 0)} 股已被未结卖出委托冻结`);
      }
      if (cfg.trading.t1 !== false && totalShares >= shares) {
        throw bad(`T+1：当日买入的 ${nf(totalShares - heldAll, 0)} 股不能当日卖出，今天最多可卖 ${nf(heldAll, 0)} 股`);
      }
      throw bad(`持仓不足：当前 ${nf(totalShares, 0)} 股，不能卖出 ${nf(shares, 0)} 股`);
    }
    const pendingCount = paperAuto.activeOrderCount(account.orders);
    if (orderType === 'limit' && pendingCount >= paperAuto.PAPER_ORDER_ACTIVE_MAX) {
      throw bad(`未结委托最多 ${paperAuto.PAPER_ORDER_ACTIVE_MAX} 笔，请先撤掉一部分再挂新单`);
    }
    if (orderType === 'limit') {
      // v2.17.0：限价委托下单即锁定——买入按委托价冻结现金、卖出冻结份额，未成交不会占用其它买/卖
      if (side === 'buy') {
        const locked = paperLedger.buyCostOf(limitPriceInput * shares, cfg.fees, secid);
        if (locked > availCash + 0.005) {
          throw bad(`可用资金不够冻结：这笔委托需锁定 ${nf(locked, 2)} 元，可用 ${nf(availCash, 2)} 元${frozenCashTip}`);
        }
      }
      const order = paperAuto.newOrder({
        secid, code: quote.code, name: quote.name, side, type: 'limit',
        limitPrice: limitPriceInput, shares, note: payload.note,
        source: 'manual', validDays, at: Date.now(), todayKey: today, clientOrderId,
        holidays: loadPaperHolidays(),
      });
      // 下完立刻撮合一次：价已到就马上成交（可能部分成交），否则挂着等 tick
      const ctx = paperCtxFor(quote, cfg);
      const matched = paperAuto.matchOrder({ account, order, quote, ctx });
      let nextAccount = matched.account;
      nextAccount.orders = paperAuto.pushOrder(nextAccount.orders, matched.order);
      savePaperAccount(user, nextAccount);
      if (matched.trade) mirrorPaperFills(user, nextAccount, matched.trade);
      return {
        order: paperAuto.orderView(matched.order, { todayKey: today }),
        trade: matched.trade || null,
        duplicate: false,
        pending: !matched.trade,
      };
    }
    const ctx = paperCtxFor(quote, cfg);
    const guard = paperAuto.tradeGuard({ quote, side, ctx });
    if (guard.blocked) throw bad(guard.message);
    // v2.27.0：涨停 / 跌停排队打开时，市价单无法立即成交（市价单没有排队档位）
    if (guard.queued) {
      throw bad(`${guard.message}；市价单不能排队，请改用「限价委托」按${side === 'buy' ? '涨停' : '跌停'}价挂单`);
    }
    const fillQuote = { ...quote, secid, price: paperLedger.round3(tradePrice) };
    const res = side === 'buy'
      ? paperLedger.applyBuy(account, {
        quote: fillQuote, shares, note: payload.note, signal, fees: cfg.fees, source: payload.source === 'batch' ? 'batch' : 'manual',
        ratio: useRatio ? ratioRaw : undefined, clientOrderId, at: ctx.now, today,
      })
      : paperLedger.applySell(account, {
        quote: fillQuote, shares, note: payload.note, signal, fees: cfg.fees, source: payload.source === 'batch' ? 'batch' : 'manual',
        ratio: useRatio ? ratioRaw : undefined, clientOrderId, at: ctx.now, today,
        t1: cfg.trading.t1 !== false,
      });
    if (res.error) throw bad(res.error.message);
    const nextAccount = res.account;
    const order = paperAuto.orderFromTrade(res.trade, { type: 'market', note: payload.note, source: res.trade.source });
    res.trade.orderId = order.id;
    nextAccount.orders = paperAuto.pushOrder(nextAccount.orders, order);
    savePaperAccount(user, nextAccount);
    mirrorPaperFills(user, nextAccount, res.trade);
    return {
      trade: res.trade,
      order: paperAuto.orderView(order, { todayKey: today }),
      duplicate: false,
    };
  });
  return { ...applied, account: await getPaper(user) };
}

/**
 * 跟单分发（v2.12.0）：被跟单人成交后，按订阅比例给跟单人复制一笔（只复制一层）。
 * 只读被跟单人账户里的 followers 名单，跟单人账户逐个写入；比例取整手，
 * 资金/持仓/T+1 不够就跳过那一笔（不报错、不阻塞被跟单人）。
 */
function mirrorPaperFills(targetUser, targetAccount, trade) {
  if (!trade || !targetAccount) return 0;
  const followers = targetAccount.followers || [];
  if (!followers.length) return 0;
  const users = loadUsers().users || [];
  const byName = new Map(users.map((u) => [String(u.username || '').toLowerCase(), u]));
  const cfg = loadPaperConfig();
  const today = shanghaiToday();
  let copied = 0;
  for (const f of followers) {
    const follower = byName.get(String(f.target || '').toLowerCase());
    if (!follower || follower.id === targetUser.id) continue;
    const fac = getPaperAccount(follower);
    const lot = paperLedger.lotOf(trade.secid);
    const facFrozen = paperLedger.frozenOf(fac, cfg.fees);
    const shares = paperAuto.followShares({
      trade,
      ratio: f.ratio,
      lot,
      cash: Math.max(0, Number(fac.cash) - facFrozen.cash),
      price: trade.price,
      fees: cfg.fees,
      held: Math.max(0, (cfg.trading.t1 !== false
        ? paperLedger.availableShares(fac, trade.secid, today)
        : Number((fac.positions[trade.secid] || {}).shares) || 0) - (Number(facFrozen.shares[trade.secid]) || 0)),
      maxShares: f.maxShares,
    });
    if (!(shares > 0)) continue;
    const quote = { secid: trade.secid, code: trade.code, name: trade.name, price: trade.price, priceMode: 'live' };
    const res = trade.side === 'buy'
      ? paperLedger.applyBuy(fac, {
        quote, shares, note: `跟单 ${targetUser.username}`, fees: cfg.fees, at: Date.now(), today, source: 'follow',
      })
      : paperLedger.applySell(fac, {
        quote, shares, note: `跟单 ${targetUser.username}`, fees: cfg.fees, at: Date.now(), today,
        t1: cfg.trading.t1 !== false, source: 'follow',
      });
    if (res.error) continue;
    const order = paperAuto.orderFromTrade(res.trade, { note: `跟单 ${targetUser.username}`, source: 'follow' });
    res.trade.orderId = order.id;
    res.account.orders = paperAuto.pushOrder(res.account.orders, order);
    savePaperAccount(follower, res.account);
    copied += 1;
  }
  return copied;
}

/** 模拟盘写操作串行队列：单进程部署下保证同一账户「读-算-写」不丢更新（并发下单 / 双标签页） */
let paperWriteChain = Promise.resolve();
function withPaperLock(fn) {
  const run = paperWriteChain.then(() => fn());
  paperWriteChain = run.then(() => null, () => null);
  return run;
}

function resetPaper(user, initial) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  // 管理员可指定该用户的初始资金；普通重置用全局配置值
  const amount = initial === undefined || initial === null || initial === ''
    ? loadPaperConfig().initial
    : sanitizePaperInitial(initial);
  // 重置 = 重开账户：持仓/成交/已实现/增量资金/委托/条件单/网格定投/分红入账/权益曲线全部清空
  // （跟单关系保留：那是账号级别的订阅，不是持仓）
  return withPaperLock(() => {
    const prev = getPaperAccount(user);
    savePaperAccount(user, {
      initial: amount,
      cash: amount,
      positions: {},
      trades: [],
      realized: {},
      capital: { injected: 0, events: [] },
      orders: [],
      conditions: [],
      plans: [],
      corporate: {},
      equity: {},
      following: prev.following || [],
      followers: prev.followers || [],
      allowFollow: prev.allowFollow !== false,
    });
    return { ok: true, initial: amount };
  });
}

/* =========================================================
   模拟盘自动撮合 / 条件单 / 网格 / 定投 / 分红（v2.12.0）
   ---------------------------------------------------------
   撮合时机：
   - 服务端每 60 秒 tick（关掉页面也继续撮合，和云端预警同一个定时器）；
   - 用户打开模拟盘页面时也会撮合一次（同一账户 15 秒最多一次，避免刷屏打行情）。
   行情在锁外取、账本在锁内改，保证并发下单 / 撮合不丢更新。
   ========================================================= */
const PAPER_SWEEP_MIN_MS = 15000;
const paperSweepAt = new Map();
const paperCloseReview = paperSweep.createCloseReview();
let paperTicking = false;

/* ---------------------------------------------------------
   双机容错下的写保护（v2.24.0）
   ---------------------------------------------------------
   线上切换（switchover）是「两台机器都可能跑着同一个版本」的形态。
   本机身份明确是 standby 时，不应该再撮合 / 成交 / 写账户 —— 否则切换窗口里
   两台机器各跑一遍 tick，同一笔限价单会被撮合两次。
   - 只在 localRole=standby 时生效（身份未知 / 本机开发不拦，避免误伤本机验收）；
   - GP_PAPER_ALLOW_STANDBY=1 可显式关闭（演练 / 排查用）。
   --------------------------------------------------------- */
async function paperStandbyInfo() {
  if (process.env.GP_PAPER_ALLOW_STANDBY === '1') return null;
  try {
    const side = await resolveActiveSide();
    if (side && String(side.selfRole || '') === 'standby') return side;
  } catch { /* 身份探测失败时不拦，宁可重复也不要把交易全停 */ }
  return null;
}

/*
 * 身份状态缓存：由 60 秒 tick 刷新，写操作只读缓存。
 * 关键取舍：绝不在「下单 / 撤单」这类请求路径上打公网健康探测（一次 8 秒），
 * 否则切换探测一慢，用户下单就跟着卡住。身份未知时一律放行（宁可重复也不停摆）。
 */
let paperStandbyCache = { at: 0, standby: false, side: '' };

async function refreshPaperStandby() {
  const info = await paperStandbyInfo();
  paperStandbyCache = {
    at: Date.now(),
    standby: Boolean(info),
    side: info ? String(info.side || '') : '',
  };
  return paperStandbyCache;
}

/** 写操作守卫（同步读缓存）：备用实例返回 503 错误对象，否则 null */
function paperWriteGuard() {
  if (!paperStandbyCache.standby) return null;
  return Object.assign(new Error('当前这台是备用实例（standby），不会被线上切换选中；模拟盘只允许在 active 实例上交易'), { status: 503 });
}

/** 单账户扫一轮：分红入账 → 委托到期 → 撮合 → 条件单 → 网格 → 定投 → 权益快照 */
const paperQuotes = ids => fetchQuoteList(ids, 'stock');
async function paperSweepAccount(user, { now = Date.now(), force = false, getQuotes = paperSweep.quoteBatch(paperQuotes) } = {}) {
  if (!user) return { changed: false, trades: 0 };
  // v2.24.0：备用实例不撮合（避免切换窗口里两台机器重复成交）；状态由 tick 缓存，不阻塞
  if (paperStandbyCache.standby) return { changed: false, trades: 0, skipped: 'standby', side: paperStandbyCache.side };
  const last = paperSweepAt.get(user.id) || 0;
  if (!force && now - last < PAPER_SWEEP_MIN_MS) return { changed: false, throttled: true, trades: 0 };
  const snapshot = getPaperAccount(user);
  const work = paperWorkState(snapshot);
  const today = shanghaiToday();
  const corporateEvents = loadCorporateEvents();
  const corporateDue = corporateEvents.some((ev) => ev && ev.exDate <= today && snapshot.positions[ev.secid]
    && !snapshot.corporate?.[ev.id + ':' + ev.secid]);
  // v2.12.0：即使没有挂单 / 条件单 / 计划，也要给有过交易的账户记一笔「今天的日终权益」，
  // 否则排行榜的今日 / 本周 / 本月 / 今年收益率与回撤永远只有一天数据。
  const hasHistory0 = (snapshot.trades || []).length
    || Object.keys(snapshot.positions || {}).length
    || paperLedger.num(snapshot.capital && snapshot.capital.injected) > 0;
  // v2.15.5：日终快照只在收盘后写。旧逻辑在 00:00 就给「当天」写一笔（当时拿到的还是
  // 昨天的收盘价），而收盘后的更新又被 needEquity=false 提前 return 掉，导致整条权益曲线
  // 比真实收盘晚一天——「今日收益率」会把一整个交易日的涨幅算到休市日上（如 +14.3%）。
  // v2.16.0：周末（以及非工作日）不再写快照，避免周五收盘值被复制成周六 / 周日的一格。
  const afterClose = paperAuto.isTradingDay(today, loadPaperHolidays()) && now >= Date.parse(`${today}T15:00:00+08:00`);
  const needEquity = hasHistory0 && afterClose && paperCloseReview.due(user.id, snapshot, today, now);
  if (!work.any && !corporateDue && !needEquity) {
    paperSweepAt.set(user.id, now);
    return { changed: false, trades: 0 };
  }
  const quotes = await getQuotes(paperSweep.symbolsOf(snapshot));
  const valuation = new Map((quotes || []).map((q) => [q.secid, q]));
  paperSweepAt.set(user.id, now);
  const cfg = loadPaperConfig();
  const t1 = cfg.trading.t1 !== false;
  // v2.18.0：休市时只保留挂单 / 条件单 / 计划，不撮合、不触发；开盘后的 tick 再处理
  const sessionOpen = process.env.GP_PAPER_HOURS_DISABLE === '1'
    ? true
    : paperAuto.tradingSessionInfo(paperSessionNow(), loadPaperHolidays()).open;

  return withPaperLock(() => {
    if (paperStandbyCache.standby || readLocalRole()?.role === 'standby' || today !== shanghaiToday()) {
      return { changed: false, skipped: 'role-or-date', trades: 0 };
    }
    const quoteClock = paperSessionNow();
    const holidays = loadPaperHolidays();
    const qmap = new Map([...valuation].filter(([, q]) => paperAuto.executableQuote(q, quoteClock, holidays)));
    let account = getPaperAccount(user);
    const trades = [];
    let changed = false;
    let equityOnly = false;
    // v2.24.0：只有「权益快照 / 峰值价 / 委托提示文案」变化时不推 updatedAt（避免每分钟顶掉盈亏缓存）
    let hardChange = false;
    // v2.17.0：自动交易（条件单 / 网格 / 定投）也要遵守「未结委托冻结」
    const usableCash = () => Math.max(0, paperLedger.round2(Number(account.cash) - paperLedger.frozenOf(account, cfg.fees).cash));
    const frozenSharesOf = (secid) => Math.max(0, Math.floor(Number(paperLedger.frozenOf(account, cfg.fees).shares[secid]) || 0));

    // 1) 分红除权入账（v2.27.0：按股权登记日持股数计算，登记日缺省 = 除权日前一个交易日）
    if (corporateDue) {
      const res = paperAuto.applyCorporateActions({
        account, events: corporateEvents, todayKey: today, at: now, holidays: loadPaperHolidays(),
      });
      if (res.applied.length) { changed = true; hardChange = true; equityOnly = false; }
    }
    // 2) 到期委托失效
    const exp = paperAuto.expireOrders(account.orders, { now });
    if (exp.expired) { account.orders = exp.orders; changed = true; hardChange = true; }
    // 3) 撮合未结委托（限价单 / 收盘后挂的市价单）
    // v2.24.0：改用 paperAuto.matchOrders —— 每笔成交写回账户（修复服务端撮合「幽灵成交」），
    // 只有「最后检查」提示文案变化时算软变化（不推 updatedAt）。
    if (sessionOpen) {
      const m = paperAuto.matchOrders({
        account,
        orders: account.orders,
        quoteMap: qmap,
        ctxFor: (o, q) => paperCtxFor(q || { secid: o && o.secid }, cfg, now),
      });
      account = m.account;
      account.orders = m.orders;
      if (m.changed) {
        changed = true;
        if (!m.lastCheckOnly) hardChange = true;
      }
      trades.push(...m.trades);
    }
    // v2.24.0：移动止损峰值跟踪（只对有 active 移动止损条件的持仓；价格只抬不降）
    const trailingSecids = new Set(
      (account.conditions || []).filter((c) => c && c.status === 'active' && c.kind === 'trailingStop').map((c) => String(c.secid)),
    );
    let peakDirty = false;
    for (const secid of trailingSecids) {
      const pos = (account.positions || {})[secid];
      if (!pos || !(num(pos.shares) > 0)) continue;
      const q = qmap.get(secid);
      const price = Number(q && q.price);
      if (!(price > 0)) continue;
      const anchor = num(pos.peakPrice) > 0 ? num(pos.peakPrice) : Math.max(num(pos.cost) || 0, price);
      const peak = Math.max(anchor, price);
      if (Math.abs(peak - (num(pos.peakPrice) || 0)) > 0.0005) {
        account.positions[secid] = { ...pos, peakPrice: paperLedger.round3(peak) };
        peakDirty = true;
      }
    }
    if (peakDirty) changed = true;

    // 4) 条件单（止盈止损 / 价格条件）
    const nextConds = [];
    for (const c of account.conditions) {
      if (c.status !== 'active') { nextConds.push(c); continue; }
      if (!sessionOpen) { nextConds.push(c); continue; }
      const q = qmap.get(c.secid) || null;
      const pos = account.positions[c.secid] || null;
      const ev = paperAuto.evalCondition({ cond: c, quote: q, pos, todayKey: today });
      const price = Number(q && q.price);
      if (!ev.hit) {
        nextConds.push({ ...c, lastCheck: Number(price) > 0 ? { at: now, price: paperLedger.round3(price), reason: String(ev.reason || '') } : c.lastCheck });
        continue;
      }
      let shares = paperAuto.conditionShares({
        cond: c, quote: q, account, todayKey: today, fees: cfg.fees, t1, cash: usableCash(),
      });
      if (c.side === 'sell') {
        const avail = (t1 ? paperLedger.availableShares(account, c.secid, today) : Number((account.positions[c.secid] || {}).shares) || 0) - frozenSharesOf(c.secid);
        shares = Math.min(shares, Math.max(0, Math.floor(avail)));
      }
      if (!(shares > 0)) {
        nextConds.push({ ...c, lastError: '触发时没有可卖股数 / 可用资金（可能被 T+1 或持仓限制挡住）', lastCheck: { at: now, price: paperLedger.round3(price), reason: ev.reason || '' } });
        changed = true;
        hardChange = true;
        continue;
      }
      const ctx = paperCtxFor(q, cfg, now);
      const guard = paperAuto.tradeGuard({ quote: q, side: c.side, ctx });
      if (guard.blocked) {
        nextConds.push({ ...c, lastError: guard.message, lastCheck: { at: now, price: paperLedger.round3(price), reason: guard.message } });
        changed = true;
        hardChange = true;
        continue;
      }
      const fillPrice = paperLedger.round3(paperLedger.slippagePrice(price, c.side, cfg.fees));
      const res = c.side === 'buy'
        ? paperLedger.applyBuy(account, {
          quote: { ...q, secid: c.secid, price: fillPrice }, shares, note: `条件单·${paperAuto.conditionLabel(c)}`,
          fees: cfg.fees, at: now, today, source: 'condition',
        })
        : paperLedger.applySell(account, {
          quote: { ...q, secid: c.secid, price: fillPrice }, shares, note: `条件单·${paperAuto.conditionLabel(c)}`,
          fees: cfg.fees, at: now, today, t1, source: 'condition',
        });
      if (res.error) {
        nextConds.push({ ...c, lastError: res.error.message, lastCheck: { at: now, price: paperLedger.round3(price), reason: res.error.message } });
        changed = true;
        hardChange = true;
        continue;
      }
      account.cash = res.account.cash;
      account.positions = res.account.positions;
      account.trades = res.account.trades;
      account.realized = res.account.realized;
      account.updatedAt = res.account.updatedAt;
      trades.push(res.trade);
      nextConds.push({ ...c, status: 'triggered', triggeredAt: now, lastCheck: { at: now, price: paperLedger.round3(price), reason: ev.reason || '' } });
      changed = true;
      hardChange = true;
    }
    account.conditions = paperAuto.sanitizeConditions(nextConds);

    // 5) 网格（v2.24.0：一次 tick 可补多格，冻结口径与手动下单一致；可建底仓）
    if (sessionOpen) {
      for (let i = 0; i < account.plans.length; i += 1) {
        const p = account.plans[i];
        if (!p || p.kind !== 'grid' || p.status !== 'active') continue;
        const q = qmap.get(p.secid) || null;
        if (!q) continue;
        const r = paperAuto.gridTick({
          plan: p,
          account,
          quote: q,
          ctx: paperCtxFor(q || { secid: p.secid }, cfg, now),
          at: now,
          maxSteps: cfg.trading.gridMaxSteps,
        });
        account = { ...account, ...r.account };
        account.plans[i] = r.plan;
        if (r.trades.length) {
          trades.push(...r.trades);
          changed = true;
          hardChange = true;
        } else if (r.changed) {
          changed = true;
          hardChange = true;
        }
      }
    }

    // 6) 定投（每个交易日最多一期，买完就把下次日期推到下一个交易日）
    if (sessionOpen) {
      for (let i = 0; i < account.plans.length; i += 1) {
        const p = account.plans[i];
        if (!p || p.kind !== 'dca' || p.status !== 'active') continue;
        const q = qmap.get(p.secid) || null;
        if (!q) continue;
        const r = paperAuto.dcaTick({
          plan: p,
          account,
          quote: q,
          ctx: paperCtxFor(q || { secid: p.secid }, cfg, now),
          at: now,
        });
        account = { ...account, ...r.account };
        account.plans[i] = r.plan;
        if (r.trades.length) {
          trades.push(...r.trades);
          changed = true;
          hardChange = true;
        } else if (r.changed) {
          changed = true;
          hardChange = true;
        }
      }
    }
    account.plans = paperAuto.sanitizePlans(account.plans);

    // 7) 日终权益快照（排行周期收益 / 回撤的数据来源）
    const hasHistory = (account.trades || []).length || Object.keys(account.positions || {}).length
      || paperLedger.num(account.capital && account.capital.injected) > 0;
    if (afterClose && hasHistory) {
      const close = paperCloseReview.evaluate(user.id, account, today, valuation, Date.now());
      if (close !== null) {
        account.equity = paperAuto.recordEquity(account, today, close).equity;
        if (!changed) {
          return { changed: savePaperEquity(user, account.equity), trades: 0, equityOnly: true };
        }
        if (!trades.length) equityOnly = true;
      }
    }

    if (changed) {
      // v2.24.0：只有「权益快照 / 移动止损峰值 / 委托提示文案」这类软变化时不推 updatedAt，
      // 否则有挂单的用户每分钟都会被顶一次 updatedAt，把逐日盈亏（60 秒缓存键）刷成永久未命中。
      savePaperAccount(user, account, { touch: hardChange || !equityOnly });
      // 自动交易（条件单/网格/定投）产生的成交也要分发给跟单人
      for (const t of trades) mirrorPaperFills(user, account, t);
      // v2.24.0：成交 / 到期推送（不 await，避免推送网络耗时占住账户写锁）
      if (trades.length || exp.expired) {
        notifyPaperEvents(user, account, { trades, expired: exp.expired || 0 }).catch(() => {});
      }
    }
    return { changed, trades: trades.length, equityOnly: equityOnly && !hardChange };
  });
}

/* ---------------------------------------------------------
   模拟盘事件推送（v2.24.0）
   ---------------------------------------------------------
   委托被服务端撮合成交 / 到期失效、自动交易（条件单 / 网格 / 定投）成交时，
   以前只能靠用户自己刷新页面才发现。这里按推送配置的 paperNotify 开关发一条，
   默认关（不影响现有推送偏好），失败只记日志不影响撮合结果。
   --------------------------------------------------------- */
async function notifyPaperEvents(user, account, { trades = [], expired = 0 } = {}) {
  if (!user || (!trades.length && !expired)) return false;
  let cfg = null;
  try { cfg = pushService.loadPushConfig(); } catch { return false; }
  if (!cfg || !cfg.enabled || cfg.paperNotify !== true) return false;
  const lines = [];
  const srcLabel = (t) => (t.source === 'condition' ? '条件单' : t.source === 'grid' ? '网格' : t.source === 'dca' ? '定投' : t.source === 'follow' ? '跟单' : '限价委托');
  for (const t of trades.slice(0, 8)) {
    lines.push(`- ${srcLabel(t)}成交：${t.name || t.code} ${t.side === 'sell' ? '卖出' : '买入'} ${Math.floor(Number(t.shares) || 0)} 股 @ ${paperLedger.round3(t.price)}${t.realized !== null && t.realized !== undefined ? `（已实现 ${paperLedger.round2(t.realized)} 元）` : ''}`);
  }
  if (trades.length > 8) lines.push(`- 另有 ${trades.length - 8} 笔成交`);
  if (expired) lines.push(`- ${expired} 笔委托到期失效（未成交部分已释放冻结）`);
  try {
    const totals = paperLedger.accountTotals(account, new Map());
    lines.push(`- 当前总资产 ${paperLedger.round2(totals.total)} 元（现金 ${paperLedger.round2(totals.cash)}）`);
  } catch { /* 汇总失败不影响推送 */ }
  try {
    await pushService.sendPushMessage({
      title: `模拟盘${trades.length ? '成交' : '委托到期'}提醒 · ${user.username || ''}`,
      content: [
        `### 模拟盘${trades.length ? '成交' : '委托到期'}提醒`,
        ...lines,
        `- 时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
        `- 账号：${user.username || ''}`,
      ].join('\n'),
    });
    return true;
  } catch {
    return false;
  }
}

let sweepOffset = 0;
let sweepStatus = null;
let seedingEquity = false;
/** 主进程 60 秒 tick 调它：遍历所有有模拟账户的用户，撮合挂单 / 条件单 / 网格 / 定投 */
async function paperSweepTick() {
  if (paperTicking) return;
  paperTicking = true;
  try {
    // v2.24.0：刷新「本机是不是 standby」的缓存（写操作只读这份缓存，不在请求路径上探测）
    await refreshPaperStandby().catch(() => {});
    if (paperStandbyCache.standby || readLocalRole()?.role === 'standby') {
      sweepStatus = { standby: true, at: Date.now() };
      return;
    }
    const owners = dataStore.listUserExtraOwners('paper');
    const users = loadUsers().users || [];
    const byId = new Map(users.map((u) => [String(u.id), u]));
    sweepStatus = { at: Date.now(), running: true };
    await paperSweep.runOwners({ owners, byId, offset: sweepOffset++, fetch: paperQuotes, sweep: paperSweepAccount, stats: sweepStatus });
    sweepStatus.running = false;
    sweepStatus.ms = Date.now() - sweepStatus.at;
    // 历史日线可能很慢，不阻塞下一轮撮合。
    if (!seedingEquity) {
      seedingEquity = true;
      tasks.run('equity', () => paperEquityBackfill(byId,owners))
        .finally(() => { seedingEquity = false; });
    }
  } catch (err) {
    sweepStatus = { at: Date.now(), error: true };
    console.error('模拟盘撮合失败', err.message);
  } finally {
    paperTicking = false;
  }
}

/* ---------------- 权益快照历史补齐 ---------------- */

const PAPER_EQUITY_SEED_PER_TICK = 2;
const PAPER_EQUITY_SEED_MIN_DAYS = 20;
// v2.16.0：补齐失败（上游日线暂时拿不到 / 账户当天刚被旧逻辑清空）时每 10 分钟重试一次，
// 而不是整天只试一次；成功补齐后当天不再重复请求。
const PAPER_EQUITY_SEED_RETRY_MS = 10 * 60 * 1000;
const paperSeedTried = new Map(); // userId → { day, at, ok }（控制补齐频率，避免每分钟打爆上游）

/** 把某个账户的逐日盈亏重建结果写成日终权益快照（不含今天，今天由实时总资产覆盖） */
async function paperSeedEquityFor(user) {
  if (!user) return 0;
  const id = String(user.id);
  const today = shanghaiToday();
  const tried = paperSeedTried.get(id);
  if (tried && tried.day === today) {
    if (tried.ok) return 0;
    if (Date.now() - (Number(tried.at) || 0) < PAPER_EQUITY_SEED_RETRY_MS) return 0;
  }
  const account = getPaperAccount(user);
  const hasTrades = (account.trades || []).length > 0 || Object.keys(account.positions || {}).length > 0;
  if (!hasTrades) return 0;
  const series = paperAuto.equitySeries(account);
  const lastSnap = series.length ? series[series.length - 1].d : '';
  // v2.15.5：历史不足 20 天要补齐；已经很长但最近一次快照停在「前天及更早」也要补
  // （例如 15:00 收盘那一刻服务正好没跑，第二天用逐日盈亏重建把缺的那天写回来）。
  const staleGap = Boolean(lastSnap) && lastSnap < paperAuto.dateAddDays(today, -1);
  if (series.length >= PAPER_EQUITY_SEED_MIN_DAYS && !staleGap) return 0;
  paperSeedTried.set(id, { day: today, at: Date.now(), ok: false });
  try {
    const pnl = await getPaperPnl(user, 400);
    const rows = (pnl && pnl.rows) || [];
    if (!rows.length) return 0;
    const fresh = getPaperAccount(user);
    const equity = paperAuto.sanitizeEquity(fresh.equity);
    let wrote = 0;
    for (const row of rows) {
      const d = String((row && row.d) || '').slice(0, 10);
      if (!d || d === today) continue; // 今天由实时总资产覆盖，不写死
      const snapshot = paperLedger.snapshotFromCalendar(fresh, d, row.mv);
      if (!snapshot || equity[d]) continue;
      equity[d] = snapshot;
      wrote += 1;
    }
    if (!wrote) return 0;
    if (!savePaperEquity(user, equity)) return 0;
    paperSeedTried.set(id, { day: today, at: Date.now(), ok: true });
    return wrote;
  } catch {
    return 0;
  }
}

let seedOffset = 0;
async function paperEquityBackfill(byId, owners) {
  let seeded = 0, attempted = 0;
  for (const id of paperSweep.rotate(owners, seedOffset)) {
    if (attempted >= PAPER_EQUITY_SEED_PER_TICK || paperStandbyCache.standby) break;
    seedOffset = (seedOffset + 1) % owners.length;
    const user = byId.get(String(id));
    if (!user) continue;
    const before = paperSeedTried.get(String(id));
    if (await paperSeedEquityFor(user)) seeded += 1;
    if (before !== paperSeedTried.get(String(id))) attempted++;
  }
  return seeded;
}

/**
 * v2.15.5：按成交流水 + 日线收盘价重建日终权益快照。
 * - 修历史：旧逻辑在 00:00 写入「当天」（值还是昨天的收盘），收盘后又被提前 return 拦住，
 *   导致整条曲线晚一天，「今日收益率」会把一个交易日的涨幅算到休市日；
 * 仅管理员明确要求重算时执行。今天在收盘后由定时任务独立核价，不用日线回放覆盖。
 */
async function rebuildPaperEquity(user, { days = 800 } = {}) {
  if (!user) return 0;
  const account = getPaperAccount(user);
  if (!(account.trades || []).length) return 0;
  const today = shanghaiToday();
  const pnl = await getPaperPnl(user, days);
  const rows = (pnl && pnl.rows) || [];
  if (!rows.length) return 0;
  return withPaperLock(() => {
    if (today !== shanghaiToday() || paperWriteGuard() || readLocalRole()?.role === 'standby') return 0;
    const fresh = getPaperAccount(user);
    if (fresh.updatedAt !== account.updatedAt) return 0;
    const equity = { ...fresh.equity };
    let count = 0;
    for (const row of rows) {
      const d = String(row?.d || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d >= today || row.fallback?.length) continue;
      const v = paperLedger.snapshotFromCalendar(fresh, d, row.mv);
      if (!v) continue;
      equity[d] = v;
      count++;
    }
    if (count && !savePaperEquity(user, equity)) return 0;
    return count;
  });
}

/** 管理端「重算排行榜」主动重建有模拟成交账户的历史权益 */
async function rebuildAllPaperEquity({ onlyTraded = true } = {}) {
  const owners = dataStore.listUserExtraOwners('paper');
  const users = loadUsers().users || [];
  const byId = new Map(users.map((u) => [String(u.id), u]));
  let rebuilt = 0;
  let skipped = 0;
  let failed = 0;
  for (const id of owners) {
    const user = byId.get(String(id));
    if (!user) { skipped += 1; continue; }
    const acc = getPaperAccount(user);
    if (onlyTraded && !(acc.trades || []).length) { skipped += 1; continue; }
    try {
      if (await rebuildPaperEquity(user)) rebuilt += 1;
      else skipped += 1;
    } catch {
      failed += 1;
    }
  }
  return { ok: true, rebuilt, skipped, failed, scanned: owners.length };
}

/* ---------------- 用户侧自动化接口 ---------------- */

async function cancelPaperOrder(user, orderId) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  // v2.27.0：集合竞价不可撤单时段（09:20–09:25 / 14:57–15:00）不能撤单，和实盘一致
  const cfg = loadPaperConfig();
  if (cfg.trading.auction === true) {
    const au = paperAuto.auctionInfo(paperSessionNow(), loadPaperHolidays());
    if (au.inAuction && !au.canCancel) {
      throw Object.assign(new Error(`${au.label}：这段时间不能撤单，等撮合完成后再撤`), { status: 400 });
    }
  }
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const res = paperAuto.cancelOrder(account.orders, orderId, { at: Date.now(), reason: '用户主动撤单' });
    if (res.error) throw Object.assign(new Error(res.error.message), { status: res.error.status });
    account.orders = res.orders;
    savePaperAccount(user, account);
    return { ok: true, order: paperAuto.orderView(res.order), orders: paperAuto.sanitizeOrders(account.orders).reverse().map((o) => paperAuto.orderView(o)) };
  });
}

/**
 * 改单（v2.27.0）：未成交的限价委托改价 / 改量，沿用原委托 id 与创建时间。
 * 校验口径和下单完全一致：涨跌停带、价格笼子、申报数量、单笔上限、冻结资金 / 份额；
 * 改完立即撮合一次（价已到就马上成交，和下单一致）。
 */
async function replacePaperOrder(user, payload = {}) {
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const orderId = String(payload.id || payload.orderId || '');
  if (!orderId) throw bad('缺少委托 id');
  function pendingLimitOrder(account) {
    const order = (account.orders || []).find((o) => o && String(o.id) === orderId);
    if (!order) throw bad('委托不存在');
    if (!(order.status === 'pending' || order.status === 'partial')) throw bad('该委托已结束，不能改单');
    if (order.type !== 'limit') throw bad('只有限价委托可以改单；市价单请撤单后重下');
    return order;
  }
  // 改单取价不能占住所有账户的写锁，否则慢行情会阻塞暂停，旧快照还可能覆盖降权后的策略状态。
  const before = pendingLimitOrder(getPaperAccount(user));
  let quote = null;
  try {
    const list = await fetchQuoteList([before.secid], 'stock');
    quote = list.find(q => q.secid === before.secid) || null;
  } catch { /* 缺价时仍可做本地改单校验 */ }
  const applied = await withPaperLock(() => {
    const guard = paperWriteGuard();
    if (guard) throw guard;
    const cfg = loadPaperConfig();
    const today = shanghaiToday();
    let account = getPaperAccount(user);
    const order = pendingLimitOrder(account);
    if (order.secid !== before.secid || order.updatedAt !== before.updatedAt || order.filledShares !== before.filledShares) {
      throw Object.assign(new Error('委托已变化，请刷新后重新改单'), { status: 409 });
    }
    const secid = String(order.secid);
    const nextShares = payload.shares === undefined || payload.shares === null || payload.shares === ''
      ? Math.floor(Number(order.shares)) : Math.floor(Number(payload.shares));
    const nextPrice = payload.limitPrice === undefined || payload.limitPrice === null || payload.limitPrice === ''
      ? Number(order.limitPrice) : paperLedger.roundToTick(Number(payload.limitPrice), secid);
    if (!(nextPrice > 0)) throw bad('限价必须大于 0');
    if (!(nextShares > 0)) throw bad('股数必须是正整数');
    const filled = Math.max(0, Math.floor(Number(order.filledShares) || 0));
    if (nextShares < filled) throw bad(`已成交 ${nf(filled, 0)} 股，改后的股数不能小于已成交数量`);
    // 单笔上限按板块
    const cap = paperAuto.orderShareCapOf(secid, 'limit');
    if (cfg.trading.orderLimit !== false && nextShares > cap.max) {
      throw bad(`${cap.board}单笔限价申报最多 ${nf(cap.max, 0)} 股`);
    }
    const lim = quote ? paperLimitPrices(quote) : { ratio: 0, limitUp: null, limitDown: null, tick: paperLedger.tickSizeOf(secid) };
    if (quote && cfg.trading.limitCheck !== false && lim.limitUp) {
      if (order.side === 'buy' && nextPrice > lim.limitUp) throw bad(`限价不能高于涨停价 ${lim.limitUp} 元`);
      if (order.side === 'sell' && nextPrice < lim.limitDown) throw bad(`限价不能低于跌停价 ${lim.limitDown} 元`);
    }
    if (quote && cfg.trading.priceCage === true) {
      const cage = paperAuto.priceCageCheck({
        secid, side: order.side, price: nextPrice, base: Number(quote.price), tick: lim.tick,
      });
      if (cage.blocked) throw bad(cage.message);
    }
    const res = paperAuto.replaceOrder(account.orders, orderId, {
      limitPrice: nextPrice,
      shares: nextShares,
      at: Date.now(),
      todayKey: today,
      holidays: loadPaperHolidays(),
      note: payload.note,
    });
    if (res.error) throw Object.assign(new Error(res.error.message), { status: res.error.status });
    account.orders = res.orders;
    // 改单后的冻结不能超过「现金 / 可卖股数」
    const frozen = paperLedger.frozenOf(account, cfg.fees);
    if (order.side === 'buy') {
      if (frozen.cash > Number(account.cash) + 0.005) {
        throw bad(`改单后需要冻结 ${nf(frozen.cash, 2)} 元，超过账户现金 ${nf(account.cash, 2)} 元`);
      }
    } else {
      const heldAll = cfg.trading.t1 !== false
        ? paperLedger.availableShares(account, secid, today)
        : Number((account.positions[secid] || {}).shares) || 0;
      const frozenShares = Math.floor(Number(frozen.shares[secid]) || 0);
      if (frozenShares > heldAll) {
        throw bad(`改单后卖出委托共冻结 ${nf(frozenShares, 0)} 股，超过可卖 ${nf(heldAll, 0)} 股`);
      }
    }
    // 改完立刻撮合一次
    let matchedOrder = res.order;
    let trade = null;
    if (quote) {
      const ctx = paperCtxFor(quote, cfg);
      const m = paperAuto.matchOrder({ account, order: res.order, quote, ctx });
      account = m.account;
      account.orders = paperAuto.pushOrder(
        (account.orders || []).filter((o) => String(o.id) !== orderId),
        m.order,
      );
      matchedOrder = m.order;
      trade = m.trade || null;
    }
    savePaperAccount(user, account);
    if (trade) mirrorPaperFills(user, account, trade);
    return {
      ok: true,
      order: paperAuto.orderView(matchedOrder, { todayKey: today }),
      trade,
      pending: !trade && (matchedOrder.status === 'pending' || matchedOrder.status === 'partial'),
    };
  });
  return { ...applied, account: await getPaper(user) };
}

/**
 * 资金流水（v2.27.0）：逐笔现金变动 + 逐日交割单。
 * 口径见 src/services/paper-flow.js（和账本同一套费用）。
 */
function paperFlowOf(user, { from = '', to = '', limit = 400 } = {}) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const res = paperFlow.cashFlowRows(account, { from, to, limit });
  return { ...res, username: user.username };
}

/** 交割单：按交易日汇总（期初现金 → 逐笔 → 期末现金） */
function paperStatementOf(user, { from = '', to = '' } = {}) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const days = paperFlow.statementDays(account, { from, to });
  return {
    username: user.username,
    initial: paperLedger.round2(account.initial),
    cash: paperLedger.round2(account.cash),
    days,
    count: days.reduce((s, d) => s + d.count, 0),
  };
}

async function createPaperCondition(user, payload = {}) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const secid = String(payload.secid || '');
  // v2.27.0：模拟盘只支持 A 股与场内基金
  if (!/^[01]\.\d{6}$/.test(secid)) throw Object.assign(new Error('模拟交易只支持 A 股与场内基金（6 位代码），港股 / 美股暂不支持'), { status: 400 });
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const cond = paperAuto.sanitizeCondition({
      secid,
      code: payload.code,
      name: payload.name,
      kind: payload.kind,
      value: payload.value,
      side: payload.side,
      shares: payload.shares,
      note: payload.note,
      status: 'active',
      createdAt: Date.now(),
    });
    if (!cond) throw Object.assign(new Error('条件单不合法：需要类型与触发值'), { status: 400 });
    // v2.24.0：止盈 / 止损 / 移动止损天然是卖出，必须先持有；价格条件买卖都支持，
    // 但卖出方向同样要先持有（否则触发时必然失败，不如创建时就提示）。
    if (cond.side === 'sell') {
      const pos = account.positions[secid];
      if (!pos || !(Number(pos.shares) > 0)) {
        throw Object.assign(new Error(
          cond.kind === 'takeProfit' || cond.kind === 'stopLoss' || cond.kind === 'trailingStop'
            ? '止盈 / 止损 / 移动止损需要先持有该标的'
            : '卖出条件的标的需要先持有（想「跌到某价买入」请把方向选成买入）',
        ), { status: 400 });
      }
    }
    const activeCount = (account.conditions || []).filter((c) => c.status === 'active').length;
    if (activeCount >= paperAuto.PAPER_CONDITION_MAX) {
      throw Object.assign(new Error(`条件单最多同时挂 ${paperAuto.PAPER_CONDITION_MAX} 条`), { status: 400 });
    }
    account.conditions = paperAuto.sanitizeConditions([...(account.conditions || []), cond]);
    savePaperAccount(user, account);
    return { ok: true, condition: cond, conditions: account.conditions };
  });
}

async function cancelPaperCondition(user, id) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const key = String(id || '');
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const idx = (account.conditions || []).findIndex((c) => String(c.id) === key);
    if (idx < 0) throw Object.assign(new Error('条件单不存在'), { status: 404 });
    const list = [...account.conditions];
    list[idx] = { ...list[idx], status: 'cancelled' };
    account.conditions = paperAuto.sanitizeConditions(list);
    savePaperAccount(user, account);
    return { ok: true, conditions: account.conditions };
  });
}

async function createPaperPlan(user, payload = {}) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  // v2.27.0：模拟盘只支持 A 股与场内基金
  const planSecid = String(payload.secid || '');
  if (!/^[01]\.\d{6}$/.test(planSecid)) throw Object.assign(new Error('模拟交易只支持 A 股与场内基金（6 位代码），港股 / 美股暂不支持'), { status: 400 });
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const plan = paperAuto.sanitizePlan({
      ...payload,
      status: 'active',
      createdAt: Date.now(),
      gridIndex: null,
      nextDateKey: '',
    });
    if (!plan) throw Object.assign(new Error('计划不合法：网格需要下界 < 上界、每格股数；定投需要每期金额 ≥ 1000 元'), { status: 400 });
    if (plan.kind === 'dca') {
      plan.nextDateKey = paperAuto.dcaNextDate({
        freq: plan.freq, weekday: plan.weekday, dayOfMonth: plan.dayOfMonth, fromKey: shanghaiToday(),
        holidays: loadPaperHolidays(),
      });
    }
    const activeCount = (account.plans || []).filter((p) => p.status === 'active').length;
    if (activeCount >= paperAuto.PAPER_PLAN_MAX) {
      throw Object.assign(new Error(`自动交易计划最多同时启用 ${paperAuto.PAPER_PLAN_MAX} 个`), { status: 400 });
    }
    account.plans = paperAuto.sanitizePlans([...(account.plans || []), plan]);
    savePaperAccount(user, account);
    const added = account.plans.find((p) => String(p.id) === String(plan.id)) || plan;
    return {
      ok: true,
      plan: added.kind === 'grid' ? { ...added, levels: paperAuto.gridLevels(added) } : added,
      plans: account.plans,
    };
  });
}

async function updatePaperPlan(user, payload = {}) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const id = String(payload.id || '');
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const idx = (account.plans || []).findIndex((p) => String(p.id) === id);
    if (idx < 0) throw Object.assign(new Error('计划不存在'), { status: 404 });
    const cur = account.plans[idx];
    const next = { ...cur };
    if (payload.status !== undefined) {
      next.status = ['active', 'paused', 'stopped'].includes(payload.status) ? payload.status : next.status;
    }
    if (payload.amount !== undefined) next.amount = payload.amount;
    if (payload.sharesPerGrid !== undefined) next.sharesPerGrid = payload.sharesPerGrid;
    if (payload.lower !== undefined) next.lower = payload.lower;
    if (payload.upper !== undefined) next.upper = payload.upper;
    if (payload.grids !== undefined) next.grids = payload.grids;
    if (payload.note !== undefined) next.note = payload.note;
    next.updatedAt = Date.now();
    const sanitized = paperAuto.sanitizePlan(next);
    if (!sanitized) throw Object.assign(new Error('修改后的计划不合法'), { status: 400 });
    const list = [...account.plans];
    list[idx] = { ...sanitized, gridIndex: sanitized.kind === 'grid' ? cur.gridIndex : undefined };
    account.plans = paperAuto.sanitizePlans(list);
    savePaperAccount(user, account);
    return { ok: true, plans: account.plans };
  });
}

async function deletePaperPlan(user, id) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const key = String(id || '');
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    const next = (account.plans || []).filter((p) => String(p.id) !== key);
    if (next.length === (account.plans || []).length) throw Object.assign(new Error('计划不存在'), { status: 404 });
    account.plans = paperAuto.sanitizePlans(next);
    savePaperAccount(user, account);
    return { ok: true, plans: account.plans };
  });
}

/** 跟单：订阅某个人的成交（只复制一层，不链式扩散） */
async function followPaperUser(user, payload = {}) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const targetName = String(payload.username || payload.target || '').trim();
  if (!targetName) throw Object.assign(new Error('缺少被跟单用户名'), { status: 400 });
  const users = loadUsers().users || [];
  const target = users.find((u) => String(u.username || '').toLowerCase() === targetName.toLowerCase());
  if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
  if (target.id === user.id) throw Object.assign(new Error('不能跟自己'), { status: 400 });
  const config = loadPaperConfig();
  if (config.hiddenUserIds.includes(target.id)) throw Object.assign(new Error('该账户未公开，不能跟单'), { status: 403 });
  const follow = paperAuto.sanitizeFollow({
    target: targetName,
    ratio: payload.ratio,
    maxShares: payload.maxShares,
    createdAt: Date.now(),
  });
  return withPaperLock(() => {
    const mine = getPaperAccount(user);
    const targetAcc = getPaperAccount(target);
    if (targetAcc.allowFollow === false) throw Object.assign(new Error('对方关闭了跟单'), { status: 403 });
    if (mine.following.some((f) => String(f.target).toLowerCase() === targetName.toLowerCase())) {
      throw Object.assign(new Error('已经跟单了，请先取消再调整比例'), { status: 409 });
    }
    if (mine.following.length >= paperAuto.PAPER_FOLLOW_MAX) {
      throw Object.assign(new Error(`最多同时跟 ${paperAuto.PAPER_FOLLOW_MAX} 个人`), { status: 400 });
    }
    mine.following = paperAuto.sanitizeFollows([...mine.following, follow]);
    savePaperAccount(user, mine);
    targetAcc.followers = paperAuto.sanitizeFollowers([
      ...targetAcc.followers,
      { target: user.username, ratio: follow.ratio, maxShares: follow.maxShares, createdAt: Date.now() },
    ]);
    savePaperAccount(target, targetAcc);
    return { ok: true, following: mine.following, followers: targetAcc.followers.length };
  });
}

async function unfollowPaperUser(user, username) {
  // v2.24.0：备用实例不接受模拟盘写操作
  const standby = paperWriteGuard();
  if (standby) throw standby;
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const name = String(username || '').trim().toLowerCase();
  const users = loadUsers().users || [];
  const target = users.find((u) => String(u.username || '').toLowerCase() === name);
  return withPaperLock(() => {
    const mine = getPaperAccount(user);
    mine.following = mine.following.filter((f) => String(f.target).toLowerCase() !== name);
    savePaperAccount(user, mine);
    if (target) {
      const tacc = getPaperAccount(target);
      tacc.followers = tacc.followers.filter((f) => String(f.target).toLowerCase() !== String(user.username).toLowerCase());
      savePaperAccount(target, tacc);
    }
    return { ok: true, following: mine.following };
  });
}

async function setPaperAllowFollow(user, allow) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  return withPaperLock(() => {
    const account = getPaperAccount(user);
    account.allowFollow = allow !== false;
    savePaperAccount(user, account);
    return { ok: true, allowFollow: account.allowFollow };
  });
}

/* ---------------------------------------------------------
   复盘基准（v2.24.0）：沪深300 / 上证指数同区间涨跌
   ---------------------------------------------------------
   用户做模拟盘最常问「我跑赢大盘了吗」。取账户首笔成交日到今天的指数收盘，
   与账户累计收益率对比给出超额收益；指数取不到时整块置空，不影响复盘其它指标。
   --------------------------------------------------------- */
const PAPER_BASIS_INDICES = [
  { secid: '1.000300', name: '沪深300' },
  { secid: '1.000001', name: '上证指数' },
];

async function getPaperReviewBasis(account, { totalPct, todayKey } = {}) {
  const trades = (account && account.trades) || [];
  if (!trades.length) return null;
  const firstTs = trades.reduce((m, t) => (t && t.ts > 0 && (m === 0 || t.ts < m) ? t.ts : m), 0);
  if (!firstTs) return null;
  const firstDate = paperLedger.shanghaiDateKey(firstTs);
  const today = String(todayKey || shanghaiToday()).slice(0, 10);
  if (!firstDate || firstDate > today) return null;
  const spanDays = Math.max(60, Math.min(900, Math.ceil((Date.parse(`${today}T00:00:00+08:00`) - Date.parse(`${firstDate}T00:00:00+08:00`)) / 86400000) + 30));
  return cached(`paperbasis:${firstDate}:${today}:${spanDays}`, 6 * 3600 * 1000, async () => {
    const items = [];
    for (const idx of PAPER_BASIS_INDICES) {
      try {
        const k = await getKline(idx.secid, 101, spanDays, 0);
        const candles = ((k && k.candles) || []).filter((c) => c && /^\d{4}-\d{2}-\d{2}$/.test(String(c.d)) && Number(c.c) > 0);
        if (candles.length < 2) continue;
        let base = null;
        for (const c of candles) { if (String(c.d) <= firstDate) base = c; else break; }
        if (!base) base = candles[0];
        const last = candles[candles.length - 1];
        const baseClose = Number(base.c);
        const lastClose = Number(last.c);
        if (!(baseClose > 0) || !(lastClose > 0)) continue;
        const pct = paperLedger.roundPct(((lastClose - baseClose) / baseClose) * 100);
        items.push({
          secid: idx.secid,
          name: idx.name,
          baseDate: String(base.d),
          baseClose: paperLedger.round2(baseClose),
          lastDate: String(last.d),
          lastClose: paperLedger.round2(lastClose),
          pct,
          excessPct: Number.isFinite(Number(totalPct)) && pct !== null ? paperLedger.roundPct(Number(totalPct) - pct) : null,
        });
      } catch { /* 单个指数失败不影响另一个 */ }
    }
    return items.length ? { fromDate: firstDate, toDate: today, items } : null;
  });
}

/* ---------------------------------------------------------
   模拟盘导出 CSV（v2.24.0）
   ---------------------------------------------------------
   复盘 / 对账经常需要把成交、委托、条件单搬到 Excel 里看。
   这里返回 { filename, csv }（带 BOM，Excel 直接打开不乱码），由前端触发下载，
   不占用 HTTP 层的原始响应通道。
   --------------------------------------------------------- */
function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvOf(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(r.map(csvCell).join(','));
  // BOM：Excel 打开中文不乱码
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function paperExportCsv(user, type = 'trades') {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const today = shanghaiToday();
  const stamp = today.replace(/-/g, '');
  // v2.27.0：新增 资金流水 / 交割单 / 权益曲线 三类导出
  const kind = ['trades', 'orders', 'conditions', 'flow', 'statement', 'equity'].includes(type) ? type : 'trades';
  if (kind === 'trades') {
    const rows = (account.trades || []).slice().sort((a, b) => Number(a.ts) - Number(b.ts)).map((t) => [
      new Date(Number(t.ts) || 0).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
      t.code || '', t.name || '', t.side === 'sell' ? '卖出' : '买入',
      paperLedger.round3(t.price), Math.floor(Number(t.shares) || 0),
      paperLedger.round2(t.amount), paperLedger.round2(t.commission !== undefined ? t.commission : t.fee),
      paperLedger.round2(t.tax || 0),
      t.realized === null || t.realized === undefined ? '' : paperLedger.round2(t.realized),
      t.realizedPct === null || t.realizedPct === undefined ? '' : t.realizedPct,
      t.source === 'condition' ? '条件单' : t.source === 'grid' ? '网格' : t.source === 'dca' ? '定投' : t.source === 'follow' ? '跟单' : '手动',
      t.note || '',
      t.signal && Number.isFinite(Number(t.signal.score)) ? Number(t.signal.score) : '',
      (t.signal && t.signal.rating) || '',
    ]);
    return {
      filename: `模拟盘成交_${stamp}.csv`,
      csv: csvOf(['时间', '代码', '名称', '方向', '成交价', '股数', '成交额', '佣金', '印花税', '已实现', '已实现%', '来源', '备注', '大盘评分', '评级'], rows),
      count: rows.length,
    };
  }
  if (kind === 'orders') {
    const rows = (account.orders || []).slice().sort((a, b) => Number(a.createdAt) - Number(b.createdAt)).map((o) => [
      new Date(Number(o.createdAt) || 0).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
      o.code || '', o.name || '', o.side === 'sell' ? '卖出' : '买入',
      o.type === 'limit' ? '限价' : '市价',
      o.type === 'limit' ? paperLedger.round3(o.limitPrice) : '',
      Math.floor(Number(o.shares) || 0), Math.floor(Number(o.filledShares) || 0),
      o.avgPrice === null || o.avgPrice === undefined ? '' : paperLedger.round3(o.avgPrice),
      { pending: '挂单中', partial: '部分成交', filled: '已成交', cancelled: '已撤单', expired: '已失效', rejected: '已拒绝' }[o.status] || o.status || '',
      o.source === 'condition' ? '条件单' : o.source === 'grid' ? '网格' : o.source === 'dca' ? '定投' : o.source === 'follow' ? '跟单' : '手动',
      o.expiresAt ? new Date(Number(o.expiresAt)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '',
      o.cancelReason || o.rejectReason || o.note || '',
    ]);
    return {
      filename: `模拟盘委托_${stamp}.csv`,
      csv: csvOf(['委托时间', '代码', '名称', '方向', '类型', '委托价', '委托股数', '已成交', '成交均价', '状态', '来源', '到期', '备注'], rows),
      count: rows.length,
    };
  }
  if (kind === 'flow') {
    const res = paperFlow.cashFlowRows(account, { limit: 5000 });
    const rows = res.rows.map((r) => [
      r.time || '', r.date || '', r.kindLabel || '', r.code || '', r.name || '',
      r.shares || '', r.price || '', r.amount || '',
      r.fee || 0, r.commission || 0, r.tax || 0, r.transferFee || 0,
      r.cash, r.balance, r.sourceLabel || '', r.note || '',
    ]);
    return {
      filename: `模拟盘资金流水_${stamp}.csv`,
      csv: csvOf(['时间', '日期', '类型', '代码', '名称', '股数', '价格', '成交额', '费用合计', '佣金', '印花税', '过户费', '现金变动', '余额', '来源', '备注'], rows),
      count: rows.length,
    };
  }
  if (kind === 'statement') {
    const days = paperFlow.statementDays(account);
    const rows = [];
    for (const d of days) {
      rows.push([d.date, '期初', '', '', '', '', '', '', '', '', '', '', '', d.openCash, '', '期初现金']);
      for (const r of d.rows.slice().reverse()) {
        rows.push([
          d.date, r.time ? r.time.slice(-8) : '', r.kindLabel || '', r.code || '', r.name || '',
          r.shares || '', r.price || '', r.amount || '', r.fee || 0, r.commission || 0, r.tax || 0, r.transferFee || 0,
          r.cash, r.balance, r.sourceLabel || '', r.note || '',
        ]);
      }
      rows.push([d.date, '合计', `流入 ${d.inflow}`, `流出 ${d.outflow}`, `费用 ${d.fee}`, '', '', '', '', '', '', '', '', d.closeCash, '', `期末现金（${d.count} 笔）`]);
    }
    return {
      filename: `模拟盘交割单_${stamp}.csv`,
      csv: csvOf(['日期', '时间', '类型', '代码', '名称', '股数', '价格', '成交额', '费用合计', '佣金', '印花税', '过户费', '现金变动', '余额', '来源', '备注'], rows),
      count: rows.length,
    };
  }
  if (kind === 'equity') {
    const eq = account.equity && typeof account.equity === 'object' ? account.equity : {};
    const keys = Object.keys(eq).sort();
    let prev = null;
    const rows = keys.map((k) => {
      const total = paperLedger.round2(eq[k]);
      const at = paperLedger.snapshotTime(account, k);
      const flow = prev ? paperLedger.capitalBetween(account, prev.at, at) : null;
      const base = flow === null ? 0 : paperLedger.round2(prev.total + flow);
      const dayPct = base > 0 ? paperLedger.round2((total / base - 1) * 100) : '';
      const dayPnl = base > 0 ? paperLedger.round2(total - base) : '';
      prev = { at, total };
      return [k, total, dayPnl, dayPct];
    });
    return {
      filename: `模拟盘权益曲线_${stamp}.csv`,
      csv: csvOf(['日期', '总资产', '日盈亏', '日收益率%'], rows),
      count: rows.length,
    };
  }
  const rows = (account.conditions || []).slice().map((c) => [
    new Date(Number(c.createdAt) || 0).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }),
    c.code || '', c.name || '', paperAuto.conditionLabel(c),
    c.side === 'buy' ? '买入' : '卖出',
    Number(c.shares) > 0 ? Math.floor(Number(c.shares)) : '可用全部',
    { active: '监控中', triggered: '已触发', cancelled: '已取消', failed: '失败' }[c.status] || c.status || '',
    c.triggeredAt ? new Date(Number(c.triggeredAt)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '',
    c.lastError || c.note || '',
  ]);
  return {
    filename: `模拟盘条件单_${stamp}.csv`,
    csv: csvOf(['创建时间', '代码', '名称', '条件', '方向', '股数', '状态', '触发时间', '备注'], rows),
    count: rows.length,
  };
}

/**
 * 持仓导出（v2.27.0）：带实时价、市值与仓位占比，所以要取行情（async）。
 * 取不到行情时退回成本价口径（priceMode 会体现），不会把 0 当现价。
 */
async function paperExportPositions(user) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const today = shanghaiToday();
  const stamp = today.replace(/-/g, '');
  const secids = Object.keys(account.positions || {});
  let quotes = [];
  if (secids.length) {
    try { quotes = await fetchQuoteList(secids, 'stock'); } catch { quotes = []; }
  }
  const qmap = new Map((quotes || []).map((q) => [q.secid, q]));
  const totals = paperLedger.accountTotals(account, qmap);
  // v2.30.0：导出里的「行业」列和面板同一口径（行情没带行业时查行业缓存）
  const industryOf = await resolvePaperIndustries(secids, qmap);
  const mix = paperFlow.positionMix(
    totals.positions.map((p) => ({ ...p, industry: industryOf.get(p.secid) || '' })),
    totals.total,
  );
  const weightOf = new Map(mix.positions.map((p) => [p.secid, p.weight]));
  const rows = totals.positions.map((p) => [
    p.code || '', p.name || '', industryOf.get(p.secid) || '未分类',
    Math.floor(Number(p.shares) || 0),
    paperLedger.round3(p.cost),
    paperLedger.round3(p.price),
    p.priceMode === 'prevClose' ? '昨收' : p.priceMode === 'cost' ? '成本估' : '实时',
    paperLedger.round2(p.marketValue),
    weightOf.get(p.secid) || 0,
    paperLedger.round2(p.profit),
    p.profitPct === null || p.profitPct === undefined ? '' : paperLedger.round2(p.profitPct),
  ]);
  return {
    filename: `模拟盘持仓_${stamp}.csv`,
    csv: csvOf(['代码', '名称', '行业', '股数', '成本价', '现价', '取价方式', '市值', '占总资产%', '浮盈', '收益率%'], rows),
    count: rows.length,
  };
}

/* ---------------------------------------------------------
   幽灵成交修复（v2.24.0）
   ---------------------------------------------------------
   背景：v2.24.0 之前服务端 tick 撮合只改委托状态、不写账户，
   于是历史数据里可能存在「委托显示已成交，但现金/持仓/流水没动」的账户。
   这里按委托的 fills 明细核对成交流水：缺的补记一笔（金额取 fills 汇总，
   时间取最后一笔 fill 的时间），现金/持仓/已实现都走账本的 applyBuy/applySell，
   口径与正常成交完全一致。资金或份额不够的订单不硬补，列入无法修复清单。
   dryRun=true 只报告不写盘。
   --------------------------------------------------------- */
async function repairPaperFills(user, { dryRun = true } = {}) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  return withPaperLock(() => {
    let account = getPaperAccount(user);
    const cfg = loadPaperConfig();
    const today = shanghaiToday();
    const haveByOrder = new Set(
      (account.trades || []).map((t) => String(t.orderId || '')).filter(Boolean),
    );
    const candidates = (account.orders || [])
      .filter((o) => o && o.id && (o.status === 'filled' || o.status === 'partial'))
      .filter((o) => !haveByOrder.has(String(o.id)))
      .filter((o) => Array.isArray(o.fills) && o.fills.length)
      // 旧版市价单先写成交再生成委托，缺少 orderId，但账本已经扣款。不能按缺少关联号再次补记。
      .filter(o => !(o.type === 'market' && o.fills.length === 1 && account.trades.some(t =>
        !t.orderId && t.secid === o.secid && t.side === o.side && t.ts === o.fills[0].ts
        && t.shares === o.fills[0].shares && t.price === o.fills[0].price)))
      .slice()
      .sort((a, b) => {
        const fa = (a.fills[a.fills.length - 1] || {}).ts || a.updatedAt || a.createdAt || 0;
        const fb = (b.fills[b.fills.length - 1] || {}).ts || b.updatedAt || b.createdAt || 0;
        return Number(fa) - Number(fb);
      });
    const fixed = [];
    const failed = [];
    for (const o of candidates) {
      const shares = o.fills.reduce((s, f) => s + Math.max(0, Math.floor(Number(f.shares) || 0)), 0);
      if (!(shares > 0)) continue;
      const notional = o.fills.reduce((s, f) => s + Math.max(0, Number(f.price) || 0) * Math.max(0, Math.floor(Number(f.shares) || 0)), 0);
      const fee = o.fills.reduce((s, f) => s + Math.max(0, Number(f.fee) || 0), 0);
      const tax = o.fills.reduce((s, f) => s + Math.max(0, Number(f.tax) || 0), 0);
      const avgPrice = paperLedger.round3(notional / shares);
      const at = Number((o.fills[o.fills.length - 1] || {}).ts || o.updatedAt || o.createdAt) || Date.now();
      const quote = { secid: o.secid, code: o.code, name: o.name, price: avgPrice, priceMode: 'live' };
      const res = o.side === 'buy'
        ? paperLedger.applyBuy(account, {
          quote, shares, note: `${o.note || ''}（修复补记）`.slice(0, 80), fees: cfg.fees,
          at, today: paperLedger.shanghaiDateKey(at), orderId: o.id, source: o.source || 'repair',
        })
        : paperLedger.applySell(account, {
          quote, shares, note: `${o.note || ''}（修复补记）`.slice(0, 80), fees: cfg.fees,
          at, today: paperLedger.shanghaiDateKey(at), orderId: o.id, source: o.source || 'repair',
          t1: false,
        });
      if (res.error) {
        failed.push({ orderId: o.id, secid: o.secid, name: o.name, side: o.side, shares, reason: res.error.message });
        continue;
      }
      // fills 里的费用是成交时记的，用它的合计覆盖账本默认佣金/印花税口径
      const trade = res.trade;
      const idx = res.account.trades.length - 1;
      res.account.trades[idx] = {
        ...trade,
        fee: paperLedger.round2(fee + tax),
        commission: paperLedger.round2(fee),
        tax: paperLedger.round2(tax),
        amount: paperLedger.round2(notional),
        repaired: true,
      };
      account = res.account;
      fixed.push({ orderId: o.id, secid: o.secid, name: o.name, side: o.side, shares, price: avgPrice, at, amount: paperLedger.round2(notional) });
    }
    if (!dryRun && fixed.length) {
      savePaperAccount(user, account);
    }
    return {
      ok: true,
      dryRun: dryRun !== false,
      username: user.username,
      scanned: (account.orders || []).length,
      missing: candidates.length,
      fixed: fixed.length,
      items: fixed,
      failed,
      total: paperLedger.round2(fixed.reduce((s, r) => s + (r.amount || 0), 0)),
    };
  });
}

/** 复盘报告：胜率 / 盈亏比 / 最大回撤 / 集中度 + 权益曲线 */
async function getPaperReview(user) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const cfg = loadPaperConfig();
  const secids = Object.keys(account.positions || {});
  let quotes = [];
  if (secids.length) {
    try { quotes = await fetchQuoteList(secids, 'stock'); } catch { quotes = []; }
  }
  const qmap = new Map((quotes || []).map((q) => [q.secid, q]));
  const totals = paperLedger.accountTotals(account, qmap);
  const today = shanghaiToday();
  let metrics = paperAuto.reviewMetrics({
    account, totalNow: totals.total, positions: totals.positions, todayKey: today,
  });
  let curve = paperAuto.equitySeries(account).slice(-800);
  // v2.16.0：旧逻辑成交 / 入金会把权益快照清空成一天，复盘曲线就只剩一个点。
  // 快照不足时临时计算展示用曲线，复盘 GET 不改写账户。
  // 这样即使清理还没跑完，用户也能立刻看到曲线与周期收益。
  if (curve.length < 2 && (account.trades || []).length) {
    try {
      const pnl = await getPaperPnl(user, 400);
      const rows = (pnl && pnl.rows) || [];
      const rebuilt = rows.filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(String(r.d)) && paperLedger.num(r.mv) > 0);
      if (rebuilt.length >= 2) {
        const equity = { ...account.equity };
        for (const row of rebuilt) {
          const d = String(row.d).slice(0, 10);
          const v = paperLedger.snapshotFromCalendar(account, d, row.mv);
          if (v && !equity[d]) equity[d] = v;
        }
        curve = paperAuto.equitySeries({ equity }).slice(-800);
        metrics = paperAuto.reviewMetrics({
          account: { ...account, equity },
          totalNow: totals.total,
          positions: totals.positions,
          todayKey: today,
        });
      }
    } catch { /* 重建失败时仍然返回原快照，页面会提示快照不足 */ }
  }
  // v2.24.0：跑赢大盘了吗？指数区间涨跌 + 超额收益（取不到指数时为 null，不影响其它指标）
  let basis = null;
  try {
    basis = await getPaperReviewBasis(account, { totalPct: metrics.totalPct, todayKey: today });
  } catch { basis = null; }
  return {
    ok: true,
    ...metrics,
    basis,
    curve,
    total: totals.total,
    principal: totals.principal,
    profit: totals.profit,
    profitPct: totals.profitPct,
    rules: paperRules(cfg),
    asOf: Date.now(),
  };
}

/* =========================================================
   模拟账户排行榜（v2.8.0）
   ---------------------------------------------------------
   用户明确要求：本系统所有登录用户都能看到彼此模拟账户的
   标的与总资产。只暴露用户名 + 模拟盘数据，不返回 userId/IP/角色。
   取价失败时按成本价估算，避免整块接口失败。
   ========================================================= */
const PAPER_RANK_MAX_USERS = 200;

async function getPaperRanking() {
  // 配置（初始资金 / 排行榜黑名单 / 增量资金批次 / 费率）变了就换缓存键，管理端保存后立刻生效
  const config = loadPaperConfig();
  // v2.12.0：周期收益与回撤按「上海日期」推进，跨天必须换缓存
  return cached(`paperrank:v4:${config.updatedAt}:${shanghaiToday()}`, 15000, async () => {
    const users = loadUsers().users || [];
    const hiddenSet = new Set(config.hiddenUserIds);
    const visible = users.filter((u) => !hiddenSet.has(u.id));
    const rows = visible.slice(0, PAPER_RANK_MAX_USERS).map((u) => ({ user: u, account: getPaperAccount(u) }));
    const secids = [...new Set(rows.flatMap((r) => Object.keys(r.account.positions || {})))];
    let qmap = new Map();
    if (secids.length) {
      try {
        const quotes = await paperSweep.quoteBatch(paperQuotes)(secids);
        qmap = new Map((quotes || []).map((q) => [q.secid, q]));
      } catch {
        qmap = new Map();
      }
    }
    let estimated = false;
    const todayKey = shanghaiToday();
    const items = rows.map(({ user, account }) => {
      let marketValue = 0;
      let costValue = 0;
      const positions = Object.entries(account.positions || {}).map(([secid, p]) => {
        const q = qmap.get(secid) || null;
        const shares = Number(p.shares) || 0;
        const cost = Number(p.cost) || 0;
        // v2.9.2：没有真实成交价时用昨收（paperPriceOf），只有连昨收都没有才退回成本价，
        // 不再把 price=0 当成现价（那会让排行榜的总资产/累计盈亏整列失真）。
        const priced = paperPriceOf(q, cost);
        let price = priced.price;
        if (!q || priced.priceMode === 'cost' || priced.priceMode === 'missing') estimated = true;
        if (!Number.isFinite(price) || price <= 0) price = cost;
        const mv = price * shares;
        marketValue += mv;
        costValue += cost * shares;
        return {
          secid,
          code: String(p.code || secid.split('.')[1] || ''),
          name: String(p.name || ''),
          shares,
          price: Math.round(price * 1000) / 1000,
          priceMode: priced.priceMode,
          marketValue: Math.round(mv * 100) / 100,
          profitPct: cost > 0 ? Math.round(((price - cost) / cost) * 10000) / 100 : null,
        };
      }).sort((a, b) => b.marketValue - a.marketValue);
      const injected = Number((account.capital || {}).injected) || 0;
      const principal = Math.round((Number(account.initial) + injected) * 100) / 100;
      const total = Math.round((account.cash + marketValue) * 100) / 100;
      const profit = Math.round((total - principal) * 100) / 100;
      // v2.12.0：今日 / 本周 / 本月 / 今年收益率 + 最大回撤（来自日终权益快照）
      const periods = paperAuto.periodStats({ account, totalNow: total, todayKey });
      return {
        username: user.username,
        initial: Math.round(Number(account.initial) * 100) / 100,
        injected,
        principal,
        total,
        cash: Math.round(account.cash * 100) / 100,
        marketValue: Math.round(marketValue * 100) / 100,
        costValue: Math.round(costValue * 100) / 100,
        profit,
        profitPct: principal ? Math.round((profit / principal) * 10000) / 100 : 0,
        todayPct: periods.todayPct,
        weekPct: periods.weekPct,
        monthPct: periods.monthPct,
        yearPct: periods.yearPct,
        totalPct: periods.totalPct,
        mdd: periods.mdd,
        mddFrom: periods.mddFrom,
        mddTo: periods.mddTo,
        equityDays: periods.equityDays,
        // v2.24.0：清仓当天保留的 0 股行不算「持仓」（只用于用户自己的持仓列表里直接再买）
        positionCount: positions.filter((p) => Number(p.shares) > 0).length,
        positions: positions.filter((p) => Number(p.shares) > 0).slice(0, 10),
        updatedAt: account.updatedAt,
      };
    });
    items.sort((a, b) => b.total - a.total || b.profitPct - a.profitPct);
    items.forEach((item, i) => { item.rank = i + 1; });
    return {
      ok: true,
      items,
      count: items.length,
      hidden: users.length - visible.length,
      truncated: visible.length > PAPER_RANK_MAX_USERS,
      estimated,
      initial: config.initial,
      updatedAt: Date.now(),
    };
  });
}

/* ---------------------------------------------------------
   管理端：全部用户的模拟盘总览（含黑名单用户与逐笔持仓）
   v2.9.0 —— 一次批量取价，避免按用户各打一次行情接口。
   --------------------------------------------------------- */
async function getPaperAdminOverview() {
  const config = loadPaperConfig();
  const hiddenSet = new Set(config.hiddenUserIds);
  const users = loadUsers().users || [];
  const accounts = users.map((u) => ({ user: u, account: getPaperAccount(u) }));
  const secids = [...new Set(accounts.flatMap((r) => Object.keys(r.account.positions || {})))];
  let qmap = new Map();
  let estimated = false;
  if (secids.length) {
    try {
      const quotes = await paperSweep.quoteBatch(paperQuotes)(secids);
      qmap = new Map((quotes || []).map((q) => [q.secid, q]));
    } catch {
      qmap = new Map();
    }
  }
  const rows = accounts.map(({ user, account }) => {
    let marketValue = 0;
    let costValue = 0;
    const positions = Object.entries(account.positions || {}).map(([secid, p]) => {
      const q = qmap.get(secid) || null;
      const shares = Number(p.shares) || 0;
      const cost = Number(p.cost) || 0;
      const priced = paperPriceOf(q, cost);
      let price = priced.price;
      if (!q || priced.priceMode === 'cost' || priced.priceMode === 'missing') estimated = true;
      if (!Number.isFinite(price) || price <= 0) price = cost;
      const mv = price * shares;
      const cv = cost * shares;
      marketValue += mv;
      costValue += cv;
      return {
        secid,
        code: String(p.code || secid.split('.')[1] || ''),
        name: String(p.name || ''),
        shares,
        cost,
        price: Math.round(price * 1000) / 1000,
        priceMode: priced.priceMode,
        pct: q ? Number(q.pct) : null,
        marketValue: Math.round(mv * 100) / 100,
        costValue: Math.round(cv * 100) / 100,
        profit: Math.round((mv - cv) * 100) / 100,
        profitPct: cv > 0 ? Math.round(((mv - cv) / cv) * 10000) / 100 : null,
        realizedAmount: paperLedger.round2((account.realized[secid] || {}).realized || 0),
      };
    }).sort((a, b) => b.marketValue - a.marketValue);
    const injected = Number((account.capital || {}).injected) || 0;
    const principal = Math.round((Number(account.initial) + injected) * 100) / 100;
    const total = Math.round((account.cash + marketValue) * 100) / 100;
    const profit = Math.round((total - principal) * 100) / 100;
    return {
      id: user.id,
      username: user.username,
      role: roleOf(user),
      primary: !!user.primary,
      hidden: hiddenSet.has(user.id),
      initial: account.initial,
      injected,
      principal,
      cash: Math.round(account.cash * 100) / 100,
      marketValue: Math.round(marketValue * 100) / 100,
      costValue: Math.round(costValue * 100) / 100,
      total,
      profit,
      profitPct: principal ? Math.round((profit / principal) * 10000) / 100 : 0,
      // v2.24.0：0 股（清仓当天保留的行）不算持仓数量
      positionCount: positions.filter((p) => Number(p.shares) > 0).length,
      positions,
      realized: paperLedger.realizedRows(account, qmap),
      // 跨账户管理总览保留成交事实，模型快照及预测依据仅由本人的量化明细返回。
      trades: account.trades.slice(-10).reverse().map(t => {
        if (t.source !== 'quant' || !t.signal?.prediction) return t;
        const { signal, ...summary } = t;
        return summary;
      }),
      // v2.12.0：委托 / 条件单 / 网格定投 / 跟单 / 除权入账 摘要
      orders: (account.orders || []).slice(-10).reverse().map((o) => paperAuto.orderView(o)),
      orderCount: (account.orders || []).filter((o) => o.status === 'pending' || o.status === 'partial').length,
      conditions: account.conditions || [],
      plans: account.plans || [],
      followers: (account.followers || []).length,
      following: (account.following || []).length,
      allowFollow: account.allowFollow !== false,
      corporate: Object.values(account.corporate || {}).slice(-5).reverse(),
      periods: paperAuto.periodStats({
        account, totalNow: total, todayKey: shanghaiToday(),
      }),
      updatedAt: account.updatedAt,
    };
  });
  rows.sort((a, b) => b.total - a.total || String(a.username).localeCompare(String(b.username)));
  const corporateEvents = loadCorporateEvents();
  return {
    ok: true,
    sweep: sweepStatus,
    config,
    users: rows,
    totals: {
      users: rows.length,
      traded: rows.filter((r) => r.positionCount > 0 || r.updatedAt).length,
      hidden: rows.filter((r) => r.hidden).length,
      injected: paperLedger.round2(rows.reduce((s, r) => s + (Number(r.injected) || 0), 0)),
      activeOrders: rows.reduce((s, r) => s + (Number(r.orderCount) || 0), 0),
      conditions: rows.reduce((s, r) => s + (r.conditions || []).filter((c) => c.status === 'active').length, 0),
      plans: rows.reduce((s, r) => s + (r.plans || []).filter((p) => p.status === 'active').length, 0),
      followers: rows.reduce((s, r) => s + (Number(r.followers) || 0), 0),
      corporate: corporateEvents.length,
    },
    corporateEvents,
    estimated,
    updatedAt: Date.now(),
  };
}

/* ---------------------------------------------------------
   模拟账户盈亏日历 / 个股累计收益（v2.11.0）
   ---------------------------------------------------------
   - 逐日账户盈亏：由成交流水 + 日线收盘价（不复权，与成交价同口径）重建；
   - 首笔成交之前的涨跌不算；增量资金当天只算入金、不算盈亏；
   - 单只 K 线取不到时按成本价估值并标 missing，不影响其它标的；
   - 结果按「用户 + 日期 + 成交笔数 + 入金笔数」缓存 60 秒。
   --------------------------------------------------------- */
async function getPaperPnl(user, days = 800) {
  if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
  const account = getPaperAccount(user);
  const limit = paperLedger.clampDays(days);
  const injected = paperLedger.round2((account.capital || {}).injected);
  const secids = [];
  const seen = new Set();
  const push = (secid) => {
    if (!secid || seen.has(secid)) return;
    seen.add(secid);
    secids.push(secid);
  };
  // 当前持仓优先，其次按最近成交。下方 mapLimit 限制并发，不能按排序遗漏持仓。
  for (const secid of Object.keys(account.positions)) push(secid);
  for (const t of [...account.trades].reverse()) push(t && t.secid);
  const base = {
    initial: paperLedger.round2(account.initial),
    injected,
    principal: paperLedger.round2(account.initial + injected),
    days: limit,
    asOf: Date.now(),
    secids,
  };
  if (!account.trades.length) {
    return {
      ok: true, ...base, rows: [], empty: true, startDate: '', endDate: shanghaiToday(),
      todayFlow: 0, missing: [], estimated: false, truncated: false, costValue: null, marketValue: null,
    };
  }
  const key = `paperpnl:${user.id}:${shanghaiToday()}:${account.updatedAt || 0}:${account.trades.length}:${(account.capital.events || []).length}:${loadCorporateEvents().length}:${limit}`;
  const pnl = await cached(key, 60000, async () => {
    const barsBySecid = {};
    const sources = {};
    await mapLimit(secids, 3, async (secid) => {
      try {
        const k = await getKline(secid, 101, limit, 0);
        barsBySecid[secid] = (k && k.candles) || [];
        sources[secid] = k?.source || null;
      } catch {
        barsBySecid[secid] = [];
      }
    });
    const calc = paperLedger.reconstructDailyPnl({
      account, barsBySecid, days: limit, today: shanghaiToday(),
      // v2.12.0：除权日现金分红入账 + 送转股调整；费率用后台可配的口径
      dividends: loadCorporateEvents(),
      fees: loadPaperConfig().fees,
    });
    return { ok: true, ...base, ...calc, sources };
  });
  // 快照可独立补齐，比较结果不随日线缓存。
  return { ...pnl, audit: auditEquity(account, pnl, shanghaiToday()) };
}

/* ---------------------------------------------------------
   排行榜：点某个用户看具体持仓（v2.11.0）
   ---------------------------------------------------------
   只返回模拟盘汇总 + 完整持仓 + 已实现，不透出 userId / IP / 交易备注 / 成交流水；
   被排行榜黑名单隐藏的账户，对别人 404（自己仍可看）。
   --------------------------------------------------------- */
async function getPaperRankingDetail(username, viewer) {
  if (!viewer) throw Object.assign(new Error('未登录'), { status: 401 });
  const name = String(username || '').trim();
  if (!name) throw Object.assign(new Error('缺少用户名'), { status: 400 });
  const users = loadUsers().users || [];
  const user = users.find((u) => String(u.username || '').toLowerCase() === name.toLowerCase());
  if (!user) throw Object.assign(new Error('用户不存在'), { status: 404 });
  const config = loadPaperConfig();
  if (config.hiddenUserIds.includes(user.id) && viewer.id !== user.id) {
    throw Object.assign(new Error('该账户未公开'), { status: 404 });
  }
  const account = getPaperAccount(user);
  const secids = Object.keys(account.positions || {});
  let quotes = [];
  if (secids.length) {
    try { quotes = await fetchQuoteList(secids, 'stock'); } catch { quotes = []; }
  }
  const qmap = new Map((quotes || []).map((q) => [q.secid, q]));
  const totals = paperLedger.accountTotals(account, qmap);
  const today = shanghaiToday();
  const period = paperAuto.periodStats({ account, totalNow: totals.total, todayKey: today });
  // v2.12.0：详情里也带复盘指标（胜率/盈亏比/回撤/集中度）和周期收益，同样不透出成交明细
  const review = paperAuto.reviewMetrics({
    account, totalNow: totals.total, positions: totals.positions, todayKey: today,
  });
  return {
    ok: true,
    username: user.username,
    isSelf: viewer.id === user.id,
    initial: totals.initial,
    injected: totals.injected,
    principal: totals.principal,
    cash: totals.cash,
    marketValue: totals.marketValue,
    costValue: totals.costValue,
    total: totals.total,
    profit: totals.profit,
    profitPct: totals.profitPct,
    positionProfit: totals.positionProfit,
    realizedProfit: totals.realizedProfit,
    positionCount: totals.positions.length,
    positions: totals.positions,
    realized: paperLedger.realizedRows(account, qmap),
    periods: period,
    review: {
      trades: review.trades,
      sells: review.sells,
      winRate: review.winRate,
      payoffRatio: review.payoffRatio,
      profitFactor: review.profitFactor,
      mdd: review.mdd,
      topWeight: review.topWeight,
      topName: review.topName,
      avgHoldDays: review.avgHoldDays,
      realizedTotal: review.realizedTotal,
    },
    followers: (account.followers || []).length,
    activeOrders: (account.orders || []).filter((o) => o.status === 'pending' || o.status === 'partial').length,
    conditions: (account.conditions || []).filter((c) => c.status === 'active').length,
    plans: (account.plans || []).filter((p) => p.status === 'active').length,
    anyPrevClose: totals.anyPrevClose,
    updatedAt: account.updatedAt,
    rules: paperRules(loadPaperConfig()),
    asOf: Date.now(),
  };
}

/* ---------------------------------------------------------
   后台「增量资金」（v2.11.0）
   ---------------------------------------------------------
   给全部（或仅已有模拟记录的）账户各加等额资金：
   - 现金 +amount，初始资金不动，本金改为 initial + 累计追加；
   - 累计盈亏不会被抬高（加钱当天盈亏不变，收益率分母同步变大）；
   - 同一 batchId 重复提交直接返回原批次，不会重复加钱；
   - 写操作与下单共用串行队列，避免加钱时被并发成交覆盖。
   --------------------------------------------------------- */
const PAPER_CAPITAL_MIN = 1000;
const PAPER_CAPITAL_MAX = 100000000;

async function injectPaperCapital(payload = {}) {
  const amount = paperLedger.round2(payload.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error('增量资金必须大于 0'), { status: 400 });
  if (amount < PAPER_CAPITAL_MIN) throw Object.assign(new Error(`每次给每个账户至少追加 ${PAPER_CAPITAL_MIN} 元`), { status: 400 });
  if (amount > PAPER_CAPITAL_MAX) throw Object.assign(new Error('单次增量资金不能超过 1 亿元'), { status: 400 });
  const note = String(payload.note || '').slice(0, 60);
  const onlyTraded = payload.onlyTraded === true || payload.onlyTraded === 'true';
  const by = String(payload.by || '').slice(0, 40);
  const requestedId = String(payload.batchId || '').trim().slice(0, 64);
  const batchId = requestedId || `cap-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  return withPaperLock(() => {
    const config = loadPaperConfig(true);
    const guard = paperWriteGuard();
    if (guard || readLocalRole()?.role === 'standby') throw guard || Object.assign(new Error('备用实例禁止加资'),{status:503});
    const hash = value => crypto.createHash('sha256').update(value).digest('hex');
    // 批次目标在首笔写入前落盘。进程意外中断时，以逐户流水中的批次号补齐未完成账户。
    let job = dataStore.paper.job(batchId);
    const existed = job?.result || (config.capitalBatches || []).find(b => b.batchId === batchId);
    if (job && (job.amount !== amount || job.onlyTraded !== onlyTraded || job.note !== note)) {
      throw Object.assign(new Error('批次号已用于其他参数，请重新预览'), { status:409 });
    }
    if (existed && !existed.failed && !existed.pending) return { ok:true, duplicate:true, ...existed };
    if (existed && !job) throw Object.assign(new Error('批次记录缺失，请先核对逐户流水'),{status:409});
    const users = loadUsers().users || [];
    const byId = new Map(users.map(u => [u.id,u]));
    if (!job) {
      const targets = users.filter(u => {
        if (!onlyTraded) return true;
        const a = dataStore.loadUserExtra(u.id,'paper',null);
        return a && (a.trades?.length || Object.keys(a.positions || {}).length);
      }).map(u => ({ id:u.id, username:u.username }));
      const signature = hash(JSON.stringify([amount,onlyTraded,targets]));
      if (payload.preview) return { ok:true, preview:true, signature, users:targets.length,
        skipped:users.length-targets.length, total:paperLedger.round2(amount*targets.length), targets };
      if (payload.signature && signature !== payload.signature) {
        throw Object.assign(new Error('目标账户发生变化，请重新预览'),{status:409});
      }
      job = { targets, signature, amount, onlyTraded, note, at:Date.now(), by, batchId, done:[] };
      // 把入口也先写入批次列表。即使首笔到账后进程退出，管理员重开页面仍能找到原批次。
      const pending = { batchId, at:job.at, amount, users:0, total:0, note, by, onlyTraded, pending:true };
      savePaperConfig({ capitalBatches: [...config.capitalBatches, pending].slice(-20) },job);
    }
    if (payload.preview) return { ok:true, preview:true, signature:job.signature, users:job.targets.length,
      total:paperLedger.round2(amount*job.targets.length), targets:job.targets, resumed:true };
    const done = new Set(job.done);
    const failures = [];
    for (const target of job.targets) {
      if (done.has(target.id)) continue;
      try {
        const u = byId.get(target.id);
        if (!u) throw new Error('账户已移除');
        const account = getPaperAccount(u);
        if (!account.capital.events.some(e => e.batchId === batchId)) {
          const res = paperLedger.applyCapitalInjection(account, { amount, at:job.at, note, by:job.by, batchId });
          if (res.error) throw new Error(res.error.message);
          // 追加资金只变更现金、本金与流水。历史快照和成交按原值保存，周期收益读取时扣除入金。
          const raw = dataStore.loadUserExtra(u.id, 'paper', null);
          if (raw) {
            const { cash, capital, equityCloseFrom, updatedAt } = res.account;
            dataStore.saveUserExtra(u.id, 'paper', { ...raw, cash, capital, equityCloseFrom, updatedAt });
          } else savePaperAccount(u, res.account);
        }
        done.add(u.id);
      } catch (err) {
        failures.push({ username:target.username, reason:err.message });
      }
    }
    const batch = { batchId, at:job.at, amount, users:done.size, total:paperLedger.round2(amount*done.size),
      note, by:job.by, onlyTraded, failed:failures.length, failures };
    job.done = [...done];
    job.result = batch;
    savePaperConfig({ capitalBatches: [...config.capitalBatches.filter(b=>b.batchId!==batchId), batch].slice(-20) },job);
    return { ok:true, duplicate:false, ...batch };
  });
}

/* =========================================================
   自选基金盈亏曲线：净值/收盘价序列（v2.8.0）
   ---------------------------------------------------------
   前端只把「有持仓的基金」传进来（最多 12 只），服务端按
   code 缓存 6 小时；单只失败进 missing，不影响其它基金。
   ========================================================= */
const FUND_PNL_MAX = 12;

/** 序列 → 近1日 / 近1月 / 今年至今 / 近1年 涨跌幅（%），日期以序列最后一个净值为基准 */
function periodReturnsFromSeries(points) {
  const rows = (points || []).filter(
    (p) => p && /^\d{4}-\d{2}-\d{2}/.test(String(p.d)) && Number.isFinite(Number(p.c)) && Number(p.c) > 0,
  );
  if (!rows.length) return { d1: null, m1: null, ytd: null, y1: null };
  const at = (p) => new Date(`${String(p.d).slice(0, 10)}T00:00:00+08:00`).getTime();
  const last = rows[rows.length - 1];
  const lastDate = at(last);
  const prev = rows.length > 1 ? rows[rows.length - 2] : null;
  const pickBefore = (target) => {
    let pick = null;
    for (const p of rows) {
      if (at(p) <= target) pick = p;
      else break;
    }
    return pick;
  };
  const pct = (base) => (base && Number(base.c) > 0
    ? Math.round(((Number(last.c) - Number(base.c)) / Number(base.c)) * 10000) / 100
    : null);
  const monthAgo = new Date(lastDate);
  monthAgo.setMonth(monthAgo.getMonth() - 1);
  const yearAgo = new Date(lastDate);
  yearAgo.setFullYear(yearAgo.getFullYear() - 1);
  const yearStart = new Date(`${String(last.d).slice(0, 4)}-01-01T00:00:00+08:00`).getTime();
  return {
    d1: pct(prev),
    m1: pct(pickBefore(monthAgo.getTime())),
    ytd: pct(pickBefore(yearStart)),
    y1: pct(pickBefore(yearAgo.getTime())),
  };
}

async function getFundPnlSeries(codes, days = 400, options = {}) {
  const list = [...new Set((Array.isArray(codes) ? codes : []).map((c) => String(c || '').trim()).filter(Boolean))];
  if (list.length > FUND_PNL_MAX) {
    throw Object.assign(new Error(`一次最多统计 ${FUND_PNL_MAX} 只基金`), { status: 400 });
  }
  // v2.10.0：盈亏日历要看到更长的历史（最多 ~2 年），跨度上限从 500 放宽到 800，
  // 单只基金按 span 缓存 6 小时，第二次打开走缓存。
  const span = Math.max(30, Math.min(800, Number(days) || 400));
  const indexSecid = options.index === false ? '' : String(options.index || '1.000001');
  if (!list.length) return { ok: true, items: [], index: null, missing: [], updatedAt: Date.now() };
  const results = await mapLimit(list, 2, async (code) => {
    try {
      const type = isEtfLike(code, '') ? 'etf' : 'open';
      const ttl = options.strategy ? 10 * 60 * 1000 : 6 * 3600 * 1000;
      const phase = options.strategy && type === 'etf' ? ':' + dailyPhase(shanghaiToday(), Date.now()) : '';
      const row = await cached(`fundpnl:${type}:${code}:${span}:${ttl}${phase}`, ttl, async () => {
        if (type === 'etf') {
          const secid = fundSecid(code);
          if (!secid) return null;
          const kline = await getKline(secid, 101, Math.min(900, span + 40));
          if (options.strategy && kline?.stale) return null;
          const candles = (kline?.candles || []).filter(c =>
            !options.strategy || isFinalEtfBar(String(c.d).slice(0, 10), kline.updatedAt));
          // 训练标签和技术指标使用同一次请求的已收盘日线。公开的盈亏接口仍只给价格。
          const points = candles
            .map((c) => ({ d: String(c.d).slice(0, 10), c: num(c.c) }))
            .filter((x) => Number.isFinite(x.c) && x.c > 0);
          return points.length ? { code, type, name: kline?.name || '', points,
            ...(options.strategy ? { candles } : {}) } : null;
        }
        const pages = Math.min(48, Math.max(2, Math.ceil((span + 20) / 20)));
        const navRows = await fetchFundNav(code, pages);
        const points = navRows
          .slice()
          .reverse()
          .map((r) => ({ d: String(r.FSRQ || ''), c: num(r.DWJZ), pct: fundRate(r.JZZZL) }))
          .filter((x) => Number.isFinite(x.c) && x.c > 0);
        return points.length ? { code, type, name: '', points, source: navRows[0]?.source || 'eastmoney' } : null;
      });
      if (options.strategy && row?.stale) return null;
      return row && Array.isArray(row.points) && row.points.length ? row : null;
    } catch {
      return null;
    }
  });
  const items = [];
  const missing = [];
  list.forEach((code, i) => {
    const row = results[i];
    if (!row) { missing.push(code); return; }
    items.push({ ...row, periods: periodReturnsFromSeries(row.points) });
  });
  // v2.10.0：组合收益要跟上证指数画在同一张图里，指数日线在这里一起返回（多一次 K 线请求，按 3 分钟缓存）
  let index = null;
  if (indexSecid) {
    try {
      const kline = await getKline(indexSecid, 101, Math.min(900, span + 40));
      const points = ((kline && kline.candles) || [])
        .map((c) => ({ d: String(c.d).slice(0, 10), c: num(c.c) }))
        .filter((x) => Number.isFinite(x.c) && x.c > 0);
      if (points.length) {
        index = { code: indexSecid, name: (kline && kline.name) || '上证指数', points };
      }
    } catch { /* 指数取不到时前端只画组合曲线 */ }
  }
  return { ok: true, items, index, missing, updatedAt: Date.now() };
}

/* ---------------------------------------------------------
   组合体检（v2.24.0）：集中度 / 相关性 / 回撤归因
   ---------------------------------------------------------
   数据全部来自现成接口：持仓（loadPortfolio）+ 最新报价与名称（getFundWatch）
   + 净值序列（getFundPnlSeries，上限 12 只）。计算在 src/services/portfolio-health.js，
   这里只负责取数，保证「体检」不会因为某只基金净值缺失而整块失败。
   --------------------------------------------------------- */
const { computeHealth } = require('./src/services/portfolio-health');

async function getPortfolioHealth(user, { days = 60 } = {}) {
  const port = loadPortfolio(user) || {};
  const holdings = Object.entries(port.holdings || {})
    .map(([code, h]) => ({
      code: String(code),
      shares: Number(h && h.shares) || 0,
      cost: Number(h && h.cost) || 0,
    }))
    .filter((h) => h.shares > 0);
  if (!holdings.length) {
    return { ok: true, empty: true, reason: '还没有录入持仓份额：在「自选基金」表格里点「仓」填写份额与成本', holdings: [] };
  }
  let items = [];
  try {
    const w = await getFundWatch(holdings.map((h) => h.code), 'balanced');
    items = (w && w.items) || [];
  } catch { /* 报价取不到就用成本价近似市值，体检仍可给出相关性 */ }
  const info = new Map(items.map((i) => [String(i.code), i]));
  const rows = holdings.map((h) => {
    const it = info.get(h.code) || {};
    const rawPrice = Number(it.price);
    const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : (h.cost > 0 ? h.cost : null);
    return {
      ...h,
      name: it.name || h.code,
      price,
      marketValue: price === null ? null : price * h.shares,
      weight: null,
    };
  });
  const totalMv = rows.reduce((s, r) => s + (r.marketValue || 0), 0);
  for (const r of rows) r.weight = totalMv > 0 && r.marketValue ? (r.marketValue / totalMv) * 100 : 0;

  // getFundPnlSeries 上限 12 只：按市值取前 12，其余在结果里注明
  const top = rows.slice().sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0)).slice(0, 12);
  let series = null;
  try {
    series = await getFundPnlSeries(top.map((r) => r.code), Math.max(90, Math.min(400, Number(days) + 80)), { index: false });
  } catch {
    series = null;
  }
  const seriesByCode = new Map(((series && series.items) || []).map((it) => [String(it.code), it.points || []]));
  // v2.33.0：把「全组合权重」一起传进去，集中度不再只在前 12 只里重归一
  const weightMap = {};
  for (const r of rows) if (r.weight > 0) weightMap[r.code] = r.weight;
  const out = computeHealth({ holdings: top, seriesByCode, days, fullWeights: weightMap });
  out.truncated = rows.length > top.length ? rows.length - top.length : 0;
  out.missingSeries = top.filter((r) => !seriesByCode.has(r.code)).map((r) => ({ code: r.code, name: r.name }));
  // v2.33.0：行业暴露（基金前十大重仓 → 行业，权重按「基金权重 × 个股占净值比」穿透）
  out.industry = await fundIndustryExposure(rows);
  return out;
}

/**
 * 持仓体检的行业暴露（v2.33.0）
 *
 * 数据来源全部是已有缓存：基金重仓 profile（6 小时）与 industry 缓存，取不到就返回 null，
 * 页面显示「暂不可用」，不拿名称关键词冒充行业分类。
 * 口径：某行业暴露 = Σ(该基金权重% × 该股占净值比%) / 100，未穿透部分单列。
 */
async function fundIndustryExposure(rows) {
  try {
    const funds = (rows || []).filter((r) => (r.marketValue || 0) > 0).slice(0, 12);
    if (!funds.length) return null;
    const totalW = rows.reduce((s, r) => s + (r.marketValue || 0), 0) || 1;
    const profiles = await mapLimit(funds, 4, async (row) => {
      try {
        return { row, profile: await fetchFundHoldingsProfile(row.code) };
      } catch {
        return { row, profile: null };
      }
    });
    const lookups = [];
    for (const { profile } of profiles) {
      for (const s of (profile && profile.stocks) || []) {
        const market = String(s.market || '0') === '1' ? '1' : '0';
        lookups.push({ secid: `${market}.${s.code}`, code: s.code });
      }
    }
    if (!lookups.length) return null;
    let nameOf = {};
    try {
      nameOf = await industryBook.lookup(lookups);
    } catch { nameOf = {}; }
    const byIndustry = new Map();
    let covered = 0;
    for (const { row, profile } of profiles) {
      const fundW = ((row.marketValue || 0) / totalW) * 100;
      for (const s of (profile && profile.stocks) || []) {
        const market = String(s.market || '0') === '1' ? '1' : '0';
        const ind = nameOf[`${market}.${s.code}`] || '未分类';
        const w = (fundW * (Number(s.weight) || 0)) / 100;
        if (!(w > 0)) continue;
        byIndustry.set(ind, (byIndustry.get(ind) || 0) + w);
        covered += w;
      }
    }
    if (!byIndustry.size) return null;
    const items = [...byIndustry.entries()]
      .map(([name, weight]) => ({ name, weight: round(weight, 2) }))
      .sort((a, b) => b.weight - a.weight);
    return {
      items: items.slice(0, 12),
      coveredPct: round(covered, 2),
      untrackedPct: round(Math.max(0, 100 - covered), 2),
      funds: profiles.filter((p) => p.profile).length,
      note: '按各基金最新季报前十大重仓穿透估算，不是完整持仓；未披露或未归类的部分单独计入「未穿透」。',
    };
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------
   每日市场快照归档（v2.24.0）
   ---------------------------------------------------------
   收盘后（15:05 起）把当天「作战总览 + 主线板块 + 涨跌分布 + 连板」归一化落一份
   data/daily-archive/YYYY-MM-DD.json，保留 30 天。目的：板块/情绪/涨停池没有免费历史接口，
   先自己攒数据，以后要扩回测才有底料。归档失败只记日志，不影响任何页面与推送。
   --------------------------------------------------------- */
const { createDailyArchive } = require('./src/services/daily-archive');

async function collectDailySnapshot() {
  const out = { version: VERSION, capturedAt: Date.now() };
  const safe = async (key, fn) => {
    try {
      out[key] = await fn();
    } catch (err) {
      out[key] = { error: String((err && err.message) || err) };
    }
  };
  await safe('battle', async () => {
    const b = await getBattle();
    return {
      date: b.date || '',
      dateKey: b.dateKey || '',
      indices: (b.indices || []).map((x) => ({
        code: x.code, name: x.name, price: x.price, pct: x.pct, amountYi: x.amountYi,
      })),
      totalAmountYi: b.totalAmountYi === undefined ? null : b.totalAmountYi,
      breadth: b.breadth || null,
      // v2.33.0：getBattle 返回的是 { temp: { score, label, tone } }，
      // 以前这里读 b.tempLabel（永远 undefined）导致归档里情绪标签恒为空。
      temp: b.temp === undefined ? null : b.temp,
      tempLabel: (b.temp && b.temp.label) || b.tempLabel || '',
      tempScore: b.temp && Number.isFinite(Number(b.temp.score)) ? Number(b.temp.score) : null,
      kpis: (b.kpis || []).map((k) => ({ key: k.key, label: k.label, value: k.value, unit: k.unit, sub: k.sub })),
      // 池子的总量直接取 battle 里的汇总（比 ladder 更可靠）
      pools: b.pools ? {
        ztTotal: b.pools.ztTotal, zbTotal: b.pools.zbTotal, dtTotal: b.pools.dtTotal,
        maxBoards: b.pools.maxBoards, breakRate: b.pools.breakRate,
      } : null,
    };
  });
  await safe('sectors', async () => {
    const s = await getSectorConfirm();
    const top = (s.items || [])
      .slice()
      .sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0))
      .slice(0, 15)
      .map((x) => ({
        code: x.code, name: x.name, type: x.type,
        score: x.score, status: (x.status && (x.status.label || x.status.key)) || '',
        pct: x.pct, mainYi: x.mainYi,
      }));
    return { summary: s.summary || null, top };
  });
  await safe('distribution', () => getChinaDistribution());
  await safe('ladder', async () => {
    const l = await getLadder();
    const st = l.stats || {};
    // v2.33.0：getLadder 把总量放在 stats.{zt,zb,dt}，以前读 l.zt.total 永远是 null。
    return {
      dateKey: l.dateKey || '',
      maxBoards: l.maxBoards === undefined ? null : l.maxBoards,
      zt: st.zt === undefined ? null : st.zt,
      dt: st.dt === undefined ? null : st.dt,
      zb: st.zb === undefined ? null : st.zb,
      breakRate: st.breakRate === undefined ? null : st.breakRate,
      // 涨停梯队明细（代码/名称/连板/封单），这才是将来回测要的底料
      ztTop: (l.levels || []).flatMap((lv) => (lv.items || []).map((x) => ({
        code: x.code, name: x.name, boards: x.boards,
        sealFundYi: x.sealFundYi === undefined ? null : x.sealFundYi,
        firstSeal: x.firstSeal || '',
      }))).slice(0, 80),
      zbTop: (l.broken || []).slice(0, 60).map((x) => ({ code: x.code, name: x.name, boards: x.boards, sealFundYi: x.sealFundYi === undefined ? null : x.sealFundYi })),
      dtTop: (l.limitDown || []).slice(0, 40).map((x) => ({ code: x.code, name: x.name })),
    };
  });
  // v2.33.0：把交易日键提到顶层，归档器据此归键（周末/节假日不会写出新文件）
  out.dateKey = (out.battle && out.battle.dateKey) || (out.ladder && out.ladder.dateKey) || '';
  return out;
}

const dailyArchive = createDailyArchive({
  dir: path.join(__dirname, 'data', 'daily-archive'),
  collect: collectDailySnapshot,
  todayKey: shanghaiToday,
  minutesOfDay: () => {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const h = Number((parts.find((p) => p.type === 'hour') || {}).value);
    const m = Number((parts.find((p) => p.type === 'minute') || {}).value);
    return (Number.isFinite(h) ? h * 60 : 0) + (Number.isFinite(m) ? m : 0);
  },
  keepDays: 30,
  logger: console,
});

const deployToNas = createDeployToNas({ rootDir: __dirname, version: VERSION });const deployToImac = createDeployToImac({ rootDir: __dirname, version: VERSION });
const switchover = createSwitchover({ rootDir: __dirname, version: VERSION, deployToNas, deployToImac });

/* ---------------------------------------------------------
   /api/health 扩展（v2.20.0）
   ---------------------------------------------------------
   公网 /api/health 的 instance / switchAt 仅用于探测，不授予任何写入许可。
   每侧都从公网读出「现在是谁在服务、它什么时候变成 active」，不需要读对方文件。
   这里读本地 data/switch/role.json（守卫/代理写的），5 秒缓存；
   文件缺失或损坏一律降级成空值，绝不能因为健康检查抛错。

   注意：/api/health 是**公开**接口（不需要登录），所以只暴露这 4 个字段，
   而且都是「角色标记」级别的信息（不含主机名、路径、账号、库大小）。
   test/security.test.mjs 里有一条「health 只暴露状态与版本」的白名单断言，
   加字段必须同步更新那里 —— 这是故意留的闸门，防止以后往健康检查里塞东西。
   --------------------------------------------------------- */
const ROLE_FILE_FOR_HEALTH = path.join(__dirname, 'data', 'switch', 'role.json');
let healthExtraCache = { at: 0, data: null };
const HEALTH_EXTRA_TTL = 5000;

function healthExtra() {
  const now = Date.now();
  if (healthExtraCache.data && now - healthExtraCache.at < HEALTH_EXTRA_TTL) return healthExtraCache.data;
  const data = { instance: '', role: 'unknown', switchAt: 0, priority: 0 };
  try {
    const raw = JSON.parse(fs.readFileSync(ROLE_FILE_FOR_HEALTH, 'utf8'));
    const inst = String(raw.instance || '').toLowerCase();
    data.instance = inst === 'imac' || inst === 'nas' ? inst : '';
    data.role = ['active', 'standby', 'unknown'].includes(String(raw.role || '').toLowerCase())
      ? String(raw.role).toLowerCase()
      : 'unknown';
    data.switchAt = Number(raw.switchAt) > 0 ? Math.round(Number(raw.switchAt)) : 0;
    data.priority = Number.isFinite(Number(raw.priority)) && Number(raw.priority) >= 0 ? Math.round(Number(raw.priority)) : 0;
  } catch { /* 没有 role.json（还没装守卫）时保持 unknown，老版本兼容 */ }
  healthExtraCache = { at: now, data };
  return data;
}

/* v2.10.0：基金页新增子页的取数服务（涨跌分布 / 板块总览 / 场外基金榜 / 当日组合分时） */
const fundAnalytics = require('./src/services/fund-analytics').createFundAnalytics({
  cached,
  mapLimit,
  round,
  num,
  today: shanghaiToday,
  fundBaseName,
  getKline,
  fetchEastmoneyTrends,
  getIntraday,
  getEtfUniverse,
  getEtfFlow,
  getAllEquityFunds,
  fetchFundHoldingsProfile,
  fetchFundStockRatio,
  estimateFromProfile,
  fundSecid,
  classifyFundSector,
  isEtfLike,
  fundEstimateRoute,
  STOCK_FUND_TYPES,
});

function scanSummary(s) {
  if (!s || s.standby) return { detail:s?.standby ? '备用主机' : '无启用账户' };
  const missed = Math.max(0, (s.requested || 0) - (s.received || 0));
  const failures = (s.errors||0)+(s.failed||0)+(s.sourceErrors||0);
  return {
    detail: s.error ? '轮次中断' : '已查 '+s.checked+'/'+s.owners+' 户 · 缺报 '+missed
      + (s.rules!=null ? ' · 规则 '+s.rules+' · 待轮转 '+s.deferred+' · 触发 '+s.triggered : ' · 成交 '+s.trades),
    error: s.error ? '轮次执行失败' : failures ? failures+' 项获取或处理失败' : '',
  };
}

const paperQuantDeps = {
  users: () => loadUsers().users || [], isAdmin: isAdminUser, portfolio: loadPortfolio,
  accountOf: getPaperAccount, save: savePaperAccount, lock: withPaperLock,
  industries: resolvePaperIndustries, quotesFor: paperQuotes, historyFor: (id, days = 120) => getKline(id, 101, days),
  config: loadPaperConfig, holidaysOf: loadPaperHolidays, corporateOf: loadCorporateEvents,
  limitRatio: paperLimitRatio, slippage: paperSlippageBpsOf,
  writable: () => {
    const role = readLocalRole();
    if (role) return role.role === 'active';
    const side = detectSelfSide({ dir: __dirname, existsSync: fs.existsSync });
    // 已配置双机的环境必须能确认本机是主机。独立开发实例没有角色文件。
    return !process.env.GP_ROLE_FILE && !fs.existsSync(path.join(__dirname, 'data', 'switch', 'role.json'))
      && (side === 'dev' || side === 'unknown');
  },
};
const trendPool = TrendPool.createTrendPool({
  ...paperQuantDeps,
  owner: () => paperQuantDeps.users().find(u=>u.primary && isAdminUser(u)),
  countOf: () => datacenter.sinaStockCount('hs_a'),
  pageOf: page => datacenter.sinaMarketPage(page,100,'symbol',1,'hs_a'),
  read: id => dataStore.loadUserExtra(id,TrendPool.KEY,null),
  write: (id,record) => dataStore.saveUserExtra(id,TrendPool.KEY,record),
});
const paperQuant = createQuantRunner({ ...paperQuantDeps, trendPool });
const paperResearch = createResearch({
  ...paperQuantDeps, timeline: loadWatchTimeline,
  intradayFor: id => getKline(id, 5, 600),
  loadReport: id => dataStore.loadUserExtra(id, 'paper_research', null),
  saveReport: (id, report) => dataStore.saveUserExtra(id, 'paper_research', report),
});

const httpRoutes = createHttpRoutes({
  paperResearch,
  paperQuant,
  taskStatus: () => ({ ...tasks.status(), role: readLocalRole()?.role || (paperStandbyCache.standby?'standby':'本机'),
    version:VERSION, store:STORE_MODE, jobs:paperResearch.jobs(), quality:[...quoteHealth.values()],
    alertScan:alertStatus ? {...alertStatus} : null,
    push: loadPushConfig().lastResult?.at ? { at:loadPushConfig().lastResult.at, ok:!!loadPushConfig().lastResult.ok } : null }),
  grantsFor: id => dataStore.loadUserExtra(id,'admin_scopes',null),
  saveGrants: (id, scopes) => dataStore.saveUserExtra(id,'admin_scopes',scopes),
  capitalDetails: batchId => {
    const job = dataStore.paper.job(batchId);
    if (!job || (job.result && !job.result.failed)) return job;
    const done = new Set(job.done);
    for (const {id} of job.targets) {
      if (done.has(id)) continue;
      const a = dataStore.loadUserExtra(id,'paper',null);
      if (a?.capital?.events?.some(e=>e.batchId===batchId)) done.add(id);
    }
    return {...job,done:[...done]};
  },
  ALLOW_REGISTER,
  FUND_SORT_MAP,
  HOST,
  LOGIN_FAIL_LIMIT,
  LOGIN_FAIL_IP_LIMIT,
  LOGIN_FAIL_WINDOW,
  PORT,
  PUSH_FILE,
  ROLE_RANK,
  SECTOR_PERIODS,
  STATS_FILE,
  STATS_ONLINE_WINDOW,
  STOCK_FUND_TYPES,
  STORE_MODE,
  VERSION,
  accessUrls,
  analyze,
  applySourceConfig,
  clientIp,
  crypto,
  currentUser,
  dataStore,
  datacenter,
  deployToNas,
  deployToImac,
  switchover,
  healthExtra,
  dropSession,
  estimateFundDayPctBatch,
  fetchFundMNFInfo,
  getAlertBox,
  saveAlertBox,
  getPaperAlertBox,
  savePaperAlertBox,
  getFundAlertBox,
  saveFundAlertBox,
  getAlertCenter,
  getArchiveStatus: () => dailyArchive.status(),
  readArchive: (date) => dailyArchive.read(date),
  getPaper,
  getPaperAdminOverview,
  getPaperPnl,
  getPaperRanking,
  getPaperRankingDetail,
  injectPaperCapital,
  getPaperConfig: loadPaperConfig,
  savePaperConfig,
  // v2.10.0：界面模块显隐（基金页哪些子页可见）
  getUiConfig: () => ({ ...loadUiConfig(), etfFlowEnabled: ETF_FLOW_ENABLED }),
  saveUiConfig: (patch) => ({ ...saveUiConfig(patch), etfFlowEnabled: ETF_FLOW_ENABLED }),
  getFundPnlSeries,
  paperTrade,
  resetPaper,
  // v2.12.0：模拟盘自动化（委托/条件单/网格定投/跟单/复盘/分红除权）
  paperSweepAccount,
  paperSeedEquityFor,
  rebuildPaperEquity,
  rebuildAllPaperEquity,
  cancelPaperOrder,
  createPaperCondition,
  cancelPaperCondition,
  createPaperPlan,
  updatePaperPlan,
  deletePaperPlan,
  followPaperUser,
  unfollowPaperUser,
  setPaperAllowFollow,
  getPaperReview,
  paperExportCsv,
  // v2.27.0：改单 / 资金流水 / 交割单 / 持仓导出 / 持仓分析
  replacePaperOrder,
  paperFlowOf,
  paperStatementOf,
  paperExportPositions,
  paperFlow,
  repairPaperFills,
  loadCorporateEvents,
  addCorporateEvent,
  removeCorporateEvent,
  // v2.24.0：休市日清单（节假日）
  loadPaperHolidays,
  savePaperHolidays,
  fetchQuoteList,
  flushStats,
  fs,
  fundAnalytics,
  getAdvice,
  getBattle,
  getChangelog,
  getChinaDistribution,
  getConvertibleBoard,
  getCsi300FundRatio,
  getDailyProxyBoard,
  getEtfFlow,
  getFlow,
  getFundCompare,
  getFundDetail,
  getFundHoldingsHistory,
  getFundMetrics,
  getFundSearch,
  getFundSectorFlow,
  getFundWarnings,
  getFundWatch,
  getHotFunds,
  getIndexCompare,
  getIndexPeriods,
  getIntraday,
  getKline,
  getLadder,
  getMetalsIntraday,
  getMarketTurnover,
  getMoneyMoves,
  getNews,
  getOpenFundFlow,
  getOverview,
  getPortfolioHealth,
  getRank,
  getScreener,
  scoreScreenerStocks,
  getSearch,
  getSectorConfirm,
  getSectorExport,
  getSectorMembers,
  getSectorPeriod,
  getSectors,
  getStock,
  getStockFundDetail,
  getStockFundRank,
  getStockFundSectors,
  getSystemLogs,
  getSystemStatus,
  getTenDay,
  getTimelineData,
  getUSDashboard,
  getUSDistribution,
  getUsMinutes,
  getWatchlist,
  hashPassword,
  invalidateUserSessions,
  inviteMatches,
  isSuperUser,
  issueSession,
  lanAddresses,
  lastDateKeys,
  listPortfolioHistory,
  // v2.10.3：持仓回收站（删除的持仓留档 / 按原值恢复）
  listHoldingTrash,
  restoreHoldingTrash,
  // v2.10.4：按删除时的 TAB 快照整组恢复
  restoreHoldingTab,
  // v2.10.5：按「被删的那个 TAB」汇总的删除历史
  listDeletionEvents,
  restoreDeletionEvent,
  loadPortfolio,
  // v2.10.0：多份持仓组合
  mutatePortfolioGroup,
  publicPortfolioList,
  loadUsers,
  loginFails,
  loginKey,
  loginKeyIp,
  pruneLoginFails,
  logsStore,
  restorePortfolioSnapshot,
  num,
  portfolioRevOf,
  probeSource,
  publicUser,
  recordLoginEvent,
  recordPortfolioWrite,
  recordViewPing,
  registerAllowed,
  requireAdmin,
  requireSuper,
  resolveFundTodayPct,
  roleOf,
  runSource,
  sanitizePortfolio,
  savePortfolio,
  saveUsers,
  shanghaiToday,
  sourceStatus,
  statsDateKey,
  statsForDayUser,
  statsStore,
  strategyLog,
  topIpOf,
  transferPortfolio,
  userDataFile,
  userStatsSummary,
  verifyPassword,
  verifyPasswordAsync,
});
const { handleAuth, handleAdmin, handleApi } = httpRoutes;

/* ---------------------------------------------------------
   管理员接口：用户与权限、系统（NAS）状态、版本履历
   --------------------------------------------------------- */
function shellOut(cmd, timeout = 6000) {
  return new Promise((resolve) => {
    try {
      exec(cmd, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        resolve(String(stdout || '').trim());
      });
    } catch {
      resolve('');
    }
  });
}

/* ---------------------------------------------------------
   系统状态 / 系统日志（v2.24.0：跟随当前线上侧 NAS / iMac）
   ---------------------------------------------------------
   线上可能在两种机器上，同一页后台必须跟着切：
     - NAS（192.168.31.175）：裸 systemd。服务 gp-terminal / gp-tunnel；
       定时器 gp-failover / gp-snapshot / gp-data-backup；备份在 /data/backup/gp-data；
     - iMac（192.168.31.59）：Docker + launchd。容器 gp-terminal；任务 com.gp.*；备份在 ~/gp/backup。
   取数方式按「这台后台自己跑在哪」分三种：
     - Windows 开发机：用部署私钥 SSH 到当前线上那一侧（和推送部署共用同一套凭据）；
     - 线上后台自己就是那一侧：直接跑本地命令（NAS 是 root；iMac 容器没有宿主机权限，
       改读 com.gp.status 每 60 秒写的 data/host-status.json）；
     - 判断不出 / 本机是备机：显示本机自述并说明原因，绝不拿 iMac 的数据冒充线上。
   线上侧判定顺序：本机 data/switch/role.json（自己的角色最权威）→ 公网 /api/health 的
   instance → 最近一次切换记录的目标侧；10 秒缓存，切换完成后自动反映到本页。
   纯逻辑（判定 / 命令 / 解析）在 src/lib/side-status.js，便于单测。
   --------------------------------------------------------- */
const sideStatus = require('./src/lib/side-status');
const {
  sideLabel, sideHost, detectSelfSide, readLocalRoleFrom, resolveActiveSideFrom,
  nasFactsCommand, parseNasFacts, imacFactsCommand, parseImacFacts,
  mergeStats, statusNote, pickLogSource, logSources, logCommand,
} = sideStatus;

/** 本机 data/switch/role.json（守卫写的角色文件；Windows 开发机上没有） */
function readLocalRole() {
  const file = process.env.GP_ROLE_FILE || path.join(__dirname, 'data', 'switch', 'role.json');
  try {
    return readLocalRoleFrom(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

let activeSideCache = { at: 0, data: null };

/**
 * 现在线上是哪一侧（本机 role → 公网 health → 最近切换记录；10 秒缓存）。
 * 注意：公网探测有 8 秒缓存、失败也会缓存，不会把状态页拖慢。
 */
async function resolveActiveSide({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && activeSideCache.data && now - activeSideCache.at < sideStatus.TTL.activeSide) return activeSideCache.data;
  const selfSide = detectSelfSide({ dir: __dirname, existsSync: fs.existsSync });
  const localRole = readLocalRole();
  let publicInstance = '';
  try {
    const pub = await switchover._internals.probePublic({ force: fresh });
    publicInstance = pub && pub.instance ? String(pub.instance) : '';
  } catch {
    publicInstance = '';
  }
  let lastSwitch = null;
  try {
    const snap = switchover.snapshot();
    lastSwitch = (snap && snap.last) || null;
  } catch {
    lastSwitch = null;
  }
  const data = { ...resolveActiveSideFrom({ selfSide, localRole, publicInstance, lastSwitch }), selfSide };
  activeSideCache = { at: now, data };
  return data;
}

/**
 * 读 iMac 宿主机状态文件（v2.18.0）
 * ---------------------------------------------------------
 * iMac 上的 LaunchAgent com.gp.status 每 60 秒写 ~/gp/data/host-status.json；
 * 容器把 ~/gp/data 挂到 /app/data，所以线上后台（linux）直接读文件即可看到宿主机。
 * Windows 本机后台仍然优先 SSH；只有在显式设置 GP_HOST_STATUS_FILE 时才读文件。
 */
function readHostStatusFile() {
  const file = process.env.GP_HOST_STATUS_FILE || path.join(__dirname, 'data', 'host-status.json');
  if (process.platform === 'win32' && !process.env.GP_HOST_STATUS_FILE) return null;
  try {
    const st = fs.statSync(file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || data.schema !== 1) return null;
    const checkedAt = Number(data.checkedAt) || st.mtimeMs;
    const ageSec = Math.max(0, Math.round((Date.now() - checkedAt) / 1000));
    const out = {
      ...data,
      source: 'imac',
      reachable: true,
      fromStatusFile: true,
      fetchMode: 'status-file',
      statusAgeSec: ageSec,
      checkedAt,
    };
    if (!out.version) out.version = VERSION;
    if (!out.stats || typeof out.stats !== 'object') {
      out.stats = { mode: '', fileBytes: 0, dbBytes: 0, statsJsonBytes: 0, days: null };
    }
    if (ageSec > 10 * 60) {
      out.stale = true;
      out.note = `宿主机状态文件已 ${Math.round(ageSec / 60)} 分钟未更新，com.gp.status 可能没在跑；下面是最后一次写入的状态。${out.note ? ` ${out.note}` : ''}`;
    }
    return out;
  } catch {
    return null;
  }
}

/* ---------------- 两侧事实（同一套结构，前端与日志页共用） ---------------- */

let imacSystemCache = { at: 0, data: null };
let nasSystemCache = { at: 0, data: null };

/** iMac 侧（开发机后台走 SSH；iMac 容器内由 readHostStatusFile 负责，不走这里） */
async function imacSystemStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && imacSystemCache.data && now - imacSystemCache.at < sideStatus.TTL.sideFacts) return imacSystemCache.data;
  const res = await deployToImac.exec(imacFactsCommand(), { timeoutMs: 30000 });
  const out = String(res.output || '');
  const data = /SYS_END/.test(out)
    ? { ...parseImacFacts(out, { host: sideHost('imac'), now }), fetchMode: 'ssh' }
    : {
      source: 'imac',
      host: sideHost('imac'),
      hostLabel: `iMac（${sideHost('imac')}）`,
      reachable: false,
      platform: 'darwin（iMac / Docker）',
      services: {},
      timers: {},
      disk: '',
      backups: [],
      stats: {},
      message: `无法连接 iMac（${res.timedOut ? 'SSH 超时' : 'SSH 失败'}）`,
      checkedAt: now,
      fetchMode: 'ssh',
    };
  imacSystemCache = { at: now, data };
  return data;
}

/** NAS 侧：线上后台自己就是 NAS 时走本地命令（systemd 可读），开发机后台走 SSH */
async function nasSystemStatus({ self = false, force = false } = {}) {
  const now = Date.now();
  if (!force && nasSystemCache.data && now - nasSystemCache.at < sideStatus.TTL.sideFacts) return nasSystemCache.data;
  const cmd = nasFactsCommand();
  const res = self
    ? { ok: true, output: await shellOut(cmd, 20000), timedOut: false }
    : await deployToNas.exec(cmd, { timeoutMs: 30000 });
  const out = String(res.output || '');
  const data = /SYS_END/.test(out)
    ? { ...parseNasFacts(out, { host: sideHost('nas'), now }), fetchMode: self ? 'self-command' : 'ssh' }
    : {
      source: 'nas',
      host: sideHost('nas'),
      hostLabel: `NAS（${sideHost('nas')}）`,
      reachable: false,
      platform: 'linux（NAS systemd）',
      services: {},
      timers: {},
      disk: '',
      backups: [],
      stats: {},
      message: `无法连接 NAS（${res.timedOut ? 'SSH 超时' : 'SSH 失败'}）`,
      checkedAt: now,
      fetchMode: self ? 'self-command' : 'ssh',
    };
  nasSystemCache = { at: now, data };
  return data;
}

/** 本机自述：进程版本 / uptime / 本机磁盘 / 统计口径（不含对端信息） */
function localSystemStatus() {
  const selfSide = detectSelfSide({ dir: __dirname, existsSync: fs.existsSync });
  const status = {
    source: 'self',
    fetchMode: 'local',
    selfSide,
    platform: process.platform,
    version: VERSION,
    uptime: Math.round(process.uptime()),
    repo: 'https://github.com/ufomhb/GP_Software',
    services: {},
    timers: {},
    disk: '',
    backups: [],
    deployedAt: null,
    note: '',
    stats: {
      mode: STORE_MODE,
      days: Object.keys(statsStore.days).length,
      keepDays: STATS_KEEP_DAYS,
      loginLimit: STATS_LOGIN_LIMIT,
      onlineWindowMin: Math.round(STATS_ONLINE_WINDOW / 60000),
      dbBytes: 0,
      statsJsonBytes: 0,
      fileBytes: 0,
    },
  };
  try {
    status.deployedAt = fs.statSync(path.join(__dirname, 'server.js')).mtime.toISOString();
  } catch {
    status.deployedAt = null;
  }
  try {
    status.stats.statsJsonBytes = fs.statSync(STATS_FILE).size;
  } catch { status.stats.statsJsonBytes = 0; }
  try {
    if (STORE_MODE === 'sqlite' && dataStore.DB_FILE) status.stats.dbBytes = fs.statSync(dataStore.DB_FILE).size;
  } catch { /* 库还没建 */ }
  status.stats.fileBytes = status.stats.mode === 'sqlite' ? (status.stats.dbBytes || status.stats.statsJsonBytes) : status.stats.statsJsonBytes;

  if (selfSide === 'imac') {
    // iMac 的 Docker 容器：看不到宿主机 launchd / Docker，只能自述当前容器
    status.platform = 'linux（iMac Docker 容器）';
    status.services = { 'gp-terminal（当前容器进程）': 'active' };
    status.note = '后台跑在 iMac 的 Docker 容器里，容器内看不到宿主机 launchd / Docker；宿主机状态由 com.gp.status 每 60 秒写入 data/host-status.json。';
    try {
      const st = fs.statfsSync('/app/data');
      const free = Number(st.bavail) * Number(st.bsize);
      const total = Number(st.blocks) * Number(st.bsize);
      status.disk = `${(free / 1024 ** 3).toFixed(1)} GiB 可用 / ${(total / 1024 ** 3).toFixed(1)} GiB（/app/data）`;
    } catch { /* statfs 不可用时留空 */ }
  } else if (selfSide === 'nas') {
    status.platform = 'linux（NAS systemd）';
    status.services = { 'gp-terminal（当前 systemd 服务）': 'active' };
  }
  return status;
}

/**
 * 取「实际要展示的那一侧」的完整事实；拿不到时返回 null。
 * - 开发机后台：SSH 到当前线上那一侧；
 * - 线上后台自己：只报自己这一侧（对端没有凭据，也不该跨机读；备机页面就显示本机备机状态）；
 * - 未开启远端（测试）：不碰网络。
 */
async function systemSideFacts(side, { selfSide, localOnly, fresh }) {
  if (selfSide === 'dev') {
    if (localOnly) return null;
    if (side === 'nas') return nasSystemStatus({ self: false, force: fresh });
    if (side === 'imac') return imacSystemStatus({ force: fresh });
    return null;
  }
  if (selfSide === 'nas') return nasSystemStatus({ self: true, force: fresh });
  if (selfSide === 'imac') {
    // iMac 容器内：读宿主机每 60 秒写出的状态文件
    return readHostStatusFile();
  }
  return null;
}

/**
 * 系统状态（后台「系统状态 · 运行状态」用）。
 * @param {{ fresh?: boolean }} opts fresh=true 时跳过 10/15 秒缓存（进入页面 / 刚切换完用）
 */
async function getSystemStatus({ fresh = false } = {}) {
  // 测试 / 显式关闭时不连远端，避免测试机去 SSH 线上机器、也不发公网请求
  const localOnly = process.env.GP_IMAC_DISABLE === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
  const selfSide = detectSelfSide({ dir: __dirname, existsSync: fs.existsSync });
  const local = localSystemStatus();

  // 显式指定 / 测试：直接读 iMac 宿主机状态文件（v2.18.0 行为，便于离线验证）
  if (process.env.GP_HOST_STATUS_FILE) {
    const host = readHostStatusFile();
    if (host) {
      const stats = mergeStats(host.stats, local.stats, { sameSide: selfSide === 'imac' });
      return {
        ...local,
        ...host,
        ok: true,
        activeSide: 'imac',
        activeLabel: sideLabel('imac'),
        activeHost: sideHost('imac'),
        shownSide: 'imac',
        sideLabel: sideLabel('imac'),
        sideHost: sideHost('imac'),
        selfSide,
        selfRole: 'active',
        activeSource: 'explicit',
        switchedAt: 0,
        stats,
        statsFileBytes: stats.fileBytes,
        statsDays: stats.days,
        note: host.note || `宿主机状态由 iMac 上的 com.gp.status 每 60 秒写入（${host.statusAgeSec}s 前更新）。`,
      };
    }
  }

  const active = localOnly
    ? {
      side: selfSide === 'nas' || selfSide === 'imac' ? selfSide : '',
      source: 'self',
      selfRole: (readLocalRole() || {}).role || 'unknown',
      switchAt: 0,
      selfSide,
    }
    : await resolveActiveSide({ fresh });
  const side = active.side || (selfSide === 'nas' || selfSide === 'imac' ? selfSide : '');
  const base = {
    ok: true,
    activeSide: side,
    activeLabel: side ? sideLabel(side) : '',
    activeHost: side ? sideHost(side) : '',
    shownSide: '',        // 本页实际展示的是哪一侧（备机页面显示本机时 ≠ 线上侧）
    sideLabel: side ? sideLabel(side) : '本机',
    sideHost: side ? sideHost(side) : '',
    selfSide,
    selfRole: active.selfRole || 'unknown',
    activeSource: active.source,
    switchedAt: active.switchAt || 0,
  };

  let facts = null;
  try {
    facts = await systemSideFacts(side, { selfSide, localOnly, fresh });
  } catch (err) {
    facts = {
      source: side || 'local',
      reachable: false,
      services: {},
      timers: {},
      disk: '',
      backups: [],
      stats: {},
      message: `读取 ${sideLabel(side)} 状态失败：${err.message}`,
    };
  }

  if (!facts) {
    const stats = mergeStats(local.stats, local.stats, { sameSide: true });
    return {
      ...local,
      ...base,
      shownSide: selfSide === 'nas' || selfSide === 'imac' ? selfSide : '',
      sideLabel: selfSide === 'nas' || selfSide === 'imac' ? sideLabel(selfSide) : '本机',
      source: selfSide === 'nas' || selfSide === 'imac' ? 'self' : 'local',
      stats,
      statsFileBytes: stats.fileBytes,
      statsDays: stats.days,
      note: statusNote({ side, selfSide, selfRole: base.selfRole, source: base.activeSource }),
    };
  }

  const shownSide = facts.source === 'nas' || facts.source === 'imac' ? facts.source : '';
  const sameSide = shownSide ? shownSide === selfSide : false;
  const stats = mergeStats(facts.stats, local.stats, { sameSide });
  const out = {
    ...base,
    shownSide,
    sideLabel: shownSide ? sideLabel(shownSide) : base.sideLabel,
    sideHost: shownSide ? sideHost(shownSide) : base.sideHost,
    source: facts.source || side,
    fetchMode: facts.fetchMode || (selfSide === 'dev' ? 'ssh' : 'self-command'),
    host: facts.host || '',
    hostLabel: facts.hostLabel || '',
    reachable: facts.reachable !== false,
    platform: facts.platform || '',
    version: facts.version || '',
    deployedAt: facts.deployedAt || null,
    services: facts.services || {},
    serviceDetail: facts.serviceDetail || {},
    timers: facts.timers || {},
    disk: facts.disk || '',
    backups: Array.isArray(facts.backups) ? facts.backups : [],
    container: facts.container || null,
    uptime: sameSide ? local.uptime : undefined,
    stale: Boolean(facts.stale),
    statusAgeSec: Number(facts.statusAgeSec) || 0,
    fromStatusFile: Boolean(facts.fromStatusFile),
    message: facts.message || '',
    stats,
    statsFileBytes: stats.fileBytes,
    statsDays: stats.days,
    repo: local.repo,
    note: facts.note || statusNote({ side, selfSide, selfRole: base.selfRole, source: base.activeSource }),
  };
  if (!out.reachable && !out.message) out.message = `连不上 ${sideLabel(side)}（${sideHost(side)}）`;
  return out;
}

/* ---------------- 系统日志（同样跟随线上侧） ---------------- */

const sideLogCache = new Map();

function parseLogPayload(raw) {
  let text = String(raw || '').replace(/\r/g, '');
  let size = 0;
  let mtime = 0;
  const marker = text.indexOf('===LOG===');
  if (marker >= 0) {
    const stat = /(\d+)\|(\d+)/.exec(text.slice(0, marker));
    if (stat) {
      size = Number(stat[1]);
      mtime = Number(stat[2]) * 1000;
    }
    text = text.slice(marker + '===LOG==='.length).replace(/^\n/, '');
  }
  return { text, size, mtime };
}

/** 远端（或本机）一侧的单份日志 */
async function remoteLogView(side, { id = 'app', lines = 200, filter = '', self = false, fresh = false } = {}) {
  const source = pickLogSource(side, id);
  const key = `${side}:${self ? 'self' : 'ssh'}:${source.id}:${Math.max(10, Math.min(2000, Number(lines) || 200))}`;
  const now = Date.now();
  const hit = sideLogCache.get(key);
  let payload = hit && now - hit.at < sideStatus.TTL.logs && !fresh ? hit : null;
  if (!payload) {
    const cmd = logCommand(side, source, lines);
    const res = self
      ? { ok: true, output: await shellOut(cmd, 20000), timedOut: false }
      : await (side === 'nas' ? deployToNas : deployToImac).exec(cmd, { timeoutMs: 30000 });
    const raw = String(res.output || '');
    if (!/LOG_OK/.test(raw)) throw new Error(`${sideLabel(side)} 日志不可用（${res.timedOut ? 'SSH 超时' : 'SSH 失败'}）`);
    payload = { at: now, ...parseLogPayload(raw.replace(/^LOG_OK\s*\n?/, '')) };
    sideLogCache.set(key, payload);
    if (sideLogCache.size > 40) sideLogCache.clear();
  }
  const all = payload.text.split('\n');
  const q = String(filter || '').trim().toLowerCase();
  const rows = (q ? all.filter((l) => l.toLowerCase().includes(q)) : all).filter((l) => l !== '');
  return {
    ok: true,
    source: side,
    side,
    sideLabel: sideLabel(side),
    fetchMode: self ? 'self-command' : 'ssh',
    files: logSources(side).map((x) => ({ id: x.id, label: x.label, size: x.id === source.id ? payload.size : 0 })),
    id: source.id,
    label: source.label,
    size: payload.size,
    mtime: payload.mtime,
    total: all.length,
    matched: rows.length,
    lines: rows,
    truncated: rows.length > Number(lines),
  };
}

function localLogView({ id = 'app', lines = 200, filter = '', note = '', side = '' } = {}) {
  const view = logsStore.tail({ id: id === 'app' ? '' : id, lines, filter });
  return {
    ok: true,
    source: 'self',
    side,
    sideLabel: side ? sideLabel(side) : '本机',
    fetchMode: 'local',
    files: logsStore.list(),
    note,
    ...view,
  };
}

/**
 * 系统日志：按当前线上侧取。
 * 本机就是那一侧时读本地（NAS 走 journalctl / 文件，iMac 容器走容器内 logs/），
 * 开发机后台走 SSH；拿不到就回退本机日志并在 note 里说明。
 */
async function getSystemLogs({ id = 'app', lines = 200, filter = '', fresh = false } = {}) {
  const localOnly = process.env.GP_IMAC_DISABLE === '1' || Boolean(process.env.NODE_TEST_CONTEXT);
  const selfSide = detectSelfSide({ dir: __dirname, existsSync: fs.existsSync });
  const active = localOnly
    ? { side: selfSide === 'nas' || selfSide === 'imac' ? selfSide : '' }
    : await resolveActiveSide({ fresh });
  const side = active.side || '';
  try {
    if (side === 'nas') return await remoteLogView('nas', { id, lines, filter, self: selfSide === 'nas', fresh });
    if (side === 'imac' && selfSide !== 'imac') return await remoteLogView('imac', { id, lines, filter, self: false, fresh });
  } catch (err) {
    return localLogView({ id, lines, filter, side, note: `${err.message}；下面显示本机日志` });
  }
  return localLogView({ id, lines, filter, side });
}





/* ---------------------------------------------------------
   更新履历（v2.12.0 拆成两套）
   ---------------------------------------------------------
   用户之前反馈：客户端更新履历里全是「改了哪个函数 / 加了哪个测试 / 锁和幂等」，
   看不懂也没意义。现在按读者拆开：
   - versions（后台看）：完整明细，逻辑变更、口径、测试、部署都保留；
   - clientVersions（客户端看）：只留用户能感知的 UI / 功能点，实现细节全部滤掉；
     版本里显式给了 clientItems 就用手写的（最准），没给才按关键词自动简化。
   --------------------------------------------------------- */
const CHANGELOG_TECH_PATTERN = /(server\.js|src\/|public\/|test\/|scripts\/|\.mjs|\.js\b|API|接口|函数|SQLite|JSON|schema|缓存|setInterval|tick|npm|commit|字段|归一化|回填|幂等|串行|并发|浮点|脚本|单元测试|断言|回归|冷启动|部署|迁移|索引|路由|中间件|正则|参数|默认值)/i;
const CHANGELOG_TECH_PREFIX = /^(测试|说明|改动|加固|修复|核查|现象|数据与兼容|兼容|服务端|前端|后端|后台|接口|模块|存储|部署|缓存|依赖|重构|性能|口径|字段)/;

/** 从详细明细里提炼客户端能看懂的几条（只有老版本没有 clientItems 时用） */
function deriveClientItems(items) {
  const out = [];
  for (const raw of (Array.isArray(items) ? items : [])) {
    let s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (CHANGELOG_TECH_PREFIX.test(s) || CHANGELOG_TECH_PATTERN.test(s)) continue;
    // 去掉「（用户第 N 条）」这类内部标注
    s = s.replace(/（用户第\s*\d+\s*条）/g, '').trim();
    if (s.length < 6) continue;
    out.push(s.length > 110 ? `${s.slice(0, 110)}…` : s);
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeChangelogEntry(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const items = (Array.isArray(src.items) ? src.items : []).map((x) => String(x || '')).filter(Boolean);
  const own = (Array.isArray(src.clientItems) ? src.clientItems : []).map((x) => String(x || '')).filter(Boolean);
  const hasOwnClient = Array.isArray(src.clientItems);
  // v2.17.0：后台专属更新（adminOnly 或明确给了空 clientItems）不进客户端更新履历
  const adminOnly = src.adminOnly === true || (hasOwnClient && own.length === 0);
  const clientItems = adminOnly
    ? []
    : (own.length ? own.slice(0, 12) : deriveClientItems(items));
  return {
    version: String(src.version || ''),
    date: String(src.date || ''),
    title: String(src.title || ''),
    items,
    adminOnly,
    clientItems: adminOnly ? [] : (clientItems.length ? clientItems : [String(src.title || '')].filter(Boolean)),
  };
}

function getChangelog() {
  const list = readJsonSafe(path.join(__dirname, 'data', 'changelog.json'), []);
  const versions = (Array.isArray(list) ? list : []).map(normalizeChangelogEntry).filter((v) => v.version || v.title);
  return {
    ok: true,
    versions,
    // 客户端只拿简化版：只含用户能感知的功能点，后台专属更新整条过滤掉
    clientVersions: versions
      .filter((v) => !v.adminOnly && v.clientItems.length)
      .map((v) => ({
        version: v.version, date: v.date, title: v.title, items: v.clientItems,
      })),
  };
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  // PWA 清单：Chrome 要求 application/manifest+json 才会当成可安装应用
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function readJsonBody(req, limit = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJSON(req, res, status, data) {
  const body = JSON.stringify(data);
  recordTraffic(req, Buffer.byteLength(body), 'api');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store, max-age=0',
  });
  res.end(body);
}

const STATIC_COMPRESSED = new Map();

function acceptsEncoding(req, enc) {
  const header = String(req.headers['accept-encoding'] || '');
  return header.split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== enc) return false;
    const q = params.map((x) => x.trim()).find((x) => x.startsWith('q='));
    return !q || Number(q.split('=')[1]) > 0;
  });
}

function staticEncodingOf(req, ext) {
  // 文本类资源才值得压缩；图片 / 字体本身已压缩。
  if (!['.html', '.js', '.mjs', '.css', '.json', '.svg', '.webmanifest', '.txt'].includes(ext)) return null;
  if (acceptsEncoding(req, 'br')) return 'br';
  if (acceptsEncoding(req, 'gzip')) return 'gzip';
  return null;
}

// 压缩结果按「文件 + mtime + 大小 + 编码」缓存，首次压缩后后续命中内存。
// v2.32.0：首屏要下载 app.js（约 645KB）与 echarts（约 1MB），压缩后体积约 1/4。
function compressedStatic(file, encoding) {
  const stat = fs.statSync(file);
  const key = `${file}|${stat.mtimeMs}|${stat.size}|${encoding}`;
  const hit = STATIC_COMPRESSED.get(key);
  if (hit) return hit;
  const raw = fs.readFileSync(file);
  const body = encoding === 'br'
    ? zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
    })
    : zlib.gzipSync(raw, { level: 6 });
  if (STATIC_COMPRESSED.size > 60) STATIC_COMPRESSED.clear();
  STATIC_COMPRESSED.set(key, body);
  return body;
}

function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }
  const rel = decoded === '/' ? '/index.html' : decoded;
  const root = path.resolve(PUBLIC_DIR);
  const file = path.resolve(root, `.${rel}`);
  const relToRoot = path.relative(root, file);
  // 用 path.relative 判断越界：`public-evil` 这种同名前缀目录也必须挡住。
  if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(file).toLowerCase();
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    // /js /css /vendor 的引用都带 ?v=版本号，可以一年强缓存；其它静态资源仍按天缓存。
    // v2.33.0：vendor（echarts 1MB）也纳入——以前每天都要重新验证一次。
    const immutable = /^\/(js|css|vendor)\//.test(rel);
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html'
        ? 'no-cache'
        : immutable
          ? 'public, max-age=31536000, immutable'
          : ext === '.js' || ext === '.css'
            ? 'no-cache'
            : 'public, max-age=86400',
      ETag: etag,
      'Last-Modified': stat.mtime.toUTCString(),
      Vary: 'Accept-Encoding',
    };
    if (String(req.headers['if-none-match'] || '') === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const encoding = staticEncodingOf(req, ext);
    if (encoding && stat.size > 1024) {
      try {
        const body = compressedStatic(file, encoding);
        headers['Content-Encoding'] = encoding;
        headers['Content-Length'] = body.length;
        recordTraffic(req, body.length, 'static');
        res.writeHead(200, headers);
        return res.end(body);
      } catch { /* 压缩失败时回退到原始文件 */ }
    }
    recordTraffic(req, Number(stat.size) || 0, 'static');
    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
}

// 竞价快照（data/auction-YYYYMMDD.json）是可再生缓存：只保留最近 30 天，避免磁盘只增不减。
function pruneAuctionSnapshots(keepDays = 30) {
  try {
    const dir = path.join(__dirname, 'data');
    const cutoff = Date.now() - keepDays * 86400000;
    for (const name of fs.readdirSync(dir)) {
      const m = name.match(/^auction-(\d{4})(\d{2})(\d{2})\.json$/);
      if (!m) continue;
      const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (at < cutoff) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* 删不掉就下次再说 */ }
      }
    }
  } catch { /* 目录读不到不影响启动 */ }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  setSecurityHeaders(req, res);
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }
  // 同源校验：跨站 POST 一律拒绝（SameSite=Lax 只挡跨站 Cookie，不挡同站子域）。
  if (req.method === 'POST' && url.pathname.startsWith('/api/') && !isSameOriginRequest(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: '跨站请求被拒绝' }));
  }
  if (!writerGate.allowed(req.method==='POST')) {
    res.writeHead(503, {'Cache-Control':'no-store'});
    return res.end('Service Unavailable');
  }
  req.gpPath = url.pathname;
  req.gpUser = currentUser(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'GET, POST, OPTIONS' });
    return res.end();
  }

  // 后台管理的短地址：/admin → /admin.html（页面本身公开，数据接口仍校验角色）。
  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    res.writeHead(302, { Location: '/admin.html', 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (url.pathname.startsWith('/api/')) {
    if (req.method === 'POST') {
      try {
        req.body = await readJsonBody(req);
      } catch {
        sendJSON(req, res, 400, { error: '请求体不是合法 JSON' });
        return;
      }
    }
    // 除登录相关接口外，其它 API 一律要求已登录。
    if (!PUBLIC_API.has(url.pathname) && !req.gpUser) {
      sendJSON(req, res, 401, { error: '未登录', needAuth: true });
      return;
    }
    try {
      const data = url.pathname.startsWith('/api/push/')
        ? await handlePushApi(req, res, url)
        : await handleApi(req, res, url);
      sendJSON(req, res, 200, data);
      if (process.env.LOG_API !== '0') {
        console.log(`[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${url.pathname}${redactQuery(url.search)} 200 ${Date.now() - started}ms`);
      }
    } catch (err) {
      const status = err.status || 502;
      // 4xx 是给用户看的业务提示；5xx 一律脱敏，细节只进日志。
      const payload = status >= 500
        ? { error: '服务暂时不可用', path: url.pathname }
        : { error: err.message || '请求有误', path: url.pathname };
      sendJSON(req, res, status, payload);
      // 4xx 是正常的业务拒绝（密码错、未登录、跨站），只留一行；5xx 才需要完整堆栈。
      if (status >= 500) {
        console.error(`[API ERROR] ${url.pathname}${redactQuery(url.search)}`, err.stack || err.message);
      } else {
        console.warn(`[API ${status}] ${url.pathname}${redactQuery(url.search)} ${err.message || ''}`);
      }
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end('Method Not Allowed');
  }
  // 页面鉴权：css/js/图片/字体等静态资源放行，登录页 / 后台登录页放行，其余（含首页）要求登录。
  const assetPath =
    /^\/(css|js|vendor)\//.test(url.pathname) ||
    /\.(css|js|png|jpe?g|gif|svg|ico|webp|woff2?|map|webmanifest)$/i.test(url.pathname);
  const publicPage = url.pathname === '/login.html';
  if (!publicPage && !assetPath && !req.gpUser) {
    res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' });
    return res.end();
  }
  // 后台管理页只允许 admin / super 打开（数据接口另有角色校验，这里只是不把页面给普通用户）。
  if (url.pathname === '/admin.html' && (!req.gpUser || !isAdminUser(req.gpUser))) {
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
    return res.end();
  }
  serveStatic(req, res, url.pathname);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用。请关闭占用程序，或运行: node server.js --port=8091\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  try { seedWatchHistory(); } catch (err) { console.error('自选历史初始化失败', err.message); }
  const urls = accessUrls();
  const link = urls[0];
  const mobileUrls = urls.filter((u) => !u.includes('127.0.0.1'));
  console.log('');
  console.log('  ╔══════════════════════════════════════════════╗');
  console.log('  ║        寰球智投 · Global Pulse Terminal       ║');
  console.log('  ╚══════════════════════════════════════════════╝');
  console.log(`  服务已启动: ${link}`);
  for (const u of mobileUrls) console.log(`  手机访问:   ${u}   (手机连同一个 Wi-Fi 打开)`);
  if (!mobileUrls.length) {
    console.log('  手机访问:   已关闭（当前只监听本机）。需要手机打开请运行: node server.js --host=0.0.0.0');
  }
  // 每分钟检查一次是否到了基金策略推送时间（时区按东八区）。
  setInterval(() => {
    if (!writerGate.allowed(true)) return;
    tasks.run('push',runPushTick);
    tasks.run('strategy',()=>strategyLog.tick());
    tasks.run('alerts',alertsTick,()=>scanSummary(alertStatus));
    tasks.run('archive',()=>dailyArchive.tick());
    tasks.run('sweep',paperSweepTick,()=>scanSummary(sweepStatus));
    tasks.run('trendPool',()=>trendPool.tick(),report=>report);
    tasks.run('quant',()=>paperQuant.tick(),report=>report);
    tasks.run('research',()=>paperResearch.tick());
    // v2.33.0：盘中预热作战中心（30 秒节流），事件流不再依赖「有人开页面」
    battleWarmTick();
  }, 60000);
  // 数据源自愈（v2.31.1）：降级后每 5 分钟对首选源做一次半开探测，
  // 不再依赖管理员到后台手动点「探测」；冷却中的源自动跳过，不会越打越紧。
  const sourceHeal = () => {
    if (!writerGate.allowed(true)) return;
    recoverSources()
      .then((rows) => {
        for (const row of rows) {
          if (row.ok) console.log(`  数据源已恢复: ${row.capability}/${row.provider} (${row.ms}ms)`);
        }
      })
      .catch(() => {});
  };
  setTimeout(sourceHeal, 45000);
  setInterval(sourceHeal, 5 * 60 * 1000);
  const pushCfg = loadPushConfig();
  if (pushCfg.enabled) {
    const slotsText = (pushCfg.slots || [])
      .filter((s) => s.enabled !== false)
      .map((s) => `${s.time} ${s.key}`)
      .join(' / ');
    console.log(`  Push: enabled - ${pushChannelLabel(pushCfg.channel)} - ${slotsText || 'no slot'}`);
  }
  console.log(`  数据来源: 东方财富 / 腾讯 / 新浪公开行情接口 (自动切换)`);
  console.log(`  存储:     ${STORE_MODE === 'sqlite' ? 'SQLite（data/gp.sqlite）' : 'JSON 文件（data/*.json）'}`);
  console.log('  按 Ctrl+C 停止服务\n');
  pruneAuctionSnapshots();
  // v2.32.0：启动后预热首屏最常用的缓存，第一次登录不用等上游行情
  const warmBoot = () => {
    getOverview().catch(() => {});
    getSectors('industry').catch(() => {});
    getMarketTurnover().catch(() => {});
  };
  setTimeout(warmBoot, 500);
  if (process.argv.includes('--open')) {
    setTimeout(() => {
      exec(`start "" "${link}"`, { windowsHide: true }, () => {});
    }, 700);
  }
});

// 先等在途请求结束再刷新统计和预警。交出写入许可后禁止退出钩子再写旧主库。
let persistedBeforeExit = false;
function persistBeforeExit() {
  if (persistedBeforeExit || !writerGate.allowed(true)) return;
  persistedBeforeExit = true;
  flushStats();
  flushAlertLog();
}
require('./src/lib/service-stop').onServiceStop(server, {
  finish() {
    persistBeforeExit();
    dataStore.close();
    console.log('服务已停止。');
  },
});

/* =========================================================
   稳定性兜底（2026-11-14）
   2026-11-13 夜里服务在无任何错误输出、无栈的情况下静默退出（exit 1），
   导致第二天 14:30 / 19:30 的推送差点落空。这里做三件事：
   1) 未捕获异常 / 未处理的 Promise 拒绝只记录不退出（静态行情看板没有会写坏数据的状态）；
   2) 崩溃信息落盘到 data/crash.log，方便事后定位；
   3) 记住上次退出时间，配合 启动.bat 的自动重启循环使用。
   ========================================================= */

function logCrash(kind, err) {
  const at = new Date().toISOString();
  const detail = err && err.stack ? err.stack : String(err);
  const line = `[${at}] ${kind}: ${detail}\n`;
  try {
    fs.mkdirSync(path.dirname(CRASH_LOG), { recursive: true });
    fs.appendFileSync(CRASH_LOG, line, 'utf8');
  } catch { /* 日志写不进去也不能让服务崩 */ }
  console.error(`[${kind}] ${detail}`);
}

process.on('uncaughtException', (err) => {
  logCrash('uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  logCrash('unhandledRejection', reason);
});
process.on('SIGHUP', () => {
  // 关掉终端窗口时 Windows 可能直接结束进程；至少留一条记录。
  logCrash('SIGHUP', 'process received SIGHUP (terminal closed?)');
  try { persistBeforeExit(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  process.exit(0);
});
process.on('exit', () => {
  try { persistBeforeExit(); } catch { /* ignore */ }
});
