'use strict';
/**
 * 每日市场快照归档（v2.24.0，2026-12-06）
 *
 * 为什么需要：板块资金、龙虎榜、涨停池这些数据都只有"当下快照"，没有免费历史接口，
 * 所以现在只能回测"持仓基金"。把每个交易日收盘后的关键快照落一份 JSON，
 * 以后要扩展"板块/情绪"类回测时才有数据可用。
 *
 * 设计：
 * - 只归档**归一化后的关键字段**（不是整包原始响应），单文件几十 KB；
 * - 写入用「临时文件 + rename」保证原子性，写失败不影响主进程；
 * - 每天最多一份（已存在就跳过），保留最近 keepDays 天；
 * - 时钟、采集器全部注入，便于单测（不联网、不碰真实 data 目录）。
 */

const fs = require('fs');
const path = require('path');

/** 'YYYY-MM-DD' 判定（快照里的 dateKey 可能为空或非日期） */
function isDateKey(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').slice(0, 10));
}

function createDailyArchive({
  dir,
  collect,          // async () => snapshot（由 server.js 注入，内部自己做容错）
  todayKey,         // () => 'YYYY-MM-DD'
  minutesOfDay,     // () => 0..1439（东八区）
  keepDays = 30,
  afterCloseMin = 15 * 60 + 5, // 15:05 之后收盘数据才算齐
  logger = null,
} = {}) {
  if (!dir) throw new Error('daily-archive 需要 dir');
  let lastRun = { date: '', at: 0 };
  let inFlight = false;

  function fileOf(dateKey) {
    return path.join(dir, `${String(dateKey).slice(0, 10)}.json`);
  }

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  /** 已归档的日期（升序）；读目录失败返回空数组，绝不抛给调用方 */
  function list() {
    try {
      return fs.readdirSync(dir)
        .filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))
        .map((n) => n.slice(0, 10))
        .sort();
    } catch {
      return [];
    }
  }

  function prune() {
    const dates = list();
    const drop = dates.slice(0, Math.max(0, dates.length - keepDays));
    for (const d of drop) {
      try { fs.unlinkSync(fileOf(d)); } catch { /* 单文件删不掉不影响别的 */ }
    }
    return drop.length;
  }

  function writeAtomic(dateKey, payload) {
    ensureDir();
    const target = fileOf(dateKey);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return target;
  }

  /** 强制归档某一天（测试 / 手动补档用）
   *  v2.33.0：优先用快照里的交易日键归键——行情接口在周末/节假日返回的是上一个交易日的池子，
   *  以前直接按日历日命名，会写出「周日文件里装着周五数据」，回测样本被错标。
   */
  async function archiveNow({ date = null, force = true, snapshot = null } = {}) {
    const requested = String(date || todayKey()).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requested)) throw new Error('日期格式必须是 YYYY-MM-DD');
    const snap = snapshot || await collect();
    const tradeKey = isDateKey(snap && snap.dateKey) ? String(snap.dateKey).slice(0, 10) : '';
    const key = tradeKey || requested;
    if (!force && fs.existsSync(fileOf(key))) {
      return { ok: true, skipped: 'exists', date: key, requestedDate: requested };
    }
    const payload = {
      date: key,
      tradingDate: key,
      requestedDate: requested,
      archivedAt: Date.now(),
      source: 'gp-terminal',
      snapshot: snap,
    };
    const file = writeAtomic(key, payload);
    lastRun = { date: requested, at: Date.now() };
    const pruned = prune();
    return { ok: true, skipped: '', date: key, requestedDate: requested, file, bytes: fs.statSync(file).size, pruned };
  }

  /**
   * 主进程每分钟调用一次：收盘后、当天还没归档过才动手。
   * v2.33.0：非交易日（快照的交易日键 != 今天）不再生成新文件，只把真实交易日补齐/跳过。
   * @param {object} [opts] { minutes } 便于测试注入时间
   */
  async function tick(opts = {}) {
    if (inFlight) return { ok: true, skipped: 'in-flight' };
    const minutes = Number.isFinite(Number(opts.minutes)) ? Number(opts.minutes) : minutesOfDay();
    if (minutes < afterCloseMin) return { ok: true, skipped: 'before-close' };
    const key = String(opts.date || todayKey()).slice(0, 10);
    // 文件是唯一事实来源：先看今天有没有，再看进程内记忆
    if (fs.existsSync(fileOf(key))) {
      lastRun = { date: key, at: Date.now() };
      return { ok: true, skipped: 'exists' };
    }
    if (lastRun.date === key && Date.now() - lastRun.at < 60 * 60 * 1000) {
      return { ok: true, skipped: 'already-this-process' };
    }
    inFlight = true;
    try {
      // 采集后才知道真实交易日；非交易日时快照的 dateKey 指向上一交易日
      const snapshot = await collect();
      return await archiveNow({ date: key, force: false, snapshot });
    } catch (err) {
      if (logger && typeof logger.warn === 'function') logger.warn(`每日快照归档失败：${err.message}`);
      return { ok: false, error: String((err && err.message) || err) };
    } finally {
      inFlight = false;
    }
  }

  /** 读某一天的归档（v2.33.0）：没有这份文件返回 null，解析失败也返回 null */
  function read(dateKey) {
    const key = String(dateKey || '').slice(0, 10);
    if (!isDateKey(key)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(fileOf(key), 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  function status() {
    const dates = list();
    let latest = null;
    if (dates.length) {
      try {
        const raw = JSON.parse(fs.readFileSync(fileOf(dates[dates.length - 1]), 'utf8'));
        latest = { date: raw.date || dates[dates.length - 1], archivedAt: raw.archivedAt || null, bytes: fs.statSync(fileOf(dates[dates.length - 1])).size };
      } catch {
        latest = { date: dates[dates.length - 1], archivedAt: null, bytes: null };
      }
    }
    return { dir, count: dates.length, keepDays, dates, latest, afterCloseMin };
  }

  return { tick, archiveNow, list, prune, status, read };
}

module.exports = { createDailyArchive };
