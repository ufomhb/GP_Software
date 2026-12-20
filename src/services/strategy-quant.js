'use strict';
/**
 * 策略量化增强（v2.23.0，2026-12-05）
 *
 * 定位：**不替换规则，做证据层**。
 * 规则（`classifyPortfolio`）仍然决定「加/减/不变」；量化只回答两件事：
 *   1) 这只标的下个交易日上涨 / 震荡 / 下跌的概率是多少；
 *   2) 这条规则信号值不值得信（概率不达标就否决，进「观察」而不是硬做）。
 *
 * 三个不变量：
 * - 关闭即等价：`enabled=false` 或模型不可用时，`classifyPortfolio` 走原路径，结果与 v2.22.0 完全一致；
 * - 样本外说话：所有对外指标来自 walk-forward（第 i 段只用前面所有段训练），不用「同批样本既调又评」；
 * - 失败即降级：训练失败保留旧模型，实时预测失败就当作没有量化，绝不影响推送与记录。
 *
 * 依赖的行情数据全部由 strategy-log 的 buildHistory / server.js 的实时抓取提供，
 * 本模块只做纯计算（数据集、训练、预测、快照），不直接访问网络，便于单测。
 */

const { FACTOR_DEFS, FACTOR_KEYS, QUANT_MODEL_VERSION, buildFactors } = require('../../lib/quant/factors');
const {
  auc, brier, ece, accuracy, factorStats, walkForward,
} = require('../../lib/quant/model');

const ensemble = require('../../lib/quant/ensemble');

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

// 计算不阻塞行情、撮合和后台查询。只传获准的因子和标签，不传登录信息或账户配置。
function trainInWorker({ history, bands, config }) {
  const {days,dates,codes,factorsByDate}=history;
  const navByCode = new Map([...history.navByCode].filter(([code]) => codes.includes(code)));
  return runWorker({ strategyTraining:{ history:{days,dates,codes,factorsByDate,navByCode},bands,config:{days:config.days} } });
}

// 独立任务只接收已截断的日线，不得把预训练行并入正式数据集。
function pretrainInWorker(input) {
  return runWorker({ fundPretraining:input });
}

function basketInWorker(rows,before,bands) {
  return runWorker({fundBasket:{rows,before,bands}});
}

function runWorker(payload) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:payload});
    const timeout=setTimeout(()=>{
      worker.terminate();
      reject(new Error('模型训练超时，请缩短周期重试'));
    },120000);
    worker.once('error',reject);
    worker.once('message',msg=>msg.error?reject(new Error(msg.error)):resolve(msg.result));
    worker.once('exit',()=>{clearTimeout(timeout);reject(new Error('模型训练中断'));});
  });
}

/** 量化配置默认值（存在 strategy_meta.quant 里；权重与门槛在 rules 里） */
const DEFAULT_QUANT = {
  enabled: false,     // 总开关：关闭时完全不影响决策
  autoTrain: true,    // 每周一自动重训一次（失败静默）
  days: 120,          // 训练窗口（场外基金净值历史约 120 个交易日）
};

/** 可用性门槛：达不到就不参与决策，页面如实说明「数据不支持」 */
const QUANT_GATES = {
  minSamples: 60,     // 总样本行数
  minPerClass: 10,    // 每一类至少几条
  minAuc: 0.55,       // 样本外 ROC AUC
  maxEce: 0.12,       // 校准误差
  minDays: 15,       // 防止同一天内多只高度相关的标的撑大样本量
  minPredictions: 30, // 样本外预测条数
};

const CLASS_ORDER = ['up', 'flat', 'down'];
const CLASS_LABEL = { up: '上涨', flat: '震荡', down: '下跌' };
const MAX_HISTORY = 10;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);

function clampQuantConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const incompatible = src.model && src.model.version !== QUANT_MODEL_VERSION;
  const veto = String(src.vetoMode || 'soft').toLowerCase();
  const auto = src.autoTrain === undefined
    ? DEFAULT_QUANT.autoTrain
    : !(src.autoTrain === false || src.autoTrain === '0' || src.autoTrain === 0);
  return {
    enabled: src.enabled === true || src.enabled === '1' || src.enabled === 1,
    autoTrain: auto,
    days: Math.round(clamp(Number(src.days) || DEFAULT_QUANT.days, 60, 180)),
    vetoMode: ['off', 'soft', 'hard'].includes(veto) ? veto : 'soft',
    trainedAt: incompatible ? 0 : Number(src.trainedAt) || 0,
    usable: src.usable === true && !incompatible,
    reason: incompatible ? '旧模型未按新口径验证，请重新训练' : String(src.reason || ''),
    compare: !incompatible && src.compare && src.compare.method === 'walk-forward' ? src.compare : null,
    readiness: !incompatible && src.readiness?.checkedAt ? src.readiness : null,
    pretrain: !incompatible && src.pretrain?.trainedAt ? src.pretrain : null,
    basket: !incompatible && src.basket?.model ? src.basket : null,
    sample: !incompatible && src.sample && typeof src.sample === 'object' ? src.sample : null,
    metrics: !incompatible && src.metrics && typeof src.metrics === 'object' ? src.metrics : null,
    factors: !incompatible && Array.isArray(src.factors) ? src.factors : [],
    model: !incompatible && src.model && typeof src.model === 'object' ? src.model : null,
    history: Array.isArray(src.history) ? src.history.slice(-MAX_HISTORY) : [],
    live: !incompatible && src.live && typeof src.live === 'object' ? src.live : null,
  };
}

/** 把次日涨跌按现有 bands 分成三类（与 judge() 同口径） */
function classOfPct(pct, bands = {}) {
  if (pct == null || pct === '') return null;
  const p = Number(pct);
  if (!Number.isFinite(p)) return null;
  const addBand = Number.isFinite(Number(bands.addBand)) ? Number(bands.addBand) : 0.3;
  const cutBand = Number.isFinite(Number(bands.cutBand)) ? Number(bands.cutBand) : 0.3;
  if (p >= addBand) return 'up';
  if (p <= -cutBand) return 'down';
  return 'flat';
}

// 实盘、历史评价和模型标签统一取窗口内第一个已公布日涨幅，跨节假日也一致。
const EVAL_MAX_WAIT_DAYS = 15;
function evalWindowEnd(date) {
  const start = Date.parse(String(date).slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(start) ? new Date(start + EVAL_MAX_WAIT_DAYS * 86400000).toISOString().slice(0, 10) : '';
}

// ETF 盘中日 K 的收盘字段仍在变化。以这份行情的采集时间为准，不能用读缓存时的时间。
function isFinalEtfBar(date, collectedAt) {
  if (!Number.isFinite(collectedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  return collectedAt >= Date.parse(date + 'T15:00:00+08:00');
}

function firstReturn(series, date, dates = [...(series?.keys() || [])].sort()) {
  const end = evalWindowEnd(date);
  for (const d of dates) {
    if (d <= date) continue;
    if (d > end) break;
    const pct = series.get(d)?.pct;
    if (pct != null && pct !== '' && Number.isFinite(Number(pct))) {
      const knownDate = series.get(d)?.knownDate;
      return { date: d, pct: Number(pct), ...(knownDate && knownDate > d ? { knownDate } : {}) };
    }
  }
  return null;
}

// 诊断缺口只统计当天留存与后续可查涨跌的配对。不能用这些零散行替代全组合验证日。
// 保留完整净值索引。首个结果若尚未披露，不得跳到后一天找标签。
function estimateCoverage(history, bands={}) {
  if (!history.openObservations?.size) return null;
  const { openObservations:observations, asOf:through }=history;
  const counts={up:0,flat:0,down:0}, funds=[];
  const dates=new Set();
  for (const [code,byDate] of observations) {
    const series=history.navByCode.get(code);
    const index=[...(series?.keys() || [])].sort();
    let observed=0,paired=0,last='',unknownNavDate=0;
    for (const [date,item] of byDate) {
      if (item?.observed!==true || (through && date>through)) continue;
      observed++;
      if (!item.navDate) unknownNavDate++;
      if (date>last) last=date;
      const next=firstReturn(series,date,index);
      if (!next || (through && (next.knownDate || next.date)>through)) continue;
      const label=classOfPct(next.pct,bands);
      if (!label) continue;
      counts[label]++;
      paired++;
      dates.add(date);
    }
    funds.push({code,observed,paired,last,unknownNavDate});
  }
  funds.sort((a,b)=>a.observed-b.observed || a.paired-b.paired || a.code.localeCompare(b.code));
  return { funds, counts, days:dates.size, paired:counts.up+counts.flat+counts.down };
}

/**
 * 从 buildHistory 的历史行构造监督学习数据集。
 * @param {object} history buildHistory 的返回值（需含 dates / factorsByDate / navByCode）
 * @param {object} opts { bands, minPerClass }
 * @returns {{ samples:Array, factorRows:Array, dates:Array, skipped:number, counts:object }}
 */
function buildDataset(history, { bands = {} } = {}) {
  const out = { samples: [], factorRows: [], dates: [], skipped: 0, counts: { up: 0, flat: 0, down: 0 } };
  if (!history || !history.dates || !history.factorsByDate || !history.navByCode) return out;
  // 每只标的的日期序列（升序），用于找「决策日之后的第一个可用净值日」
  const seriesDates = new Map();
  for (const [code, m] of history.navByCode) {
    if (m && typeof m.keys === 'function') seriesDates.set(String(code), [...m.keys()].sort());
  }
  const nextPctOf = (code, date) => firstReturn(
    history.navByCode.get(String(code)), date, seriesDates.get(String(code)) || [],
  );

  const threshold=v=>Number.isFinite(Number(v))?Number(v):0.3;
  const asymmetric=threshold(bands.addBand)!==threshold(bands.cutBand);
  for (const date of history.dates) {
    const map = history.factorsByDate.get(date);
    if (!map || !map.size) continue;
    for (const [code, fac] of map) {
      if (!fac || !fac.ready) { out.skipped += 1; continue; }
      const next = nextPctOf(code, date);
      if (!next) { out.skipped += 1; continue; }
      const cls = classOfPct(next.pct, bands);
      if (!cls) { out.skipped += 1; continue; }
      const x = FACTOR_KEYS.map((k) => (fac.values[k] === undefined ? null : fac.values[k]));
      out.samples.push({
        date, code, x, y: CLASS_ORDER.indexOf(cls), cls, nextPct: next.pct, nextDate: next.knownDate || next.date,
        ...(asymmetric?{asymmetric:true}:{}),
        ...(next.knownDate ? { returnDate: next.date } : {}),
      });
      out.factorRows.push({ date, code, values: fac.values, ret: next.pct });
      out.counts[cls] += 1;
      if (!out.dates.includes(date)) out.dates.push(date);
    }
  }
  out.samples.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.code).localeCompare(String(b.code)));
  out.dates.sort();
  return out;
}

/** 各类别的平均次日收益（用于把概率折算成「预期次日收益 %」） */
function classMeans(samples) {
  const acc = { up: [], flat: [], down: [] };
  for (const s of samples) {
    if (acc[s.cls]) acc[s.cls].push(Number(s.nextPct));
  }
  const mean = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);
  // 夹在 ±8%，防止个别极端值把预期收益拉飞
  return {
    up: round4(clamp(mean(acc.up), -8, 8)),
    flat: round4(clamp(mean(acc.flat), -8, 8)),
    down: round4(clamp(mean(acc.down), -8, 8)),
  };
}

/** 概率 → 对外预测对象（分数与既有技术评分同尺度 0~100，便于融合展示） */
function predictionOf(probs, { classMean = { up: 0, flat: 0, down: 0 }, version = QUANT_MODEL_VERSION } = {}) {
  if (!Array.isArray(probs) || probs.length !== 3 || probs.some(v=>!Number.isFinite(v)||v<0||v>1)
    || Math.abs(probs.reduce((a,b)=>a+b,0)-1)>1e-3) return null;
  const pUp = round4(probs[0]);
  const pFlat = round4(probs[1]);
  const pDown = round4(probs[2]);
  const expRet = round4((pUp * classMean.up) + (pFlat * classMean.flat) + (pDown * classMean.down));
  const score = round4(clamp(50 + (50 * (pUp - pDown)), 0, 100));
  const max = Math.max(pUp, pFlat, pDown);
  const confidence = max >= 0.6 ? 'high' : max >= 0.45 ? 'medium' : 'low';
  return { pUp, pFlat, pDown, expRet, score, confidence, vetoed: false, model: version };
}

/**
 * 训练：构造数据集 → walk-forward 样本外评估 → 全样本重训 → 因子诊断。
 * 纯计算，不落盘（落盘由 strategy-log 负责）。
 */
function trainQuant({ history, bands = {}, config = {} } = {}) {
  const cfg = clampQuantConfig(config);
  const ds = buildDataset(history, { bands });
  const base = {
    usable: false,
    reason: '',
    sample: {
      days: (history && history.days) || 0,
      from: ds.dates[0] || '',
      to: ds.dates[ds.dates.length - 1] || '',
      rows: ds.samples.length,
      decisionDays: ds.dates.length,
      codes: history && history.codes ? history.codes.length : 0,
      counts: ds.counts,
      skipped: ds.skipped,
    },
    metrics: null,
    factors: [],
    model: null,
    trainedAt: Date.now(),
  };
  if (ds.samples.length < QUANT_GATES.minSamples) {
    return { ...base, reason: `样本不足：只有 ${ds.samples.length} 行（至少需要 ${QUANT_GATES.minSamples} 行）；先积累持仓净值历史或多持仓几只` };
  }
  const thin = CLASS_ORDER.filter((c) => ds.counts[c] < QUANT_GATES.minPerClass);
  if (thin.length) {
    return { ...base, reason: `「${thin.map((c) => CLASS_LABEL[c]).join('、')}」样本太少（每类至少 ${QUANT_GATES.minPerClass} 条），模型会偏向多数类` };
  }

  const wf = validateHistory(ds);
  const predictions = wf.predictions || [];
  if (predictions.length < QUANT_GATES.minPredictions) {
    return { ...base, reason: `样本外预测只有 ${predictions.length} 条（至少需要 ${QUANT_GATES.minPredictions} 条），历史还不够切分训练/验证` };
  }

  const pUpList = predictions.map((p) => (p.p ? p.p[0] : null));
  const upLabel = predictions.map((p) => (p.y === 0 ? 1 : 0));
  const accVal = accuracy(predictions.map((p) => p.p), predictions.map((p) => p.y));
  const cal = ece(pUpList, upLabel, 5);
  const downScores = predictions.map((p) => p.p[2]);
  const downLabels = predictions.map((p) => Number(p.y === 2));
  const metrics = {
    downAuc: auc(downScores, downLabels),
    downEce: ece(downScores, downLabels, 5).ece,
    days: new Set(predictions.map((p) => p.date)).size,
    purged: wf.purged || 0,
    auc: auc(pUpList, upLabel),
    brier: brier(pUpList, upLabel),
    ece: cal.ece,
    calibration: cal.buckets,
    directionAccuracy: accVal,
    predictions: predictions.length,
    folds: wf.folds,
    ...ensemble.diagnostics(predictions),
  };

  // 因子诊断：按日截面的 RankIC（正 = 因子越大次日越容易涨）
  const fstats = factorStats(ds.factorRows);
  const factors = FACTOR_DEFS.map((def) => {
    const s = fstats[def.key] || {};
    return {
      key: def.key,
      label: def.label,
      group: def.group,
      desc: def.desc,
      ic: s.ic === undefined ? null : s.ic,
      icir: s.icir === undefined ? null : s.icir,
      days: s.days || 0,
      selected: Number.isFinite(Number(s.ic)) && Math.abs(Number(s.ic)) >= 0.01,
    };
  });

  const model = ensemble.train(ds.samples);
  if (!model) return { ...base, reason: '模型训练失败（样本类别或特征异常），本次不启用量化' };

  const cm = classMeans(ds.samples);
  const marketColumn = FACTOR_KEYS.indexOf('mktRet1');
  const marketRequired = ds.samples.some(r=>Number.isFinite(r.x[marketColumn]));
  const enriched = { ...model, version: QUANT_MODEL_VERSION, classMean: cm, features: FACTOR_KEYS.slice(), marketRequired };
  metrics.blend=model.blend;
  const gateFail = [];
  if (model.regime && (!metrics.adjusted || !metrics.q4 || metrics.multiBrier>=metrics.q4.multiBrier
      || metrics.directionAccuracy<metrics.q4.accuracy)) gateFail.push('波动校正须降低样本外概率误差且准确率不低于上一版');
  if (model.blend.weights[2] === 1 && !model.regime) gateFail.push('内部验证未显示技术因子有增益，仅显示频率分析');
  if (!(metrics.multiBrier < metrics.fundPrior?.multiBrier)) gateFail.push('三分类概率误差未低于单基金频率基准');
  if (!(metrics.skill>0)) gateFail.push('三分类概率误差未优于训练期频率基准');
  if (metrics.multiBrier>metrics.reference.multiBrier) gateFail.push('三分类概率误差高于原 15 因子模型');
  if (metrics.windows.length<2 || metrics.improved*2<=metrics.windows.length) gateFail.push('未在多数独立区间优于频率基准');
  if (!Number.isFinite(metrics.auc) || metrics.auc < QUANT_GATES.minAuc) {
    gateFail.push(`样本外 AUC ${metrics.auc === null ? '--' : Number(metrics.auc).toFixed(3)} < ${QUANT_GATES.minAuc}`);
  }
  if (!Number.isFinite(metrics.ece) || metrics.ece > QUANT_GATES.maxEce) {
    gateFail.push(`校准误差 ${(Number(metrics.ece) * 100).toFixed(1)}% > ${(QUANT_GATES.maxEce * 100).toFixed(0)}%`);
  }
  if (metrics.days < QUANT_GATES.minDays) gateFail.push('样本外验证日期不足 ' + QUANT_GATES.minDays + ' 天');
  if (metrics.downAuc == null || metrics.downAuc < QUANT_GATES.minAuc) gateFail.push('下跌 AUC 不足或缺少下跌样本');
  if (metrics.downEce == null || metrics.downEce > QUANT_GATES.maxEce) gateFail.push('下跌概率校准未通过');
  const usable = gateFail.length === 0;
  return {
    ...base,
    usable,
    reason: usable ? '' : `样本外不达标：${gateFail.join('；')}`,
    metrics,
    factors,
    model: enriched,
    validation: predictions,
    trainedAt: Date.now(),
    days: cfg.days,
  };
}

function validateHistory(ds) {
  return walkForward(ds.samples, {
    k: 3, folds: Math.min(6, Math.max(4, Math.floor(ds.dates.length / 35))),
    fitFold:ensemble.train,predictFold:ensemble.predict,
    foldContext: classMeans,
  });
}

/** 只使用当折训练段的权重和分类平均收益。绝不拿全样本模型重放历史。 */
function predictForHistory({ history, validation, bands = {} } = {}) {
  const out = new Map();
  const predictions = validation || validateHistory(buildDataset(history, { bands })).predictions;
  for (const s of predictions) {
    const pred = predictionOf(s.p, { classMean: s.context });
    if (!pred) continue;
    if (!out.has(s.date)) out.set(s.date, new Map());
    out.get(s.date).set(s.code, pred);
  }
  return out;
}

/**
 * 实时预测：给持仓行挂 `quant`（没有模型/数据不足就原样返回，不改变任何字段）。
 * @param {object} input
 * @param {Array} input.rows 持仓行（须含 code / held）
 * @param {Function} input.barsOf async (code) => bars（决策日及之前，含当日）
 * @param {Array} [input.marketBars] 上证日线
 * @param {object} input.model 已训练模型
 */
async function predictLive({ rows = [], barsOf, marketBars = null, model, asOf = '' } = {}) {
  if (!model || typeof barsOf !== 'function') return rows;
  if (model.marketRequired && (!Array.isArray(marketBars) || marketBars.length < 21
    || (asOf && marketBars.at(-1)?.d !== asOf))) return rows;
  const out = [...rows];
  const data = new Map();
  let next = 0;
  async function work() {
    while (next < rows.length) {
      const index = next++;
      const row = rows[index];
      if (!row?.held || !row.code || model.delayed?.includes(String(row.code)) || row.pctStale || row.decisionKind === 'stale'
        || row.decisionPct == null || row.decisionPct === '' || !Number.isFinite(Number(row.decisionPct))
        || (asOf && row.pctDate && row.pctDate !== asOf)) continue;
      try {
        const code = String(row.code);
        if (!data.has(code)) data.set(code, Promise.resolve().then(()=>barsOf(code)));
        const bars = await data.get(code);
        if (asOf && (!Array.isArray(bars) || bars.at(-1)?.d !== asOf || bars.some(b=>b.d > asOf)
          || !Number.isFinite(Number(bars.at(-1)?.c)) || !(bars.at(-1).c > 0))) continue;
        const factors = buildFactors({ bars, marketBars });
        if (!factors?.ready || (model.marketRequired && !Number.isFinite(factors.values.mktRet1))) continue;
        const x = FACTOR_KEYS.map(k=>factors.values[k] ?? null);
        const pred = predictionOf(ensemble.predict(model, x, code).p, {
          classMean: model.classMean || { up: 0, flat: 0, down: 0 },
          version: model.version || QUANT_MODEL_VERSION,
        });
        if (pred && model.trainedAt) pred.trainedAt = model.trainedAt;
        // 仅在已通过正式加仓对照后附带独立的风险标记。主模型概率保持原值。
        if (pred && model.addReview && asOf) {
          try {
            const { predictPretraining, bearish } = require('./fund-pretraining');
            const p = predictPretraining({model:model.addReview, code, bars, marketBars, date:asOf});
            if (p && bearish(p)) pred.addRisk = true;
          } catch { /* 辅助复核异常时保留正式模型的原判断 */ }
        }
        if (pred) out[index] = { ...row, quant: pred };
      } catch { /* 单只数据不完整时仅该标的使用原规则 */ }
    }
  }
  await Promise.all(Array.from({length:Math.min(4,rows.length)},work));
  return out;
}

function holdingKey(rows) {
  const values = rows.filter(r=>r && r.held !== false && Number(r.shares)>0)
    .map(r=>[String(r.code), Number(r.shares), Number(r.cost)>0 ? Number(r.cost) : 0])
    .sort(([a],[b])=>a.localeCompare(b));
  return require('node:crypto').createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

// 实时预测和模拟盘复核必须使用同一份基金基线，包括份额变化后的模型失效。
function matchedModel(q, rows) {
  if (!q?.enabled || !q.usable || !q.model) return null;
  if (Array.isArray(rows)) {
    if (q.model.holdingKey && holdingKey(rows) !== q.model.holdingKey) return null;
    if (Array.isArray(q.model.universe)) {
      const codes = rows.filter(r => r.held).map(r => String(r.code)).sort();
      if (JSON.stringify(codes) !== JSON.stringify(q.model.universe)) return null;
    }
  }
  // 未通过正式增量验证的研究参数即使被保存在元数据，也不应出现在实时推断中。
  if (q.model.addReview && !reviewApproved(q)) {
    const {addReview,...base} = q.model;
    return base;
  }
  return q.model;
}

function reviewApproved(cfg) {
  return !!(cfg.usable && cfg.model?.addReview && cfg.pretrain?.validation?.passed === true
    && cfg.pretrain.summary?.ready && cfg.pretrain.key && cfg.readiness?.attempted
    && cfg.pretrain.key === cfg.readiness.eligibilityKey
    && cfg.model.addReview.version === cfg.pretrain.summary.version);
}

/** 实盘校准（次日评价后调用）：把已评价记录里的量化概率与实际结果对账 */
function liveCalibration(records, { bands = {}, trainedAt } = {}) {
  const probs = [],labels = [],down = [],downLabels = [],days=new Set();
  let missing=0;
  for (const rec of records || []) {
    if (!rec || rec.backfill || rec.source === 'backfill') continue;
    // 新记录覆盖所有预测，包含被否决和观察的标的。旧记录兼容以往只记录实际建议的口径。
    const items = rec.eval?.forecasts ?? rec.eval?.items;
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      const q=it?.quant;
      if (!q || (trainedAt && Number(q.trainedAt)!==trainedAt) || q.pUp==null || q.pUp===''
        || !Number.isFinite(Number(q.pUp)) || q.pUp<0 || q.pUp>1) continue;
      const cls=classOfPct(it.evalPct,rec.bands || bands);
      if (!cls) {missing++;continue;}
      days.add(rec.date);
      probs.push(Number(q.pUp));
      labels.push(Number(cls==='up'));
      if (q.pDown!=null && q.pDown!=='' && Number.isFinite(Number(q.pDown)) && q.pDown>=0 && q.pDown<=1) {
        down.push(Number(q.pDown));
        downLabels.push(Number(cls==='down'));
      }
    }
  }
  if (!probs.length) return null;
  const cal = ece(probs, labels, 5);
  return {
    n:probs.length,days:days.size,missing,
    auc:auc(probs,labels),brier:brier(probs, labels),ece:cal.ece,calibration:cal.buckets,
    downAuc:auc(down,downLabels),downBrier:brier(down,downLabels),downEce:ece(down,downLabels,5).ece,
    updatedAt:Date.now(),
  };
}

/** 对外快照：模型系数全给（透明可审计），但裁掉多余字段控制体积 */
function snapshotOf(raw) {
  const cfg = clampQuantConfig(raw);
  const readiness = cfg.readiness ? { ...cfg.readiness } : null;
  if (readiness) delete readiness.eligibilityKey;
  const model = cfg.model
    ? {
      version: cfg.model.version || QUANT_MODEL_VERSION,
      blend:cfg.model.blend, prior:cfg.model.prior, reference:cfg.model.reference,
      features: Array.isArray(cfg.model.features) ? cfg.model.features : FACTOR_KEYS.slice(),
      W: cfg.model.W || [],
      b: cfg.model.b || [],
      mean: cfg.model.mean || [],
      std: cfg.model.std || [],
      classMean: cfg.model.classMean || null,
      iterations: cfg.model.iterations || 0,
      samples: cfg.model.samples || 0,
    }
    : null;
  return {
    enabled: cfg.enabled,
    usable: cfg.usable === true && Boolean(model),
    autoTrain: cfg.autoTrain,
    days: cfg.days,
    vetoMode: cfg.vetoMode,
    trainedAt: cfg.trainedAt,
    reason: cfg.reason,
    gate: { ...QUANT_GATES },
    sample: cfg.sample,
    readiness,
    pretrain: cfg.pretrain ? { ...cfg.pretrain.summary, trainedAt:cfg.pretrain.trainedAt,
      validation:cfg.pretrain.validation || null,
      active:reviewApproved(cfg) } : null,
    metrics: cfg.metrics,
    factors: cfg.factors,
    model,
    history: cfg.history,
    live: cfg.live,
    modelVersion: QUANT_MODEL_VERSION,
    classLabel: CLASS_LABEL,
    featureDefs: FACTOR_DEFS,
  };
}

module.exports = {
  EVAL_MAX_WAIT_DAYS, evalWindowEnd, firstReturn, isFinalEtfBar,
  DEFAULT_QUANT,
  QUANT_GATES,
  CLASS_ORDER,
  CLASS_LABEL,
  clampQuantConfig,
  classOfPct,
  estimateCoverage,
  buildDataset,
  trainQuant,
  trainInWorker,
  pretrainInWorker,
  basketInWorker,
  predictForHistory,
  predictLive,
  holdingKey,
  matchedModel,
  predictionOf,
  liveCalibration,
  snapshotOf,
};

if (!isMainThread && workerData?.strategyTraining) {
  try { parentPort.postMessage({result:trainQuant(workerData.strategyTraining)}); }
  catch (err) { parentPort.postMessage({error:err.message}); }
}
if (!isMainThread && workerData?.fundPretraining) {
  try { parentPort.postMessage({result:require('./fund-pretraining').trainPretraining(workerData.fundPretraining)}); }
  catch (err) { parentPort.postMessage({error:err.message}); }
}
if (!isMainThread && workerData?.fundBasket) {
  const {rows,before,bands}=workerData.fundBasket;
  try { parentPort.postMessage({result:require('./fund-add-signal').fitBasket(rows,before,bands)}); }
  catch (err) { parentPort.postMessage({error:err.message}); }
}
