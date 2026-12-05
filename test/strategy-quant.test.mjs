/**
 * 策略量化增强集成测试（v2.23.0）
 *
 * 覆盖三件事：
 * 1) 量化关闭 / 没有预测时，classifyPortfolio 与 v2.22.0 完全一致（回归安全网）；
 * 2) 量化开启时「概率不达标 → 观察 / 硬否决 / 只标注」三种模式；
 * 3) strategy-log 的整条链路：假行情 → 因子 → walk-forward → 落库 → 与规则基线对比。
 * 全部不联网（注入假行情）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createPushService } = require(join(ROOT, 'src/services/push.js'));
const { createStrategyLog, DEFAULT_BANDS } = require(join(ROOT, 'src/services/strategy-log.js'));
const quantService = require(join(ROOT, 'src/services/strategy-quant.js'));

const pushService = createPushService({});
const RULES = pushService.DEFAULT_STRATEGY_RULES;

function heldRow(overrides = {}) {
  return {
    code: '110022',
    name: '样本基金',
    held: true,
    shares: 1000,
    cost: 1.4,
    price: 1.5,
    marketValue: 1500,
    weight: 30,
    pct: -1.6,
    pctKind: 'holdings',
    decisionPct: -1.6,
    decisionKind: 'holdings',
    navPct: -1.6,
    navDate: '2026-11-12',
    advice: {
      score: 72,
      rating: { label: '偏多' },
      position: { text: '3 成' },
      levels: { close: 1.5, ma20: 1.45 },
      analysis: { trend: 'up', atrPct: 2.2 },
    },
    ...overrides,
  };
}

function makePort(rows) {
  const list = rows || [heldRow()];
  const totals = {
    marketValue: list.reduce((s, r) => s + (r.marketValue || 0), 0),
    portfolioPct: -0.5,
    dayProfit: -10,
    profit: 50,
    profitPct: 2,
  };
  return { today: '2026-11-13', rows: list, heldRows: list, totals };
}

const QUANT = {
  pUp: 0.28,
  pFlat: 0.14,
  pDown: 0.58,
  expRet: -1.1,
  score: 65,
  confidence: 'high',
  vetoed: false,
  model: 'q1',
};

test('量化关闭：没有量化预测时建议对象与旧版本一致（不多字段）', () => {
  const res = pushService.classifyPortfolio(makePort(), RULES, null);
  assert.equal(res.add.length, 1);
  const item = res.add[0];
  assert.equal(item.action, 'add');
  assert.equal(item.quant, undefined, '关闭量化不应写入 quant 字段');
  assert.equal(item.gateScore, undefined);
  // 原因里也不能出现量化字样
  assert.ok(!/量化/.test(item.reason));
});

test('量化开启但模式 off：只标注否决，不建议消失', () => {
  const port = makePort([heldRow({ quant: QUANT })]);
  const res = pushService.classifyPortfolio(port, { ...RULES, quantVeto: 'off', quantWeight: 0.35, quantAddProb: 0.55 }, null);
  assert.equal(res.add.length, 1);
  assert.equal(res.add[0].quant.vetoed, true);
  assert.ok(Number.isFinite(res.add[0].gateScore));
  assert.ok(/量化 P涨/.test(res.add[0].reason));
});

test('量化开启且 soft：概率不达标 → 进观察组，不计建议', () => {
  const port = makePort([heldRow({ quant: QUANT })]);
  const res = pushService.classifyPortfolio(port, { ...RULES, quantVeto: 'soft', quantWeight: 0.35, quantAddProb: 0.55 }, null);
  assert.equal(res.add.length, 0);
  const veto = res.observe.find((x) => x.rule === 'quant-veto');
  assert.ok(veto, '应有 quant-veto 观察项');
  assert.equal(veto.action, 'add');
  assert.match(veto.reason, /上涨概率/);
});

test('量化开启且 hard：直接不出现', () => {
  const port = makePort([heldRow({ quant: QUANT })]);
  const res = pushService.classifyPortfolio(port, { ...RULES, quantVeto: 'hard', quantWeight: 0.35, quantAddProb: 0.55 }, null);
  assert.equal(res.add.length, 0);
  assert.equal(res.observe.filter((x) => x.rule === 'quant-veto').length, 0);
});

test('量化认同（概率达标）：照常给建议，并在原因里带概率', () => {
  const good = { ...QUANT, pUp: 0.66, pDown: 0.2, score: 70 };
  const port = makePort([heldRow({ quant: good })]);
  const res = pushService.classifyPortfolio(port, { ...RULES, quantVeto: 'soft', quantWeight: 0.35, quantAddProb: 0.55 }, null);
  assert.equal(res.add.length, 1);
  assert.equal(res.add[0].quant.vetoed, false);
  assert.match(res.add[0].reason, /量化 P涨 66%/);
});

test('量化不影响集中度风控（强制减仓永远保留）', () => {
  const port = makePort([
    heldRow({ code: 'A1', weight: 80, marketValue: 8000, quant: QUANT }),
    heldRow({ code: 'A2', weight: 20, marketValue: 2000, quant: QUANT }),
  ]);
  port.totals.marketValue = 10000;
  const res = pushService.classifyPortfolio(port, { ...RULES, quantVeto: 'hard', concentrationPct: 40 }, null);
  assert.ok(res.cut.some((x) => x.rule === 'concentration'), '集中度减仓不应被量化否决');
});

test('量化权重 0 + 门槛极低：结果与无量化完全相同', () => {
  const base = pushService.classifyPortfolio(makePort(), { ...RULES, quantWeight: 0 }, null);
  const withQ = pushService.classifyPortfolio(
    makePort([heldRow({ quant: { ...QUANT, pUp: 0.9, pDown: 0.05 } })]),
    { ...RULES, quantWeight: 0, quantAddProb: 0.5, quantVeto: 'off' },
    null,
  );
  assert.deepEqual(withQ.add.map((x) => x.code), base.add.map((x) => x.code));
  assert.equal(withQ.add[0].score, base.add[0].score, '权重 0 时评分必须与纯规则一致');
});

/* ---------------- strategy-log 整链路（假行情） ---------------- */

/** 80 个交易日、一只场外基金；次日涨跌与「平滑信号」相关，让模型有可学结构 */
function quantDeps() {
  const days = 130;
  const cal = [];
  const base = new Date('2025-12-01T12:00:00+08:00');
  for (let i = 0; i < days; i += 1) {
    const d = new Date(base.getTime());
    d.setUTCDate(d.getUTCDate() + i);
    const w = d.getUTCDay();
    if (w === 0 || w === 6) continue;
    cal.push(d.toISOString().slice(0, 10));
  }
  const signal = (i) => Math.sin(i / 4);
  const pctOf = (i) => {
    const s = signal(i);
    if (s > 0.5) return 1.2;
    if (s < -0.5) return -1.2;
    return 0.1;
  };
  let nav = 1.5;
  const navPoints = [];
  const navPct = new Map();
  cal.forEach((d, i) => {
    if (i > 0) {
      const p = pctOf(i - 1);
      nav *= 1 + p / 100;
    }
    navPoints.push({ d, c: nav });
    navPct.set(d, i === 0 ? null : pctOf(i - 1));
  });
  const indexCandles = cal.map((d, i) => ({
    d,
    o: 3000 + i * 2,
    h: 3010 + i * 2,
    l: 2990 + i * 2,
    c: 3000 + i * 2,
    v: 1000,
  }));
  const today = cal[cal.length - 1];
  return {
    cal,
    today,
    getFundPnlSeries: async (codes) => ({
      items: (codes || []).map((code) => ({ code, type: 'open', points: navPoints.slice() })),
      missing: [],
    }),
    estimateFundHistPctBatch: async ({ dates }) => new Map([
      ['110022', new Map((dates || []).map((d) => {
        const idx = cal.indexOf(d);
        return [d, { pct: idx > 0 ? pctOf(idx - 1) : null, kind: 'holdings', covered: 6, weight: 42 }];
      }))],
    ]),
    getKline: async () => ({ candles: indexCandles, name: '上证指数' }),
    stockAdvice: (quote) => ({
      score: Number(quote && quote.score) || 55,
      rating: { label: '偏多' },
      position: { text: '3 成' },
      levels: { ma20: 3000 },
      analysis: { trend: 'up', atrPct: 1.5 },
    }),
    buildMarketContext: () => ({ available: true, verdict: '震荡', score: 0, cnScore: 0, extScore: 0, summary: '', ext: '', lines: [] }),
    isEtfLike: () => false,
    fundSecid: () => null,
  };
}

function makeHarness({ deps = {}, today = '2026-12-31', rules = {}, bands = {}, autoTune = {} } = {}) {
  const state = {
    today,
    meta: { rules, bands, tunes: [], autoTune },
    records: new Map(),
    port: null,
  };
  const strategyStore = {
    loadRecords: () => [...state.records.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    saveRecord: (rec) => state.records.set(rec.date, JSON.parse(JSON.stringify(rec))),
    loadMeta: () => JSON.parse(JSON.stringify(state.meta)),
    saveMeta: (meta) => { state.meta = JSON.parse(JSON.stringify(meta)); },
  };
  const log = createStrategyLog({
    strategyStore,
    collectPortfolio: async () => state.port,
    classifyPortfolio: pushService.classifyPortfolio,
    normalizeStrategyRules: pushService.normalizeStrategyRules,
    defaultRules: pushService.DEFAULT_STRATEGY_RULES,
    todayKey: () => state.today,
    ...deps,
  });
  return { log, state };
}

test('量化链路：假行情能训练出可用模型，并与规则基线对比', async () => {
  const deps = quantDeps();
  const harness = makeHarness({ deps, today: deps.cal[deps.cal.length - 1] });
  harness.state.port = makePort([heldRow({ code: '110022', navDate: deps.cal[deps.cal.length - 2] })]);
  const res = await harness.log.trainQuantNow({ days: 120, refresh: true });
  assert.equal(res.ok, true, `训练应成功：${res.reason}`);
  assert.ok(res.sample.rows >= 60, `样本行数应 ≥ 60，实际 ${res.sample.rows}`);
  if (!res.usable) {
    // 合成序列不保证一定达标；不达标时必须给出可读原因，且不能写模型
    assert.ok(res.reason, '不达标必须说明原因');
    assert.equal(harness.state.meta.quant.model, null);
    return;
  }
  assert.ok(res.metrics.auc >= 0.55, `AUC 应 ≥ 0.55，实际 ${res.metrics.auc}`);
  assert.ok(harness.state.meta.quant.model, '模型应已落库');
  assert.ok(Array.isArray(res.factors) && res.factors.length >= 10, '应返回因子诊断表');
  assert.ok(res.compare && res.compare.baseline && res.compare.quant, '应返回与规则基线的对比');
  assert.ok(Number.isFinite(res.compare.baseline.hitRate));
  // 快照里能看到量化状态
  const snap = harness.log.snapshot({});
  assert.equal(snap.quant.usable, true);
  assert.equal(snap.quant.weight > 0, true);
});

test('量化配置：保存/夹取/回读，且量化参数不会被策略参数保存重置', async () => {
  const harness = makeHarness({ today: '2026-11-13' });
  const saved = harness.log.saveQuantConfig({ enabled: true, autoTrain: false, days: 999 });
  assert.equal(saved.ok, true);
  assert.equal(saved.quant.enabled, true);
  assert.equal(saved.quant.autoTrain, false);
  assert.ok(saved.quant.days <= 180, 'days 应被夹取');
  // 再保存一次其它字段，enabled 不应被冲掉
  harness.log.saveQuantConfig({ days: 90 });
  const st = harness.log.quantState();
  assert.equal(st.enabled, true);
  assert.equal(st.days, 90);

  // 策略参数保存（前端只带弹窗字段）不能把没提交的字段重置成默认
  harness.log.saveConfig({ rules: { addScore: 70, quantWeight: 0.5, quantVeto: 'hard' } });
  const rules = harness.log.getRules();
  assert.equal(rules.addScore, 70);
  assert.equal(rules.quantWeight, 0.5);
  assert.equal(rules.quantVeto, 'hard');
});

test('量化：样本不足时给出可读原因且不写模型', async () => {
  const harness = makeHarness({ today: '2026-11-13' });
  harness.state.port = makePort([heldRow()]);
  const bg = harness.log.buildHistory;
  assert.equal(typeof bg, 'function');
  // 没有历史行情依赖 → buildHistory 抛 503/400，trainQuantNow 应把错误抛出来（由路由转成 4xx/5xx）
  await assert.rejects(() => harness.log.trainQuantNow({ days: 120 }), (err) => {
    assert.ok(err && err.status >= 400);
    return true;
  });
});

test('predictForHistory / liveCalibration：纯计算入口可用', () => {
  assert.equal(typeof quantService.predictForHistory, 'function');
  assert.equal(typeof quantService.liveCalibration, 'function');
  const hist = { dates: [], factorsByDate: new Map(), navByCode: new Map(), codes: [] };
  assert.equal(quantService.buildDataset(hist, { bands: DEFAULT_BANDS }).samples.length, 0);
  assert.equal(quantService.predictForHistory({ history: hist, model: { W: [], b: [] } }).size, 0);
  assert.equal(quantService.liveCalibration([], { bands: DEFAULT_BANDS }), null);
});

test('量化门限：样本/类别不足时归因明确', () => {
  const { QUANT_GATES } = quantService;
  assert.equal(QUANT_GATES.minSamples, 60);
  assert.equal(QUANT_GATES.minAuc, 0.55);
  const cfg = quantService.clampQuantConfig({ enabled: 1, days: 1, autoTrain: 0, vetoMode: '乱填' });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.days, 60);
  assert.equal(cfg.autoTrain, false);
  assert.equal(cfg.vetoMode, 'soft');
});
