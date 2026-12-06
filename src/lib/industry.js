'use strict';

/**
 * 个股行业查询（v2.30.0）
 * ---------------------------------------------------------------
 * 为什么需要单独一层：
 * 模拟盘的「持仓行业分布」早期直接取行情里的 industry 字段，而只有东方财富的行情
 * （ulist.np/get）会带 f100 行业板块；一旦主数据源落到腾讯 / 新浪（它们没有行业字段），
 * 所有持仓就一起掉进「未分类」。数据源自动降级是正常行为，不该让行业分布跟着失真。
 *
 * 这里的口径：
 *   1) 行情里已经有行业 → 直接用（不发请求，和东财 f100 同一套名字）；
 *   2) 本地持久缓存（data/industry-cache.json，默认 30 天，失败结果缓存 2 天）；
 *   3) 东方财富 push2 stock/get 的 f127（就是「行业板块」名，和 f100 一致）；
 *   4) 东方财富 datacenter 批量接口（一次请求拿全部持仓，EM2016「金融-银行-股份制与城商行」）；
 *   5) 场内基金（ETF / LOF）没有行业，统一记「场内基金」，不塞进「未分类」。
 *
 * 名称归一：去掉东财二级行业后缀「Ⅱ / Ⅲ」，「金融-银行-股份制与城商行」取行业层「银行」，
 * 避免同一个行业被拆成「银行」和「银行Ⅱ」两行。
 */

const fs = require('node:fs');
const path = require('node:path');

const CACHE_FILE = process.env.GP_INDUSTRY_CACHE
  || path.join(__dirname, '..', '..', 'data', 'industry-cache.json');
const TTL_OK = 30 * 24 * 60 * 60 * 1000; // 行业很少变，缓存久一点
const TTL_EMPTY = 2 * 24 * 60 * 60 * 1000; // 查不到（新股 / 停牌 / 数据源挂了）只用短缓存
const MAX_ENTRIES = 4000;
const FETCH_TIMEOUT = Number(process.env.GP_INDUSTRY_TIMEOUT || 3500);
const EM_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

let memCache = null; // { [secid]: { name, at } }
let cacheDirty = false;

/* ---------------- 名称归一 ---------------- */

/**
 * 「银行Ⅱ」→「银行」、「金融-银行-股份制与城商行」→「银行」、「白酒Ⅲ」→「白酒」。
 * 空值 / '-' / 非法输入 → ''。
 */
function normalizeIndustry(raw) {
  let s = String(raw === null || raw === undefined ? '' : raw).trim();
  if (!s || s === '-' || s === '--' || s === '—' || s === '－') return '';
  s = s.replace(/[\s\u3000]+/g, '');
  const parts = s.split(/[-—–>＞/·]+/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return '';
  // EM2016 是「门类-行业-子行业」三层：取中间的行业层（银行 / 饮料 / 电源设备）
  let name = parts.length >= 3 ? parts[1] : parts[parts.length - 1];
  name = String(name || '').replace(/[ⅠⅡⅢⅣⅤ]$/, '').replace(/板块$/, '');
  return name.trim();
}

/** 场内基金（ETF / LOF）：15/16/18 开头（深）、50/51/52/56/58 开头（沪） */
function fundIndustryOf(secid) {
  const [market, code] = String(secid || '').split('.');
  if (!/^[0-9]{6}$/.test(code || '')) return '';
  if (market === '0' && /^(15|16|18)/.test(code)) return '场内基金';
  if (market === '1' && /^(50|51|52|56|58)/.test(code)) return '场内基金';
  return '';
}

/* ---------------- 缓存 ---------------- */

function readCacheFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!v || typeof v !== 'object') continue;
      out[k] = { name: String(v.name || ''), at: Number(v.at) || 0 };
    }
    return out;
  } catch {
    return {};
  }
}

function loadCache() {
  if (memCache === null) memCache = readCacheFile();
  return memCache;
}

function saveCache() {
  const cache = loadCache();
  const keys = Object.keys(cache);
  if (keys.length > MAX_ENTRIES) {
    keys.sort((a, b) => (Number(cache[a].at) || 0) - (Number(cache[b].at) || 0));
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete cache[k];
  }
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, CACHE_FILE);
    cacheDirty = false;
  } catch {
    /* 缓存写不进去不影响本次结果（下次重新查） */
  }
}

/* ---------------- 远程查询 ---------------- */

async function fetchJson(url, timeout = FETCH_TIMEOUT) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeout) : null;
  try {
    const res = await fetch(url, { headers: EM_HEADERS, signal: ctrl ? ctrl.signal : undefined });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return JSON.parse(await res.text());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      await fn(list[index], index);
    }
  });
  await Promise.all(workers);
}

/** 东方财富 push2 stock/get：f127 = 行业板块名（与行情 f100 同一口径） */
async function byQuoteDetail(items) {
  const out = {};
  await mapLimit(items, 4, async (it) => {
    try {
      const json = await fetchJson(
        `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&fields=f127&secid=${encodeURIComponent(it.secid)}`,
      );
      const name = normalizeIndustry(json && json.data && json.data.f127);
      if (name) out[it.secid] = name;
    } catch { /* 交给下一层 */ }
  });
  return out;
}

/** 东方财富 datacenter：一次请求拿多只的 EM2016（老接口兜底，字段是「门类-行业-子行业」） */
async function byDatacenter(items) {
  const out = {};
  const chunks = [];
  for (let i = 0; i < items.length; i += 50) chunks.push(items.slice(i, i + 50));
  for (const part of chunks) {
    const codes = part.map((it) => {
      const [market, code] = String(it.secid).split('.');
      return `${code}.${market === '1' ? 'SH' : 'SZ'}`;
    });
    const filter = `(SECUCODE in (${codes.map((c) => `"${c}"`).join(',')}))`;
    const url = 'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_F10_ORG_BASICINFO'
      + '&columns=SECUCODE,EM2016&pageNumber=1&pageSize=100&filter=' + encodeURIComponent(filter);
    try {
      const json = await fetchJson(url);
      const rows = (json && json.result && json.result.data) || [];
      for (const row of rows) {
        const [code, market] = String(row.SECUCODE || '').split('.');
        if (!code) continue;
        const secid = `${market === 'SH' ? '1' : '0'}.${code}`;
        const name = normalizeIndustry(row.EM2016);
        if (name && !out[secid]) out[secid] = name;
      }
    } catch { /* 这一批查不到就算了 */ }
  }
  return out;
}

/**
 * 查行业（永不抛错，查不到就不返回该 secid）
 * @param {Array<string|{secid:string, code?:string}>} items
 * @returns {Promise<Object<string,string>>} { '1.600519': '白酒', ... }
 */
async function lookup(items) {
  const list = (Array.isArray(items) ? items : [])
    .map((it) => (typeof it === 'string' ? { secid: it } : (it || {})))
    .map((it) => {
      const secid = String(it.secid || '').trim();
      const code = String(it.code || '').replace(/\D/g, '') || secid.split('.')[1] || '';
      return { secid, code };
    })
    .filter((it) => it.secid);
  if (!list.length) return {};

  const out = {};
  const cache = loadCache();
  const now = Date.now();
  const todo = [];
  for (const it of list) {
    const hit = cache[it.secid];
    if (hit && now - (Number(hit.at) || 0) < (hit.name ? TTL_OK : TTL_EMPTY)) {
      if (hit.name) out[it.secid] = hit.name;
      continue;
    }
    const fund = fundIndustryOf(it.secid);
    if (fund) {
      cache[it.secid] = { name: fund, at: now };
      cacheDirty = true;
      out[it.secid] = fund;
      continue;
    }
    todo.push(it);
  }
  if (!todo.length) {
    if (cacheDirty) saveCache();
    return out;
  }
  if (process.env.GP_PAPER_INDUSTRY_DISABLE === '1') return out;

  let resolved = {};
  try {
    resolved = await byQuoteDetail(todo);
  } catch { /* 整层失败就进下一层 */ }
  const missing = todo.filter((it) => !resolved[it.secid]);
  if (missing.length) {
    try {
      resolved = { ...resolved, ...(await byDatacenter(missing)) };
    } catch { /* 查不到就按未分类 */ }
  }
  for (const it of todo) {
    const name = String(resolved[it.secid] || '');
    cache[it.secid] = { name, at: Date.now() };
    cacheDirty = true;
    if (name) out[it.secid] = name;
  }
  saveCache();
  return out;
}

module.exports = {
  CACHE_FILE,
  normalizeIndustry,
  fundIndustryOf,
  lookup,
  // 测试用：丢掉内存缓存，强制重新读盘
  _resetForTest() {
    memCache = null;
    cacheDirty = false;
  },
};
