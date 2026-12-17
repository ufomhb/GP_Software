/**
 * 持仓策略：按天记录 / 次日评价 / 自动调参 回归测试（2026-11-17）
 *
 * 只测纯逻辑与状态机：判定规则、工作日推进、记录幂等、评价窗口、命中率统计、
 * 自动调参（触发条件、每天一次、可关、可回滚）。
 * 存储用注入的内存 strategyStore（不落盘），持仓用注入的假 port（不走网络）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { createStrategyLog, DEFAULT_BANDS, DEFAULT_AUTOTUNE } = require('../src/services/strategy-log.js');
const { createPushService } = require('../src/services/push.js');

const pushService = createPushService({});

/** 可切换的持仓快照（所有测试共用） */
let portState = null;

function row(overrides) {
  return {
    code: '110022', name: '测试基金', held: true, shares: 1000, price: 1.5,
    marketValue: 1500, weight: 20, pct: -1.5, pctKind: 'nav', navDate: '2026-11-13',
    navPct: -1.5, pctStale: false,
    advice: {
      score: 70,
      rating: { label: '偏多' },
      position: { text: '3 成' },
      levels: { close: 1.5, ma20: 1.45 },
      analysis: { trend: 'up', atrPct: 2.2 },
    },
    ...overrides,
  };
}

function makePort(rows) {
  return {
    today: '2026-11-13',
    totals: { marketValue: 5000, portfolioPct: -0.3, dayProfit: -15, profit: 100, profitPct: 2 },
    rows: rows || [
      row({ code: 'A001', name: '加仓样本', pct: -1.6, advice: { score: 72 } }),
      row({ code: 'B002', name: '减仓样本', pct: 1.2, advice: { score: 30 } }),
      row({ code: 'C003', name: '不变样本', pct: -0.5, advice: { score: 55 } }),
    ],
  };
}

/** 内存 strategyStore + 可控时钟 */
function makeHarness({ today = '2026-11-13', rules = {}, bands = {}, autoTune = {}, extraDeps = {} } = {}) {
  const state = {
    today,
    meta: { rules, bands, tunes: [], autoTune },
    records: new Map(),
  };
  const strategyStore = {
    loadRecords: () => [...state.records.values()].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    saveRecord: (rec) => state.records.set(rec.date, JSON.parse(JSON.stringify(rec))),
    loadMeta: () => JSON.parse(JSON.stringify(state.meta)),
    saveMeta: (meta) => { state.meta = JSON.parse(JSON.stringify(meta)); },
  };
  const log = createStrategyLog({
    strategyStore,
    collectPortfolio: async () => portState,
    classifyPortfolio: pushService.classifyPortfolio,
    normalizeStrategyRules: pushService.normalizeStrategyRules,
    defaultRules: pushService.DEFAULT_STRATEGY_RULES,
    todayKey: () => state.today,
    ...extraDeps,
  });
  return { log, state, setToday: (d) => { state.today = d; } };
}

/** 直接塞一批已评价的记录（用于统计/调参测试，跳过行情） */
function seedEvaluated(harness, date, items) {
  const verdicts = { right: 0, wrong: 0, flat: 0, skipped: 0 };
  for (const it of items) verdicts[it.verdict] = (verdicts[it.verdict] || 0) + 1;
  const decided = verdicts.right + verdicts.wrong;
  harness.state.records.set(date, {
    date,
    slotTime: '14:30',
    source: 'manual',
    createdAt: Date.now(),
    items,
    pending: [],
    snapshot: { counts: { add: 0, cut: 0, hold: 0, pending: 0 } },
    eval: { items, summary: { ...verdicts, decided, hitRate: decided ? verdicts.right / decided : null } },
  });
}

test('判定：加仓/减仓/不变的对错标准', () => {
  const { log } = makeHarness();
  const bands = DEFAULT_BANDS;
  assert.equal(log.judge('add', 1.2, bands).verdict, 'right');
  assert.equal(log.judge('add', -1.2, bands).verdict, 'wrong');
  assert.equal(log.judge('add', 0, bands).verdict, 'flat');
  assert.equal(log.judge('cut', -1.2, bands).verdict, 'right');
  assert.equal(log.judge('cut', 1.2, bands).verdict, 'wrong');
  assert.equal(log.judge('cut', 0, bands).verdict, 'flat');
  assert.equal(log.judge('hold', 0.5, bands).verdict, 'right');
  assert.equal(log.judge('hold', 2, bands).verdict, 'flat');
  assert.equal(log.judge('add', null, bands).verdict, 'skipped');
});

test('日期：次日工作日推进（周五→周一）', () => {
  const { log } = makeHarness();
  assert.deepEqual(log.nextWeekdayKeys('2026-11-13', 2), ['2026-11-16', '2026-11-17']);
  assert.deepEqual(log.nextWeekdayKeys('2026-11-16', 1), ['2026-11-17']);
});

test('记录：同一天不会重复记录，force 可覆盖', async () => {
  portState = makePort();
  const { log, state } = makeHarness({ today: '2026-11-13' });
  const first = await log.recordNow();
  assert.equal(first.recorded, true);
  assert.equal(first.items, 3);
  assert.equal(first.counts.add, 1);
  assert.equal(first.counts.cut, 1);
  assert.equal(first.counts.hold, 1);

  const second = await log.recordNow();
  assert.equal(second.recorded, false, '同一天默认不重复记录');

  const forced = await log.recordNow({ force: true });
  assert.equal(forced.recorded, true);
  assert.equal(state.records.size, 1, 'force 应覆盖而不是追加');
});

test('评价：完整链路（隔日评价三组各一条）', async () => {
  portState = makePort();
  const { log, setToday } = makeHarness({ today: '2026-11-13' });
  await log.recordNow();

  setToday('2026-11-16');
  portState = makePort([
    row({ code: 'A001', name: '加仓样本', pct: 1.8, pctKind: 'nav', navDate: '2026-11-16' }),
    row({ code: 'B002', name: '减仓样本', pct: -0.9, pctKind: 'nav', navDate: '2026-11-16' }),
    row({ code: 'C003', name: '不变样本', pct: 0.2, pctKind: 'nav', navDate: '2026-11-16' }),
  ]);
  const res = await log.evaluateNow();
  assert.equal(res.evaluated, 1);

  const snap = log.snapshot();
  const rec = snap.records.find((r) => r.date === '2026-11-13');
  assert.ok(rec && rec.eval, '应已生成评价');
  const byAction = Object.fromEntries(rec.eval.items.map((it) => [it.action, it]));
  assert.equal(byAction.add.verdict, 'right', '加仓后涨了应算合理');
  assert.equal(byAction.cut.verdict, 'right', '减仓后跌了应算合理');
  assert.equal(byAction.hold.verdict, 'right', '不变且波动小应算合理');
  assert.equal(snap.stats.overall.hitRate, 1);
});

test('评价：次日净值还没出时保持不变，等下次再评', async () => {
  portState = makePort();
  const { log, setToday } = makeHarness({ today: '2026-11-13' });
  await log.recordNow();

  setToday('2026-11-16');
  portState = makePort([
    row({ code: 'A001', name: '加仓样本', pct: 1.8, pctKind: 'estimate', navDate: '2026-11-13' }),
    row({ code: 'B002', name: '减仓样本', pct: -0.9, pctKind: 'estimate', navDate: '2026-11-13' }),
    row({ code: 'C003', name: '不变样本', pct: 0.2, pctKind: 'estimate', navDate: '2026-11-13' }),
  ]);
  const res = await log.evaluateNow();
  assert.equal(res.evaluated, 0, '估算不算数，应保持待评价');
  const rec = log.snapshot().records.find((r) => r.date === '2026-11-13');
  assert.equal(rec.eval, null);
});

test('评价：超出窗口才拿不到净值 → 记 skipped', async () => {
  portState = makePort();
  const { log, setToday } = makeHarness({ today: '2026-11-13' });
  await log.recordNow();

  // v2.33.0：窗口改成「决策日 + 15 个自然日」（11-13 → 11-28），并取窗口内第一个已公布净值。
  // 所以「今天」必须超过 11-28 才算超窗。
  setToday('2026-12-15');
  portState = makePort([
    row({ code: 'A001', name: '加仓样本', pct: 1.8, pctKind: 'nav', navDate: '2026-12-15' }),
    row({ code: 'B002', name: '减仓样本', pct: -0.9, pctKind: 'nav', navDate: '2026-12-15' }),
    row({ code: 'C003', name: '不变样本', pct: 0.2, pctKind: 'nav', navDate: '2026-12-15' }),
  ]);
  const res = await log.evaluateNow();
  assert.equal(res.evaluated, 1);
  const rec = log.snapshot().records.find((r) => r.date === '2026-11-13');
  assert.ok(rec.eval.items.every((it) => it.verdict === 'skipped'), '超窗应全部标未评价');
  assert.equal(rec.eval.summary.decided, 0);
});

test('评价：节假日后的第一个净值日仍能评价（不再按工作日硬算）', async () => {
  portState = makePort();
  const { log, setToday } = makeHarness({ today: '2026-09-30' });
  await log.recordNow();

  // 国庆长假：9-30 决策，下一个公布净值日是 10-08；旧口径（3 个工作日）会永远 skipped
  setToday('2026-10-09');
  portState = makePort([
    row({ code: 'A001', name: '加仓样本', pct: 1.8, pctKind: 'nav', navDate: '2026-10-08' }),
    row({ code: 'B002', name: '减仓样本', pct: -0.9, pctKind: 'nav', navDate: '2026-10-08' }),
    row({ code: 'C003', name: '不变样本', pct: 0.2, pctKind: 'nav', navDate: '2026-10-08' }),
  ]);
  const res = await log.evaluateNow();
  assert.equal(res.evaluated, 1, '节后第一个净值日应能完成评价');
  const rec = log.snapshot().records.find((r) => r.date === '2026-09-30');
  assert.ok(rec.eval.items.every((it) => it.verdict !== 'skipped'), '不应被标成未评价');
  assert.ok(rec.eval.summary.decided > 0);
});

test('评价：已清仓标的用历史净值序列也能评（不再依赖当前自选）', async () => {
  portState = makePort();
  // 注入净值序列：11-16 是决策日（11-13）之后第一个净值日
  const seriesStub = async () => ({
    items: [
      { code: 'A001', points: [{ d: '2026-11-13', c: 1.0 }, { d: '2026-11-16', c: 1.015 }] },
      { code: 'B002', points: [{ d: '2026-11-13', c: 1.0 }, { d: '2026-11-16', c: 0.988 }] },
      { code: 'C003', points: [{ d: '2026-11-13', c: 1.0 }, { d: '2026-11-16', c: 1.001 }] },
    ],
  });
  const h = makeHarness({ today: '2026-11-13', extraDeps: { getFundPnlSeries: seriesStub } });
  await h.log.recordNow();

  h.setToday('2026-11-16');
  // 当前自选里已经没有这三只（清仓 / 删自选）
  portState = makePort([]);
  const res = await h.log.evaluateNow();
  assert.equal(res.evaluated, 1, '清仓后仍应能评价');
  const rec = h.log.snapshot().records.find((r) => r.date === '2026-11-13');
  assert.equal(rec.eval.summary.decided, 3);
});

test('参数：保存后马上生效并被夹到合理区间', () => {
  const { log } = makeHarness({ today: '2026-11-16' });
  const res = log.saveConfig({ rules: { addScore: 999, cutScore: 1 }, bands: { holdBand: -5, evalWindow: 99 } });
  assert.ok(res.rules.addScore <= 100);
  assert.ok(res.rules.cutScore >= 5);
  assert.ok(res.bands.holdBand > 0);
  assert.ok(res.bands.evalWindow <= 10);
});

test('建议：少量加仓样本表现低时提示复核，避免直接断定门槛有效', () => {
  const rules = { ...pushService.DEFAULT_STRATEGY_RULES };
  const stats = {
    days: 5,
    byAction: {
      add: { n: 6, right: 1, wrong: 5, flat: 0, skipped: 0, decided: 6, hitRate: 1 / 6 },
      cut: { n: 5, right: 3, wrong: 2, flat: 0, skipped: 0, decided: 5, hitRate: 0.6 },
      hold: { n: 12, right: 7, wrong: 0, flat: 5, skipped: 0, decided: 7, hitRate: 1 },
    },
  };
  const { log } = makeHarness();
  const suggestions = log.buildSuggestions(stats, rules);
  const addTip = suggestions.find((s) => s.key === 'addScore');
  assert.ok(addTip, '应给出加仓门槛建议');
  assert.equal(addTip.level, 'warn');
});

/* ---------------- 自动调参 ---------------- */

test('自动调参：命中率过低时上调加仓门槛并留痕', () => {
  const harness = makeHarness({ today: '2026-11-16', autoTune: { minSamples: 5 } });
  // 加仓 6 条里只对 1 条，减仓正常
  seedEvaluated(harness, '2026-11-13', [
    { action: 'add', verdict: 'right', score: 70 },
    { action: 'add', verdict: 'wrong', score: 70 },
    { action: 'add', verdict: 'wrong', score: 72 },
    { action: 'add', verdict: 'wrong', score: 68 },
    { action: 'add', verdict: 'wrong', score: 66 },
    { action: 'add', verdict: 'wrong', score: 69 },
    { action: 'cut', verdict: 'right', score: 30 },
    { action: 'cut', verdict: 'right', score: 28 },
  ]);
  const res = harness.log.runAutoTune({ force: true });
  assert.equal(res.tuned, true);
  const add = res.tune.changes.find((c) => c.field === 'addScore');
  assert.ok(add, '应调整加仓门槛');
  assert.equal(add.from, pushService.DEFAULT_STRATEGY_RULES.addScore);
  assert.equal(add.to, add.from + DEFAULT_AUTOTUNE.step);

  const snap = harness.log.snapshot();
  assert.equal(snap.rules.addScore, add.to, '参数应已生效');
  assert.equal(snap.tunes.length, 1, '应留下调参历史');
});

test('自动调参：命中率达标时不放宽参数', () => {
  const harness = makeHarness({ today: '2026-11-16' });
  seedEvaluated(harness, '2026-11-13', [
    { action: 'add', verdict: 'right', score: 70 },
    { action: 'add', verdict: 'right', score: 72 },
    { action: 'add', verdict: 'right', score: 68 },
    { action: 'add', verdict: 'wrong', score: 66 },
    { action: 'add', verdict: 'right', score: 69 },
    { action: 'cut', verdict: 'right', score: 30 },
  ]);
  const res = harness.log.runAutoTune({ force: true });
  assert.equal(res.tuned, false);
  assert.equal(harness.log.snapshot().rules.addScore, pushService.DEFAULT_STRATEGY_RULES.addScore,
    '命中率好时不应自动放宽门槛');
});

test('自动调参：样本不足时不动', () => {
  const harness = makeHarness({ today: '2026-11-16' });
  seedEvaluated(harness, '2026-11-13', [
    { action: 'add', verdict: 'wrong', score: 70 },
    { action: 'add', verdict: 'wrong', score: 70 },
  ]);
  const res = harness.log.runAutoTune({ force: true });
  assert.equal(res.tuned, false);
  assert.equal(res.reason, 'no-change');
});

test('自动调参：关闭后不执行', () => {
  const harness = makeHarness({ today: '2026-11-16', autoTune: { enabled: false } });
  seedEvaluated(harness, '2026-11-13', new Array(6).fill({ action: 'add', verdict: 'wrong', score: 70 }));
  const res = harness.log.runAutoTune({ force: false });
  assert.equal(res.tuned, false);
  assert.equal(res.reason, 'disabled');
});

test('自动调参：同一天只自动调一次', () => {
  const harness = makeHarness({ today: '2026-11-16', autoTune: { minSamples: 5 } });
  seedEvaluated(harness, '2026-11-13', new Array(6).fill({ action: 'add', verdict: 'wrong', score: 70 }));
  const first = harness.log.runAutoTune({ force: false });
  assert.equal(first.tuned, true);
  const second = harness.log.runAutoTune({ force: false });
  assert.equal(second.tuned, false);
  assert.equal(second.reason, 'already-tuned-today');
});

test('自动调参：可回滚到上一次之前的值', () => {
  const harness = makeHarness({ today: '2026-11-16', autoTune: { minSamples: 5 } });
  seedEvaluated(harness, '2026-11-13', new Array(6).fill({ action: 'add', verdict: 'wrong', score: 70 }));
  const tuned = harness.log.runAutoTune({ force: true });
  const tunedTo = tuned.tune.changes[0].to;
  const before = tuned.tune.changes[0].from;

  const res = harness.log.rollbackLastTune();
  assert.equal(res.ok, true);
  assert.equal(res.rules.addScore, before, '应回到调参前的门槛');
  assert.notEqual(tunedTo, before);
  assert.equal(harness.log.snapshot().tunes[0].rolledBackAt !== undefined, true, '回滚应留痕');
});

/* ---------------- 2026-11-18 新增：15:00 估值口径 / 统计口径 / 最少 1 成 / 市场氛围 ---------------- */

test('决策口径：有 15:00 估值时优先用估值，不采用真实净值', async () => {
  portState = makePort([
    row({
      code: 'A001', name: '估值样本',
      pct: -6.36, pctKind: 'nav', navDate: '2026-11-17',
      decisionPct: -5.98, decisionKind: 'holdings', estimatePct: -5.98, estimateKind: 'holdings',
      advice: { score: 70, rating: { label: '偏多' }, position: { text: '3 成' } },
    }),
  ]);
  const { log } = makeHarness({ today: '2026-11-17' });
  const res = await log.recordNow();
  assert.equal(res.recorded, true);
  assert.equal(res.decisionBasis, 'estimate');
  const rec = log.snapshot().records.find((r) => r.date === '2026-11-17');
  assert.equal(rec.items.length, 1);
  assert.equal(rec.items[0].pct, -5.98, '决策日涨跌应取 15:00 估值');
  assert.equal(rec.items[0].pctKind, 'holdings');
  assert.equal(rec.items[0].navPct, -6.36, '真实净值只作参考留存，不参与决策');
});

test('决策口径：没有 15:00 估值时宁可 pending，也不用真实净值', async () => {
  portState = makePort([
    row({
      code: 'B002', name: '只有净值',
      pct: -3.2, pctKind: 'nav', navDate: '2026-11-17',
      decisionPct: null, decisionKind: 'stale',
    }),
  ]);
  const { log } = makeHarness({ today: '2026-11-17' });
  await log.recordNow();
  const rec = log.snapshot().records.find((r) => r.date === '2026-11-17');
  assert.equal(rec.items.length, 0, '没有估值不应给出动作');
  assert.equal(rec.pending.length, 1);
  assert.equal(rec.pending[0].code, 'B002');
});

test('加减仓位：常规最少 1 成，强信号 2 成', () => {
  const port = makePort([
    row({
      code: 'A001', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -2, pctKind: 'holdings', decisionPct: -2, decisionKind: 'holdings',
      advice: { score: 70 },
    }),
  ]);
  const normal = pushService.classifyPortfolio(port, pushService.DEFAULT_STRATEGY_RULES, null).add[0];
  assert.ok(normal, '常规信号应加仓');
  assert.equal(normal.delta, 600, '6000 份的 1 成 = 600 份');
  assert.equal(normal.ratioPct, 10);

  const strongPort = makePort([
    row({
      code: 'A001', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -2.5, pctKind: 'holdings', decisionPct: -2.5, decisionKind: 'holdings',
      advice: { score: 85 },
    }),
  ]);
  const strong = pushService.classifyPortfolio(strongPort, pushService.DEFAULT_STRATEGY_RULES, null).add[0];
  assert.ok(strong, '强信号应加仓');
  assert.equal(strong.delta, 1200, '强信号 2 成 = 1200 份');
  assert.equal(strong.ratioPct, 20);
});

test('市场氛围：偏空时综合评分下调，加仓变难', () => {
  const makePortWithScore = () => makePort([
    row({
      code: 'A001', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -2, pctKind: 'holdings', decisionPct: -2, decisionKind: 'holdings',
      advice: { score: 70 },
    }),
  ]);
  const neutral = pushService.classifyPortfolio(makePortWithScore(), pushService.DEFAULT_STRATEGY_RULES, null);
  assert.equal(neutral.add.length, 1, '无市场分时按原规则加仓');
  assert.equal(neutral.marketAdj, 0);

  const bear = pushService.classifyPortfolio(makePortWithScore(), pushService.DEFAULT_STRATEGY_RULES, { available: true, score: -4 });
  assert.equal(bear.marketAdj, -6, '-4 分 × 1.5 × 权重 1 = -6');
  assert.equal(bear.add.length, 0, '偏空时 70 - 6 = 64，低于加仓门槛 65');
  assert.equal(bear.hold.length, 1);
});

test('统计口径：严格命中率与含中性口径同时给出（对/错/中性/未评）', () => {
  const harness = makeHarness({ today: '2026-11-18' });
  seedEvaluated(harness, '2026-11-17', [
    { action: 'cut', verdict: 'right', score: 41 },
    { action: 'cut', verdict: 'right', score: 30 },
    { action: 'hold', verdict: 'right', score: 26 },
    { action: 'hold', verdict: 'right', score: 32 },
    { action: 'hold', verdict: 'flat', score: 46 },
    { action: 'hold', verdict: 'flat', score: 36 },
    { action: 'hold', verdict: 'flat', score: 16 },
  ]);
  const stats = harness.log.snapshot().stats;
  assert.equal(stats.overall.total, 7);
  assert.equal(stats.overall.right, 4, '对 4 条');
  assert.equal(stats.overall.flat, 3, '中性 3 条');
  assert.equal(stats.overall.decided, 4);
  assert.equal(stats.overall.hitRate, 1, '严格命中率 = 对/(对+错)');
  assert.equal(stats.overall.coverageRate, 4 / 7, '覆盖率 = 可判定/全部');
  assert.equal(stats.byAction.hold.flat, 3);
  assert.equal(stats.byAction.hold.decided, 2);
  assert.ok(stats.byScore['35-45'], '评分分档只统计加/减仓');
  assert.equal(stats.byScore['35-45'].n, 1);
  assert.ok(stats.byMarket['未记录'], '旧记录没有市场快照，归入未记录');
  assert.equal(stats.byMarket['未记录'].n, 7);
});

test('自动补记：当天自动记录为空但后续有估值时，tick 用估值补记', async () => {
  portState = makePort([
    row({ code: 'A001', name: '补记样本', pct: -2, pctKind: 'holdings', decisionPct: -2, decisionKind: 'holdings', advice: { score: 70 } }),
  ]);
  const harness = makeHarness({ today: '2026-11-16' });
  harness.state.records.set('2026-11-16', {
    date: '2026-11-16', slotTime: '14:30', source: 'manual', items: [],
    pending: [{ code: 'A001', name: '补记样本', navDate: '2026-11-13', navPct: -1.2 }],
    snapshot: { counts: { add: 0, cut: 0, hold: 0, pending: 1 } }, eval: null,
  });
  const res = await harness.log.tick();
  assert.equal(res.recorded, true, '空自动记录应被补记');
  const rec = harness.log.snapshot().records.find((r) => r.date === '2026-11-16');
  assert.ok(rec.items.length > 0, '补记后应有建议');
  assert.equal(rec.items[0].pct, -2);
});

test('补记口径修正：late + 旧净值口径的记录用冻结估值回填', () => {
  const harness = makeHarness({
    today: '2026-11-18',
    extraDeps: {
      getFrozenEstimate: (code, date) => (code === 'A001' && date === '2026-11-17'
        ? { pct: -5.98, kind: 'holdings' }
        : null),
    },
  });
  harness.state.records.set('2026-11-17', {
    date: '2026-11-17',
    slotTime: '14:30',
    source: 'auto',
    late: true,
    items: [{ code: 'A001', name: '旧记录', action: 'cut', pct: -6.36, pctKind: 'nav', score: 41, reason: '今日净值下跌 6.36%' }],
    pending: [],
    snapshot: { counts: { add: 0, cut: 1, hold: 0, pending: 0 } },
    eval: null,
  });
  const rec = harness.log.snapshot().records.find((r) => r.date === '2026-11-17');
  assert.equal(rec.decisionBasis, 'estimate-repaired');
  assert.equal(rec.items[0].pct, -5.98, '决策日涨跌回填为 15:00 估值');
  assert.equal(rec.items[0].pctKind, 'holdings');
  assert.equal(rec.items[0].repairedPct, -6.36, '原净值口径保留在 repairedPct 便于核对');
  assert.match(rec.items[0].reason, /15:00 估值/);
});

/* =========================================================
   历史回测（v2.9.0）
   ---------------------------------------------------------
   钉住三件事：
   1) 日期规划：只取 until 之前的交易日、已有记录不重算；
   2) 决策口径：用「重建的 15:00 估值」出加/减/不变，不是收盘后净值；
   3) 次日判定：窗口内第一个已公布净值日，与实盘同一个 judge；
   4) 回测记录与实盘记录一起进统计与自动调参。
   ========================================================= */

function bfRow(overrides = {}) {
  return {
    code: '110022', name: '测试基金', type: 'open', held: true, shares: 1000,
    cost: 1.5, price: 1.5, pct: -1.5, pctKind: 'holdings', decisionPct: -1.5,
    decisionKind: 'holdings', navDate: '2026-11-12', navPct: -0.2, pctStale: false,
    marketValue: 1500, profit: 0, weight: 33.3,
    advice: { score: 72, rating: { label: '偏多' }, position: { text: '3 成' } },
    ...overrides,
  };
}

test('回测日期规划：只取 until 之前的交易日，已有记录不重算', () => {
  const { log } = makeHarness();
  const calendar = [
    '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10',
    '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16',
  ];
  const dates = log.planBackfillDates(calendar, {
    days: 3,
    until: '2026-11-13',
    existing: [{ date: '2026-11-12' }],
  });
  assert.deepEqual(dates, ['2026-11-10', '2026-11-11', '2026-11-13'], '取 ≤11-13 且未被占用的最后 3 天');
  const all = log.planBackfillDates(calendar, { days: 99, until: '2026-11-16' });
  assert.equal(all.length, 8);
  assert.equal(all[all.length - 1], '2026-11-16');
});

test('回测记录：用重建的 15:00 估值出动作，结构与实盘一致', () => {
  const { log } = makeHarness({ today: '2026-11-13', bands: {} });
  const rows = [
    bfRow({ code: 'A001', name: '加仓样本', decisionPct: -1.5, pct: -1.5, advice: { score: 72 } }),
    bfRow({ code: 'B002', name: '减仓样本', decisionPct: 1.2, pct: 1.2, advice: { score: 30 } }),
    bfRow({ code: 'C003', name: '不变样本', decisionPct: -0.5, pct: -0.5, advice: { score: 55 } }),
  ];
  const market = { available: true, verdict: '震荡', score: 0, cnScore: 0, extScore: 0, summary: '', ext: '', lines: [] };
  const rec = log.buildBackfillRecord({
    date: '2026-11-13',
    rows,
    totals: { marketValue: 4500, portfolioPct: -0.3, dayProfit: -15, profit: 0 },
    market,
  });
  assert.equal(rec.source, 'backfill');
  assert.equal(rec.backfill, true);
  assert.equal(rec.decisionBasis, 'estimate-replay', '口径必须是「估值重放」，不是净值');
  assert.deepEqual(rec.snapshot.counts, { add: 1, cut: 1, hold: 1, pending: 0, observe: 0 });
  const byCode = Object.fromEntries(rec.items.map((it) => [it.code, it]));
  assert.equal(byCode.A001.action, 'add');
  assert.equal(byCode.B002.action, 'cut');
  assert.equal(byCode.C003.action, 'hold');
  assert.equal(byCode.A001.pct, -1.5, '决策日涨跌 = 重建的估值');
  assert.equal(byCode.A001.decisionBasis, 'holdings');
});

test('回测判定：窗口内第一个已公布净值日，超窗记 skipped', () => {
  const { log } = makeHarness();
  const rec = {
    date: '2026-11-13', // 周五 → 窗口内的第一个工作日是 11-16
    items: [
      { code: 'A001', action: 'add' },
      { code: 'B002', action: 'cut' },
      { code: 'C003', action: 'hold' },
      { code: 'D004', action: 'hold' },
    ],
  };
  const navByCode = new Map([
    ['A001', new Map([['2026-11-16', { nav: 1.6, pct: 2.0 }]])],
    ['B002', new Map([['2026-11-16', { nav: 1.0, pct: -1.5 }]])],
    // C003 当天停牌，下一个工作日才有 → 仍然取窗口内第一个有净值的日子
    ['C003', new Map([['2026-11-17', { nav: 1.0, pct: 0.2 }]])],
    // D004 窗口内一直没净值
    ['D004', new Map()],
  ]);
  const got = log.evaluateBackfillRecord(rec, { navByCode });
  const byCode = Object.fromEntries(got.eval.items.map((it) => [it.code, it]));
  assert.equal(byCode.A001.verdict, 'right', '加仓后次日 +2% 算对');
  assert.equal(byCode.A001.evalDate, '2026-11-16');
  assert.equal(byCode.B002.verdict, 'right', '减仓后次日 -1.5% 算对');
  assert.equal(byCode.C003.verdict, 'right', '不变且次日 +0.2% 在 ±0.8% 内');
  assert.equal(byCode.C003.evalDate, '2026-11-17');
  assert.equal(byCode.D004.verdict, 'skipped');
  assert.equal(got.eval.basis, '次日已公布净值（回测）');
});

/** 回测编排用的假行情：两天净值 + 一只 ETF + 三大指数 */
function backfillDeps() {
  const cal = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];
  const navPoints = cal.map((d, i) => ({ d, c: 1.5 + i * 0.01 }));
  const etfCandles = cal.map((d, i) => ({ d, o: 4 + i * 0.02, h: 4.05 + i * 0.02, l: 3.95 + i * 0.02, c: 4 + i * 0.02, v: 1000 }));
  const indexCandles = cal.map((d, i) => ({ d, o: 3000 + i * 5, h: 3010 + i * 5, l: 2990 + i * 5, c: 3000 + i * 5, v: 1 }));
  return {
    cal,
    getFundPnlSeries: async (codes) => ({
      items: (codes || []).map((code) => ({
        code,
        type: code === '510300' ? 'etf' : 'open',
        points: code === '510300' ? etfCandles.map((c) => ({ d: c.d, c: c.c })) : navPoints,
      })),
      missing: [],
    }),
    estimateFundHistPctBatch: async ({ dates }) => new Map([
      ['110022', new Map((dates || []).map((d) => [d, { pct: -1.5, kind: 'holdings', covered: 6, weight: 42 }]))],
    ]),
    getKline: async (secid) => {
      if (secid === '1.510300') return { candles: etfCandles, name: '沪深300ETF' };
      return { candles: indexCandles, name: '指数' };
    },
    stockAdvice: (quote) => ({ score: Number(quote.pct) <= -1 ? 72 : 55, rating: { label: '偏多' }, position: { text: '3 成' } }),
    buildMarketContext: () => ({ available: true, verdict: '震荡', score: 0, cnScore: 0, extScore: 0, summary: '', ext: '', lines: [] }),
    isEtfLike: (code) => code === '510300',
    fundSecid: (code) => (code === '510300' ? '1.510300' : null),
  };
}

test('回测编排：逐日生成建议 + 次日判定，不覆盖实盘记录', async () => {
  const deps = backfillDeps();
  const port = {
    today: '2026-11-13',
    totals: { marketValue: 5500, portfolioPct: -0.3, dayProfit: -15, profit: 100, profitPct: 2 },
    rows: [
      bfRow({ code: '110022', name: '场外样本', shares: 1000, price: 1.5, marketValue: 1500, weight: 27, advice: null }),
      bfRow({ code: '510300', name: 'ETF 样本', type: 'etf', shares: 1000, price: 4, marketValue: 4000, weight: 73, advice: null }),
    ],
  };
  port.heldRows = port.rows;
  portState = port;
  const harness = makeHarness({
    today: '2026-11-13',
    autoTune: { enabled: false },
    extraDeps: deps,
  });
  // 已经有一条实盘记录：回测不能覆盖它
  harness.state.records.set('2026-11-12', {
    date: '2026-11-12', slotTime: '14:30', source: 'auto', items: [], pending: [],
    snapshot: { counts: { add: 0, cut: 0, hold: 0, pending: 0 } }, eval: null,
  });

  const res = await harness.log.backfillNow({ days: 130 });
  assert.equal(res.ok, true);
  assert.ok(res.records >= 2, `应生成多天记录，实际 ${res.records}`);
  const records = harness.log.snapshot({ limit: 200, source: 'backfill' }).records;
  assert.ok(records.length >= 2);
  const rec = records[0];
  assert.equal(rec.source, 'backfill');
  assert.equal(rec.decisionBasis, 'estimate-replay');
  assert.ok(rec.items.length >= 1, '回测记录应有建议');
  assert.ok(rec.eval && rec.eval.items.length >= 1, '回测记录应带次日判定');
  // 场外基金的决策日涨跌来自重建的估值（-1.5），不是净值
  const open = rec.items.find((it) => it.code === '110022');
  assert.ok(open);
  assert.equal(open.pct, -1.5);
  // 实盘记录原样保留
  const live = harness.log.snapshot({ limit: 200, source: 'live' }).records;
  assert.equal(live.length, 1);
  assert.equal(live[0].date, '2026-11-12');
  // 回测元信息落库
  const snap = harness.log.snapshot({ limit: 1 });
  assert.ok(snap.backfill && snap.backfill.records >= 2);
});

test('统计口径：实盘 / 回测分开统计，自动调参用合计样本', () => {
  const harness = makeHarness({ today: '2026-11-13', autoTune: { minSamples: 5 } });
  // 实盘：2 对 0 错；回测：0 对 6 错（故意让合计命中率 < 50%，触发调参）
  seedEvaluated(harness, '2026-11-05', [
    { code: 'A', action: 'add', verdict: 'right' },
    { code: 'B', action: 'add', verdict: 'right' },
  ]);
  for (let i = 0; i < 6; i += 1) {
    harness.state.records.set(`2026-10-0${i + 1}`, {
      date: `2026-10-0${i + 1}`,
      source: 'backfill',
      backfill: true,
      items: [{ code: 'X', name: '回测样本', action: 'add', rule: 'score-strong-dip' }],
      pending: [],
      snapshot: { counts: { add: 1, cut: 0, hold: 0, pending: 0 } },
      eval: {
        items: [{ code: 'X', name: '回测样本', action: 'add', verdict: 'wrong' }],
        summary: { right: 0, wrong: 1, flat: 0, skipped: 0, total: 1, decided: 1, hitRate: 0 },
      },
    });
  }
  const snap = harness.log.snapshot({ limit: 50 });
  assert.equal(snap.statsLive.days, 1, '实盘统计只含实盘记录');
  assert.equal(snap.statsBackfill.days, 6);
  assert.equal(snap.stats.days, 7, '合计口径含回测');

  const tune = harness.log.runAutoTune({});
  assert.equal(tune.tuned, true, '回测样本应参与自动调参并触发');
  const change = tune.tune.changes.find((c) => c.field === 'addScore');
  assert.ok(change, '加仓命中率不足应上调 addScore');
  assert.equal(change.samples, 8, '调参样本 = 实盘 2 条 + 回测 6 条');

  const rolled = harness.log.rollbackLastTune();
  assert.equal(rolled.ok, true);
  assert.equal(rolled.rules.addScore, change.from);
});

/* =========================================================
   v2.9.1：自适应判定口径、趋势确认 / 不追跌 / 每日上限、
   重放引擎（replay）与参数体检（tuneSearch）
   ========================================================= */

test('判定：不变的自适应阈值（ATR 校准）按记录里的值复现', () => {
  const { log } = makeHarness();
  // 波动小的基金：ATR 0.5% → 夹到 1.2%
  assert.equal(log.holdBandFor(0.5, DEFAULT_BANDS), 1.2);
  // 典型股基：ATR 2.2% → 0.55 × 2.2 = 1.21
  assert.equal(log.holdBandFor(2.2, DEFAULT_BANDS), 1.21);
  // 高波动：ATR 10% → 夹到 3%
  assert.equal(log.holdBandFor(10, DEFAULT_BANDS), 3);
  // 没有 ATR：回落 bands.holdBand
  assert.equal(log.holdBandFor(null, { ...DEFAULT_BANDS, holdBand: 1.8 }), 1.8);

  // 判定时用记录里的 holdBandUsed：2% 波动在 1.2% 口径下算中性，在 2.5% 口径下算对
  assert.equal(log.judge('hold', 2, DEFAULT_BANDS, 1.2).verdict, 'flat');
  assert.equal(log.judge('hold', 2, DEFAULT_BANDS, 2.5).verdict, 'right');
  // 没有存阈值时用 bands.holdBand（默认 1.5）
  assert.equal(log.judge('hold', 2, DEFAULT_BANDS, null).verdict, 'flat');
  assert.equal(log.judge('hold', 1, DEFAULT_BANDS, null).verdict, 'right');
});

test('加仓趋势确认：跌破 MA20 / 趋势向下时不加仓，进「观察」', () => {
  const base = () => makePort([
    row({
      code: 'A001', name: '跌破均线', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -2, pctKind: 'holdings', decisionPct: -2, decisionKind: 'holdings',
      advice: { score: 70, levels: { close: 1.5, ma20: 1.6 }, analysis: { trend: 'up', atrPct: 2.2 } },
    }),
  ]);
  const down = pushService.classifyPortfolio(base(), pushService.DEFAULT_STRATEGY_RULES, null);
  assert.equal(down.add.length, 0, '跌破 MA20 不加仓');
  assert.equal(down.observe.length, 1);
  assert.equal(down.observe[0].rule, 'add-trend-blocked');
  assert.match(down.observe[0].reason, /MA20/);

  const trendDown = pushService.classifyPortfolio(makePort([
    row({
      code: 'A001', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -2, pctKind: 'holdings', decisionPct: -2, decisionKind: 'holdings',
      advice: { score: 70, levels: { close: 1.5, ma20: 1.4 }, analysis: { trend: 'down', atrPct: 2.2 } },
    }),
  ]), pushService.DEFAULT_STRATEGY_RULES, null);
  assert.equal(trendDown.add.length, 0, '趋势向下不加仓');
  assert.equal(trendDown.observe[0].rule, 'add-trend-blocked');

  // 关掉趋势确认就恢复原逻辑
  const off = pushService.classifyPortfolio(base(), { ...pushService.DEFAULT_STRATEGY_RULES, addTrendConfirm: false }, null);
  assert.equal(off.add.length, 1);
  assert.equal(off.observe.length, 0);
});

test('减仓不追跌：当日跌幅 ≥ cutMaxDip 时不减仓，进「观察」', () => {
  const port = makePort([
    row({
      code: 'B002', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -4, pctKind: 'holdings', decisionPct: -4, decisionKind: 'holdings',
      advice: { score: 30 },
    }),
  ]);
  const res = pushService.classifyPortfolio(port, pushService.DEFAULT_STRATEGY_RULES, null);
  assert.equal(res.cut.length, 0, '跌幅 4% ≥ 上限 3%，不追跌');
  assert.equal(res.observe.length, 1);
  assert.equal(res.observe[0].rule, 'cut-max-dip');
  assert.match(res.observe[0].reason, /不追跌/);

  // 温和回落（-1.5%）仍按原逻辑减仓
  const mild = pushService.classifyPortfolio(makePort([
    row({
      code: 'B002', shares: 6000, marketValue: 9000, price: 1.5,
      pct: -1.5, pctKind: 'holdings', decisionPct: -1.5, decisionKind: 'holdings',
      advice: { score: 30 },
    }),
  ]), pushService.DEFAULT_STRATEGY_RULES, null);
  assert.equal(mild.cut.length, 1);

  // 把上限放宽到 10% 就允许减仓（参数可调）
  const loose = pushService.classifyPortfolio(port, { ...pushService.DEFAULT_STRATEGY_RULES, cutMaxDip: 10 }, null);
  assert.equal(loose.cut.length, 1);
});

test('每日调仓上限：按信号强度取前 N，其余顺延；集中度强减仓不被砍', () => {
  const rows = [
    row({ code: 'A1', name: '跌1.3', shares: 1000, marketValue: 1500, price: 1.5, decisionPct: -1.3, pct: -1.3, pctKind: 'holdings', decisionKind: 'holdings', advice: { score: 70 } }),
    row({ code: 'A2', name: '跌2.0', shares: 1000, marketValue: 1500, price: 1.5, decisionPct: -2.0, pct: -2.0, pctKind: 'holdings', decisionKind: 'holdings', advice: { score: 70 } }),
    row({ code: 'A3', name: '跌2.5', shares: 1000, marketValue: 1500, price: 1.5, decisionPct: -2.5, pct: -2.5, pctKind: 'holdings', decisionKind: 'holdings', advice: { score: 70 } }),
  ];
  const port = makePort(rows);
  port.totals = { marketValue: 4500, portfolioPct: -2, dayProfit: -90, profit: 0, profitPct: 0 };
  const res = pushService.classifyPortfolio(port, { ...pushService.DEFAULT_STRATEGY_RULES, maxActionsPerDay: 1, concentrationPct: 90 }, null);
  assert.equal(res.add.length, 1, '每天最多 1 只');
  assert.equal(res.add[0].code, 'A3', '信号最强（跌 2.5%）的优先');
  assert.equal(res.observe.filter((x) => x.rule === 'daily-cap').length, 2);
});

/** 造一份最小可用历史（不联网），用于 replay / tuneSearch */
function makeHistoryFixture() {
  const dates = ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];
  const rowsByDate = new Map();
  const markets = new Map();
  const navByCode = new Map();
  const pctByDate = { '2026-11-10': 1.5, '2026-11-11': -2, '2026-11-12': 0.4, '2026-11-13': -1.2 };
  const m = new Map();
  dates.forEach((d) => m.set(d, { nav: 1.5, pct: pctByDate[d] === undefined ? null : pctByDate[d] }));
  navByCode.set('A001', m);
  for (const d of dates) {
    rowsByDate.set(d, [row({
      code: 'A001', name: '样本', shares: 1000, marketValue: 1500, price: 1.5,
      pct: -1.5, pctKind: 'holdings', decisionPct: -1.5, decisionKind: 'holdings',
      advice: { score: 70, levels: { close: 1.5, ma20: 1.45 }, analysis: { trend: 'up', atrPct: 2.2 } },
      weight: 100,
    })]);
    markets.set(d, null);
  }
  return {
    days: 5, from: dates[0], to: dates[dates.length - 1], until: dates[dates.length - 1],
    dates, rowsByDate, markets, navByCode, etfSet: [], codes: ['A001'],
    missing: [], skipped: 0, estimateKinds: new Map(),
  };
}

test('回放引擎：给定历史行，replay 能按参数产出记录与次日判定', () => {
  const { log } = makeHarness({ today: '2026-11-13' });
  const history = makeHistoryFixture();
  const res = log.replay(history, pushService.DEFAULT_STRATEGY_RULES, DEFAULT_BANDS);
  assert.ok(res.records.length >= 3, `应有记录，实际 ${res.records.length}`);
  for (const rec of res.records) {
    assert.equal(rec.source, 'backfill');
    assert.ok(Array.isArray(rec.items));
    assert.ok(rec.eval && rec.eval.items.length === rec.items.length);
  }
  // 加仓门槛调到 100 后，这批样本里不可能再有加仓
  const strict = log.replay(history, { ...pushService.DEFAULT_STRATEGY_RULES, addScore: 100 }, DEFAULT_BANDS);
  assert.ok(strict.records.every((r) => !r.items.some((it) => it.action === 'add')), '高门槛下不应出加仓');
});

test('参数体检：没有体检结果时拒绝采纳，objective 有样本下限', () => {
  const { log } = makeHarness();
  const denied = log.applyTuneCandidate({ field: 'addScore', to: 70 });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'no-search');

  assert.equal(log.objectiveOf({ decided: 3, hitRate: 0.9, coverageRate: 0.9 }, 20), null, '样本不足返回 null');
  const obj = log.objectiveOf({ decided: 40, hitRate: 0.6, coverageRate: 0.49 }, 20);
  assert.equal(obj, 0.42, '0.6 × sqrt(0.49) = 0.42');
});

test('定时策略只归档发送成功的内容，重记及修改阈值都不影响原建议和次日评价', async (t) => {
  const { log, state, setToday } = makeHarness();
  const day = state.today;
  let cfg = { channel: 'serverchan', token: 'test-only' };
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_, req) => {
    sent.push(req.body.get('desp'));
    return Response.json({ code: sent.length === 1 ? 1 : 0 });
  });
  const push = createPushService({
    store: { loadPushConfig: () => cfg, savePushConfig: (next) => { cfg = next; } },
    loadUsers: () => ({ users: [{ primary: true }] }),
    loadPortfolio: () => ({ holdings: { '110022': { shares: 1000, cost: 1 } } }),
    market: {
      shanghaiToday: () => day,
      getFundWatch: async () => ({ items: [row({ estimatePct: 0.8, estimateFrozen: false })] }),
    },
    preparePushRecord: log.preparePushRecord,
  });
  const slot = { key: 'strategy', time: '14:31' };
  const clock = push.pushClock(new Date(day + 'T06:31:00Z'));
  await push.handleDueSlot(cfg, slot, clock);
  assert.equal(state.records.size, 0);
  assert.equal(cfg.lastResult.ok, false);
  await push.handleDueSlot(cfg, slot, clock);
  assert.equal(cfg.lastSent.strategy, day);
  assert.match(sent[1], /1000 → \*\*300\*\*（−700 份/);
  const rec = state.records.get(day);
  assert.equal(rec.source, 'push');
  assert.equal(rec.slotTime, '14:31');
  assert.equal(rec.items[0].action, 'cut');
  assert.equal(rec.items[0].targetShares, 300);
  assert.equal(rec.items[0].pct, 0.8);
  portState = makePort([row({ decisionPct: -2, estimateFrozen: true })]);
  await log.tick();
  assert.equal((await log.recordNow({ force: true })).recorded, false);
  assert.deepEqual(state.records.get(day), rec);
  state.meta.bands.cutBand = 2;
  setToday('2026-11-16');
  portState = makePort([row({ pct: -0.6, navPct: -0.6, navDate: state.today })]);
  await log.evaluateNow();
  assert.equal(state.records.get(day).eval.items[0].verdict, 'right');
  assert.equal(log.snapshot().statsPushed.directional.hitRate, 1);
  assert.equal(log.snapshot().statsPushed.days, 1);
});

test('自选分批取行情，持仓缺价时不因分母缩小而强制减仓', async () => {
  const batches = [];
  const push = createPushService({
    store: { loadPushConfig: () => ({}) },
    loadUsers: () => ({ users: [{ primary: true }] }),
    loadPortfolio: () => ({
      funds: Array.from({ length: 20 }, (_, i) => ({ code: String(110022 + i) })),
      holdings: { '110022': { shares: 1000 }, '999999': { shares: 2000 } },
    }),
    market: {
      shanghaiToday: () => '2026-11-13',
      getFundWatch: async (codes) => {
        batches.push(codes.length);
        return { items: codes.includes('110022') ? [row({ estimatePct: 0.1 })] : [] };
      },
    },
  });
  const port = await push.collectPortfolio();
  assert.deepEqual(batches, [20, 1]);
  assert.equal(port.rows[0].weight, null);
  const classified = push.classifyPortfolio(port);
  assert.equal(classified.cut.length, 0);
  assert.equal(classified.pending.some((item) => item.code === '999999'), true);
});

test('方向命中不计不变，覆盖率计算包含观察项', () => {
  const h = makeHarness();
  seedEvaluated(h, '2026-11-10', [{ action: 'hold', verdict: 'right' }, { action: 'cut', verdict: 'wrong' }]);
  h.state.records.get('2026-11-10').observe = [{ code: 'O' }];
  const d = h.log.performance().all.directional;
  assert.equal(d.total, 3);
  assert.equal(d.hitRate, 0);
  assert.equal(d.coverageRate, 1 / 3);
});

test('清空所有持仓和自选后仍能用历史公布涨跌回评，优先使用含分红的公布值', async () => {
  const h = makeHarness({ today: '2026-11-16', extraDeps: {
    collectPortfolio: async () => { throw new Error('清空自选'); },
    getFundPnlSeries: async () => ({ items: [{ code: '110022', points: [
      { d: '2026-11-13', c: 1 }, { d: '2026-11-16', c: 0.99, pct: 0.7 },
    ] }] }),
  } });
  h.state.records.set('2026-11-13', { date: '2026-11-13', items: [{ code: '110022', action: 'add' }] });
  assert.equal((await h.log.evaluateNow()).evaluated, 1);
  const answer = h.state.records.get('2026-11-13').eval.items[0];
  assert.equal(answer.evalPct, 0.7);
  assert.equal(answer.verdict, 'right');
});

test('成绩单分离实际方向、风控与重建，按天平均避免信号密集日掩盖表现', () => {
  const h = makeHarness();
  const row = { code: 'DO-NOT-EXPOSE', name: 'private', rule: 'score-strong-dip', action: 'add', verdict: 'right', score: 78 };
  seedEvaluated(h, '2026-11-09', [row, row, row, { ...row, action: 'cut', rule: 'concentration', verdict: 'wrong' }]);
  seedEvaluated(h, '2026-11-10', [{ ...row, verdict: 'wrong' }]);
  seedEvaluated(h, '2026-11-11', Array(12).fill({ ...row, verdict: 'wrong' }));
  Object.assign(h.state.records.get('2026-11-11'), { source: 'backfill', reconstructed: true, backfill: true });
  seedEvaluated(h, '2026-11-12', Array(12).fill({ ...row, action: 'cut', rule: 'concentration', verdict: 'wrong' }));
  const state = h.log.snapshot();
  assert.equal(state.statsLive.predictive.hitRate, 0.75);
  assert.equal(state.statsLive.predictive.dailyHitRate, 0.5);
  assert.equal(state.statsLive.predictive.decidedDays, 2);
  assert.equal(state.statsLive.predictive.byMarket['未记录'].n, 4);
  assert.equal(state.statsLive.predictive.riskCount, 13);
  assert.equal(state.suggestions.some(s => s.key === 'cutScore' || s.key === 'addScore'), false);
  const perf = h.log.performance();
  assert.equal(perf.live.byAction.add.n, 4);
  assert.equal(perf.live.byAction.cut.n, 0);
  assert.equal(perf.live.predictive.hitRate, 0.75);
  assert.equal(perf.backfill.predictive.hitRate, 0);
  assert.doesNotMatch(JSON.stringify(perf), /DO-NOT-EXPOSE|private/);
});
