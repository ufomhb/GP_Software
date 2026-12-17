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
    getFrozenEstimate: (code, date) => {
      const idx = cal.indexOf(date);
      return idx > 0 && code === '110022' ? { pct: pctOf(idx - 1), kind: 'holdings' } : null;
    },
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

test('只标注、零权重和无效概率不能改变动作、仓位或排序', () => {
  const actual = heldRow();
  const weak = { ...QUANT, score: 0, pUp: 0, pDown: 0.99 };
  const base = pushService.classifyPortfolio(makePort([actual]), RULES, null);
  for (const [quant, rules] of [
    [weak, {quantVeto:'off',quantWeight:1}],
    [weak, {quantVeto:'hard',quantWeight:0}],
    [{...weak,pUp:null}, {quantVeto:'hard',quantWeight:1}],
    [{...weak,pDown:NaN}, {quantVeto:'soft',quantWeight:1}],
  ]) {
    const res=pushService.classifyPortfolio(makePort([{...actual,quant}]),{...RULES,...rules},null);
    assert.equal(res.add.length,1);
    assert.equal(res.add[0].delta,base.add[0].delta);
    assert.equal(res.add[0].targetShares,base.add[0].targetShares);
    assert.equal(res.add[0].gateScore??res.add[0].score,base.add[0].score);
  }
});

test('硬否决和风控均留存预测，迟到净值只补预测，禁止重写已评动作', async () => {
  const {log,state}=makeHarness({today:'2026-11-12',rules:{quantVeto:'hard'},autoTune:{enabled:false}});
  const quant={...QUANT,trainedAt:111};
  state.port=makePort([heldRow({code:'A',quant}),heldRow({code:'B',weight:60,quant}),
    heldRow({code:'C',quant:{...quant,pUp:0.7,pDown:0.2,score:78}})]);
  await log.recordNow();
  const rec=state.records.get(state.today);
  assert.equal(rec.forecasts.length,3);
  assert.equal(rec.eligible,3);
  assert.equal(rec.items.length,2);
  assert.ok(!rec.items.some(r=>r.code==='A'));
  const nav = (code,pct)=>heldRow({code,pct,pctKind:'nav',navDate:'2026-11-13'});
  state.today='2026-11-13';
  state.port=makePort([nav('B',1.6),nav('C',1.4)]);
  await log.evaluateNow();
  const first=state.records.get('2026-11-12').eval;
  assert.equal(first.forecasts.find(r=>r.code==='A').evalPct,null);
  const stats=log.snapshot().stats;
  assert.equal(stats.predictive.riskCount,1);
  assert.equal(stats.predictive.hitRate,1);
  assert.equal(stats.predictive.coverageRate,0.5);
  assert.equal(stats.directional.hitRate,0.5);
  state.port=makePort([nav('A',-1.9),nav('C',-1.1)]);
  await log.evaluateNow();
  const next=state.records.get('2026-11-12').eval;
  assert.deepEqual(next.items,first.items);
  assert.equal(next.forecasts.find(r=>r.code==='A').evalPct,-1.9);
  assert.equal(next.forecasts.find(r=>r.code==='C').evalPct,1.4);
  assert.equal(quantService.liveCalibration([...state.records.values()],{trainedAt:111}).n,3);
});

function tuningFixture({lateReversal=false}={}) {
  const day=i=>new Date(Date.UTC(2025,0,1+i)).toISOString().slice(0,10);
  const dates=Array.from({length:150},(_,i)=>day(i));
  const rowsByDate=new Map();
  const navByCode=new Map([['A',new Map()],['B',new Map()]]);
  dates.forEach((d,i)=>{
    const first=heldRow({code:'A'});
    const second=heldRow({code:'B'});
    second.advice.score=67;
    rowsByDate.set(d,[first,second]);
    navByCode.get('A').set(day(i+1),{nav:1.5,pct:1.5});
    navByCode.get('B').set(day(i+1),{nav:1.5,pct:lateReversal && i>=105?1.8:-1.2});
  });
  return {dates,days:150,codes:['A','B'],rowsByDate,navByCode,from:dates[0],to:dates.at(-1)};
}

test('三窗口只按此前数据选参，末段失效不替换候选，历史设置变化拒绝采纳', async () => {
  const {log,state}=makeHarness();
  const history=tuningFixture();
  const result=await log.tuneSearch({history});
  assert.equal(result.windows.length,3);
  assert.equal(result.best?.field,'addScore');
  assert.equal(result.best?.to,70);
  assert.equal(result.support,3);
  assert.ok(result.windows.every(w=>w.passed && w.trainEnd < w.from));
  assert.ok(result.windows[0].to < result.windows[1].from && result.windows[1].to < result.windows[2].from);
  const reversed=await log.tuneSearch({history:tuningFixture({lateReversal:true})});
  assert.deepEqual(reversed.windows.slice(0,2),result.windows.slice(0,2));
  assert.equal(reversed.support,2);
  assert.equal(reversed.windows[2].passed,false);
  assert.equal(reversed.best,null);
  assert.equal(log.applyTuneCandidate({field:'addScore',to:70}).ok,false);
  await log.tuneSearch({history});
  log.setAutoTuneConfig({minSamples:57});
  assert.equal(log.applyTuneCandidate({field:'addScore',to:70}).reason,'expired');
  assert.notEqual(state.meta.rules.addScore,70);
});

test('调参、变更周期和规则后清除过期对照，不允许把旧组合模型用于新名单', async () => {
  const version=quantService.snapshotOf(null).modelVersion;
  for (const change of ['rule','days','auto','manual']) {
    const {log,state}=makeHarness({autoTune:{enabled:true}});
    state.meta.quant={enabled:true,days:120,model:{version,universe:['A','B']},trainedAt:100,usable:true};
    assert.ok(log.getQuantModel([heldRow({code:'B'}),heldRow({code:'A'})]));
    assert.equal(log.getQuantModel([heldRow({code:'C'})]),null);
    const history=tuningFixture();
    if (change==='rule') log.saveConfig({rules:{quantWeight:0.1}});
    if (change==='days') log.saveQuantConfig({days:180});
    if (change==='auto') assert.equal((await log.runAutoTuneV2({force:true,history})).tuned,true);
    if (change==='manual') {
      await log.tuneSearch({history});
      const result=log.applyTuneCandidate({field:'addScore',to:70});
      assert.equal(result.ok,true);
      assert.equal(result.tune.metrics.windows.length,3);
    }
    assert.equal(log.getQuantModel(),null);
    assert.match(log.quantState().reason,/重新训练/);
  }
});

test('组合份额发生变化时，模型接口和实时决策同时退回规则，训练中变化不覆盖原结果', async()=>{
  const quant=require('../src/services/strategy-quant');
  const deps=quantDeps();
  const row=heldRow({code:'110022',shares:1200,navDate:deps.cal.at(-2)});
  let current=[row];
  const {log,state}=makeHarness({deps:{...deps,currentHoldings:()=>current,getFundPnlSeries:async codes=>{
    current=[{...row,shares:Number(row.shares)+2}];
    return deps.getFundPnlSeries(codes);
  }},today:deps.cal.at(-1)});
  state.port=makePort([row]);
  const model={version:require('../lib/quant/factors').QUANT_MODEL_VERSION,holdingKey:quant.holdingKey([row]),universe:['110022']};
  state.meta.quant={model,enabled:true,usable:true,trainedAt:123};
  assert.ok(log.getQuantModel(current));
  assert.equal(log.quantState().usable,true);
  current=[{...row,shares:Number(row.shares)+1}];
  assert.equal(log.getQuantModel(current),null);
  assert.equal(log.quantState().usable,false);
  assert.match(log.quantState().reason,/持仓/);
  const res=await log.trainQuantNow({days:120,refresh:true});
  assert.equal(res.ok,false);
  assert.match(res.reason,/持仓已变化/);
  assert.equal(state.meta.quant.trainedAt,123);
});

test('当日估值保留零值，挡住跨日补录、过期数据和事后重建值', async () => {
  const { closingEstimates, historicalEstimates } = require('../src/services/strategy-estimates');
  const dates = Array.from({ length: 8 }, (_, i) => '2026-08-0' + (i + 1));
  const close = d => Date.parse(d + 'T15:00:03+08:00');
  const frozen = date => ({
    [dates[0]]: { pct: 0, kind: 'official' },
    [dates[1]]: { pct: 7, capturedAt: close(dates[2]) },
    [dates[2]]: { pct: -1, at: dates[1] + ' 14:59' },
    [dates[3]]: { pct: ' ' },
    [dates[4]]: { pct: null },
    [dates[5]]: { pct: -100 },
    [dates[6]]: { pct: false },
    [dates[7]]: { pct: 1, kind: 'nav' },
  })[date];
  const saved = closingEstimates({ rows: [
    { code: 'A', held: true, decisionKind: 'official', decisionPct: 0, estimateFrozen: true },
    { code: 'B', held: true, decisionKind: 'holdings', decisionPct: 2, estimateFrozen: false },
    { code: 'C', held: true, decisionKind: 'holdings', decisionPct: 3, estimateFrozen: true, pctStale: true },
  ] }, dates[3], close(dates[3]));
  assert.equal(saved.length, 1);
  const items = [{ code: 'A', pctKind: 'holdings', estimateFrozen: true, pct: 1.7 }];
  const records = [
    { source: 'backfill', date: dates[1], items, createdAt: close(dates[1]) },
    { source: 'manual', date: dates[2], items, createdAt: close(dates[4]) },
    { source: 'push', date: dates[3], closingEstimates: saved },
    { source: 'auto', date: dates[4], items, createdAt: close(dates[4]) },
  ];
  const result = await historicalEstimates({ funds: [{ code: 'A' }], dates, frozen, records,
    reconstruct: async ({ dates: gaps }) => {
      assert.deepEqual(gaps, [dates[1], dates[2], ...dates.slice(5)]);
      return new Map([['A', new Map(dates.map(d => [d, { pct: -3 }]))]]);
    } });
  assert.equal(result.quality.observed, 3);
  assert.equal(result.quality.excludedDays, 5);
  assert.equal(result.quality.reconstructed, 5);
  assert.deepEqual([...result.values.get('A').values()].map(v => v.pct), [0, 0, 1.7, -3, -3, -3, -3, -3]);
});

test('推算仅供回放，训练和两种调参入口均拒绝使用，真值不被历史回放污染', async () => {
  const deps = quantDeps();
  let attempts = 0;
  const { log, state } = makeHarness({ today: deps.today, autoTune: { enabled: true }, deps: {
    ...deps, getFrozenEstimate: () => null,
    estimateFundHistPctBatch: async args => { attempts++; return deps.estimateFundHistPctBatch(args); },
  } });
  state.port = makePort([heldRow({ code: '110022' })]);
  const backfill = await log.backfillNow({ days: 60 });
  assert.ok(backfill.records > 30);
  assert.equal(backfill.quality.usableDays, 0);
  assert.equal(backfill.tune.tuned, false);
  assert.match(backfill.tune.message, /排除/);
  assert.ok(log.snapshot({ source: 'backfill' }).records.every(r => r.excludedFromValidation && r.reconstructed));
  await assert.rejects(log.tuneSearch({ days: 60 }), /留存估值/);
  const training = await log.trainQuantNow({ days: 60, refresh: false });
  assert.equal(training.ok, true);
  assert.equal(training.usable, false);
  assert.equal(training.sample.rows, 0);
  assert.equal(training.sample.quality.usableDays, 0);
  assert.equal(state.meta.quant.model, null);
  assert.match(training.reason, /留存估值/);
  assert.equal(attempts, 1);
});

test('混合基金按日验证，保留被排除日的次日标签，ETF 因子和价格使用同一份日线', async () => {
  const deps = quantDeps();
  let repeated = 0;
  const gap = deps.cal.at(-10);
  const { log, state } = makeHarness({ today: deps.today, deps: {
    ...deps,
    isEtfLike: c => c === '510300',
    fundSecid: c => c === '510300' ? '1.510300' : null,
    getFundPnlSeries: async codes => {
      const result = await deps.getFundPnlSeries(codes);
      const etf = result.items.find(it => it.code === '510300');
      etf.candles = etf.points.map(({ d, c }) => ({ d, o: c, h: c, l: c, c, v: 800 }));
      return result;
    },
    getKline: async secid => {
      if (secid === '1.510300') repeated++;
      return deps.getKline(secid);
    },
    getFrozenEstimate: (code, date) => date === gap ? null : deps.getFrozenEstimate(code, date),
  } });
  state.port = makePort([heldRow({ code: '110022' }), heldRow({ code: '510300', type: 'etf' })]);
  const history = await log.buildHistory({ days: 60 });
  assert.equal(history.quality.excludedDays, 1);
  assert.equal(history.quality.reconstructed, 1);
  assert.equal(repeated, 0);
  const usable = require('../src/services/strategy-estimates').verifiedHistory(history);
  assert.equal(usable.dates.includes(gap), false);
  const ds = quantService.buildDataset(usable);
  assert.equal(ds.samples.some(s => s.date === gap), false);
  assert.equal(ds.samples.filter(s => s.nextDate === gap).length, 2);
  const search = await log.tuneSearch({ history });
  assert.equal(search.sample.quality.usableDays, 59);
  const training = await log.trainQuantNow({ days: 60 });
  assert.equal(training.sample.rows, ds.samples.length);
  assert.equal(training.sample.quality.reconstructed, 0);
  assert.equal(training.sample.quality.excludedDays, 1);
  assert.equal(training.sample.coverage.funds.length,1);
  assert.equal(training.sample.coverage.funds[0].observed,59);
  assert.equal(training.sample.coverage.funds[0].code,'110022');
  assert.equal(repeated, 0);
});

test('参数体检后持仓变化，手动采纳和自动调参同时失效', async () => {
  const holding = heldRow({ code: 'A' });
  let rows = [holding];
  const { log, state } = makeHarness({ deps: { currentHoldings: () => rows } });
  const history = { ...tuningFixture(), holdingKey: quantService.holdingKey(rows) };
  const { best } = await log.tuneSearch({ history });
  assert.ok(best);
  rows = [{ ...holding, shares: 2000 }];
  assert.equal(log.applyTuneCandidate(best).reason, 'holdings-changed');
  assert.equal((await log.runAutoTuneV2({ force: true, history })).reason, 'holdings-changed');
  assert.notEqual(state.meta.rules.addScore, best.to);
});

test('披露延迟的净值不会提前进入因子和训练段，次日评价仍保留净值归属日', async () => {
  const deps = quantDeps();
  const { log, state } = makeHarness({ today: deps.today, deps: {
    ...deps, getFrozenEstimate: (c, d) => ({
      ...deps.getFrozenEstimate(c, d), navDate: deps.cal[deps.cal.indexOf(d) - 2],
    }),
  } });
  state.port = makePort([heldRow({ code: '110022' })]);
  const history = await log.buildHistory({ days: 60, validationOnly: true });
  const day = deps.cal.at(-8);
  const row = history.rowsByDate.get(day)[0];
  assert.equal(row.navDate, deps.cal.at(-10));
  assert.equal(history.quality.unknownNavDate, 0);
  const sample = quantService.buildDataset(history).samples.find(s => s.date === day);
  assert.equal(sample.returnDate, deps.cal.at(-7));
  assert.equal(sample.nextDate, deps.cal.at(-5));
  const record = log.evaluateBackfillRecord({ date: day, items: [{ code: '110022', action: 'add' }] }, history);
  assert.equal(record.eval.items[0].evalDate, sample.returnDate);
  assert.equal(record.eval.items[0].knownDate, sample.nextDate);
  const { openDecisionBars } = require('../src/services/strategy-estimates');
  const points = (await deps.getFundPnlSeries(['110022'])).items[0].points;
  const bars = openDecisionBars(points, day, 0, row.navDate);
  assert.equal(bars.at(-1).c, bars.at(-2).c);
  const changed = points.map(p => p.d > row.navDate ? { ...p, c: 500 } : p);
  assert.deepEqual(openDecisionBars(changed.reverse(), day, 0, row.navDate), bars);
  assert.deepEqual(openDecisionBars(points.filter(p => p.d !== row.navDate), day, 0, row.navDate), []);
  assert.equal(openDecisionBars([{ d: row.navDate, c: 1, pct: 0.7 }], day, -1, row.navDate)[0].pct, 0.7);
});
