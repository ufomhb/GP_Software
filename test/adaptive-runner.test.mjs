import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createQuantRunner } from '../src/services/paper-quant-runner.js';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import M from '../lib/quant/stock-model.js';
import Multi from '../lib/quant/stock-multi.js';
import Breadth from '../lib/quant/stock-breadth.js';
import Trend from '../lib/quant/stock-trend.js';
import Evidence from '../src/services/stock-evidence.js';
import Training from '../src/services/stock-training.js';
import { at, security, sample, rules, id, quote, market, cfg } from './helpers/adaptive-stock.mjs';
import { startApp, bootstrapAdmin } from './helpers/app.mjs';

const user = { role: 'admin', id: 'only', username: '测试管理员' };
const day = '2026-12-01';
const data = sample();
function scenario() {
  const e = { day, saves: 0, active: true, requests: [], quoteRequests: [], events: [],
    account: { ...L.normalizeAccount(null), orders: [], conditions: [], plans: [] } };
  e.runner = createQuantRunner({
    users: () => [user], isAdmin: u => u.role === 'admin', portfolio: () => ({ watchlist: [security] }),
    accountOf: () => structuredClone(e.account),
    save: (_u, account) => { e.saves++; e.account = structuredClone(account); },
    lock: async fn => fn(), config: () => cfg, corporateOf: () => e.events, holidaysOf: () => [],
    limitRatio: () => .1, writable: () => e.active, clock: () => at(e.day),
    quotesFor: async ids => {
      e.quoteRequests.push(ids);
      await e.beforeQuote?.();
      return ids.filter(k => !e.omit || e.omit !== k).map(k => ({ ...quote(data, k, e.day), ...e.quote?.[k] }));
    },
    historyFor: async (k, n) => {
      e.requests.push({ k, n });
      return market(data, e.day).histories.get(k);
    },
  });
  e.enable = (observeOnly = false, options = {}) => e.runner.change(user, { enabled: true, confirm: true,
    version: e.account.adminAuto?.version || '', rules, observeOnly, ...options });
  e.pause = () => e.runner.change(user, { enabled: false });
  return e;
}

test('盘中只观察到模拟成交使用同一模型，训练按日共享、防重、暂停后保留前瞻记录', async () => {
  const e = scenario();
  await assert.rejects(e.enable(false, { autoTune: true }), /自动调参/);
  await assert.rejects(e.enable('true'), /观察/);
  const started = await e.enable(true);
  assert.equal(started.venue, 'paper');
  assert.equal(started.rules.engine, 'adaptive');
  assert.equal(started.autoTune, false);
  const before = structuredClone(e.account);
  await Promise.all([e.runner.tick(), e.runner.tick()]);
  const status = e.runner.status(user);
  const first = status.items[0];
  assert.equal(first.planned, 'buy', JSON.stringify(first));
  assert.equal(first.action, 'hold');
  assert.match(first.reason, /拟买入/);
  assert.ok(first.score < rules.buyScore && first.prediction.quality.passed);
  assert.equal(status.model.passed, 1);
  assert.equal(status.model.ready, 1);
  assert.equal(status.model.evidence.pending, 1);
  assert.equal(status.scans[0].signals, 1);
  assert.deepEqual(e.quoteRequests, [[id, M.INDEX]]);
  assert.deepEqual(e.requests, [M.INDEX, id].map(k => ({ k, n: M.HISTORY })));
  for (const field of ['positions', 'orders', 'trades', 'cash', 'realized', 'capital']) {
    assert.deepEqual(e.account[field], before[field]);
  }
  assert.equal(e.account.adminAuto.risk, undefined);
  assert.equal(e.account.adminAuto.daily, undefined);
  const prior = structuredClone(e.account.adminAuto.evidence);
  e.quote = { [id]: { volume: 123450 } };
  await e.runner.tick();
  assert.notEqual(e.runner.status(user).items[0].prediction.expected, first.prediction.expected);
  assert.deepEqual(e.account.adminAuto.evidence, prior);
  await e.pause();
  assert.equal(e.runner.status(user).model.evidence.pending, 1);
  e.quote = null;
  await e.enable();
  await e.runner.tick();
  assert.equal(e.requests.length, 2);
  assert.equal(e.account.trades.length, 1);
  assert.equal(e.account.orders.length, 1);
  const t = e.account.trades[0];
  assert.deepEqual(t.signal.prediction, first.prediction);
  assert.equal(t.shares, first.shares);
  assert.equal(t.signal.rules.engine, 'adaptive');
  assert.equal(t.orderId, e.account.orders[0].id);
  await e.runner.tick();
  assert.equal(e.account.trades.length, 1);
  assert.match(e.runner.status(user).items[0].reason, /当日已有成交/);
  e.day = '2026-12-03';
  await e.runner.tick();
  assert.equal(e.runner.status(user).model.evidence.all.n, 0);
  e.day = '2026-12-04';
  await e.runner.tick();
  const evidence = e.runner.status(user).model.evidence;
  assert.equal(evidence.all.n, 1);
  assert.equal(evidence.passed.n, 1);
  assert.equal(evidence.from, day);
  assert.equal(evidence.recent.length, 1);
  const [closed] = evidence.recent;
  assert.equal(closed.at, first.quoteAt);
  assert.equal(closed.entry, '2026-12-02');
  assert.equal(closed.end, '2026-12-03');
  assert.equal(closed.up, first.prediction.up);
  assert.equal(closed.ret, 100 * (closed.toPrice / closed.fromPrice - 1));
  assert.equal(evidence.pending, 2);
  assert.equal(e.requests.length, 6);
  await e.runner.tick();
  assert.deepEqual(e.runner.status(user).model.evidence, evidence);
});

test('多周期默认观察，不同版本分开存证，只有明确取消观察后才记入模拟账本', async () => {
  const e = scenario();
  const multi = { ...rules, engine:'multi' };
  const start = { enabled:true, rules:multi, confirm:true, version:'' };
  await assert.rejects(e.runner.change(user, { ...start, autoTune:true }), /自动调参/);
  const observed = await e.runner.change(user,start);
  assert.equal(observed.observeOnly,true);
  assert.equal(observed.model.version,Multi.VERSION);
  const cash = e.account.cash;
  await Promise.all([e.runner.tick(),e.runner.tick()]);
  const status = e.runner.status(user);
  const row = status.items[0];
  assert.equal(row.prediction.version,Multi.VERSION);
  assert.equal(row.prediction.ready,true,row.reason);
  assert.equal(row.prediction.quality.passed,false);
  assert.equal(row.prediction.cycle.tilt,0);
  assert.equal(row.planned,'buy',row.reason);
  assert.equal(row.action,'hold');
  assert.equal(row.cap,100);
  assert.ok(Number.isFinite(row.previousUp));
  assert.equal(status.model.evidence.pending,1);
  assert.equal(status.model.otherEvidence,null);
  assert.equal(status.model.allocation.factor,1);
  assert.equal(e.account.cash,cash);
  assert.equal(e.account.trades.length,0);
  assert.equal(e.account.adminAuto.risk,undefined);
  const first = structuredClone(e.account.adminAuto.multiEvidence);
  assert.equal(first.pending[0].items[0].previousUp,row.previousUp);
  await e.pause();
  await e.enable(true);
  await e.runner.tick();
  const old = e.runner.status(user);
  assert.equal(old.model.version,M.VERSION);
  assert.equal(old.model.evidence.pending,1);
  assert.equal(old.model.otherEvidence.pending,1);
  assert.equal(old.items[0].prediction.up,row.previousUp);
  assert.deepEqual(e.account.adminAuto.multiEvidence,first);
  await e.pause();
  await e.enable(false,{rules:multi});
  await e.runner.tick();
  assert.equal(e.account.trades.length,1);
  assert.equal(e.account.trades[0].shares,row.shares);
  assert.deepEqual(e.account.trades[0].signal.prediction,row.prediction);
  assert.equal(e.account.trades[0].signal.rules.engine,'multi');
  assert.deepEqual(e.account.adminAuto.multiEvidence,first);
  e.day = '2026-12-04';
  await e.runner.tick();
  const model = e.runner.status(user).model;
  assert.equal(model.evidence.all.n,1);
  assert.equal(model.evidence.panel.model.n,1);
  assert.equal(model.evidence.panel.previous.n,1);
  assert.equal(model.evidence.recent[0].previousUp,row.previousUp);
  assert.equal(model.otherEvidence.all.n,0);
  assert.equal(model.otherEvidence.pending,1);
  await e.pause();
  const saved = structuredClone(e.account);
  await e.runner.tick();
  assert.deepEqual(e.account,saved);
});

test('分派金额被修订时作废已预热的多周期模型，即使证券与除权日期未变', async () => {
  const e = scenario();
  const previous = data.index.findIndex(b => b.d === e.day)-5;
  const event = {secid:id,exDate:data.index[previous].d,recordDate:data.index[previous-1].d,cashPerShare:.01};
  e.events = [event];
  await e.enable(false,{rules:{...rules,engine:'multi'}});
  e.beforeQuote = () => { e.events = [{...event,cashPerShare:.05}]; };
  await e.runner.tick();
  assert.equal(e.account.trades.length,0);
  assert.equal(e.runner.status(user).items[0].prediction.ready,false);
  e.beforeQuote = undefined;
  await e.runner.tick();
  assert.equal(e.runner.status(user).items[0].prediction.ready,true);
});

test('多周期在指数过期、取价时暂停或切到备用实例时不提交模拟成交', async () => {
  for (const kind of ['stale','paused','standby']) {
    const e = scenario();
    await e.enable(false,{rules:{...rules,engine:'multi'}});
    if (kind === 'stale') e.quote = { [M.INDEX]:{quoteAt:at(day)-91000} };
    if (kind === 'paused') e.beforeQuote = () => e.pause();
    if (kind === 'standby') e.beforeQuote = () => { e.active = false; };
    await e.runner.tick();
    assert.equal(e.account.trades.length,0,kind);
    assert.equal(e.account.adminAuto.multiEvidence?.pending.length || 0,0);
    if (kind === 'stale') assert.match(e.runner.status(user).items[0].reason,/过期/);
  }
});

test('默认观察和显式观察都禁止清除回撤停买状态，只有确认模拟成交后可以重设', async () => {
  const e = scenario();
  const risk = { haltedAt: at(day), peak: 1, nav: .89, max: 11 };
  e.account.adminAuto = { enabled: false, rules, risk, version: 'stopped' };
  const start = { enabled: true, confirm: true, rules, version: 'stopped', resetRisk: true };
  for (const options of [{}, { observeOnly: true }]) {
    await assert.rejects(e.runner.change(user, { ...start, ...options }), /观察模式不能重设/);
    assert.equal(e.saves, 0);
    assert.deepEqual(e.account.adminAuto.risk, risk);
    assert.equal(e.runner.status(user).enabled, false);
  }
  const observed = await e.runner.change(user, { ...start, resetRisk: false });
  assert.equal(observed.observeOnly, true);
  await e.runner.tick();
  assert.deepEqual(e.account.adminAuto.risk, risk);
  const stopped = await e.pause();
  const resumed = await e.runner.change(user, { ...start, version: stopped.version, observeOnly: false });
  assert.equal(resumed.observeOnly, false);
  assert.equal(resumed.risk, null);
});

test('训练完成后到取价之间的版本变化、主备变化及当日公司行动都能阻止下单', async () => {
  for (const kind of ['paused', 'standby', 'corporate']) {
    const e = scenario();
    await e.enable();
    e.beforeQuote = async () => {
      if (kind === 'paused') await e.pause();
      if (kind === 'standby') e.active = false;
      if (kind === 'corporate') e.events = [{ id: 'e1', secid: id, exDate: day }];
    };
    await e.runner.tick();
    assert.equal(e.account.trades.length, 0, kind);
    assert.equal(e.account.adminAuto.evidence?.pending.length || 0, 0);
  }
});

test('指数缺失、行情过期与模型未验证不会降级到规则买入，个股有效时保留止损', () => {
  const { histories, quotes } = market(data, day);
  const models = Training.train({ stocks: [{ secid: id, history: histories.get(id), limit: .1 }], day,
    market: histories.get(M.INDEX), holidays: [], corporate: [] });
  const run = (changes = {}) => Q.evaluate({ account: { ...L.normalizeAccount(null), orders: [],
    adminAuto: { enabled: true, rules, version: 'test' } }, watch: [security], quotes, histories, models,
    now: at(day), holidays: [], cfg, limitRatio: () => .1, ...changes });
  assert.equal(run().trades[0].side, 'buy');
  assert.equal(run({ models: null }).trades.length, 0);
  const stale = new Map(quotes);
  stale.set(M.INDEX, { ...quotes.get(M.INDEX), quoteAt: at(day) - 91000 });
  assert.match(run({ quotes: stale }).rows[0].reason, /沪深 300.*过期/);
  const ex = new Map(quotes);
  ex.set(id, { ...quotes.get(id), name: 'XD周期样本', prevClose: quotes.get(id).prevClose - .35 });
  const invalid = run({ quotes: ex });
  assert.equal(invalid.trades.length, 0);
  assert.equal(invalid.rows[0].prediction, undefined);
  assert.match(invalid.rows[0].reason, /昨收不符/);
  const noMarket = new Map([[id, quotes.get(id)]]);
  assert.equal(run({ quotes: noMarket }).trades.length, 0);
  const account = run({ models: null }).account;
  account.positions[id] = { shares: 1000, cost: 16 };
  const sale = run({ account, quotes: noMarket });
  assert.equal(sale.trades[0].side, 'sell');
  assert.match(sale.trades[0].note, /止损/);
  account.positions[id].lockedShares = 1000;
  account.positions[id].lockedDate = day;
  assert.match(run({ account, quotes: noMarket }).rows[0].reason, /T\+1/);
  assert.equal(run({ account, quotes: new Map() }).trades.length, 0);
  assert.equal(run({ quotes: new Map([[id, quotes.get(M.INDEX)]]) }).trades.length, 0);
  const highRisk = run({ account: { ...L.normalizeAccount(null), adminAuto: { enabled: true, rules,
    risk: { nav: 1, injected: 0, peak: 1, equity: 1100000, haltedAt: at(day) - 1 } } } });
  assert.equal(highRisk.trades.length, 0);
  assert.match(highRisk.rows[0].reason, /回撤/);
});

test('同日留存不挑最好时点，除权、停牌、过期缺价均单列，不把缺口算成命中或未命中', () => {
  const row = { secid: id, quoteAt: at(day), prediction: { version: M.VERSION, ready: true,
    day, up: .8, base: .5, expected: 1, quality: { passed: true } } };
  const save = (prior, date, overrides = {}) => Evidence.advance(prior, { day: date, rows: [],
    histories: overrides.histories ?? market(data, date).histories, holidays: [], corporate: [], ...overrides });
  const pending = save(null, day, { rows: [row] });
  const second = save(pending, day, { rows: [{ ...row, prediction: { ...row.prediction, up: 0 } }] });
  assert.deepEqual(second, pending);
  const next = '2026-12-04';
  const corp = save(pending, next, { corporate: [{ secid: id, exDate: '2026-12-03' }] });
  assert.equal(Evidence.summary(corp).excluded, 1);
  assert.equal(Evidence.summary(corp).all.n, 0);
  assert.equal(Evidence.summary(corp).recent[0].reason, '跨登记除权日');
  assert.equal(Evidence.summary(corp).recent[0].ret, null);
  const histories = market(data, next).histories;
  histories.get(id).candles = histories.get(id).candles.filter(b => b.d !== '2026-12-02');
  assert.equal(Evidence.summary(save(pending, next, { histories })).excluded, 1);
  assert.equal(Evidence.summary(save(pending, next, { histories: new Map() })).pending, 1);
  assert.equal(Evidence.summary(save(pending, '2027-01-04', { histories: new Map() })).excluded, 1);
  assert.equal(Evidence.summary({ ...pending, version: 'old' }), null);
});

test('沪深 300 漏报个股有交易的一天时，不顺延核对日期，补齐后再核对', () => {
  const date = '2026-12-07';
  const { histories } = market(data, date);
  const context = { day: date, rows: [], histories, holidays: [], corporate: [], rules };
  const saved = Evidence.advance(null, { ...context, day, rows: [{ secid: id, quoteAt: at(day),
    prediction: { version: M.VERSION, ready: true, day, up: .7, base: .5, expected: .5, quality: { passed: true } } }] });
  const candles = histories.get(M.INDEX).candles;
  for (const missing of ['2026-12-02', '2026-12-03']) {
    histories.get(M.INDEX).candles = candles.filter(b => b.d !== missing);
    const waiting = Evidence.advance(saved, context);
    assert.deepEqual(waiting, saved);
    histories.get(M.INDEX).candles = candles;
    const result = Evidence.summary(Evidence.advance(waiting, context));
    assert.equal(result.all.n, 1);
    assert.equal(result.recent[0].entry, '2026-12-02');
    assert.equal(result.recent[0].end, '2026-12-03');
  }
});

test('评分方向对照只包括越过买卖线的时点，保留观望与缺报，未涨含持平', () => {
  const entries = [[rules.buyScore, .35, 1], [rules.sellScore, .55, 1], [73, .8, 1],
    [rules.sellScore - 1, .4, 0], [null, .7, 1], [rules.buyScore + 1, .9, 2]];
  const pairs = Evidence.compare(entries.map(([score, up, ret], i) => ({
    up, ret, referenceUp: Evidence.referenceUp(score, rules), passed: i < 3,
  })));
  assert.deepEqual(pairs.all, { n: 4, modelHits: 3, ruleHits: 3, modelOnly: 1, ruleOnly: 1 });
  assert.deepEqual(pairs.passed, { n: 2, modelHits: 1, ruleHits: 1, modelOnly: 1, ruleOnly: 1 });
});

test('命中率差按日成组估计，增加同日重复股票不会虚增有效日数或缩窄区间', () => {
  const series = scale => Array.from({ length: 60 }, (_, i) => {
    const n = scale * (i % 10 < 5 ? 2 : 1);
    const all = { n, modelHits: n > scale ? n : 0, ruleHits: n > scale ? 0 : n };
    return { comparison: { all, passed: i < 29 ? all : { n: 0, modelHits: 0, ruleHits: 0 } } };
  });
  const u = Evidence.uncertainty(series(1));
  assert.deepEqual(u, Evidence.uncertainty(series(100)));
  assert.equal(u.all.days, 60);
  assert.equal(u.all.delta, .333333);
  assert.ok(u.all.low < u.all.delta && u.all.high > u.all.delta);
  assert.equal(u.passed.days, 29);
  assert.equal(u.passed.low, null);
  assert.equal(u.passed.high, null);
  const pair = { n: 10, modelHits: 5, ruleHits: 7 };
  const fixed = Evidence.uncertainty(Array(40).fill({ comparison: { all: pair } }));
  assert.deepEqual(fixed.all, { days: 40, delta: -.2, low: -.2, high: -.2 });
  assert.deepEqual(fixed.passed, { days: 0, delta: null, low: null, high: null });
});

test('同一信号日分批核对，离开自选和临时缺报不拖延其他股票，也不重复计入汇总', () => {
  const other = '0.000002';
  const rows = [id, other].map((secid, i) => ({ secid, quoteAt: at(day), score: i ? 8 : 95, prediction: { version: M.VERSION,
    ready: true, day, up: i ? .8 : .4, base: .5, expected: i ? 1 : -1, quality: { passed: !i } } }));
  const date = '2026-12-04';
  const { histories } = market(data, date);
  const context = { day: date, rows: [], histories, holidays: [], corporate: [], rules };
  const saved = Evidence.advance(null, { ...context, rows, day });
  const partial = Evidence.advance(saved, context);
  const interim = Evidence.summary(partial);
  assert.equal(interim.days, 1);
  assert.equal(interim.all.n, 1);
  assert.equal(interim.pending, 1);
  assert.equal(interim.excluded, 0);
  assert.deepEqual(Evidence.advance(partial, context), partial);
  histories.set(other, histories.get(id));
  const accepted = Evidence.advance(partial, context);
  const full = Evidence.summary(accepted);
  assert.equal(full.all.n, 2);
  assert.equal(full.all.accuracy, .5);
  assert.equal(full.passed.n, 1);
  assert.equal(full.comparison.passed.n, 1);
  assert.equal(full.comparison.all.modelOnly, 1);
  assert.equal(full.comparison.all.ruleOnly, 1);
  assert.equal(full.pending, 0);
  assert.equal(full.days, 1);
  assert.deepEqual(Evidence.advance(accepted, context), accepted);
  assert.deepEqual(Evidence.summary(Evidence.advance(saved, context)), full);
});

for (const engine of ['adaptive','multi','breadth','trend']) test('定时任务解析东财实时价和新浪日线，观察、模拟成交一次、暂停并保持可追溯 · ' + engine, async t => {
  const trend=engine==='trend', enhanced=trend||engine==='breadth';
  const tradeDay=enhanced?'2026-09-29':day;
  const now = at(tradeDay);
  const watchlist=Array.from({length:enhanced?10:1},(_,i)=>({...security,secid:'1.'+(600001+i)}));
  const ruleSet={...rules,engine,...(enhanced?{maxBuys:1}:{})};
  const ticks = {}, bySymbol = {};
  for (const k of [...watchlist.map(s=>s.secid), M.INDEX]) {
    const q = quote(data, k, tradeDay);
    ticks[k] = { f13: 1, f12: q.code, f14: q.name, f2: q.price, f18: q.prevClose, f5: q.volume, f6: q.amount,
      f15: q.high, f16: q.low, f17: q.open, f3: q.pct, f4: q.price - q.prevClose, f124: now / 1000 };
    const bars = k === M.INDEX ? data.index : data.stocks[0].bars;
    bySymbol['sh' + q.code] = bars.filter(b => b.d <= tradeDay).map(b => ({ day: b.d,
      open: b.o, close: b.c, high: b.h, low: b.l, volume: b.v * 100, amount: b.a }));
  }
  const app = await startApp({ mode: 'sqlite',
    env: { NODE_OPTIONS: '--require=./test-exchange.cjs', GP_PAPER_HOURS_DISABLE: '0', GP_LOGS_LOCAL: '1',
      GP_SWITCH_DISABLE: '1', GP_IMAC_DISABLE: '1', GP_NAS_DISABLE: '1', GP_PAPER_CLOCK: String(now), GP_ROLE_FILE: '' },
    beforeStart({ work }) {
      copyFileSync(new URL('./helpers/quant-exchange.cjs', import.meta.url), join(work, 'test-exchange.cjs'));
      writeFileSync(join(work, 'market-fixture.json'), JSON.stringify({ now, ticks, bySymbol }));
    },
  });
  t.after(() => app.stop());
  const admin = await bootstrapAdmin(app);
  const path = '/api/admin/paper/quant';
  assert.equal((await admin.post('/api/portfolio', { watchlist })).status, 200);
  const paper = async () => (await admin.get('/api/paper')).body;
  const before = await paper();
  const until = async accept => {
    const end = Date.now() + 12000;
    let last;
    while (Date.now() < end) {
      await pause(150);
      last = (await admin.get(path)).body;
      if (accept(last)) return last;
    }
    assert.fail(JSON.stringify([last?.session, last?.error, last?.items?.[0]?.reason, last?.model]));
  };
  const enable = async (version, observeOnly) => {
    const res = await admin.post(path, { enabled: true, observeOnly, rules:ruleSet, confirm: true, version });
    assert.equal(res.status, 200, res.text);
  };
  await enable('', enhanced ? undefined : true);
  const observed = await until(d => d.items[0]?.planned === 'buy');
  const observation = (await admin.get(path + '/live')).body;
  assert.equal(observation.observeOnly,true);
  assert.equal(observation.rules.engine,engine);
  assert.equal(observation.operations[0].side,'buy');
  assert.equal(observation.operations[0].fee,undefined);
  assert.equal(observation.curve.points.at(-1).pnl,null);
  assert.ok(Number.isFinite(observation.curve.points.at(-1).meanPct));
  const p = observed.items[0].prediction;
  assert.equal(observed.observeOnly,true);
  assert.equal(p.version,trend ? Trend.VERSION : enhanced ? Breadth.VERSION : engine === 'multi' ? Multi.VERSION : M.VERSION);
  if(enhanced)assert.equal(p.breadth.n,10);
  assert.equal(p.marketAt, now);
  assert.equal(p.marketSource, 'eastmoney');
  assert.equal(observed.model.evidence.pending,watchlist.length);
  if(trend){
    const {rising,other}=observed.model.evidence.regimes;
    assert.equal(rising.pending+other.pending,watchlist.length);
    assert.equal(rising.pending,p.trend.rising?watchlist.length:0);
  }
  assert.equal((await paper()).cash, before.cash);
  const stopped = await admin.post(path, { enabled: false });
  await enable(stopped.body.version, false);
  const filled = await until(d => d.count === 1 && d.items[0]?.reason?.includes('当日已有成交'));
  const board = (await admin.get(path + '/live')).body;
  assert.equal(board.observeOnly,false);
  assert.equal(board.operations.length,1);
  assert.equal(board.operations[0].price,filled.trades[0].price);
  assert.equal(board.operations[0].fee,filled.trades[0].fee);
  assert.equal(board.curve.points.length,1);
  assert.equal(board.curve.points[0].buys,1);
  assert.ok(board.curve.points[0].pnl < 0);
  assert.equal(board.items[0].prediction.version,observed.items[0].prediction.version);
  assert.equal(board.scans.some(s=>s.observation),false);
  assert.deepEqual(filled.trades[0].signal.prediction, p);
  assert.equal(filled.model.evidence.pending,watchlist.length);
  if(trend)assert.deepEqual(filled.model.evidence.regimes,observed.model.evidence.regimes);
  assert.equal((await admin.post(path, { enabled: false })).body.enabled, false);
  const after = await paper();
  assert.equal(after.trades.length, 1);
  assert.equal(after.orders.length, 1);
  assert.equal(after.positions.length, 1);
  assert.equal(after.trades[0].orderId, after.orders[0].id);
  assert.ok(after.cash < before.cash);
  const overview = await admin.get('/api/admin/paper');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.users[0].trades[0].id, after.trades[0].id);
  assert.equal(overview.body.users[0].trades[0].signal, undefined);
  if (engine === 'multi'||enhanced) {
    const url = path + '/backtest';
    const cmd = { rules:ruleSet, days:120, asOf:enhanced?'2026-09-28':'2026-11-30', optimize:false,
      ...(enhanced?{withImpact:true}:{}), ...(trend?{budgetTrials:true}:{}) };
    const queued = await admin.post(url,cmd);
    assert.ok([200,202].includes(queued.status),queued.text);
    let result;
    for (let i=0;i<80;i++) {
      result = (await admin.get(url)).body;
      if (!['queued','loading','computing'].includes(result.phase)) break;
      await pause(150);
    }
    assert.equal(result.phase,'done',result.error);
    const {report} = result;
    assert.equal(report.asOf,cmd.asOf);
    assert.equal(report.strategy.to,cmd.asOf);
    assert.equal(report.previous.to,cmd.asOf);
    assert.equal(report.control.to,cmd.asOf);
    assert.ok(report.model.panel.model.n > 0);
    assert.equal(report.reduced.riskBps,5);
    assert.equal(result.history[0].engine,engine);
    if(enhanced) {
      assert.equal(report.withImpact,true);
      assert.equal(report.execution.slippageScale,true);
      assert.equal(report.execution.volumeCapPct,1);
      assert.equal(report.model.version,trend?Trend.VERSION:Breadth.VERSION);
      if(trend){
        assert.equal(result.history[0].budgetTrials,true);
        assert.equal(report.budgetTrials.capped.settings.exposurePct,80);
        assert.ok(report.validation.windows.every(w=>w.original));
      }
      assert.equal(report.validation.windows.length,3);
      assert.ok(report.validation.windows.every(w=>w.previous&&w.baseline&&w.candidate));
    }
    const archived = await admin.get(url + '?run=' + result.runId);
    assert.deepEqual(archived.body.report,report);
    assert.equal(archived.body.changed,false);
    assert.equal((await paper()).trades.length,1);
    assert.equal((await paper()).cash,after.cash);
  }
});

for (const mode of ['json', 'sqlite']) test('自适应启停、管理员隔离和交易通道限制 · ' + mode, async t => {
  const app = await startApp({ mode, env: { ALLOW_REGISTER: '1' } });
  t.after(() => app.stop());
  const admin = await bootstrapAdmin(app);
  const path = '/api/admin/paper/quant';
  const backtest = path + '/backtest';
  const other = app.client();
  const actor = await other.post('/api/auth/register', { username: 'another', password: 'testing123' });
  await admin.post('/api/portfolio', { watchlist: [security] });
  const command = { enabled: true, rules, confirm: true, observeOnly: true, version: '' };
  assert.equal((await other.post(path, command)).status, 403);
  for (const patch of [{ venue: 'live' }, { account: 'x' }, { ratings: [] }, { autoTune: true },
    { observeOnly: 'true' }, { rules: { ...rules, broker: 'live' } }]) {
    assert.equal((await admin.post(path, { ...command, ...patch })).status, 400);
  }
  const request = { days: 10, rules, interval: '5m', optimize: false };
  for (const patch of [{ days: 250 }, { rules: Q.DEFAULTS }, { optimize: true }, { interval: '1m' },
    { forecasts: [] }, { rules: { ...rules, riskBps: -1 } }]) {
    assert.equal((await admin.post(backtest, { ...request, ...patch })).status, 400);
  }
  // 未传 observeOnly 时也只进入观察，只有显式 false 可在模拟盘成交。
  const { observeOnly, ...implicit } = command;
  const enabled = await admin.post(path, implicit);
  assert.equal(enabled.status, 200, enabled.text);
  assert.equal(enabled.body.venue, 'paper');
  assert.equal(enabled.body.observeOnly, true);
  assert.deepEqual((await admin.get(path)).body.rules, rules);
  assert.equal((await admin.post('/api/admin/users/role', { id: actor.body.user.id, role: 'admin' })).status, 200);
  const peer = (await other.get(path)).body;
  assert.equal(peer.enabled, false);
  assert.equal(peer.items.length, 0);
  assert.equal(peer.model.evidence, null);
  assert.equal((await admin.post(path, { enabled: false })).body.enabled, false);
  const saved = (await admin.get(path)).body;
  assert.deepEqual(saved.versions.at(-1).rules, rules);
  assert.equal(saved.observeOnly, true);
  assert.equal((await admin.post(path, command)).status, 409);
});
