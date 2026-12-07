'use strict';

/**
 * 行情数据源管理
 * ---------------------------------------------------------------
 * 每个能力（行情、板块、资金流、快讯……）可注册多个上游实现，
 * 按「配置优先级 + 最近健康度」依次尝试；失败的上游进入冷却，
 * 自动让位给下一个，避免用户看到整页 502。
 */

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATH = path.join(__dirname, '..', 'data', 'source-config.json');

const PROVIDERS = {
  eastmoney: { key: 'eastmoney', label: '东方财富', tag: 'EM' },
  tencent: { key: 'tencent', label: '腾讯行情', tag: 'TX' },
  ths: { key: 'ths', label: '同花顺', tag: 'THS' },
  sina: { key: 'sina', label: '新浪财经', tag: 'SINA' },
};

const CAPABILITIES = [
  {
    key: 'quotes',
    label: '行情快照',
    desc: '指数 / 个股 / ETF / 港股 / 美股的现价、涨跌、成交额',
    providers: ['eastmoney', 'tencent', 'ths', 'sina'],
    fallbackLoss: '主力净流入、涨跌家数可能缺失',
  },
  {
    key: 'sectors',
    label: '板块行情与资金',
    desc: '行业与概念板块的涨跌幅、主力净流入',
    providers: ['eastmoney', 'sina'],
    fallbackLoss: '板块主力净流入、涨跌家数需东方财富',
  },
  {
    key: 'sectorDetail',
    label: '板块走势与成分股',
    desc: '板块 K 线、成分股明细',
    providers: ['eastmoney'],
  },
  {
    key: 'stockFlow',
    label: '个股资金流',
    desc: '当日主力资金分时曲线',
    providers: ['eastmoney', 'sina'],
    fallbackLoss: '备用源资金流口径与东方财富不完全一致',
  },
  {
    key: 'etfFlow',
    label: 'ETF 资金流排行',
    desc: 'ETF 主力净流入榜（仅东方财富提供）',
    providers: ['eastmoney'],
  },
  {
    key: 'rank',
    label: '涨跌幅 / 成交额榜',
    desc: '全市场个股排行',
    providers: ['sina', 'eastmoney'],
  },
  {
    key: 'news',
    label: '7×24 快讯',
    desc: '财经快讯与情绪统计',
    providers: ['eastmoney', 'sina'],
  },
  {
    key: 'kline',
    label: 'K 线历史',
    desc: '日 / 周 / 月 / 分钟 K 线',
    providers: ['eastmoney', 'tencent', 'sina'],
    builtin: true,
    note: '内置搜狐、腾讯、新浪多源回退，无需切换',
  },
  {
    key: 'minute',
    label: '分时图',
    desc: '当日与历史分时',
    providers: ['eastmoney', 'tencent', 'sina'],
    builtin: true,
    note: '内置腾讯、东财、新浪多源回退，无需切换',
  },
  {
    key: 'fund',
    label: '基金净值与排行',
    desc: '场外基金净值、季报、规模',
    providers: ['eastmoney'],
    builtin: true,
    note: '天天基金是唯一公开数据源，暂无可替代接口',
  },
];

const CAP_MAP = new Map(CAPABILITIES.map((c) => [c.key, c]));

const DEFAULT_CONFIG = {
  mode: 'auto',
  strict: false,
  overrides: {},
  cooldownMs: 90000,
  updatedAt: 0,
};

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      overrides: raw && typeof raw.overrides === 'object' && raw.overrides ? { ...raw.overrides } : {},
    };
  } catch {
    return { ...DEFAULT_CONFIG, overrides: {} };
  }
}

let config = loadConfig();

function saveConfig(next, options = {}) {
  const mergedOverrides = options.replaceOverrides
    ? { ...(next.overrides || {}) }
    : { ...config.overrides, ...(next.overrides || {}) };
  config = {
    ...config,
    ...next,
    overrides: mergedOverrides,
    updatedAt: Date.now(),
  };
  // 清除显式设为 auto 的覆盖项
  for (const [k, v] of Object.entries(config.overrides)) {
    if (!v || v === 'auto') delete config.overrides[k];
  }
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  } catch {
    /* 配置写入失败不影响本次运行 */
  }
  return getConfig();
}

function getConfig() {
  return {
    mode: config.mode,
    strict: Boolean(config.strict),
    overrides: { ...config.overrides },
    cooldownMs: config.cooldownMs,
    updatedAt: config.updatedAt,
  };
}

/* ---------------- 运行时健康度 ---------------- */

const health = new Map(); // key = `${cap}:${provider}`
const served = new Map(); // cap -> 最近一次真正返回过数据的源（比「预测下一次用谁」更诚实）

function healthKey(cap, provider) {
  return `${cap}:${provider}`;
}

function getHealth(cap, provider) {
  return health.get(healthKey(cap, provider)) || null;
}

function markOk(cap, provider, latency) {
  health.set(healthKey(cap, provider), {
    ok: true,
    at: Date.now(),
    latency,
    error: null,
    fails: 0,
    cooldownUntil: 0,
  });
}

function markFail(cap, provider, err) {
  const prev = getHealth(cap, provider);
  const fails = (prev?.fails || 0) + 1;
  const cooldown = Math.min(10 * 60 * 1000, (config.cooldownMs || 90000) * Math.min(4, fails));
  health.set(healthKey(cap, provider), {
    ok: false,
    at: Date.now(),
    latency: null,
    error: String(err && err.message ? err.message : err).slice(0, 240),
    fails,
    cooldownUntil: Date.now() + cooldown,
  });
}

const HEALTH_OK_TTL = 5 * 60 * 1000; // 「最近成功」的有效期

/**
 * 健康度排序：0 最优先，2 最靠后。
 *
 * v2.31.1 起，首选源（CAPABILITIES 里声明的第一个）享受「半开」待遇：
 * 冷却结束后仍然排在最前，被真实请求再试一次；失败会重新进入更长的冷却。
 * 以前冷却到期后首选源只是回到「未知」档，而刚刚成功的备用源是「最近成功」档，
 * 于是备用源永远排在前面 —— 一次瞬时故障就会让系统永久粘在备用源上。
 */
function healthRank(cap, provider, primary, now) {
  const h = getHealth(cap, provider);
  const isPrimary = primary === provider;
  if (!h) return isPrimary ? 0 : 1; // 未知：首选源优先试
  if (h.ok && now - h.at < HEALTH_OK_TTL) return 0; // 最近成功
  if (!h.ok && h.cooldownUntil > now) return 2; // 冷却中：让位给备用源
  return isPrimary ? 0 : 1; // 冷却已结束：首选源半开重试
}

/* ---------------- 注册与调度 ---------------- */

const registry = new Map(); // cap -> { handlers, probeArgs }

function register(cap, handlers, probeArgs) {
  if (!CAP_MAP.has(cap)) throw new Error(`未知数据能力: ${cap}`);
  registry.set(cap, { handlers: { ...handlers }, probeArgs: probeArgs || [] });
}

function supportedProviders(cap) {
  const entry = registry.get(cap);
  const declared = CAP_MAP.get(cap)?.providers || [];
  if (!entry) return declared;
  return declared.filter((p) => typeof entry.handlers[p] === 'function');
}

function orderFor(cap, now = Date.now()) {
  const supported = supportedProviders(cap);
  if (!supported.length) return [];
  const override = config.overrides[cap];
  const preferred = override || (config.mode !== 'auto' ? config.mode : null);
  const primary = CAP_MAP.get(cap)?.providers?.[0] || null;

  if (preferred && supported.includes(preferred)) {
    const rest = supported.filter((p) => p !== preferred);
    const order = [preferred, ...rest];
    return config.strict ? order.slice(0, 1) : order;
  }

  const order = supported.slice();
  if (!config.strict) {
    order.sort((a, b) => {
      const d = healthRank(cap, a, primary, now) - healthRank(cap, b, primary, now);
      if (d !== 0) return d;
      return supported.indexOf(a) - supported.indexOf(b);
    });
  }
  return config.strict ? order.slice(0, 1) : order;
}

class SourceError extends Error {
  constructor(cap, attempts) {
    const label = CAP_MAP.get(cap)?.label || cap;
    const detail = attempts.map((a) => `${PROVIDERS[a.provider]?.label || a.provider}: ${a.error}`).join('；');
    super(`${label}暂无可用数据源${detail ? `（${detail}）` : ''}`);
    this.name = 'SourceError';
    this.capability = cap;
    this.attempts = attempts;
    this.status = 503;
  }
}

async function run(cap, args) {
  const entry = registry.get(cap);
  if (!entry) throw new SourceError(cap, [{ provider: 'none', error: '未注册数据源' }]);
  const order = orderFor(cap);
  if (!order.length) throw new SourceError(cap, [{ provider: 'none', error: '没有可用实现' }]);

  const attempts = [];
  for (const provider of order) {
    const fn = entry.handlers[provider];
    if (!fn) continue;
    const started = Date.now();
    try {
      const data = await fn(...(args || entry.probeArgs));
      markOk(cap, provider, Date.now() - started);
      // 只有「真正为这个能力取数成功」才记 serving；补位 / 探测成功都不算，
      // 否则一次补位就会把面板上的主源错报成备用源。
      served.set(cap, provider);
      return { data, source: provider, attempts, latency: Date.now() - started };
    } catch (err) {
      if (!err || !err.soft) markFail(cap, provider, err);
      attempts.push({ provider, error: err.message || String(err), ms: Date.now() - started });
    }
  }
  throw new SourceError(cap, attempts);
}

/**
 * 指定数据源执行一次（用于补齐主数据源缺失的品种），不参与优先级调度。
 * options.silent = true 时不记录失败（补位是「尽力而为」，不该把源打进冷却，
 * 更不该借补位把已经在冷却的源反复重打）。
 */
async function runProvider(cap, provider, args, options = {}) {
  const entry = registry.get(cap);
  const fn = entry && entry.handlers[provider];
  if (!fn) {
    const err = new Error('该数据源未注册此能力');
    err.soft = true;
    throw err;
  }
  const started = Date.now();
  try {
    const data = await fn(...(args || entry.probeArgs));
    markOk(cap, provider, Date.now() - started);
    return { data, source: provider, latency: Date.now() - started };
  } catch (err) {
    if (!options.silent && (!err || !err.soft)) markFail(cap, provider, err);
    throw err;
  }
}

/* ---------------- 状态与探针 ---------------- */

function providerState(cap, provider, now) {
  const h = getHealth(cap, provider);
  const supported = supportedProviders(cap).includes(provider) || CAP_MAP.get(cap)?.providers.includes(provider);
  if (!supported) return { state: 'unsupported' };
  if (!h) return { state: 'unknown' };
  if (h.ok && now - h.at < 5 * 60 * 1000) {
    return { state: 'ok', latency: h.latency, at: h.at, error: null };
  }
  if (!h.ok && h.cooldownUntil > now) {
    return { state: 'fail', error: h.error, at: h.at, cooldownUntil: h.cooldownUntil, fails: h.fails };
  }
  return { state: 'unknown', at: h.at, error: h.ok ? null : h.error };
}

function status() {
  const now = Date.now();
  const items = CAPABILITIES.map((cap) => {
    const order = orderFor(cap.key);
    const entry = registry.get(cap.key);
    const primary = cap.providers[0] || null;
    // active 用「最近一次真正返回数据的源」，而不是「下一次可能试谁」：
    // 否则半开重试会让面板在冷却刚到期时假报首选源已恢复。
    // 但首选源正在冷却时，实际由 order[0] 顶上，也不能继续报首选源。
    let active = served.get(cap.key) || order[0] || null;
    if (active === primary && isCoolingDown(cap.key, primary, now)) active = order[0] || active;
    const providers = cap.providers.map((p) => {
      const st = providerState(cap.key, p, now);
      return {
        key: p,
        label: PROVIDERS[p].label,
        tag: PROVIDERS[p].tag,
        registered: Boolean(entry && entry.handlers[p]),
        ...st,
      };
    });
    return {
      key: cap.key,
      label: cap.label,
      desc: cap.desc,
      builtin: Boolean(cap.builtin),
      note: cap.note || '',
      primary,
      fallbackLoss: cap.fallbackLoss || '',
      order,
      active,
      override: config.overrides[cap.key] || null,
      providers,
    };
  });
  return {
    mode: config.mode,
    strict: config.strict,
    cooldownMs: config.cooldownMs,
    updatedAt: Date.now(),
    providers: Object.values(PROVIDERS),
    capabilities: items,
    degraded: items.filter((i) => i.active && i.active !== (i.primary || 'eastmoney')).length,
  };
}

async function probe(capKey) {
  const caps = capKey ? [capKey] : [...registry.keys()];
  const results = [];
  for (const cap of caps) {
    const entry = registry.get(cap);
    if (!entry) continue;
    const providers = [];
    for (const [provider, fn] of Object.entries(entry.handlers)) {
      const started = Date.now();
      try {
        await withTimeout(fn(...entry.probeArgs), 8000);
        markOk(cap, provider, Date.now() - started);
        providers.push({ provider, ok: true, ms: Date.now() - started });
      } catch (err) {
        markFail(cap, provider, err);
        providers.push({ provider, ok: false, ms: Date.now() - started, error: String(err.message || err).slice(0, 160) });
      }
    }
    results.push({ capability: cap, providers });
  }
  return { results, status: status() };
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`探测超时 ${Math.round(ms / 1000)}s`)), ms)),
  ]);
}

/** 某个源是否还在失败冷却中（补位 / 自愈探测前先问一句，别继续打上游）。 */
function isCoolingDown(cap, provider, now = Date.now()) {
  const h = getHealth(cap, provider);
  return Boolean(h && !h.ok && h.cooldownUntil > now);
}

/**
 * 数据源自愈（v2.31.1）：只对「已经降级」的能力探一次首选源。
 * - 冷却中的源直接跳过，等冷却自然到期，避免把上游风控越打越紧；
 * - 探测成功立刻恢复为首选，前端下一次拉 /api/source/status 就回到「数据源正常」；
 * - 失败会正常续冷却（沿用已有的失败次数递增）。
 */
async function recover() {
  const results = [];
  for (const cap of CAPABILITIES) {
    if (cap.builtin) continue;
    const entry = registry.get(cap.key);
    const primary = cap.providers[0];
    const fn = entry && entry.handlers[primary];
    if (!fn) continue;
    const lastServed = served.get(cap.key);
    if (!lastServed || lastServed === primary) continue; // 没降级，不用探
    const now = Date.now();
    if (isCoolingDown(cap.key, primary, now)) continue; // 冷却中：等它自然到期
    const started = Date.now();
    try {
      await withTimeout(fn(...(entry.probeArgs || [])), 8000);
      markOk(cap.key, primary, Date.now() - started);
      // 自愈探测成功 = 首选源真的能出数：直接把 serving 切回去，前端下一次
      // 拉 /api/source/status 就能从「备用源」回到「数据源正常」。
      served.set(cap.key, primary);
      results.push({ capability: cap.key, provider: primary, ok: true, ms: Date.now() - started });
    } catch (err) {
      if (!err || !err.soft) markFail(cap.key, primary, err);
      results.push({
        capability: cap.key,
        provider: primary,
        ok: false,
        ms: Date.now() - started,
        error: String((err && err.message) || err).slice(0, 160),
      });
    }
  }
  return results;
}

function labelFor(providerKey) {
  return PROVIDERS[providerKey]?.label || providerKey || '未知';
}

module.exports = {
  CAPABILITIES,
  PROVIDERS,
  SourceError,
  register,
  run,
  runProvider,
  status,
  probe,
  recover,
  isCoolingDown,
  getConfig,
  saveConfig,
  labelFor,
  orderFor,
};
