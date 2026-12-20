'use strict';
/**
 * 持仓策略按天记录、次日评价与自动调参（2026-11-17，v2.2.0 起入库）
 *
 * 目标：把每天 14:30 生成的「加仓 / 减仓 / 不变」建议落库，第二天用**已公布净值**
 * 回头判断这条建议是否合理，并用长期命中率**自动调整规则参数**（不断改进策略）。
 *
 * 存储（2026-11-17 改动）：
 * - SQLite 模式 → strategy_records / strategy_meta 两张表（lib/store.js 提供读写）；
 * - JSON 模式 → data/strategy-log.json（兼容旧格式，升级不丢数据）。
 *   本模块只依赖注入进来的 strategyStore，不关心底层是库还是文件。
 *
 * 口径（避免事后自欺）：
 * 0) 决策（2026-11-18 用户要求）：自动/手动/覆盖重记都只用持仓基金 **15:00 当日估值**
 *    做分析，绝不用收盘后公布的真实净值；没有估值就记 pending，宁可不判也不用净值冒充。
 * 1) 记录：只记当期有明确信号的持仓（未持有、当日 15:00 估值还没出的不进建议组），
 *    分组逻辑直接复用 push 服务的 classifyPortfolio，与推送口径完全一致。
 * 2) 评价：只认「次日已公布的净值涨跌」（pctKind === 'nav'），盘中估算一律不算。
 *    次日 = 决策日之后的第一个工作日；遇节假日顺延，但最多 evalWindow 个工作日，
 *    超窗仍拿不到就记 skipped（不参与命中率），绝不用几天后的累计涨跌冒充次日。
 * 3) 判定：加仓→次日涨过 addBand 算对、跌过算错；减仓反之；
 *    不变→次日波动在 holdBand 内算对，波动大记 flat（不动没亏钱，不好判错）。
 * 4) 严格命中率 = 对 / (对 + 错)，flat 与 skipped 不进分母；
 *    页面另给「含中性口径 = 对 / 全部条数」并把四类计数都列出来，避免 4/4=100% 造成误读。
 *
 * 自动调参（全自动，可关、可回滚）：
 * - 每天最多一次；样本数 ≥ minSamples 且命中率 < minHitRate 时：
 *   加仓命中差 → addScore 上调 step；减仓命中差 → cutScore 下调 step。
 * - 只动这两个评分门槛，不动行情阈值与评价口径；命中率高时**不自动放宽**
 *   （避免过拟合、越调越松）。
 * - 每次调参写入 tunes 历史（含前后值、命中率、样本数），页面可一键回滚上一次。
 */
const { buildFactors } = require('../../lib/quant/factors');
const quantService = require('./strategy-quant');
const Paper = require('./fund-paper-review');
const Trial = require('./fund-add-trial');
const { prevTradingDay, dateAddDays } = require('./paper-automation');
const { createQdiiService } = require('./strategy-qdii');
const { profileOf: qdiiProfile } = require('../../lib/quant/qdii');
const { closingEstimates, historicalEstimates, verifiedHistory, openDecisionBars, markDisclosures, disclosureEvidence } = require('./strategy-estimates');
const { compareQuantAdds } = require('./fund-add-history');
const Pretraining = require('./fund-pretraining-review');
const { readiness, eveningCheckDue } = require('./strategy-readiness');

const DEFAULT_BANDS = {
  addBand: 0.3,   // 加仓：次日涨 ≥ 0.3% 算对，跌 ≤ -0.3% 算错
  cutBand: 0.3,   // 减仓：次日跌 ≤ -0.3% 算对，涨 ≥ 0.3% 算错
  holdBand: 1.5,  // 不变：次日 |涨跌| ≤ 该值算对（v2.9.1 从 0.8 提到 1.5：基金次日 |涨跌| 中位数 1.54%）
  evalWindow: 3,  // 决策日后最多几个工作日之内必须拿到次日净值
};

/* v2.9.1：「不变」的判定阈值跟着基金自身波动走（ATR14% × 0.55，夹在 1.2%~3.0%）。
   0.8% 的固定阈值对基金来说等于要求几乎不波动，回测里 68% 的「不变」被判成中性，
   看起来命中率只有 31%，其实是被判定口径吃掉了。 */
const HOLD_BAND_MIN = 1.2;
const HOLD_BAND_MAX = 3.0;
const HOLD_BAND_ATR_K = 0.55;

function holdBandFor(atrPct, bands = DEFAULT_BANDS) {
  const base = Number.isFinite(Number(bands && bands.holdBand)) ? Number(bands.holdBand) : DEFAULT_BANDS.holdBand;
  const atr = Number(atrPct);
  if (!Number.isFinite(atr) || atr <= 0) return base;
  return Math.round(Math.min(HOLD_BAND_MAX, Math.max(HOLD_BAND_MIN, HOLD_BAND_ATR_K * atr)) * 100) / 100;
}

const DEFAULT_AUTOTUNE = {
  enabled: true,      // 全自动调参开关
  minSamples: 20,     // v2.9.1：至少这么多条可判定样本才敢动参数（原 5 太小，噪声当信号）
  minHitRate: 0.5,    // 记录口径（旧逻辑）用：命中率低于它才调
  step: 5,            // 记录口径（旧逻辑）用：每次调整幅度
  minDelta: 0.03,     // v2.9.1：验证段目标函数至少要改善 3% 才采纳
  foldRatio: 0.7,     // v2.9.1：前 70% 训练、后 30% 验证
  maxChanges: 2,      // v2.9.1：单次最多采纳几项（当前实现一次只采纳 1 项，留作上限）
  lastTuneDate: '',   // 已自动调参的日期（每天最多一次）
};

const MAX_RECORDS = 300;
const MAX_TUNES = 30;

function createStrategyLog(deps) {
  const {
    strategyStore,
    collectPortfolio,
    classifyPortfolio,
    normalizeStrategyRules,
    defaultRules,
    todayKey,
    // 15:00 冻结估值的读取（server.js 注入）：用于补记口径修正，只在记录/统计里用，不碰净值。
    getFrozenEstimate,
    // 市场氛围（A 股 + 外围）快照（server.js 注入，来自 push 的 collectMarketPulse）
    collectMarketContext,
    // 历史回测（v2.9.0）：净值序列 / 逐日估值重建 / ETF 日线 / 技术评分 / 市场氛围
    getFundPnlSeries,
    estimateFundHistPctBatch,
    getKline,
    stockAdvice,
    buildMarketContext,
    isEtfLike,
    fundSecid,
  } = deps;

  const qdii = createQdiiService(deps, () => clampBands(strategyStore.loadMeta()?.bands));

  /* ---------------- 日期工具 ---------------- */

  function dateKeyOf() {
    if (typeof todayKey === 'function') return String(todayKey());
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date()).replace(/\//g, '-');
  }

  function weekdayOf(key) {
    const d = new Date(`${String(key).slice(0, 10)}T12:00:00+08:00`);
    return Number.isNaN(d.getTime()) ? -1 : d.getUTCDay();
  }

  function isWeekdayKey(key) {
    const w = weekdayOf(key);
    return w >= 1 && w <= 5;
  }

  /** 决策日之后的前 count 个工作日（YYYY-MM-DD 升序） */
  function nextWeekdayKeys(fromKey, count) {
    const out = [];
    const base = new Date(`${String(fromKey).slice(0, 10)}T12:00:00+08:00`);
    if (Number.isNaN(base.getTime())) return out;
    const cursor = new Date(base.getTime());
    for (let guard = 0; guard < 60 && out.length < count; guard += 1) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      const key = cursor.toISOString().slice(0, 10);
      const w = cursor.getUTCDay();
      if (w >= 1 && w <= 5) out.push(key);
    }
    return out;
  }

  /**
   * 评价窗口右端（v2.33.0）
   *
   * 以前用「决策日后 N 个工作日」当窗口：只跳周末、不认节假日。
   * 国庆/春节前最后一个交易日的决策，窗口内全是休市日 → 永远拿不到「次日净值」→ skipped。
   * 现在改成「决策日 + EVAL_MAX_WAIT_DAYS 个自然日」，并取窗口内**第一个已公布净值**：
   * 数据本身自带真实交易日，节假日自然被跳过，不需要维护交易日历。
   */
  const { EVAL_MAX_WAIT_DAYS, evalWindowEnd, firstReturn } = quantService;

  function shanghaiClockMinutes() {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date());
    const hour = Number((parts.find((p) => p.type === 'hour') || {}).value);
    const minute = Number((parts.find((p) => p.type === 'minute') || {}).value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
    return hour * 60 + minute;
  }
  const AUTO_RECORD_AFTER = 14 * 60 + 35; // 14:35 之后允许自动记录（14:30 的推送已发）

  /* ---------------- 存储 ---------------- */

  function clampBands(raw) {
    const bands = { ...DEFAULT_BANDS, ...(raw && typeof raw === 'object' ? raw : {}) };
    for (const key of Object.keys(DEFAULT_BANDS)) {
      const v = Number(bands[key]);
      if (!Number.isFinite(v) || v <= 0) bands[key] = DEFAULT_BANDS[key];
    }
    bands.evalWindow = Math.min(10, Math.max(1, Math.trunc(bands.evalWindow)));
    return bands;
  }

  function clampAutoTune(raw) {
    const cfg = { ...DEFAULT_AUTOTUNE, ...(raw && typeof raw === 'object' ? raw : {}) };
    cfg.enabled = cfg.enabled !== false;
    cfg.minSamples = Math.min(50, Math.max(2, Number(cfg.minSamples) || DEFAULT_AUTOTUNE.minSamples));
    cfg.minHitRate = Math.min(0.95, Math.max(0.05, Number(cfg.minHitRate) || DEFAULT_AUTOTUNE.minHitRate));
    cfg.step = Math.min(20, Math.max(1, Number(cfg.step) || DEFAULT_AUTOTUNE.step));
    // v2.9.1：前后验证相关参数
    cfg.minDelta = Math.min(0.5, Math.max(0.005, Number(cfg.minDelta) || DEFAULT_AUTOTUNE.minDelta));
    cfg.foldRatio = Math.min(0.9, Math.max(0.5, Number(cfg.foldRatio) || DEFAULT_AUTOTUNE.foldRatio));
    cfg.maxChanges = Math.min(3, Math.max(1, Math.trunc(Number(cfg.maxChanges) || DEFAULT_AUTOTUNE.maxChanges)));
    cfg.lastTuneDate = String(cfg.lastTuneDate || '');
    return cfg;
  }

  /* ---------------- 补记口径修正（2026-11-18） ---------------- */
  /*
   * 旧版本在 15:00 之后补记/覆盖重记时，会因为当天真实净值已公布而误用净值做决策。
   * 这些记录（late=true 且 items 里 pctKind==='nav'）在读取时用当日 15:00 冻结估值修正
   * 「决策日涨跌」，判定结果不变（判定看的是次日净值），并标记为已修正。
   * 修正只改展示口径，不改当时已经给出的加/减/不变动作。
   */
  function frozenEstimateOn(date, code) {
    if (typeof getFrozenEstimate !== 'function') return null;
    try {
      const hit = getFrozenEstimate(String(code || ''), String(date || ''));
      return hit && hit.pct !== null && hit.pct !== undefined && hit.pct !== '' && Number.isFinite(Number(hit.pct))
        ? hit : null;
    } catch {
      return null;
    }
  }

  function repairDecisionBasis(record) {
    if (!record || !Array.isArray(record.items)) return record;
    if (record.decisionBasis === 'estimate' || record.decisionBasis === 'estimate-repaired') return record;
    if (record.late !== true) return record;
    let changed = false;
    const patch = (it) => {
      if (!it || String(it.pctKind) !== 'nav') return;
      const frozen = frozenEstimateOn(record.date, it.code);
      if (!frozen) return;
      it.repairedPct = it.pct;
      it.pct = Number(frozen.pct);
      it.pctKind = frozen.kind === 'etf' ? 'etf' : 'holdings';
      it.pctSource = 'estimate';
      if (typeof it.reason === 'string') it.reason = it.reason.replace(/今日净值/g, '15:00 估值');
      changed = true;
    };
    record.items.forEach(patch);
    if (record.eval && Array.isArray(record.eval.items)) record.eval.items.forEach(patch);
    if (changed) record.decisionBasis = 'estimate-repaired';
    return record;
  }

  async function safeMarketContext() {
    if (typeof collectMarketContext !== 'function') return null;
    try {
      const ctx = await collectMarketContext();
      return ctx && ctx.available !== false ? ctx : null;
    } catch {
      return null;
    }
  }

  function readStore() {
    const store = {
      rules: normalizeStrategyRules(defaultRules),
      bands: { ...DEFAULT_BANDS },
      records: [],
      tunes: [],
      autoTune: { ...DEFAULT_AUTOTUNE },
      quant: quantService.clampQuantConfig(null),
    };
    let meta = {};
    try { meta = strategyStore.loadMeta() || {}; } catch { meta = {}; }
    let records = [];
    try { records = strategyStore.loadRecords() || []; } catch { records = []; }
    store.rules = normalizeStrategyRules(meta.rules);
    store.bands = clampBands(meta.bands);
    store.tunes = Array.isArray(meta.tunes) ? meta.tunes : [];
    store.autoTune = clampAutoTune(meta.autoTune);
    // v2.23.0：量化增强状态（模型 / 因子 / 样本外指标）。旧记录没有该字段 → 默认关闭。
    store.quant = quantService.clampQuantConfig(meta.quant);
    store.paperMode = Paper.modeOf(meta.paperMode);
    // v2.9.0：最近一次历史回测的元信息（区间/条数/跳过），只用于页面展示
    store.backfill = meta.backfill && typeof meta.backfill === 'object' ? meta.backfill : null;
    store.records = records
      .filter((r) => r && r.date)
      .map(repairDecisionBasis)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .slice(-MAX_RECORDS);
    return store;
  }

  // 已验证的行动表现只对训练当时的规则和阈值成立。自动改参、手工修改和回滚共用检查。
  function invalidateComparison(store, reason) {
    if (!store.quant?.trainedAt && !store.quant?.model && !store.quant?.readiness && !store.quant?.pretrain) return;
    store.quant = { ...store.quant, usable:false, model:null, trainedAt:0, metrics:null,
      factors:[], sample:null, live:null, compare:null, readiness:null, pretrain:null, basket:null, reason };
  }

  function saveMeta(store, paperMode) {
    // QDII 独立留存。此前异步启动的普通训练/调参不能覆盖刚刚写入的核对账本。
    const latest = strategyStore.loadMeta();
    const archive = latest?.qdii;
    const mode = paperMode ?? latest?.paperMode;
    strategyStore.saveMeta({
      ...(archive ? { qdii:archive } : {}),
      ...(mode ? { paperMode:mode } : {}),
      rules: store.rules,
      bands: store.bands,
      tunes: (store.tunes || []).slice(-MAX_TUNES),
      autoTune: store.autoTune,
      ...(store.quant ? { quant: store.quant } : {}),
      ...(store.backfill ? { backfill: store.backfill } : {}),
    });
  }

  function persistRecord(record) {
    strategyStore.saveRecord(record);
  }

  function getRules() {
    return readStore().rules;
  }

  function paperState(store) {
    const rows = deps.currentHoldings?.() || [];
    const slotTime = deps.strategySlot?.() || '14:30';
    const key = Paper.contextKey(rows,store,slotTime);
    return Paper.evidence({ store, key, asOf:dateKeyOf(), judge, rows, slotTime,seed:deps.basketSeed,
      holidays:deps.holidaysOf?.() || [] });
  }

  function reviewPush(input) {
    const store = readStore();
    return Paper.review({ ...input, store:{ ...store, rules:input.rules }, judge,seed:deps.basketSeed,
      holidays:deps.holidaysOf?.() || [], now:deps.paperClock?.() ?? Date.now() });
  }

  /* ---------------- 判定 ---------------- */

  function judge(action, pct, bands = DEFAULT_BANDS, holdBandOverride = null) {
    const b = { ...DEFAULT_BANDS, ...(bands || {}) };
    if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
      return { verdict: 'skipped', note: '次日净值未取到' };
    }
    const p = Number(pct);
    if (action === 'add') {
      if (p >= b.addBand) return { verdict: 'right', note: `次日 +${p.toFixed(2)}%，加仓吃到上涨` };
      if (p <= -b.addBand) return { verdict: 'wrong', note: `次日 ${p.toFixed(2)}%，加仓买在下跌` };
      return { verdict: 'flat', note: `次日 ${p.toFixed(2)}%，在 ±${b.addBand}% 内，方向不明显（中性，不计对错）` };
    }
    if (action === 'cut') {
      if (p <= -b.cutBand) return { verdict: 'right', note: `次日 ${p.toFixed(2)}%，减仓躲开下跌` };
      if (p >= b.cutBand) return { verdict: 'wrong', note: `次日 +${p.toFixed(2)}%，减仓减在上涨` };
      return { verdict: 'flat', note: `次日 ${p.toFixed(2)}%，在 ±${b.cutBand}% 内，方向不明显（中性，不计对错）` };
    }
    // v2.9.1：不变用「该基金当时的自适应阈值」，记录里存了就用它，保证事后评价口径不变
    // 注意 Number(null) === 0：没有存阈值时必须用 bands.holdBand，不能被 null 拐成 0
    const holdBand = holdBandOverride === null || holdBandOverride === undefined || holdBandOverride === ''
      ? b.holdBand
      : (Number.isFinite(Number(holdBandOverride)) ? Number(holdBandOverride) : b.holdBand);
    if (Math.abs(p) <= holdBand) {
      return { verdict: 'right', note: `次日 ${p.toFixed(2)}%，波动在 ±${holdBand}% 内，不动合理` };
    }
    return { verdict: 'flat', note: `次日 ${p.toFixed(2)}%，超出 ±${holdBand}%：不动是保守选择，记中性（不计对错）` };
  }

  /* ---------------- 记录 ---------------- */

  /** 市场氛围快照（记录里只留用得到的字段，避免把整份行情塞进库） */
  function marketSnapshotOf(market) {
    if (!(market && market.available !== false)) return null;
    return {
      available: true,
      verdict: market.verdict,
      score: market.score,
      cnScore: market.cnScore,
      extScore: market.extScore,
      summary: market.summary,
      ext: market.ext,
      lines: market.lines || [],
    };
  }

  /** 单条建议的落库字段（实盘记录与历史回测共用，避免两套结构漂移） */
  function mapRecordItem(it, bands = DEFAULT_BANDS) {
    const q = mapQuant(it.quant);
    return {
      code: it.code,
      name: it.name,
      action: it.action,
      rule: it.rule || '',
      shares: it.shares,
      targetShares: it.targetShares,
      delta: it.delta,
      price: it.price,
      pct: it.pct,
      pctKind: it.pctKind,
      // v2.33.0：决策时的估值是否已是 15:00 冻结终值（盘中的实时估值 = false）。
      // 只对「用估值决策」的条目有意义；场外基金缺估值时不写 false 冒充。
      ...(['estimate', 'holdings', 'etf', 'official'].includes(it.pctKind)
        ? { estimateFrozen: it.estimateFrozen === true } : {}),
      navPct: it.navPct === undefined ? null : it.navPct,
      decisionBasis: it.decisionBasis || it.pctKind,
      navDate: it.navDate,
      weight: it.weight === null ? null : Number(Number(it.weight).toFixed(2)),
      score: it.score,
      fundScore: it.fundScore === undefined ? it.score : it.fundScore,
      marketAdj: it.marketAdj || 0,
      atrPct: it.atrPct === undefined ? null : it.atrPct,
      // v2.9.1：判定「不变」时用的自适应阈值（ATR 校准），事后评价按它复现
      holdBandUsed: it.action === 'hold' ? holdBandFor(it.atrPct, bands) : null,
      reason: it.reason,
      // v2.23.0：量化概率（没有量化时**不写这个键**，保证旧记录结构与比对不受影响）
      ...(q ? { quant: q } : {}),
    };
  }

  /** 量化预测落到记录里的字段（只留必要项，控制库体积） */
  function mapQuant(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const pUp = num(raw.pUp);
    const pFlat = num(raw.pFlat);
    const pDown = num(raw.pDown);
    if (pUp === null && pDown === null) return null;
    const round4 = (v) => (v === null ? null : Math.round(v * 10000) / 10000);
    return {
      pUp: round4(pUp),
      pFlat: round4(pFlat),
      pDown: round4(pDown),
      expRet: round4(num(raw.expRet)),
      score: round4(num(raw.score)),
      confidence: String(raw.confidence || ''),
      vetoed: raw.vetoed === true,
      ...(raw.addRisk === true ? {addRisk:true} : {}),
      model: String(raw.model || ''),
      trainedAt: Number(raw.trainedAt) || 0,
    };
  }

  function buildRecord(port, {
    slotTime = '14:30', source = 'manual', date, late = false, rules = defaultRules, bands = DEFAULT_BANDS, market = null, classified = null,
  } = {}) {
    const effectiveRules = normalizeStrategyRules(rules);
    const effectiveBands = { ...DEFAULT_BANDS, ...(bands || {}) };
    const cls = classified || classifyPortfolio(port, effectiveRules, market);
    const items = [...cls.add, ...cls.cut, ...cls.hold];
    const marketSnapshot = marketSnapshotOf(market);
    const recordItems = items.map((it) => mapRecordItem(it, effectiveBands));
    const captured = closingEstimates(port, date || dateKeyOf(), Date.now());
    const forecasts = (port.heldRows || port.rows || []).filter(r=>r.held && r.quant)
      .map(r=>({code:String(r.code),quant:mapQuant(r.quant)})).filter(f=>f.quant);
    // 被复核转为观察的原始方向仍需独立核对。与基金概率分开，防止缺价时
    // 跨日补入未经核实的涨跌，或把观察信号计入实际动作的命中率。
    const paperReview = source === 'push' && cls.paperReview;
    if (paperReview?.timely && !paperReview.mismatch) {
      // 原建议与回调学习共用一次严格的次日核对。仅参加学习的持有/观察不进入加仓成绩。
      const codes=new Set(paperReview.candidates.map(item=>item.code));
      for (const f of paperReview.funds || []) if (f.basket) codes.add(f.code);
      for (const code of codes) forecasts.push({code,paper:true});
    }
    // v2.33.0：这一天的决策是否真的建立在 15:00 冻结估值上（没有估值条目时为 null）。
    // 14:35 自动记录如果拿到的是盘中实时估值，这里就是 false —— 统计时应单独看。
    const estimateItems = recordItems.filter((it) => Object.prototype.hasOwnProperty.call(it, 'estimateFrozen'));
    const decisionFrozen = estimateItems.length ? estimateItems.every((it) => it.estimateFrozen === true) : null;
    return {
      date: date || dateKeyOf(),
      slotTime,
      source,
      // late=true：15:00 之后的手动记录/覆盖重记。注意：late 只影响展示标签，
      // 决策口径永远是 15:00 冻结估值（benchmark 见 classifyPortfolio），不再用真实净值。
      late: Boolean(late),
      decisionBasis: 'estimate',
      createdAt: Date.now(),
      rules: effectiveRules,
      bands: effectiveBands,
      market: marketSnapshot,
      snapshot: {
        today: port.today,
        marketValue: port.totals ? port.totals.marketValue : null,
        portfolioPct: port.totals ? port.totals.portfolioPct : null,
        dayProfit: port.totals ? port.totals.dayProfit : null,
        profit: port.totals ? port.totals.profit : null,
        marketVerdict: marketSnapshot ? marketSnapshot.verdict : '',
        marketScore: marketSnapshot ? marketSnapshot.score : null,
        counts: {
          add: cls.add.length, cut: cls.cut.length, hold: cls.hold.length,
          pending: cls.pending.length, observe: (cls.observe || []).length,
        },
      },
      items: recordItems,
      eligible: (port.heldRows || port.rows || []).filter(r => r.held && !r.pctStale && r.price > 0
        && (r.decisionKind ?? r.pctKind) !== 'stale' && (r.decisionPct === undefined ? r.pct : r.decisionPct) != null).length,
      ...(forecasts.length ? { forecasts } : {}),
      ...(paperReview ? { paperReview } : {}),
      ...(captured.length ? { closingEstimates: captured } : {}),
      // v2.33.0：true=全部基于 15:00 冻结估值；false=有盘中实时估值参与；null=没有估值类条目
      decisionFrozen,
      pending: cls.pending.map((r) => ({
        code: r.code, name: r.name, navDate: r.navDate || '', navPct: r.navPct,
        note: r.decisionPct === null ? '没有 15:00 估值，不参与本次决策' : '',
      })),
      observe: (cls.observe || []).map((it) => ({
        code: it.code, name: it.name, action: it.action, rule: it.rule,
        pct: it.pct, score: it.score, reason: it.reason,
      })),
      eval: null,
    };
  }

  /** 记录当天建议；已有当天记录且不覆盖时返回 skipped */
  async function recordNow({ force = false, slotTime = '14:30', source = 'manual', late = false } = {}) {
    const today = dateKeyOf();
    const store = readStore();
    const existing = store.records.find((r) => r.date === today);
    if (existing && (!force || existing.source === 'push')) {
      return { ok: true, recorded: false, reason: 'already-recorded', date: today };
    }
    // 覆盖重记的关键：无论几点、无论真实净值是否已公布，都重新取各持仓基金的
    // 15:00 当日估值（getFundWatch 在收盘后会把估值冻结/回读）再评估，绝不用净值口径。
    const market = await safeMarketContext();
    const port = await collectPortfolio();
    const afterClose = shanghaiClockMinutes() >= 15 * 60;
    const record = buildRecord(port, {
      slotTime,
      source,
      date: today,
      late: Boolean(late) || afterClose,
      rules: store.rules,
      bands: store.bands,
      market,
    });
    if (!saveUnlessPushed(record)) return { ok: true, recorded: false, reason: 'already-recorded', date: today };
    return {
      ok: true,
      recorded: true,
      date: today,
      counts: record.snapshot.counts,
      items: record.items.length,
      decisionBasis: record.decisionBasis,
      late: record.late,
      market: record.market,
    };
  }

  // 网络请求期间可能有定时推送成功。写入前重读，避免补记/重记覆盖实际发送的快照。
  function saveUnlessPushed(record) {
    if (readStore().records.some((r) => r.date === record.date && r.source === 'push')) return false;
    persistRecord(record);
    return true;
  }

  function preparePushRecord(port, { slotTime, market, rules, classified }) {
    const record = buildRecord(port, {
      date: port.today, slotTime, source: 'push', market, rules, classified,
      bands: readStore().bands, late: shanghaiClockMinutes() > 15 * 60,
    });
    return () => persistRecord({ ...record, sentAt: deps.paperClock?.() ?? Date.now() });
  }

  /* ---------------- 次日评价 ---------------- */

  function summarizeEval(items) {
    const counts = { right: 0, wrong: 0, flat: 0, skipped: 0 };
    for (const it of items) counts[it.verdict] = (counts[it.verdict] || 0) + 1;
    const total = counts.right + counts.wrong + counts.flat + counts.skipped;
    const decided = counts.right + counts.wrong;
    return {
      ...counts,
      total,
      decided,
      // 严格命中率 = 对 / (对 + 错)：中性/未评不进分母，这是自动调参用的口径。
      hitRate: decided > 0 ? counts.right / decided : null,
      // 覆盖率 = 可判定条数 / 全部条数：让「样本被中性/未评吃掉多少」一眼可见。
      coverageRate: total > 0 ? decided / total : null,
      // v2.9.1：中性率（flat/全部）单独列出来，避免把「中性多」误读成「命中率低」。
      neutralRate: total > 0 ? counts.flat / total : null,
    };
  }

  /** 补全旧记录 eval.summary 的新字段（total/coverageRate），不改判定结果 */
  function normalizeEval(ev) {
    if (!ev || !Array.isArray(ev.items)) return ev || null;
    return { ...ev, summary: summarizeEval(ev.items) };
  }

  function pendingEvaluation(record, today) {
    if (record.date >= today) return false;
    if (!record.eval) return true;
    return today <= record.eval.windowEnd && record.eval.forecasts?.some(f => f.evalPct == null);
  }

  /**
   * 给未评价的历史记录补评价，返回本次新评价的记录（调用方负责落库）。
   * 只认「已公布净值」；窗口内还没出的留到下次再评，超窗的记 skipped。
   *
   * v2.33.0 两处修正：
   * 1) 窗口按自然日 + 「窗口内第一个已公布净值」判定，节假日不再误判 skipped；
   * 2) 评价不再只查「当前自选快照」——传进来的 navSeries（每只基金的历史净值涨跌）
   *    优先于实时行，这样清仓 / 已删自选的标的也能被评价（以前永远 waiting → skipped）。
   */
  function evaluateRecords(records, port, today = dateKeyOf(), bands = DEFAULT_BANDS, navSeries = null) {
    const rowsByCode = new Map(((port && port.rows) || []).map((r) => [String(r.code), r]));
    const changed = [];
    for (const record of records) {
      if (!pendingEvaluation(record, today)) continue;
      const windowEnd = evalWindowEnd(record.date);
      if (!windowEnd) continue;
      const tooLate = today > windowEnd;
      const items = [], forecasts = [];
      let waiting = false;
      // 已评价的动作和预测锁定原值，只补迟到的净值。单只观察标的不拖延其他建议的评价。
      const actions = record.eval ? [] : (record.items || []);
      let filled = false;
      for (const item of [...actions, ...(record.eval?.forecasts ?? record.forecasts ?? [])]) {
        if (!item.action && item.evalPct != null) { forecasts.push(item); continue; }
        const code = String(item.code);
        let navDate = '';
        let navPct = null;
        let usable = false;
        // 优先用历史净值序列（与当前是否持有无关）
        const series = navSeries && navSeries.get(code);
        if (Array.isArray(series) && series.length) {
          const hit = series.find((p) => p.d > String(record.date) && p.d <= windowEnd && p.d <= today && Number.isFinite(p.pct)
            && (!item.paper || (p.verified && p.d === record.paperReview?.next)));
          if (hit) { navDate = hit.d; navPct = hit.pct; usable = true; }
        }
        if (!usable) {
          const row = rowsByCode.get(code);
          navDate = row ? String(row.navDate || '') : '';
          usable = Boolean(row) && row.pctKind === 'nav' && navDate > String(record.date)
            && navDate <= windowEnd && navDate <= today && row.pct != null && row.pct !== '' && Number.isFinite(Number(row.pct));
          navPct = usable ? Number(row.pct) : null;
        }
        if (!item.action && item.paper) {
          const verifiedAt = deps.paperClock?.() ?? Date.now();
          usable = usable && navDate === record.paperReview?.next && verifiedAt >= Date.parse(navDate + 'T15:00:00+08:00');
          if (usable) filled = true;
          forecasts.push({ ...item, evalPct:usable ? Number(navPct) : null, evalDate:usable ? navDate : '',
            verifiedAt:usable ? verifiedAt : null });
          continue;
        }
        if (!item.action && item.quant) {
          if (usable) filled = true;
          forecasts.push({...item,evalPct:usable?Number(navPct):null,evalDate:usable?navDate:''});
          continue;
        }
        if (usable) {
          const verdict = judge(item.action, navPct, record.bands || bands, item.holdBandUsed);
          items.push({ ...item, evalPct: Number(navPct), evalDate: navDate, verdict: verdict.verdict, note: verdict.note });
        } else if (!tooLate) {
          waiting = true; // 次日净值还没公布，下次再来
        } else {
          items.push({
            ...item,
            evalPct: null,
            evalDate: '',
            verdict: 'skipped',
            note: `评价窗口（决策日后 ${EVAL_MAX_WAIT_DAYS} 个自然日内）没有已公布净值可评`,
          });
        }
      }
      if (waiting && !tooLate) continue;
      if (record.eval) {
        if (filled) {
          record.eval.forecasts = forecasts;
          changed.push(record);
        }
        continue;
      }
      record.eval = {
        evaluatedAt: Date.now(),
        windowEnd,
        basis: '次日已公布净值',
        items, ...(forecasts.length?{forecasts}:{}),
        summary: summarizeEval(items),
      };
      changed.push(record);
    }
    return changed;
  }

  /* 历史净值序列缓存（10 分钟）：评价已清仓标的不必每分钟打一遍行情接口 */
  const NAV_SERIES_TTL = 10 * 60 * 1000;
  let navSeriesCache = { key: '', at: 0, map: null };

  // 沿用公开接口的每批 12 只上限。内部策略分批读取，避免组合较大时整次回测失败。
  async function strategySeries(codes, days) {
    const items = [];
    const missing = [];
    for (let i = 0; i < codes.length; i += 12) {
      const batch = codes.slice(i, i + 12);
      const res = await getFundPnlSeries(batch, days, { index: false, strategy: true });
      items.push(...(res?.items || []));
      missing.push(...(res?.missing || []));
    }
    return { items, missing };
  }

  function reportedReturn(point) {
    const v = point.pct;
    return v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
  }

  /** 为「待评价记录」涉及的代码拉历史净值涨跌（code → [{d, pct}]） */
  async function navSeriesForPending(records, today = dateKeyOf()) {
    if (typeof getFundPnlSeries !== 'function') return null;
    const codes = new Set();
    for (const r of records) {
      if (!pendingEvaluation(r, today)) continue;
      for (const it of [...(r.items||[]),...(r.forecasts||[])]) if (it && it.code) codes.add(String(it.code));
    }
    if (!codes.size) return null;
    const list = [...codes];
    const key = list.sort().join(',');
    if (navSeriesCache.key === key && Date.now() - navSeriesCache.at < NAV_SERIES_TTL) return navSeriesCache.map;
    try {
      const res = await strategySeries(list, 60);
      const map = new Map();
      const holidays = deps.holidaysOf?.();
      for (const it of (res && res.items) || []) {
        const arr = (it.points || [])
          .map((p) => ({ d: String(p.d || '').slice(0, 10), c: Number(p.c), pct: reportedReturn(p) }))
          .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.d) && p.c > 0)
          .sort((a, b) => a.d.localeCompare(b.d));
        const withPct = [];
        for (let i = 1; i < arr.length; i += 1) {
          const prev = arr[i - 1];
          const cur = arr[i];
          // 场外只用已披露的单日涨跌，避免把分红拆分误判为下跌。场内由
          // getFundPnlSeries(strategy:true) 提供已收盘行情，不能跨缺价日计算。
          if (prev.c > 0) withPct.push({ d: cur.d, pct: cur.pct ?? round4(((cur.c - prev.c) / prev.c) * 100),
            verified:cur.pct != null || (it.type === 'etf' && prevTradingDay(cur.d, holidays) === prev.d) });
        }
        if (withPct.length) map.set(String(it.code), withPct);
      }
      navSeriesCache = { key, at: Date.now(), map: map.size ? map : null };
      return navSeriesCache.map;
    } catch {
      navSeriesCache = { key, at: Date.now(), map: null };
      return null;
    }
  }

  async function evaluateNow() {
    const store = readStore();
    // 清掉最后一只自选后，仍可用当时归档的代码取历史净值。
    const port = await collectPortfolio().catch(() => null);
    // v2.33.0：补评价不再依赖「当前还持有什么」——清仓标的用历史净值序列判定
    const navSeries = await navSeriesForPending(store.records).catch(() => null);
    if (!port && !navSeries) throw Object.assign(new Error('当前持仓和历史净值暂不可用，请稍后重试'), { status: 503 });
    const changed = evaluateRecords(store.records, port, dateKeyOf(), store.bands, navSeries);
    for (const record of changed) persistRecord(record);
    let tune = null;
    if (changed.length) {
      // 只允许通过历史回放前后验证的参数生效。
      tune = await runAutoTuneV2({}).catch(() => null);
      // v2.23.0：量化概率的实盘校准（预测 60% 真的准 60% 吗）
      refreshQuantLive();
    }
    return { ok: true, evaluated: changed.length, autoTune: tune };
  }

  /** 用已评价的记录刷新量化实盘校准（没有量化记录就保持原样） */
  function refreshQuantLive() {
    try {
      const store = readStore();
      if (!store.quant || !store.quant.model) return null;
      const live = quantService.liveCalibration(store.records, {bands:store.bands, trainedAt:store.quant.model.trainedAt});
      if (!live) return null;
      store.quant.live = live;
      saveMeta(store);
      return live;
    } catch {
      return null;
    }
  }

  /* ---------------- 历史回测（v2.9.0） ----------------
     目标：按**现有规则**把最近半年的每一天重放一遍——
     1) 用当日 15:00 估值口径（重仓穿透 / 目标 ETF 穿透），不拿收盘后净值冒充；
     2) 同一套 classifyPortfolio 出加/减/不变；
     3) 次日用已公布净值 judge，得出合理性判定；
     4) 回测记录与实盘记录一起进统计与自动调参，页面分开展示来源。
     历史估值由 server.js 的 estimateFundHistPctBatch 逐日重建，这里只负责编排。
     ------------------------------------------------- */

  const round4 = (v) => Math.round(Number(v) * 10000) / 10000;

  /** 回测日期：净值序列日期并集为交易日历，取 until 之前最后 N 天，已有记录不重算 */
  function planBackfillDates(calendar, { days = 130, until = '', existing = [] } = {}) {
    const have = new Set((existing || [])
      .map((r) => (typeof r === 'string' ? r : r && r.date))
      .filter(Boolean)
      .map((d) => String(d).slice(0, 10)));
    const list = [...new Set((calendar || [])
      .map((d) => String(d || '').slice(0, 10))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))]
      .filter((d) => (!until || d <= until) && !have.has(d))
      .sort();
    const n = Math.max(1, Math.min(400, Math.trunc(Number(days) || 130)));
    return list.slice(-n);
  }

  /** 单日回测记录：结构与实盘完全一致，只是来源 / 口径字段不同 */
  function buildBackfillRecord({ date, rows, totals, rules = defaultRules, bands = DEFAULT_BANDS, market = null }) {
    const effectiveRules = normalizeStrategyRules(rules);
    const effectiveBands = { ...DEFAULT_BANDS, ...(bands || {}) };
    const cls = classifyPortfolio({ rows, totals: totals || {}, today: date }, effectiveRules, market);
    const items = [...cls.add, ...cls.cut, ...cls.hold];
    const marketSnapshot = marketSnapshotOf(market);
    return {
      date,
      slotTime: '14:30',
      source: 'backfill',
      backfill: true,
      late: false,
      // 回测的「当日估值」是逐日重建的（重仓穿透 / 目标 ETF），不是收盘后净值
      decisionBasis: 'estimate-replay',
      createdAt: Date.now(),
      rules: effectiveRules,
      bands: effectiveBands,
      market: marketSnapshot,
      snapshot: {
        today: date,
        marketValue: totals ? totals.marketValue : null,
        portfolioPct: totals ? totals.portfolioPct : null,
        dayProfit: totals ? totals.dayProfit : null,
        profit: totals ? totals.profit : null,
        marketVerdict: marketSnapshot ? marketSnapshot.verdict : '',
        marketScore: marketSnapshot ? marketSnapshot.score : null,
        counts: {
          add: cls.add.length, cut: cls.cut.length, hold: cls.hold.length,
          pending: cls.pending.length, observe: (cls.observe || []).length,
        },
      },
      // hard 模式隐藏的信号也计入决策覆盖率分母。
      eligible: rows.filter(row=>row.held && row.decisionPct!=null && !row.pctStale).length,
      items: items.map((it) => mapRecordItem(it, effectiveBands)),
      pending: cls.pending.map((r) => ({
        code: r.code,
        name: r.name,
        navDate: r.navDate || '',
        navPct: r.navPct,
        note: '当日 15:00 估值不可用（QDII / 无持仓 / 覆盖率不足），不参与回测决策',
      })),
      observe: (cls.observe || []).map((it) => ({
        code: it.code, name: it.name, action: it.action, rule: it.rule,
        pct: it.pct, score: it.score, reason: it.reason,
      })),
      eval: null,
    };
  }

  /** 回测记录的次日判定：窗口内第一个已公布净值日，与实盘同一个 judge */
  function evaluateBackfillRecord(record, { navByCode, bands = DEFAULT_BANDS } = {}) {
    const windowEnd = evalWindowEnd(record.date);
    const items = (record.items || []).map((it) => {
      const hit = firstReturn(navByCode?.get(String(it.code)), record.date);
      if (!hit) {
        return {
          ...it,
          evalPct: null,
          evalDate: '',
          verdict: 'skipped',
          note: `评价窗口（决策日后 ${EVAL_MAX_WAIT_DAYS} 个自然日）内没拿到次日净值`,
        };
      }
      const verdict = judge(it.action, hit.pct, bands, it.holdBandUsed);
      return { ...it, evalPct: hit.pct, evalDate: hit.date, ...(hit.knownDate ? { knownDate: hit.knownDate } : {}), verdict: verdict.verdict, note: verdict.note };
    });
    return {
      ...record,
      eval: { evaluatedAt: Date.now(), windowEnd, basis: '次日已公布净值（回测）', items, summary: summarizeEval(items) },
    };
  }

  /**
   * 跑一次回测。
   * 依赖（server.js 注入）：
   *   getFundPnlSeries(codes, days)              → 每只基金的净值/收盘序列
   *   estimateFundHistPctBatch({funds,dates})    → 逐日「15:00 估值」重建（与实盘同一公式）
   *   getKline(secid, 101, limit)                → ETF 真实日线 / 三大指数
   *   stockAdvice(quote, candles, {risk})        → 技术评分（与实盘同一函数）
   *   buildMarketContext(pulse)                  → 市场氛围（与实盘同一函数）
   */
  /* ---------------- 历史回测 / 重放引擎（v2.9.0，v2.9.1 抽出重放） ----------------
     1) buildHistory：抓净值/日线/重仓股，逐日重建 15:00 估值 + 技术评分，得到「每日行」；
     2) replay：用给定参数把这些行重新跑一遍 classifyPortfolio + 次日判定（纯计算）；
     3) backfillNow：replay + 落库 + 记录区间；
     4) tuneSearch：在 replay 上做坐标搜索 + 前后验证，给出更优参数建议。
     历史行缓存在进程内 10 分钟，回测/体检/调参共用，避免重复抓行情。
     ------------------------------------------------- */
  let historyCache = null; // { at, key, history }

  function delayedCodes(rows, meta = strategyStore.loadMeta()) {
    const archived = new Set((meta?.qdii?.items || []).map(p => String(p.code)));
    return (rows || []).filter(r => r.held !== false && (archived.has(String(r.code)) || qdiiProfile(r)))
      .map(r => String(r.code)).sort();
  }

  async function buildHistory({ days = 130, refresh = false, validationOnly = false, quantOnly = false } = {}) {
    if (quantOnly) validationOnly = true;
    const windowDays = Math.max(30, Math.min(180, Math.trunc(Number(days) || 130)));
    const bad = (m) => Object.assign(new Error(m), { status: 400 });
    if (typeof getFundPnlSeries !== 'function') {
      throw Object.assign(new Error('回测依赖未就绪'), { status: 503 });
    }
    const port = deps.currentHoldings ? { heldRows: deps.currentHoldings() } : await collectPortfolio().catch((err) => {
      throw bad(`读不到持仓：${(err && err.message) || '请先在基金页同步自选基金与持仓'}`);
    });
    const held = (port && (port.heldRows || (port.rows || []).filter((r) => r.held))) || [];
    if (!held.length) throw bad('还没有录入持仓：先在「自选基金」表格点「仓」填份额，再回测');

    // 基金概率模型按披露节奏分开取样。组合指纹、回放、参数体检仍覆盖完整持仓。
    const delayed = new Set(delayedCodes(held));
    const separate = quantOnly ? [...delayed] : [];
    const universe = held.map((r) => String(r.code)).filter(Boolean);
    const codes = universe.filter(c => !separate.includes(c));
    if (!codes.length) throw bad('当前持仓均为 QDII，请使用独立的 QDII 预测与验证');
    const cacheKey = JSON.stringify([windowDays, dateKeyOf(), validationOnly, quantOnly, [...delayed],
      held.map((r) => [r.code, r.shares, r.cost, r.type])]);
    if (!refresh && historyCache && historyCache.key === cacheKey && Date.now() - historyCache.at < 10 * 60 * 1000) {
      return historyCache.history;
    }

    const rawDays = windowDays + 80;
    const seriesRes = await strategySeries(codes, Math.min(500, rawDays));
    const items = (seriesRes?.items || []).filter(it => codes.includes(String(it.code)));
    if (!items.length) throw bad('净值历史取不到，稍后再试');
    // 仅为同组合动作验证保留 QDII 市值。独立调用失败不能拖垮普通基金取样。
    if (separate.length) {
      const weights = await strategySeries(separate, Math.min(500, rawDays)).catch(() => null);
      items.push(...(weights?.items || []).filter(it => separate.includes(String(it.code))));
    }

    // 每只基金：日期 → { nav, pct }（pct 相对前一交易日）
    const navByCode = new Map();
    const datesByCode = new Map();
    const today = dateKeyOf();
    const calendarSet = new Set();
    for (const it of items) {
      const code = String(it.code);
      const m = new Map();
      for (const p of it.points || []) {
        const d = String(p.d || '').slice(0, 10);
        const c = Number(p.c);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !(c > 0)) continue;
        if (d > today) continue;
        m.set(d, { nav: c, pct: reportedReturn(p) });
        if (!separate.includes(code)) calendarSet.add(d);
      }
      const ds = [...m.keys()].sort();
      for (let i = 1; i < ds.length; i += 1) {
        const cur = m.get(ds[i]);
        const prev = m.get(ds[i - 1]);
        if (cur.pct === null && prev.nav > 0) cur.pct = round4(((cur.nav - prev.nav) / prev.nav) * 100);
      }
      navByCode.set(code, m);
      datesByCode.set(code, ds);
    }
    const calendar = [...calendarSet].sort();
    if (!calendar.length) throw bad('没有可用的净值日期');

    // 只回测「今天之前」的交易日：今天的建议由 14:35 实盘记录负责
    const until = calendar.filter((d) => d < today).slice(-1)[0] || '';
    if (!until) throw bad('净值历史还不足一个交易日');

    const plan = planBackfillDates(calendar, { days: windowDays, until });
    if (!plan.length) throw bad('没有可回测的交易日');

    // ETF 真实日线（技术评分要用真实高低价）。判定与实盘一致：按代码前缀，
    // 不按名称（「XX ETF 联接 C」名称里有 ETF，但它是场外基金，走估值而不是场内价）。
    const etfSet = new Set();
    for (const r of held) {
      const code = String(r.code);
      const byCode = typeof isEtfLike === 'function' ? isEtfLike(code, '') : false;
      const byType = String(r.type) === 'etf' && typeof fundSecid === 'function' && Boolean(fundSecid(code));
      if (byCode || byType) etfSet.add(code);
    }
    const funds = held.filter(r => !etfSet.has(String(r.code))).map(r => ({ code: String(r.code), name: r.name || '' }));
    const records = funds.length ? readStore().records : [];
    const { values: estMap, quality, excludedDates, estimatedDates } = await historicalEstimates({
      funds: funds.filter(f => !separate.includes(f.code)), dates: plan, records, frozen: frozenEstimateOn,
      reconstruct: validationOnly ? null : estimateFundHistPctBatch,
    });
    const delayedMap = separate.length ? (await historicalEstimates({
      funds: funds.filter(f => separate.includes(f.code)), dates: plan, records, frozen: frozenEstimateOn,
    })).values : new Map();
    const allEstimates = new Map([...estMap, ...delayedMap]);
    const evidence = quantOnly ? disclosureEvidence(records, allEstimates) : null;
    const actionDates = new Set();
    if (quantOnly) {
      quality.separateQdii = separate.length;
      quality.boundedNavDate = 0;
    }
    const openPoints = new Map();
    quality.unknownNavDate = 0;
    for (const [code, observations] of allEstimates) {
      const series = navByCode.get(code) || new Map();
      if (evidence) evidence.mark(code, series, today);
      else markDisclosures(series, observations, today);
      const dates = datesByCode.get(code) || [];
      openPoints.set(code, dates.map(d => ({ d, c: series.get(d).nav, pct: series.get(d).pct })));
      if (delayedMap.has(code)) continue;
      quality.unknownNavDate += [...observations.values()].filter(v => v.observed && !v.navDate).length;
      for (const d of plan) {
        const obs = observations.get(d);
        const through = obs?.navDate;
        if (through && through < d && !series.has(through)) excludedDates.add(d);
        if (evidence && obs && !through) {
          const bound = evidence.at(code, d).through;
          if (bound && series.has(bound)) {
            obs.through = bound;
            quality.boundedNavDate++;
          }
        }
      }
    }
    quality.excludedDays = excludedDates.size;
    quality.usableDays = plan.length - excludedDates.size;
    const etfCandles = new Map();
    if (typeof getKline === 'function') {
      for (const code of etfSet) {
        const secid = typeof fundSecid === 'function' ? fundSecid(code) : null;
        if (!secid) continue;
        try {
          const captured = items.find(it => String(it.code) === code)?.candles;
          const k = Array.isArray(captured) ? { candles: captured } : await getKline(secid, 101, Math.min(400, rawDays));
          if (k?.stale) continue;
          const candles = ((k && k.candles) || [])
            .map((c) => ({
              d: String(c.d || '').slice(0, 10),
              o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c),
              v: Number(c.v) || 0,
            }))
            .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0)
            .sort((a, b) => a.d.localeCompare(b.d));
          for (let i = 1; i < candles.length; i += 1) {
            candles[i].pct = candles[i - 1].c > 0
              ? round4(((candles[i].c - candles[i - 1].c) / candles[i - 1].c) * 100)
              : null;
          }
          etfCandles.set(code, candles);
        } catch { /* 单只 ETF 取不到就按「未更新」处理 */ }
      }
    }

    // 三大指数日线 → 市场氛围（涨跌家数 / 成交额历史不可得，按缺失计 0，与实盘缺数据时一致）
    const indexPct = new Map();
    // v2.23.0：量化因子需要的指数 bar（跨市场因子用上证）
    const indexBars = new Map();
    if (typeof getKline === 'function' && typeof buildMarketContext === 'function') {
      for (const [key, secid] of [['sh', '1.000001'], ['sz', '0.399001'], ['cyb', '0.399006']]) {
        try {
          const k = await getKline(secid, 101, Math.min(400, rawDays));
          if (k?.stale) continue;
          const m = new Map();
          const cs = ((k && k.candles) || []).map((c) => ({ d: String(c.d || '').slice(0, 10), c: Number(c.c) }))
            .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0);
          for (let i = 1; i < cs.length; i += 1) m.set(cs[i].d, round4(((cs[i].c - cs[i - 1].c) / cs[i - 1].c) * 100));
          indexPct.set(key, m);
          if (typeof getKline === 'function' && key === 'sh') {
            const shBars = ((k && k.candles) || [])
              .map((c) => ({
                d: String(c.d || '').slice(0, 10),
                o: Number(c.o), h: Number(c.h), l: Number(c.l), c: Number(c.c), v: Number(c.v) || 0,
              }))
              .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.d) && c.c > 0)
              .sort((a, b) => a.d.localeCompare(b.d));
            if (shBars.length) indexBars.set('sh', shBars);
          }
        } catch { /* 指数缺失 → 该日市场氛围记不可用 */ }
      }
    }
    const marketByDate = new Map();
    const marketOf = (date) => {
      if (marketByDate.has(date)) return marketByDate.get(date);
      let market = null;
      if (typeof buildMarketContext === 'function' && indexPct.size) {
        const pctOf = (key) => {
          const m = indexPct.get(key);
          return m && m.has(date) ? m.get(date) : null;
        };
        const pulse = {
          sh: { pct: pctOf('sh') },
          sz: { pct: pctOf('sz') },
          cyb: { pct: pctOf('cyb') },
          breadth: {},
          amountYi: null,
          mainYi: null,
        };
        try {
          const got = buildMarketContext(pulse);
          market = got && got.available !== false ? got : null;
        } catch { market = null; }
      }
      marketByDate.set(date, market);
      return market;
    };

    // 单只基金某天的行情切片：净值序列（场外）或日线（ETF）
    const etfHistoryOf = (code, date) => {
      const candles = etfCandles.get(code) || [];
      const upTo = [];
      for (let i = 0; i < candles.length; i += 1) {
        if (candles[i].d <= date) upTo.push(candles[i]);
        else break;
      }
      return upTo;
    };

    let skipped = 0;
    const rowsByDate = new Map();
    const estimateKinds = new Map();
    // v2.23.0：逐日因子快照（date → Map(code → {ready, values})），供量化训练与回测复用
    const factorsByDate = new Map();
    const shBars = indexBars.get('sh') || null;
    for (const date of plan) {
      if (validationOnly && excludedDates.has(date)) continue;
      const rows = [];
      const kinds = new Set();
      const factorMap = new Map();
      for (const r of held) {
        const code = String(r.code);
        const shares = Number(r.shares) || 0;
        const cost = Number(r.cost) || 0;
        if (!(shares > 0)) continue;
        let price = null;
        let pct = null;
        let pctKind = 'stale';
        let navDate = '';
        let navPct = null;
        let advice = null;
        let barsForFactors = null;

        if (etfSet.has(code)) {
          const candles = etfHistoryOf(code, date);
          const lastBar = candles[candles.length - 1];
          if (!lastBar || lastBar.d !== date) { skipped += 1; continue; }
          price = lastBar.c;
          pct = lastBar.pct === undefined ? null : lastBar.pct;
          pctKind = pct === null ? 'stale' : 'market';
          navDate = lastBar.d;
          navPct = pct;
          barsForFactors = candles;
          if (pct !== null && typeof stockAdvice === 'function' && candles.length >= 20) {
            try {
              advice = stockAdvice({ name: r.name || code, price, pct }, candles, { risk: 'balanced' });
            } catch { advice = null; }
          }
        } else {
          const est = allEstimates.get(code)?.get(date);
          const proof = delayedMap.has(code) ? evidence.at(code, date) : null;
          const through = est?.navDate || est?.through || proof?.through;
          // 无法确认当时披露到哪天，只跳过这一行，不让未知净值进入因子。
          // 缺估值的 QDII 只在实盘明确为待更新时按已知净值计入组合权重。
          if (quantOnly && (!through || (!est && !proof?.pending))) { skipped++; continue; }
          barsForFactors = openDecisionBars(openPoints.get(code) || [], date, est?.pct, through);
          const decisionBar = barsForFactors.at(-1);
          const prev = decisionBar?.est ? barsForFactors.at(-2) : decisionBar;
          if (!prev) { skipped += 1; continue; }
          navDate = prev.d;
          navPct = prev.pct;
          price = decisionBar.c;
          if (decisionBar.est) {
            pct = decisionBar.pct;
            pctKind = est.kind;
            kinds.add(pctKind);
            if (typeof stockAdvice === 'function' && barsForFactors.length >= 20) {
              try {
                advice = stockAdvice({ name: r.name || code, price, pct }, barsForFactors, { risk: 'balanced' });
              } catch { advice = null; }
            }
          }
        }
        if (!(price > 0)) { skipped += 1; continue; }
        // v2.23.0：量化因子（只用决策日及之前的数据）
        try {
          if (pct !== null && !delayed.has(code)) factorMap.set(code, buildFactors({ bars: barsForFactors || [], marketBars: shBars }));
        } catch {
          factorMap.set(code, { ready: false, values: {}, bars: 0 });
        }
        rows.push({
          code,
          name: r.name || code,
          type: r.type || (etfSet.has(code) ? 'etf' : 'open'),
          held: true,
          shares,
          cost: cost > 0 ? cost : null,
          price,
          pct,
          pctKind,
          // 决策口径与实盘一致：有估值就用估值，ETF 用收盘价，否则进「未更新」组
          decisionPct: pct,
          decisionKind: pctKind,
          navDate,
          navPct,
          pctStale: pct === null,
          marketValue: price * shares,
          profit: cost > 0 ? price * shares - cost * shares : null,
          weight: null,
          advice,
        });
      }
      if (quantOnly && rows.length === held.length) actionDates.add(date);
      if (!rows.length) { rowsByDate.set(date, []); factorsByDate.set(date, factorMap); continue; }
      const marketValue = rows.reduce((s, x) => s + x.marketValue, 0);
      let costValue = 0;
      let dayProfit = 0;
      let dayValue = 0;
      for (const x of rows) {
        if (x.cost && x.cost > 0) costValue += x.cost * x.shares;
        if (x.pct !== null) {
          dayProfit += (x.marketValue * Number(x.pct)) / (100 + Number(x.pct));
          dayValue += x.marketValue;
        }
        x.weight = rows.length === held.length && marketValue > 0 ? (x.marketValue / marketValue) * 100 : null;
      }
      const profit = costValue > 0 ? marketValue - costValue : null;
      rowsByDate.set(date, rows);
      rows.totals = {
        marketValue,
        costValue,
        dayProfit,
        dayValue,
        profit,
        profitPct: costValue > 0 && profit !== null ? (profit / costValue) * 100 : null,
        portfolioPct: dayValue > dayProfit ? (dayProfit / (dayValue - dayProfit)) * 100 : null,
        held: rows.length,
        covered: rows.filter((x) => x.pct !== null).length,
      };
      estimateKinds.set(date, [...kinds]);
      factorsByDate.set(date, factorMap);
      marketOf(date);
    }

    if (quantOnly) quality.actionDays = actionDates.size;
    const history = {
      holdingKey:quantService.holdingKey(held),
      days: windowDays,
      from: plan[0] || '',
      to: plan[plan.length - 1] || '',
      until,
      dates: plan,
      rowsByDate,
      totalsByDate: new Map([...rowsByDate.entries()].map(([d, rs]) => [d, rs.totals || null])),
      markets: marketByDate,
      navByCode,
      etfSet: [...etfSet],
      codes,
      missing: codes.filter((code) => !navByCode.get(code)?.size || (etfSet.has(code) && !etfCandles.get(code)?.length)),
      skipped,
      estimateKinds, quality, excludedDates, estimatedDates,
      ...(validationOnly ? {openObservations:estMap,asOf:today} : {}),
      ...(quantOnly ? {quantOnly:true, universe, separate, actionDates,
        // 额外加仓对照只用正式披露涨跌，不能使用净值差补算的 pct。
        reviewBars:new Map(items.filter(it => codes.includes(String(it.code)) && !etfSet.has(String(it.code)))
          .map(it => [String(it.code),(it.points || []).map(p => ({d:p.d, c:p.c, pct:reportedReturn(p)}))])),
        reviewMarket:indexBars.get('sh') || []} : {}),
      // v2.23.0：逐日因子快照，量化数据集从这里构造（日期 → 代码 → 因子）
      factorsByDate,
      at: Date.now(),
    };
    historyCache = { at: Date.now(), key: cacheKey, history };
    return history;
  }

  /**
   * 用给定参数把历史行重放一遍（纯计算；不落库）。
   * @param {object} [opts]
   * @param {Map} [opts.quantPreds] date → Map(code → 量化预测)；传入时按「量化已启用」重放
   */
  function replay(history, rules = defaultRules, bands = DEFAULT_BANDS, { quantPreds = null } = {}) {
    const effectiveRules = normalizeStrategyRules(rules);
    const effectiveBands = { ...DEFAULT_BANDS, ...(bands || {}) };
    const records = [];
    let empty = 0;
    for (const date of (history && history.dates) || []) {
      if (history.quantOnly && !history.actionDates.has(date)) { empty++; continue; }
      const baseRows = (history.rowsByDate && history.rowsByDate.get(date)) || [];
      if (!baseRows.length) { empty += 1; continue; }
      const byDate = quantPreds ? quantPreds.get(date) : null;
      // 注意：不能直接改 history.rowsByDate 里的共享行（同一份历史会被重放多次）
      const rows = byDate
        ? baseRows.map((r) => {
          const q = byDate.get(String(r.code));
          return q ? { ...r, quant: q } : r;
        })
        : baseRows;
      const totals = baseRows.totals || (history.totalsByDate && history.totalsByDate.get(date)) || {};
      const record = buildBackfillRecord({
        date,
        rows,
        totals,
        rules: effectiveRules,
        bands: effectiveBands,
        market: history.markets ? history.markets.get(date) || null : null,
      });
      if (!record.items.length && !record.observe.length && !record.eligible) { empty += 1; continue; }
      record.reconstructed = history.estimatedDates?.has(date) || false;
      record.excludedFromValidation = history.excludedDates?.has(date) || false;
      record.estimateKinds = (history.estimateKinds && history.estimateKinds.get(date)) || [];
      records.push(evaluateBackfillRecord(record, { navByCode: history.navByCode, bands: effectiveBands }));
    }
    return { records, empty };
  }

  /* ---------------- 量化增强（v2.23.0） ---------------- */

  /** 同一时间只允许一个训练任务（回测/体检也可能触发），第二个请求直接返回「正在训练」 */
  let quantTrainState = { inFlight: false, startedAt: 0 };

  function quantCompareOf(records, baselineRecords) {
    const a = statsOfRecords(baselineRecords);
    const b = statsOfRecords(records);
    const objA = objectiveOf(a, 0);
    const objB = objectiveOf(b, 0);
    const rate = (s) => (s && s.hitRate !== null && s.hitRate !== undefined ? s.hitRate : null);
    return {
      baseline: { hitRate: rate(a), coverageRate: a.coverageRate, decided: a.decided, total: a.total, objective: objA },
      quant: { hitRate: rate(b), coverageRate: b.coverageRate, decided: b.decided, total: b.total, objective: objB },
      hitRateDelta: rate(a) !== null && rate(b) !== null ? round4(rate(b) - rate(a)) : null,
      objectiveDelta: objA !== null && objB !== null ? round4(objB - objA) : null,
      add: compareQuantAdds(baselineRecords, records),
    };
  }

  // 单独训练重仓股分时回调模型。工作线程只收到汇总特征与已确认的基金收益。
  async function trainBasket(store,windowDays) {
    if (!store.quant.enabled || !store.quant.autoTrain || store.paperMode==='off' || !deps.currentHoldings) return null;
    const rows=deps.currentHoldings(), slotTime=deps.strategySlot?.() || '14:30';
    const key=Paper.contextKey(rows,store,slotTime);
    const today=dateKeyOf(), cutoff=Date.now();
    // 晚间新公布的标签从明天起使用。盘中手工训练也不改变今天的已知信息边界。
    const asOf=shanghaiClockMinutes()>=15*60+30 ? dateAddDays(today,1) : today;
    const sample=Paper.trainingRows({store:{...store,quant:{...store.quant,days:windowDays}},key,
      asOf,cutoff,judge,holidays:deps.holidaysOf?.() || []});
    if (!Trial.readiness(sample,store.bands).ready) return null;
    const model=await quantService.basketInWorker(sample,asOf,store.bands);
    return model ? {origin:'push',key,asOf,days:windowDays,model} : null;
  }

  /**
   * 训练量化模型：历史重放 → walk-forward 样本外评估 → 全样本重训 → 与规则基线对比 → 落库。
   * 取数异常保留旧模型。完成验证但未达标时停用量化，避免沿用已失效的信号。
   */
  async function trainQuantNow({ days = null, refresh = true, automatic = false, checkOnly = false } = {}) {
    if (quantTrainState.inFlight) {
      return { ok: false, reason: 'training', message: '正在训练，请稍候（约 20~60 秒）' };
    }
    quantTrainState = { inFlight: true, startedAt: Date.now() };
    try {
      const store = readStore();
      if (automatic && !(store.quant.enabled && store.quant.autoTrain)) return {ok:false,reason:'自动训练已关闭'};
      const windowDays = Math.max(60, Math.min(180, Math.trunc(Number(days) || store.quant.days || 120)));
      const history = verifiedHistory(await buildHistory({ days: windowDays, refresh: refresh !== false, quantOnly: true }));
      if (history.missing.length) return { ok: false, reason: '有 ' + history.missing.length + ' 只持仓缺少历史数据，已暂停训练，请稍后重试' };
      const key = Pretraining.eligibilityKey({history,rules:store.rules,bands:store.bands});
      const previous = store.quant.readiness;
      const priorAttempt = previous ? previous.eligibilityKey === key && !!previous.attempted
        : !!(store.quant.usable || store.quant.metrics?.predictions);
      const checked = { ...readiness(history,store.bands), checkedAt:Date.now(), checkedDay:dateKeyOf(),
        eligibilityKey:key, attempted:priorAttempt };
      const verifyNow = !checkOnly || (checked.ready && !checked.attempted);
      const unchanged = latest => {
        const current = deps.currentHoldings?.();
        if (current && (quantService.holdingKey(current) !== history.holdingKey
          || JSON.stringify(delayedCodes(current)) !== JSON.stringify(history.separate))) {
          return '训练期间持仓已变化，请使用最新持仓重新训练';
        }
        if (JSON.stringify([latest.bands,latest.rules,latest.quant.days]) !== JSON.stringify([store.bands,store.rules,store.quant.days])) {
          return '训练期间策略参数或判定阈值发生变化，请重新训练';
        }
        if (automatic && !(latest.quant.enabled && latest.quant.autoTrain)) return '自动训练已关闭';
        if (deps.canWrite && !deps.canWrite()) return '主机已切换，跳过写入';
        return '';
      };
      let pretrain = await Pretraining.prepareCandidate({ history, key, rules:store.rules, bands:store.bands,
        strategySeries, getKline, previous:store.quant.pretrain, refresh:verifyNow });
      const basket=await trainBasket(store,windowDays).catch(()=>null);
      if (!verifyNow) {
        const latest = readStore();
        const reason = unchanged(latest);
        if (reason) return {ok:false,reason};
        // 只更新检查状态。上一次正式训练、已生效的模型和周训时间均不改变。
        latest.quant = { ...latest.quant, readiness:checked, pretrain, basket };
        saveMeta(latest);
        return {ok:true,checked:true,trained:false,ready:checked.ready};
      }
      const result = await quantService.trainInWorker({ history, bands: store.bands, config:{ days:windowDays } });
      if (checked.ready) checked.attempted = true;
      if (pretrain) pretrain = { ...pretrain,validation:null };

      // 仅向管理员解释哪只场外基金影响完整日期，不把各自的估值配对当成训练样本。
      result.sample = { ...result.sample, quality: history.quality,
        coverage: quantService.estimateCoverage(history,store.bands) };
      if (history.quality.excludedDays && !result.usable) {
        result.reason = '缺少当日留存估值，排除 ' + history.quality.excludedDays + ' 天。' + (result.reason || '');
      }

      // 与「纯规则」同区间对比：命中率 / 覆盖率 / 目标函数（方向性命中率 × √覆盖率）
      let compare = null, addReview = null;
      const model = result.model;
      if (model && result.validation?.length) {
        const preds = quantService.predictForHistory({ validation: result.validation });
        const dates = history.dates.filter((d) => preds.has(d) && history.actionDates.has(d));
        // 两侧保留完全相同的组合和日期，缺预测的标的按规则处理，保持权重与每日上限一致。
        const sample = { ...history, dates };
        const baseline = replay(sample, store.rules, store.bands);
        const withQuant = replay(sample, store.rules, store.bands, { quantPreds: preds });
        const compareWithRules = records => {
          const windows = result.metrics.windows.map(({from, to}) => {
            const range = r => r.date >= from && r.date <= to;
            return {from, to, ...quantCompareOf(records.filter(range), baseline.records.filter(range))};
          });
          return { ...quantCompareOf(records, baseline.records), windows,
            method:'walk-forward', from:dates[0], to:dates.at(-1), days:dates.length };
        };
        if (dates.length) compare = compareWithRules(withQuant.records);
        if (compare && pretrain?.model && pretrain.summary.ready) {
          try {
            const reviewed = Pretraining.reviewPredictions(sample,preds,pretrain.model);
            const filtered = replay(sample,store.rules,store.bands,{quantPreds:reviewed}).records;
            const comparison = compareWithRules(filtered);
            // 不能靠复核挽救本来未达标的正式模型。额外启用还须通过独立的加仓对照。
            const formalPassed = result.usable && compare.add.passed
              && Number.isFinite(compare.objectiveDelta) && compare.objectiveDelta >= 0;
            pretrain.validation = Pretraining.validateAdds({original:withQuant.records,filtered,
              preds:reviewed,summary:pretrain.summary,comparison,formalPassed});
            if (pretrain.validation.passed) {
              addReview = pretrain.model;
              compare = comparison;
            }
          } catch {
            pretrain.validation = {passed:false,reason:'独立加仓对照不可用，保留原模型检查'};
          }
        }
      }

      const latest = readStore();
      const prev = latest.quant;
      const changed = unchanged(latest);
      if (changed) return {ok:false,reason:changed};
      // 概率验证通过之后仍需证明对持仓动作有用，防止靠极少出手获得虚高命中率。
      if (compare && (!Number.isFinite(compare.objectiveDelta) || compare.objectiveDelta < 0)) {
        result.usable = false;
        const reason = !Number.isFinite(compare.objectiveDelta)
          ? '同日加减仓对照样本不足（两组均需至少 10 条可判定建议）'
          : '量化增强后的方向命中率与覆盖率综合表现低于规则基线';
        result.reason = [result.reason, reason].filter(Boolean).join('。');
      }
      if (compare && !compare.add.passed) {
        result.usable = false;
        result.reason = [result.reason, compare.add.reason].filter(Boolean).join('。');
      }
      if (!compare && result.usable) {
        result.usable = false;
        result.reason = '缺少同日加减仓对照，保留规则策略';
      }
      const ok = result.usable && Boolean(model);
      latest.quant = quantService.clampQuantConfig({
        ...prev,
        days: windowDays,
        readiness:checked, pretrain, basket,
        trainedAt: result.trainedAt,
        usable: ok,
        reason: result.reason || '',
        sample: result.sample,
        metrics: result.metrics,
        factors: result.factors,
        model: ok ? {...model,...(addReview ? {addReview} : {}),trainedAt:result.trainedAt,universe:[...history.universe].sort(),
          delayed:history.separate,holdingKey:history.holdingKey} : null,
        live:null,
        compare,
        history: [
          ...(prev.history || []),
          {
            at: result.trainedAt,
            rows: result.sample ? result.sample.rows : 0,
            days: windowDays,
            auc: result.metrics ? result.metrics.auc : null,
            brier: result.metrics ? result.metrics.brier : null,
            usable: ok,
            reason: result.reason || '',
          },
        ].slice(-10),
      });
      saveMeta(latest);
      return {
        ok: true,
        trained:true,
        usable: ok,
        reason: result.reason || '',
        sample: result.sample,
        metrics: result.metrics,
        factors: result.factors,
        compare,
        modelVersion: model?.version || '',
      };
    } finally {
      quantTrainState = { inFlight: false, startedAt: 0 };
    }
  }

  /** 保存量化开关（权重/门槛/否决模式在策略参数 rules 里，不在这里） */
  function saveQuantConfig(patch = {}) {
    const store = readStore();
    const src = patch && typeof patch === 'object' ? patch : {};
    const previousDays = store.quant.days;
    store.quant = quantService.clampQuantConfig({
      ...store.quant,
      ...(src.enabled === undefined ? {} : { enabled: src.enabled }),
      ...(src.autoTrain === undefined ? {} : { autoTrain: src.autoTrain }),
      ...(src.days === undefined ? {} : { days: src.days }),
    });
    if (previousDays !== store.quant.days) invalidateComparison(store, '训练窗口已改变，请重新训练');
    saveMeta(store);
    return { ok: true, quant: quantState(store) };
  }

  /** 对外量化状态（快照与状态接口共用） */
  function quantState(storeLike) {
    const store = storeLike || readStore();
    const snap = quantService.snapshotOf(store.quant);
    if (snap.usable && store.quant.model?.holdingKey && deps.currentHoldings) {
      const current = deps.currentHoldings();
      if (quantService.holdingKey(current) !== store.quant.model.holdingKey
        || (store.quant.model.delayed && JSON.stringify(delayedCodes(current)) !== JSON.stringify(store.quant.model.delayed))) {
        snap.usable = false;
        snap.reason = '持仓代码、份额或成本已变化，当前按规则分析，请用新组合重新训练';
      }
    }
    return {
      ...snap,
      // 决策侧的融合参数以 rules 为准（策略参数弹窗 / 体检 / 手动都能改）
      weight: store.rules.quantWeight,
      addProb: store.rules.quantAddProb,
      cutProb: store.rules.quantCutProb,
      vetoMode: store.rules.quantVeto,
      compare: store.quant.compare || null,
      training: quantTrainState.inFlight,
    };
  }

  /** 实时预测用的模型（未启用 / 不可用 / 无模型时返回 null） */
  function getQuantModel(rows) {
    // 盘中每次预测只读配置，不加载数百条历史记录。名单改变后暂时退回规则。
    const meta = strategyStore.loadMeta();
    const q = quantService.clampQuantConfig(meta?.quant);
    const model = quantService.matchedModel(q, rows);
    if (!model) return null;
    const delayed = rows ? delayedCodes(rows, meta) : model.delayed || (meta?.qdii?.items || []).map(p => String(p.code));
    if (model.delayed && JSON.stringify(model.delayed) !== JSON.stringify(delayed)) return null;
    return delayed.length ? {...model, delayed} : model;
  }

  async function backfillNow({ days = 130, force = false } = {}) {
    const windowDays = Math.max(30, Math.min(180, Math.trunc(Number(days) || 130)));
    const history = await buildHistory({ days: windowDays, refresh: force });
    const store = readStore();
    const existing = new Set(store.records
      .filter((r) => !(force && r.source === 'backfill'))
      .map((r) => r.date));
    const writable = history.dates.filter((d) => !existing.has(d));
    if (!writable.length) {
      return {
        ok: true, records: 0, skipped: history.skipped, empty: 0, quality: history.quality,
        from: history.from, to: history.to, missing: history.missing,
        reason: 'nothing-to-do', tune: null,
      };
    }
    const replayed = replay(history, store.rules, store.bands);
    const wanted = new Set(writable);
    let made = 0;
    let empty = 0;
    for (const record of replayed.records) {
      if (!wanted.has(record.date)) { empty += 1; continue; }
      persistRecord(record);
      made += 1;
    }
    // 没有任何建议的日期（全「未更新」）不计入落库
    const skippedEmpty = writable.length - made;

    const after = readStore();
    after.backfill = {
      at: Date.now(),
      days: windowDays,
      from: history.from,
      to: history.to,
      records: made,
      skipped: history.skipped,
      empty: skippedEmpty,
      missing: history.missing,
      codes: history.codes.length,
      quality: history.quality,
    };
    saveMeta(after);
    // 只用有当日留存的样本分段验证，事后推算的日期不会进入调参。
    const tune = after.autoTune.enabled ? await runAutoTuneV2({ force: true, history }).catch(() => null) : null;
    return {
      ok: true,
      records: made,
      skipped: history.skipped,
      empty: skippedEmpty,
      from: history.from,
      to: history.to,
      missing: history.missing,
      quality: history.quality,
      tune,
    };
  }

  /* ---------------- 参数体检 / 自动调参 v2（v2.9.1） ----------------
     目标函数 = 方向性命中率 × sqrt(覆盖率)，样本不足不动；
     坐标搜索每次只动一个参数，三个前推窗口分别选出一个候选。
     末段和至少一个之前的区间须共同确认同一项调整。
     ------------------------------------------------- */
  // eslint-disable-next-line no-unused-vars
  const TUNE_FIELDS = ['addScore', 'cutScore', 'addDip', 'cutDip', 'cutMaxDip', 'maxActionsPerDay', 'baseRatio', 'marketWeight', 'addTrendConfirm'];

  function statsOfRecords(records, {excludeRisk=true}={}) {
    const items = [];
    for (const r of records || []) for (const it of (r && r.eval && r.eval.items) || []) items.push(it);
    // 「不变」只有对或中性，不是方向预测。把它当作命中会鼓励模型永远不调仓。
    const riskCount=items.filter(it=>it.rule==='concentration').length;
    const actions = items.filter(it => (it.action==='add'||it.action==='cut') && (!excludeRisk || it.rule!=='concentration'));
    const stats = summarizeEval(actions);
    const total = (records || []).reduce((sum,r)=>sum+Math.max(r.eligible || 0,
      (r.items?.length ?? r.eval?.items?.length ?? 0)+(r.observe?.length || 0)),0);
    const eligible = Math.max(0,total-(excludeRisk?riskCount:0));
    return { ...stats, total:eligible,riskCount,coverageRate:eligible?stats.decided/eligible:null };
  }

  function objectiveOf(stats, minSamples = 20) {
    if (!stats || !Number.isFinite(stats.decided) || stats.decided < Math.max(10, minSamples)) return null;
    const hit = Number.isFinite(stats.hitRate) ? stats.hitRate : 0;
    const cov = Number.isFinite(stats.coverageRate) ? stats.coverageRate : 0;
    return Math.round(hit * Math.sqrt(Math.max(0, cov)) * 10000) / 10000;
  }

  /** 候选参数：每次只动一个字段，幅度有上限（避免一步跳太远） */
  function candidateMoves(rules) {
    const R = normalizeStrategyRules(rules);
    const moves = [];
    const add = (field, to, step) => {
      const next = normalizeStrategyRules({ ...R, [field]: to })[field];
      if (String(next) !== String(R[field])) moves.push({ field, from: R[field], to: next, step });
    };
    add('addScore', R.addScore + 5, '+5');
    add('addScore', R.addScore - 5, '-5');
    add('cutScore', R.cutScore + 5, '+5');
    add('cutScore', R.cutScore - 5, '-5');
    add('addDip', R.addDip + 0.4, '+0.4');
    add('addDip', R.addDip - 0.4, '-0.4');
    add('cutDip', R.cutDip + 0.5, '+0.5');
    add('cutDip', R.cutDip - 0.5, '-0.5');
    add('cutMaxDip', R.cutMaxDip + 1, '+1');
    add('cutMaxDip', R.cutMaxDip - 1, '-1');
    add('maxActionsPerDay', R.maxActionsPerDay + 1, '+1');
    add('maxActionsPerDay', R.maxActionsPerDay - 1, '-1');
    add('baseRatio', R.baseRatio + 5, '+5');
    add('baseRatio', R.baseRatio - 5, '-5');
    add('marketWeight', R.marketWeight + 0.5, '+0.5');
    add('marketWeight', R.marketWeight - 0.5, '-0.5');
    moves.push({ field: 'addTrendConfirm', from: R.addTrendConfirm, to: !R.addTrendConfirm, step: 'toggle' });
    return moves;
  }

  let lastSearch = null; // 最近一次体检结果，applyTuneCandidate 只接受它推荐的那一档

  /**
   * 参数体检：不改参数，只返回「当前参数 vs 建议参数」以及训练 / 验证两段指标。
   * 数据来自 buildHistory + replay（与回测同一份历史，不重复抓行情）。
   */
  async function tuneSearch({ days = 130, refresh = false, history: supplied = null } = {}) {
    lastSearch = null;
    if (supplied?.quantOnly) {
      throw Object.assign(new Error('概率模型的分组样本不能代替全组合调参'), { status: 422 });
    }
    const history = verifiedHistory(supplied || await buildHistory({ days, refresh, validationOnly: true }));
    if (history.dates.length < 4 && history.quality?.excludedDays) {
      throw Object.assign(new Error('缺少当日留存估值，已排除 ' + history.quality.excludedDays + ' 天，剩余日期不足以调参'), { status: 422 });
    }
    if (history.missing?.length) throw Object.assign(new Error('持仓历史数据不完整，暂停调参'), { status: 422 });
    const store = readStore();
    const cfg = store.autoTune;
    const bands = store.bands;
    const minSamples = Math.min(200, Math.max(5, Number(cfg.minSamples) || 20));
    const minDelta = Math.min(0.5, Math.max(0.005, Number(cfg.minDelta) || 0.03));
    const foldRatio = Math.min(0.9, Math.max(0.5, Number(cfg.foldRatio) || 0.7));

    const baseReplay = replay(history, store.rules, bands);
    const alternatives = candidateMoves(store.rules).map(move=>({
      ...move, records:replay(history,{...store.rules,[move.field]:move.to},bands).records
    }));
    // 用同一组日历边界比较所有候选，缺信号不能挪动检验区间。
    const dates=[...new Set(history.dates)].sort();
    if (dates.length<4) throw Object.assign(new Error('回放日期不足'),{status:422});
    const finalStart=Math.floor(dates.length*foldRatio);
    const width=Math.max(1, Math.floor(finalStart/4));
    const windows=[];
    let candidates=[], baseTrain, baseValid;
    for (const [start,stop] of [[finalStart-2*width,finalStart-width],[finalStart-width,finalStart],[finalStart,dates.length]]) {
      if (start<1 || start>=stop) continue;
      const from=dates[start], to=dates[stop-1];
      const evaluate=(records,train)=>{
        const part = train ? records.filter(r=>r.date<from
          && (r.eval?.items||[]).every(it=>!it.evalDate || (it.knownDate || it.evalDate)<from))
          : records.filter(r=>r.date>=from && r.date<=to && (stop===dates.length
            || (r.eval?.items || []).every(it=>!it.evalDate || (it.knownDate || it.evalDate)<dates[stop])));
        const stats=statsOfRecords(part);
        const days=part.filter(r=>r.eval?.items?.some(it=>it.rule!=='concentration'
          && ['add','cut'].includes(it.action) && ['right','wrong'].includes(it.verdict))).length;
        const minRows=train || stop===dates.length ? minSamples : Math.ceil(minSamples/2);
        return {...stats,days,objective:days<5?null:objectiveOf(stats,minRows)};
      };
      baseTrain=evaluate(baseReplay.records,true);
      baseValid=evaluate(baseReplay.records,false);
      candidates=alternatives.map(({records,...mv})=>({...mv,train:evaluate(records,true),validate:evaluate(records,false)}));
      const rank=c=>c.train.objective ?? -1;
      candidates.sort((a,b)=>rank(b)-rank(a));
      // 只检验训练段唯一选出的候选。候选不达标时禁止试第二名。
      const c=candidates[0];
      const chosen=c && c.train.objective!=null && baseTrain.objective!=null && c.train.objective>baseTrain.objective;
      const valid=chosen && c.validate.objective!=null && baseValid.objective!=null;
      const delta=valid ? round4(c.validate.objective-baseValid.objective) : null;
      const passed=!!(valid && delta>=minDelta && c.validate.hitRate>=baseValid.hitRate);
      windows.push({from,to,trainEnd:dates[start-1],days:stop-start,
        candidate:chosen?{field:c.field,to:c.to}:null,delta,passed,
        baseline:baseValid.objective,objective:chosen?c.validate.objective:null,
        decided:chosen?c.validate.decided:0,decidedDays:chosen?c.validate.days:0,
        reason:!chosen?'训练段无改善':!valid?'可判定样本或日期不足':passed?'通过':
          c.validate.hitRate<baseValid.hitRate?'方向命中率下降':'综合改善未达阈值'});
    }
    const winner=candidates[0];
    const final=windows.at(-1);
    // 末段必须通过，且同一调整至少两段独立入选并通过。
    const support=winner ? windows.filter(w=>w.passed && w.candidate?.field===winner.field && w.candidate.to===winner.to).length : 0;
    const best=final?.passed && windows.length===3 && support>=2 ? winner : null;
    const brief = (c) => ({
      objective: c.objective,
      hitRate: c.hitRate,
      coverageRate: c.coverageRate,
      neutralRate: c.neutralRate,
      decided: c.decided,
      total: c.total,
    });
    const payload = {
      ok: true,
      sample: {
        days: history.days,
        from: history.from,
        to: history.to,
        records: baseReplay.records.length,
        quality: history.quality,
        codes: history.codes.length,
      },
      rules: store.rules,
      windows, support,
      baseline: {
        train: brief(baseTrain),
        validate: brief(baseValid),
      },
      candidates: candidates.slice(0, 8).map((c) => ({
        field: c.field,
        from: c.from,
        to: c.to,
        step: c.step,
        train: brief(c.train),
        validate: brief(c.validate),
      })),
      best: best
        ? { field: best.field, from: best.from, to: best.to, step: best.step, train: brief(best.train), validate: brief(best.validate) }
        : null,
      minSamples,
      minDelta,
      foldRatio,
    };
    lastSearch = { at: Date.now(), payload, bands: store.bands, cfg, holdingKey: history.holdingKey };
    return payload;
  }

  /** 采纳体检建议（只接受最近一次体检推荐的那一档，避免前端传任意值） */
  function applyTuneCandidate({ field, to } = {}) {
    const recommended = lastSearch && lastSearch.payload && lastSearch.payload.best;
    if (!recommended) return { ok: false, reason: 'no-search', message: '先跑一次「参数体检」' };
    if (String(recommended.field) !== String(field) || String(recommended.to) !== String(to)) {
      return { ok: false, reason: 'not-recommended', message: '只接受最近一次体检推荐的那一档参数' };
    }
    const store = readStore();
    if (lastSearch.holdingKey && deps.currentHoldings && quantService.holdingKey(deps.currentHoldings()) !== lastSearch.holdingKey) {
      return { ok: false, reason: 'holdings-changed', message: '持仓已变化，请重新运行参数体检' };
    }
    if (Date.now() - lastSearch.at > 30 * 60 * 1000
      || JSON.stringify([store.rules, store.bands, store.autoTune]) !== JSON.stringify([lastSearch.payload.rules, lastSearch.bands, lastSearch.cfg])) {
      return { ok: false, reason: 'expired', message: '参数已变化或结果过期，请重新运行参数体检' };
    }
    const next = normalizeStrategyRules({ ...store.rules, [recommended.field]: recommended.to });
    if (String(next[recommended.field]) === String(store.rules[recommended.field])) {
      return { ok: false, reason: 'no-change', message: '参数已经是该值' };
    }
    const before = { ...store.rules };
    store.rules = next;
    invalidateComparison(store, '已采纳新规则，请重新训练后再使用量化');
    const tune = {
      at: Date.now(),
      date: dateKeyOf(),
      trigger: 'search',
      changes: [{
        field: recommended.field,
        from: before[recommended.field],
        to: next[recommended.field],
        hitRate: recommended.validate.hitRate,
        samples: recommended.validate.decided,
      }],
      before,
      after: { ...next },
      metrics: { baseline: lastSearch.payload.baseline, best: recommended, sample: lastSearch.payload.sample, windows:lastSearch.payload.windows },
    };
    store.tunes = [...(store.tunes || []), tune].slice(-MAX_TUNES);
    saveMeta(store);
    return { ok: true, rules: next, tune };
  }

  /**
   * 自动调参 v2：回放历史 → 坐标搜索 → 前后验证 → 只采纳一项。
   * 历史取不到（离线/无持仓）时不调整参数。
   */
  async function runAutoTuneV2({ force = false, history = null } = {}) {
    const store = readStore();
    const cfg = store.autoTune;
    if (!cfg.enabled && !force) return { tuned: false, reason: 'disabled' };
    const today = dateKeyOf();
    if (!force && cfg.lastTuneDate === today) return { tuned: false, reason: 'already-tuned-today' };
    let search = null;
    try {
      search = await tuneSearch({ days: history?.days || 130, history });
    } catch (err) {
      // 没有样本外验证结果时，禁止回退到仅凭历史命中率自动改参。
      return { tuned: false, reason: 'history-unavailable', message: err?.status === 422 ? err.message : '可验证历史不足，本次保留原参数' };
    }
    const latest = readStore();
    if (lastSearch?.payload !== search || (lastSearch.holdingKey && deps.currentHoldings
      && quantService.holdingKey(deps.currentHoldings()) !== lastSearch.holdingKey)) {
      return { tuned: false, reason: 'holdings-changed' };
    }
    if (JSON.stringify([latest.rules, latest.bands, latest.autoTune]) !== JSON.stringify([store.rules, store.bands, cfg])) {
      return { tuned: false, reason: 'settings-changed' };
    }
    Object.assign(store, latest, { autoTune: cfg });
    if (!search || !search.best) {
      store.autoTune.lastTuneDate = today;
      saveMeta(store);
      return { tuned: false, reason: 'no-improvement', search };
    }
    const best = search.best;
    const before = { ...store.rules };
    store.rules = normalizeStrategyRules({ ...store.rules, [best.field]: best.to });
    invalidateComparison(store, '自动调参已改变规则，请重新训练后再使用量化');
    store.autoTune.lastTuneDate = today;
    const tune = {
      at: Date.now(),
      date: today,
      trigger: force ? 'backfill' : 'auto-replay',
      changes: [{
        field: best.field,
        from: before[best.field],
        to: store.rules[best.field],
        hitRate: best.validate.hitRate,
        samples: best.validate.decided,
      }],
      before,
      after: { ...store.rules },
      metrics: { baseline: search.baseline, best, sample: search.sample, windows:search.windows },
    };
    store.tunes = [...(store.tunes || []), tune].slice(-MAX_TUNES);
    saveMeta(store);
    return { tuned: true, tune, search };
  }

  /* ---------------- 统计 ---------------- */
  function bucketOfScore(score) {
    if (score === null || score === undefined || !Number.isFinite(Number(score))) return '无评分';
    const s = Number(score);
    if (s < 35) return '<35';
    if (s < 45) return '35-45';
    if (s < 65) return '45-65';
    if (s < 80) return '65-80';
    return '>=80';
  }

  function buildStats(store, { source = 'all' } = {}) {
    const records = (store.records || []).filter((r) => {
      if (source === 'push') return r.source === 'push';
      if (source === 'live') return r.source !== 'backfill' && !r.backfill;
      if (source === 'backfill') return r.source === 'backfill' || r.backfill;
      return true;
    });
    const evaluated = records.filter((r) => r.eval);
    const pairs = [];
    for (const r of evaluated) for (const it of r.eval.items || []) pairs.push({ it, record: r });
    const items = pairs.map((p) => p.it);

    const byAction = {};
    for (const action of ['add', 'cut', 'hold']) {
      const sub = items.filter((it) => it.action === action);
      byAction[action] = { n: sub.length, ...summarizeEval(sub) };
    }

    // 评分区间只统计「加仓 / 减仓」：不变没有方向性评分，硬分档会误导。
    const byScore = {};
    const scoreGroups = {};
    for (const it of items.filter((x) => (x.action === 'add' || x.action === 'cut') && x.rule !== 'concentration')) {
      const key = bucketOfScore(it.score);
      if (!scoreGroups[key]) scoreGroups[key] = [];
      scoreGroups[key].push(it);
    }
    for (const key of Object.keys(scoreGroups)) {
      byScore[key] = { n: scoreGroups[key].length, ...summarizeEval(scoreGroups[key]) };
    }

    // 按市场氛围分档：验证「偏空时少加仓 / 偏多时多加仓」到底有没有效果。
    const byMarket = Object.create(null);
    const marketGroups = Object.create(null);
    for (const { it, record } of pairs) {
      const key = (record.market && record.market.verdict) || '未记录';
      if (!marketGroups[key]) marketGroups[key] = [];
      marketGroups[key].push(it);
    }
    for (const key of Object.keys(marketGroups)) {
      byMarket[key] = { n: marketGroups[key].length, ...summarizeEval(marketGroups[key]) };
    }

    const overall = summarizeEval(items);
    const directional = statsOfRecords(evaluated,{excludeRisk:false});
    const predictive = statsOfRecords(evaluated);
    const actionable = items.filter(it=>it.rule!=='concentration');
    predictive.add=summarizeEval(actionable.filter(it=>it.action==='add'));
    predictive.cut=summarizeEval(actionable.filter(it=>it.action==='cut'));
    const ordered=evaluated.slice().sort((a,b)=>a.date.localeCompare(b.date));
    predictive.recent=statsOfRecords(ordered.slice(-20));
    predictive.previous=statsOfRecords(ordered.slice(-40,-20));
    // 同一天的多个基金常受同一个市场因素驱动，同时展示按日等权的结果。
    const days = ordered.map(r => statsOfRecords([r])).filter(d => d.decided > 0);
    predictive.decidedDays = days.length;
    predictive.dailyHitRate = days.length ? round4(days.reduce((n,d) => n + d.hitRate, 0) / days.length) : null;
    predictive.byMarket = Object.create(null);
    for (const [key, group] of Object.entries(marketGroups)) {
      const subset = group.filter(it => it.rule !== 'concentration' && (it.action === 'add' || it.action === 'cut'));
      if (subset.length) predictive.byMarket[key] = { n: subset.length, ...summarizeEval(subset) };
    }
    // v2.33.0：口径可信度——多少天的决策真的基于 15:00 冻结估值。
    // 14:35 自动记录若拿到盘中实时估值，会落在 unfrozen 里；这两组混在一起算命中率会失真。
    const frozenRecords = evaluated.filter((r) => r.decisionFrozen === true);
    const unfrozenRecords = evaluated.filter((r) => r.decisionFrozen === false);
    const caliber = {
      frozenDays: frozenRecords.length,
      unfrozenDays: unfrozenRecords.length,
      unknownDays: evaluated.length - frozenRecords.length - unfrozenRecords.length,
      frozenHitRate: summarizeEval(frozenRecords.flatMap((r) => r.eval.items || [])).hitRate,
      unfrozenHitRate: summarizeEval(unfrozenRecords.flatMap((r) => r.eval.items || [])).hitRate,
    };
    const recent = evaluated
      .slice(-10)
      .reverse()
      .map((r) => ({ date: r.date, counts: summarizeEval(r.eval.items || []), hitRate: summarizeEval(r.eval.items || []).hitRate }));

    return {
      days: evaluated.length,
      items: items.length,
      overall,
      directional, predictive,
      byAction,
      byScore,
      byMarket,
      caliber,
      recent,
      lastEvaluated: evaluated.length ? evaluated[evaluated.length - 1].date : null,
    };
  }

  /** 文字建议（人工参考；实际改参数由下面的自动调参完成） */
  function buildSuggestions(stats, rules) {
    const out = [];
    const signal = stats.predictive;
    const rate = s => (s.hitRate * 100).toFixed(1) + '%（' + s.right + '/' + s.decided + '）';
    for (const [action, name, field] of [['add','加仓','addScore'], ['cut','减仓','cutScore']]) {
      const rows = signal?.[action] || stats.byAction[action];
      if (!rows || rows.decided < 5 || !Number.isFinite(rows.hitRate)) continue;
      const level = rows.hitRate < 0.5 ? 'warn' : 'info';
      const next = rows.decided < 10 || (signal?.decidedDays ?? stats.days) < 5
        ? '可判定条数或日期偏少，暂不据此改参数。'
        : '可在参数体检中与当前评分门槛 ' + rules[field] + ' 分做分段比较，先核对覆盖率和末段表现。';
      out.push({ key: field, level, text: name + '方向命中 ' + rate(rows) + '。' + next });
    }
    const bear = signal?.byMarket?.['偏空'];
    if (bear?.decided >= 5 && bear.hitRate < 0.5) {
      out.push({ key: 'marketWeight', level: 'warn', text: '偏空时的方向命中为 ' + rate(bear)
        + '。可分别核对加仓和减仓信号，市场氛围权重需另做分段验证。' });
    }
    if (signal && signal.decidedDays >= 5 && Math.abs(signal.dailyHitRate - signal.hitRate) >= 0.1) {
      out.push({ key: 'dateWeight', level: 'info', text: '按天平均和按条统计的命中率相差至少 10 个百分点。'
        + '个别日期信号较多，请结合分段结果判断稳定性。' });
    }
    if (stats.days < 5 || (signal && (signal.decidedDays < 5 || signal.decided < 10))) {
      out.push({ key: 'sample', level: 'info', text: '当前有 ' + stats.days
        + ' 天实际记录已回评。加减仓方向样本仍少，历史回放和集中度减仓不计入这些提示。' });
    }
    return out;
  }

  /* ---------------- 自动调参 ---------------- */

  /**
   * 按命中率自动改评分门槛。返回 { tuned, tune?, reason }。
   * 只动 addScore / cutScore，且每天最多一次；命中率达标时不动（不自动放宽）。
   */
  function runAutoTune(store, stats, { force = false, manual = false } = {}) {
    const cfg = store.autoTune;
    if (!cfg.enabled && !force) return { tuned: false, reason: 'disabled' };
    const today = dateKeyOf();
    if (!force && cfg.lastTuneDate === today) return { tuned: false, reason: 'already-tuned-today' };

    const add = stats.byAction.add || {};
    const cut = stats.byAction.cut || {};
    const changes = [];
    const before = { ...store.rules };

    if (add.decided >= cfg.minSamples && add.hitRate !== null && add.hitRate < cfg.minHitRate) {
      const next = Math.min(100, Number(store.rules.addScore) + cfg.step);
      if (next !== Number(store.rules.addScore)) {
        store.rules.addScore = next;
        changes.push({ field: 'addScore', from: before.addScore, to: next, hitRate: add.hitRate, samples: add.decided });
      }
    }
    if (cut.decided >= cfg.minSamples && cut.hitRate !== null && cut.hitRate < cfg.minHitRate) {
      const next = Math.max(5, Number(store.rules.cutScore) - cfg.step);
      if (next !== Number(store.rules.cutScore)) {
        store.rules.cutScore = next;
        changes.push({ field: 'cutScore', from: before.cutScore, to: next, hitRate: cut.hitRate, samples: cut.decided });
      }
    }

    cfg.lastTuneDate = today;
    if (!changes.length) {
      saveMeta(store);
      return { tuned: false, reason: 'no-change', stats: { addSamples: add.decided, cutSamples: cut.decided } };
    }

    invalidateComparison(store, '调参已改变规则，请重新训练后再使用量化');
    const tune = {
      at: Date.now(),
      date: today,
      trigger: manual ? 'manual' : 'auto',
      changes,
      before,
      after: { ...store.rules },
    };
    store.tunes = [...(store.tunes || []), tune].slice(-MAX_TUNES);
    saveMeta(store);
    return { tuned: true, tune };
  }

  /** 回滚上一次调参（把被改的字段改回去） */
  function rollbackLastTune() {
    const store = readStore();
    const last = (store.tunes || []).slice(-1)[0];
    if (!last) return { ok: false, reason: 'no-tune-history' };
    const restored = { ...store.rules };
    for (const change of last.changes || []) {
      if (restored[change.field] !== undefined) restored[change.field] = change.from;
    }
    store.rules = normalizeStrategyRules(restored);
    invalidateComparison(store, '规则已回滚，请重新训练后再使用量化');
    store.tunes = store.tunes.slice(0, -1).concat([{ ...last, rolledBackAt: Date.now(), trigger: 'rollback' }]);
    saveMeta(store);
    return { ok: true, rules: store.rules, rolledBack: last };
  }

  function setAutoTuneConfig(patch = {}) {
    const store = readStore();
    store.autoTune = clampAutoTune({ ...store.autoTune, ...(patch && typeof patch === 'object' ? patch : {}) });
    saveMeta(store);
    return { ok: true, autoTune: store.autoTune };
  }

  /* ---------------- 对外快照 ---------------- */

  /**
   * 客户端「我的策略表现」（v2.24.0）：只给聚合数字，不含任何持仓代码 / 原因 / 金额，
   * 避免把后台的仓位明细暴露成"人人可见"。
   */
  function performance() {
    const store = readStore();
    const all = buildStats(store, { source: 'all' });
    const live = buildStats(store, { source: 'live' });
    const bf = buildStats(store, { source: 'backfill' });
    const pick = (s) => ({
      days: s.days,
      items: s.items,
      right: s.overall.right,
      wrong: s.overall.wrong,
      flat: s.overall.flat,
      skipped: s.overall.skipped,
      decided: s.overall.decided,
      total: s.overall.total,
      hitRate: s.overall.hitRate,
      coverageRate: s.overall.coverageRate,
      directional: s.directional,
      predictive: { ...s.predictive, byMarket: undefined },
    });
    const byAction = {};
    for (const k of ['add', 'cut', 'hold']) {
      const x = all.byAction[k] || {};
      byAction[k] = {
        n: x.n || 0,
        right: x.right || 0,
        wrong: x.wrong || 0,
        flat: x.flat || 0,
        hitRate: x.hitRate === undefined ? null : x.hitRate,
      };
    }
    const q = quantState(store);
    const liveActions = {
      add: { n: live.predictive.add.total, ...live.predictive.add },
      cut: { n: live.predictive.cut.total, ...live.predictive.cut },
      hold: live.byAction.hold,
    };
    return {
      ok: true,
      scope: '主账号持仓（系统级口径）',
      paperReview:paperState(store),
      updatedAt: Date.now(),
      all: pick(all),
      live: { ...pick(live), byAction: liveActions, lastEvaluated: live.lastEvaluated },
      backfill: pick(bf),
      byAction,
      lastEvaluated: all.lastEvaluated,
      bands: store.bands,
      quant: {
        enabled: Boolean(q && q.enabled),
        usable: Boolean(q.usable),
        annotateOnly: q.weight === 0 || q.vetoMode === 'off',
        trainedAt: q ? q.trainedAt : 0,
        auc: q && q.metrics ? q.metrics.auc : null,
        compare: q && q.compare ? q.compare : null,
      },
      note: '用决策后 15 天内首次公布的有效涨跌回评。方向命中率只看实际记录的加减仓，排除集中度减仓和历史回放。覆盖率分母含观察和不变。统计不代表投资收益，不构成投资建议。',
    };
  }

  function snapshot({ limit = 60, source = 'all', ...extra } = {}) {
    const store = readStore();
    const today = dateKeyOf();
    // 合计只用于展示，自动调参另取可验证的历史分段比较。
    const stats = buildStats(store, { source: 'all' });
    const statsLive = buildStats(store, { source: 'live' });
    const statsBackfill = buildStats(store, { source: 'backfill' });
    const suggestions = buildSuggestions(statsLive, store.rules);
    const sourceFilter = ['live', 'backfill', 'all'].includes(String(source)) ? String(source) : 'all';
    const maxRows = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 60)));
    const mapped = store.records
      .slice()
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .map((r) => ({
        date: r.date,
        slotTime: r.slotTime,
        sentAt: r.sentAt || null,
        ...(r.paperReview ? { paperReview:r.paperReview } : {}),
        source: r.source,
        backfill: r.source === 'backfill' || Boolean(r.backfill),
        late: Boolean(r.late),
        // 旧记录没有 decisionBasis：只要有一个标的用了真实净值，就标「旧净值口径」；
        // 全部是估值/穿透估算的（如 11/18 17:04 补记）则应标 15:00 估值，不能冤枉成净值口径。
        decisionBasis: r.decisionBasis || ((r.eval && Array.isArray(r.eval.items) ? r.eval.items : (r.items || []))
          .some((it) => it && String(it.pctKind) === 'nav') ? 'nav' : 'estimate'),
        // v2.33.0：true=15:00 冻结估值；false=盘中实时估值；null/缺省=旧记录（无法判断）
        decisionFrozen: r.decisionFrozen === true ? true : (r.decisionFrozen === false ? false : null),
        revisedFrom: r.revisedFrom || '',
        estimateKinds: r.estimateKinds || null,
        reconstructed: r.reconstructed,
        excludedFromValidation: r.excludedFromValidation,
        bands: r.bands || null,
        createdAt: r.createdAt,
        market: r.market || null,
        snapshot: r.snapshot,
        eval: normalizeEval(r.eval),
        items: r.items,
        pending: r.pending,
        // v2.9.1：被过滤掉的动作（趋势未确认 / 跌幅过大 / 每日上限），后台历史明细里展示
        observe: r.observe || [],
      }));
    const records = (sourceFilter === 'live'
      ? mapped.filter((r) => !r.backfill)
      : sourceFilter === 'backfill'
        ? mapped.filter((r) => r.backfill)
        : mapped).slice(0, maxRows);
    return {
      ok: true,
      today,
      isWeekday: isWeekdayKey(today),
      clockMinutes: shanghaiClockMinutes(),
      rules: store.rules,
      bands: store.bands,
      autoTune: store.autoTune,
      tunes: (store.tunes || []).slice().reverse().slice(0, 10),
      stats,
      statsLive,
      statsPushed: buildStats(store, { source: 'push' }),
      paperReview:paperState(store),
      statsBackfill,
      // v2.23.0：量化增强状态（模型指标 / 因子 IC / 对比 / 训练记录）
      quant: quantState(store),
      qdii: qdii.state(),
      backfill: store.backfill || null,
      suggestions,
      records,
      todayRecord: mapped.find((r) => r.date === today) || null,
      ...extra,
    };
  }

  function saveConfig({ rules, bands, paperMode } = {}) {
    if (paperMode !== undefined && !Paper.MODES.includes(paperMode)) {
      throw Object.assign(new Error('无效的模拟盘复核模式'), {status:400});
    }
    const store = readStore();
    if (paperMode !== undefined) store.paperMode = paperMode;
    const priorBands = store.bands;
    const priorRules = store.rules;
    // 与现有值合并：前端只提交弹窗里的字段，不能把没提交的（趋势确认 / 每日上限 /
    // 量化权重等）悄悄重置成默认值 —— 这是 v2.22.0 之前的一个隐性 bug。
    if (rules && typeof rules === 'object') store.rules = normalizeStrategyRules({ ...store.rules, ...rules });
    if (bands && typeof bands === 'object') {
      store.bands = clampBands({ ...store.bands, ...bands });
    }
    if (priorBands.addBand !== store.bands.addBand || priorBands.cutBand !== store.bands.cutBand) {
      invalidateComparison(store, '涨跌判定阈值已改变，请重新训练');
    } else if (JSON.stringify(priorRules) !== JSON.stringify(store.rules)) {
      invalidateComparison(store, '策略参数已改变，请重新训练后再使用量化');
    }
    saveMeta(store, paperMode);
    return { ok: true, rules: store.rules, bands: store.bands, quant: quantState(store), paperReview:paperState(store) };
  }

  /**
   * 定时任务（每分钟调一次，内部做时间与幂等判断）：
   * 1) 补评价（昨天的净值出了就评）→ 2) 自动调参（每天最多一次）→ 3) 14:35 后自动记录
   */
  /** v2.33.0：重入锁——上游慢时每分钟 tick 会重叠，可能重复记录/重复调参 */
  let tickInFlight = false;

  async function tick() {
    if (tickInFlight) return { ok: true, skipped: 'in-flight' };
    tickInFlight = true;
    try {
      return await runTick();
    } finally {
      tickInFlight = false;
    }
  }

  let lastAutoTrainAttempt = 0;
  // 周训继续按原时段运行。另在新净值公布后检查样本，只有首次就绪才提前验证。
  // 升级后的首次检查兼容旧的混合持仓重检。取数失败不标为已完成，15 分钟后重试。
  async function autoTrainAfterNav(today, clock, records) {
    const weekday = isWeekdayKey(today);
    if (weekday && clock < 15 * 60 + 30 && (clock < 6 * 60 || clock >= 8 * 60 + 30)) return null;
    if (quantTrainState.inFlight || Date.now() - lastAutoTrainAttempt < 15 * 60 * 1000) return null;
    const meta = strategyStore.loadMeta();
    const q = quantService.clampQuantConfig(meta?.quant);
    if (!q.enabled || !q.autoTrain || (deps.canWrite && !deps.canWrite())) return null;
    const weekly = weekday && clock >= 15 * 60 + 30 && clock <= 16 * 60 + 30
      && (!q.trainedAt || Date.now() - q.trainedAt > 7 * 86400000);
    const upgrade = (!q.readiness || Pretraining.needsDiagnostics(q.pretrain))
      && (!weekday || clock >= 15 * 60 + 30);
    if (!weekly && !upgrade && (!weekday || !eveningCheckDue({
      today, clock, checkedAt:q.readiness?.checkedAt, records, holidays:deps.holidaysOf?.() || [],
    }))) return null;
    const holdings = deps.currentHoldings?.();
    const count = holdings ? delayedCodes(holdings,meta).length : 0;
    if (holdings && count === holdings.length) return null;
    const oldScope = !q.usable && count > 0 && q.sample?.quality && q.sample.quality.separateQdii == null;
    lastAutoTrainAttempt = Date.now();
    return trainQuantNow({ refresh:true, automatic:true, checkOnly:!weekly && !oldScope });
  }

  async function runTick() {
    const today = dateKeyOf();
    const weekday = isWeekdayKey(today);
    const clock = shanghaiClockMinutes();
    if (!weekday) {
      const recheck = await autoTrainAfterNav(today, clock, []).catch(() => null);
      return recheck ? { ok:true, quantTrain:recheck } : { ok:true, skipped:'weekend' };
    }
    const store = readStore();
    qdii.tick(store.quant);
    const existing = store.records.find((r) => r.date === today);
    const pendingEval = store.records.some(r => pendingEvaluation(r, today));
    const needRecord = existing ? existing.source !== 'push' && (!existing.items?.length
      || (existing.decisionFrozen === false && clock >= 15 * 60 + 5)) : clock >= AUTO_RECORD_AFTER;
    // 15:00 后仍短时拉取估值以便冻结，但不覆盖已发送的建议。空闲时跳过整组行情请求。
    const needFreeze = clock >= 15 * 60 && clock <= 15 * 60 + 5;
    const port = pendingEval || needRecord || needFreeze ? await collectPortfolio().catch(() => null) : null;
    if (needFreeze && port && existing?.source === 'push') {
      const closing = closingEstimates(port, today, Date.now());
      if (closing.length) {
        const saved = readStore().records.find(r => r.date === today && r.source === 'push');
        if (saved) {
          const byCode = new Map((saved.closingEstimates || []).map(x => [x.code, x]));
          for (const row of closing) if (!byCode.has(row.code)) byCode.set(row.code, row);
          if (byCode.size > (saved.closingEstimates || []).length) persistRecord({ ...saved, closingEstimates: [...byCode.values()] });
        }
      }
    }
    const series = pendingEval ? await navSeriesForPending(store.records, today).catch(() => null) : null;
    const evaluatedRecords = pendingEval && (port || series)
      ? evaluateRecords(store.records, port, today, store.bands, series) : [];
    for (const record of evaluatedRecords) persistRecord(record);

    const tune = evaluatedRecords.length ? await runAutoTuneV2({}).catch(() => null) : null;

    const quantTrain = await autoTrainAfterNav(today, clock, store.records).catch(() => null);
    if (evaluatedRecords.length) refreshQuantLive();

    let recorded = false;
    const todayRecord = readStore().records.find((r) => r.date === today);
    if (!port || todayRecord?.source === 'push') return { ok: true, date: today, evaluated: evaluatedRecords.length, recorded, autoTune: tune, quantTrain };
    if (!todayRecord && clock >= AUTO_RECORD_AFTER) {
      // 没有已推送记录时使用此刻估值，收盘后可用冻结值补记。
      const market = await safeMarketContext();
      const late = clock > 15 * 60 + 5;
      recorded = saveUnlessPushed(buildRecord(port, {
        slotTime: '14:30', source: 'auto', date: today, late, rules: store.rules, bands: store.bands, market,
      }));
    } else if (todayRecord
      && (todayRecord.items || []).length === 0
      && port.rows.some((r) => r.held && r.decisionPct != null && Number.isFinite(Number(r.decisionPct)))) {
      // 当天记录是空的（多半是 14:35 那一刻行情/估值暂时不可用），但现在已经有估值了：
      // 用 15:00 估值补记一次，避免页面一直显示「今天已记录但 0 条建议」。
      // 保留原记录的 source/slotTime，不篡改是自动还是手动。
      const market = await safeMarketContext();
      const late = clock > 15 * 60 + 5;
      recorded = saveUnlessPushed(buildRecord(port, {
        slotTime: todayRecord.slotTime || '14:30',
        source: todayRecord.source || 'auto',
        date: today,
        late,
        rules: store.rules,
        bands: store.bands,
        market,
      }));
    } else if (todayRecord
      && todayRecord.decisionFrozen === false
      && clock >= 15 * 60 + 5
      && port.rows.some((r) => r.held && r.estimateFrozen === true && Number.isFinite(Number(r.decisionPct)))) {
      // v2.33.0：14:35 那次记录用的是盘中实时估值（decisionFrozen=false）。
      // 收盘后估值已冻结，按 15:00 终值重记一次，保证次日评价的基准是「收盘价的估值」，
      // 而不是 14:35 那个时点的快照。重记后 decisionFrozen 变 true，下一轮不会再进这个分支。
      const market = await safeMarketContext();
      const revised = buildRecord(port, {
        slotTime: todayRecord.slotTime || '14:30',
        source: todayRecord.source || 'auto',
        date: today,
        late: true,
        rules: store.rules,
        bands: store.bands,
        market,
      });
      revised.revisedFrom = 'unfrozen';
      revised.revisedAt = Date.now();
      recorded = saveUnlessPushed(revised);
    }

    return { ok: true, date: today, evaluated: evaluatedRecords.length, recorded, autoTune: tune, quantTrain };
  }

  return {
    getRules,
    reviewPush,
    preparePushRecord,
    snapshot,
    performance,
    marketContext: () => safeMarketContext(),
    recordNow,
    evaluateNow,
    saveConfig,
    setAutoTuneConfig,
    runAutoTune: ({ force = false } = {}) => {
      const store = readStore();
      return runAutoTune(store, buildStats(store, { source: 'all' }), { force, manual: true });
    },
    rollbackLastTune,
    tick,
    judge,
    nextWeekdayKeys,
    buildStats,
    buildSuggestions,
    // v2.9.0 历史回测
    backfillNow,
    planBackfillDates,
    buildBackfillRecord,
    evaluateBackfillRecord,
    // v2.9.1 回放引擎 / 参数体检 / 自动调参 v2
    buildHistory,
    replay,
    tuneSearch,
    applyTuneCandidate,
    runAutoTuneV2,
    holdBandFor,
    statsOfRecords,
    objectiveOf,
    // v2.23.0 量化增强
    trainQuantNow,
    refreshQdii:qdii.refresh,
    saveQuantConfig,
    quantState,
    getQuantModel,
    quantPredictions: (history, bands) => quantService.predictForHistory({ history, bands }),
    refreshQuantLive,
  };
}

module.exports = { createStrategyLog, DEFAULT_BANDS, DEFAULT_AUTOTUNE };
