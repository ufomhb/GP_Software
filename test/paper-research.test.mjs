import test from 'node:test';
import assert from 'node:assert/strict';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import A from '../src/services/paper-automation.js';
import Sweep from '../src/services/paper-sweep.js';
import Risk from '../src/services/paper-risk.js';
import BT from '../src/services/paper-backtest.js';
import Research from '../src/services/paper-research.js';
import { startApp, bootstrapAdmin } from './helpers/app.mjs';

const end = '2026-12-18';
const ids = Array.from({ length: 123 }, (_, i) => '1.' + (600000 + i));
const rules = { ...Q.DEFAULTS, buyScore: 55, sellScore: 43, takeProfit: 5 };
const cfg = { fees: L.normalizeFees({ slippageBps: 5 }), trading: {} };
function sample() {
  let day = end;
  const bars = [];
  for (let i = 0; i < 400; i++) {
    const c = L.round2(10 + 0.9 * Math.sin((400 - i) / 4) + (400 - i) * 0.004);
    bars.unshift({ d: day, o: c - .02, c, h: c + .05, l: c - .06, v: 9000, a: 10000000 });
    day = A.prevTradingDay(day);
  }
  return { days: 120, end, principal: 100000, cfg, rules, optimize: true, index: structuredClone(bars),
    stocks: [{ secid: ids[0], name: '样本甲', ratio: .1, bars }] };
}

test('撮合全量覆盖 73 个账户，每户 123 只，每批 50 只、并发不超过 3，失败批次不影响其余标的', async () => {
  const owners = Array.from({ length: 73 }, (_, i) => 'u' + i);
  const byId = new Map(owners.map(id => [id, { id }]));
  const positions = Object.fromEntries(ids.map(id => [id, { shares: 100 }]));
  const order = { secid: ids.at(-1), status: 'pending', side: 'buy' };
  const symbols = Sweep.symbolsOf({ positions, orders: [order] });
  assert.equal(symbols[0], ids.at(-1));
  assert.equal(symbols.length, ids.length);
  const visited = [];
  let concurrent = 0, peak = 0;
  const stats = await Sweep.runOwners({ owners, byId, offset: 5, fetch: async batch => {
    assert.ok(batch.length <= 50);
    peak = Math.max(peak, ++concurrent);
    await new Promise(r => setTimeout(r, 3));
    concurrent--;
    if (batch.includes(ids[60])) throw new Error('模拟单批失败');
    return batch.map(secid => ({ secid }));
  }, sweep: async (user, { getQuotes }) => {
    const quotes = await getQuotes(symbols);
    visited.push(user.id);
    if (user.id === 'u2') throw new Error('模拟单户失败');
    assert.ok(quotes.some(q => q.secid === ids.at(-1)));
    assert.ok(quotes.some(q => q.secid === ids.at(-2)));
    return { trades: 1 };
  } });
  assert.equal(new Set(visited).size, 73);
  assert.equal(stats.failed, 1);
  assert.equal(stats.checked, 72);
  assert.equal(stats.trades, 72);
  assert.equal(stats.requested, 123);
  assert.equal(stats.received, 73);
  assert.equal(stats.errors, 1);
  assert.equal(peak, 3);
});

test('全户回撤扣除加资，触线跨日锁定，估值不完整不可自动开仓', () => {
  const base = Risk.observe(null, 100000, 0, 10, 1);
  const peak = Risk.observe(base, 110000, 0, 10, 2);
  const after = Risk.observe(peak, 160000, 50000, 10, 3);
  assert.equal(after.nav, peak.nav);
  const loss = Risk.observe(after, 144000, 50000, 10, 4);
  assert.equal(loss.max, 10);
  assert.equal(loss.haltedAt, 4);
  const later = Risk.observe(loss, 180000, 50000, 10, 99000000);
  assert.equal(later.haltedAt, 4);
  assert.equal(later.current, 0);
  assert.equal(later.max, 10);
  const account = L.normalizeAccount(null, { globalInitial: 100000 });
  account.adminAuto = { enabled: true, rules };
  account.positions[ids[1]] = { shares: 100, cost: 11 };
  const now = Date.parse(end + 'T10:10:00+08:00');
  const q = { secid: ids[0], code: '600000', name: '样本', price: 10, prevClose: 9.8, open: 9.9, low: 9.8, high: 10,
    volume: 2000, amount: 1000000, priceMode: 'live', quoteAt: now, quoteDate: end };
  const candles = sample().index.slice(-81, -1).map((b,i) => {
    const p = 9.8 - (79 - i)/50;
    return { ...b, o: p, h: p, l: p, c: p, v: 1000 };
  });
  const input = { account, quotes: new Map([[ids[0], q]]), watch: [q], histories: new Map([[ids[0], {candles}]]),
    now, holidays: [], cfg, limitRatio: () => .1, slippage: () => 0 };
  const r = Q.evaluate(input);
  assert.equal(r.incomplete, true);
  assert.match(r.rows[0].reason, /估值不完整/);
  input.quotes.set(ids[1], { ...q, secid: ids[1] });
  account.adminAuto.risk = Risk.observe(null, 120000, 0, 10, now - 1);
  const hit = Q.evaluate(input);
  assert.ok(hit.riskChanged);
  assert.match(hit.rows[0].reason, /回撤触线/);
  assert.equal(hit.trades.length, 0);
  assert.equal(hit.account.adminAuto.risk.haltedAt, now);
});

test('独立工作线程回放，信号次日成交、扣费、指数及现金基准，数据缺报不假造基准', async () => {
  const input = sample();
  const r = await Research.compute(input);
  assert.ok(r.fills.length > 2);
  assert.ok(r.fills.every(t => t.day > t.signalDay));
  assert.equal(r.curve.length, 120);
  assert.equal(r.strategy.equity, L.round2(input.principal + r.strategy.profit));
  assert.equal(r.strategy.fees, L.round2(r.fills.reduce((n,t) => n + t.fee, 0)));
  assert.equal(r.equal.buys, 1);
  assert.equal(r.equal.sells, 0);
  assert.equal(r.index.pct, L.round4((input.index.at(-1).c / input.index.at(-120).o - 1) * 100));
  assert.equal(r.tuning.grid, 27);
  assert.ok(r.tuning.train.to < r.tuning.tested.from);
  const x = BT.run({ ...input, index: [] });
  assert.equal(x.index, null);
  assert.equal(x.excessIndex, null);
  assert.equal(x.tuning.accepted, false);
  const partial = input.index.toSpliced(-9, 1);
  assert.equal(BT.run({ ...input, index: partial, optimize: false }).index, null);
  assert.throws(() => BT.run({ ...input, stocks: [] }), /历史/);
});

test('改动验证段不改变训练入选参数，也不能改写过去交易。未来日线和未收盘交易日不参与计算', () => {
  const input = sample();
  const first = BT.run(input);
  for (const b of input.stocks[0].bars.slice(-36)) Object.assign(b, { o: 10, h: 11, l: 9, c: 10 });
  const other = BT.run(input);
  assert.deepEqual(first.tuning.selected, other.tuning.selected);
  assert.deepEqual(first.tuning.best, other.tuning.best);
  assert.deepEqual(first.fills.filter(t => t.day < first.tuning.tested.from), other.fills.filter(t => t.day < first.tuning.tested.from));
  input.stocks[0].bars.push({ ...input.index.at(-1), d: '2026-12-21' });
  assert.deepEqual(BT.run(input), other);
  assert.equal(Research.latest(Date.parse(end + 'T15:10:00+08:00'), []), '2026-12-17');
  assert.equal(Research.latest(Date.parse(end + 'T15:31:00+08:00'), [end]), '2026-12-17');
  assert.equal(BT.run({ ...input, days: 60 }).tuning.accepted, false);
});

function runner() {
  const user = { id: 'u1', role: 'admin' };
  const account = L.normalizeAccount(null);
  account.adminAuto = { enabled: true, rules, version: 'v', autoTune: true };
  const env = { account, user, now: Date.parse(end + 'T16:00:00+08:00'), attempts: 0,
    list: [{ secid: ids[0], name: '样本甲' }], accept: true };
  env.worker = Research.createResearch({ users: () => [user], isAdmin: u => u.role === 'admin',
    portfolio: () => ({ watchlist: env.list }), accountOf: () => structuredClone(env.account),
    save: (u, a) => { env.account = a; }, lock: fn => Promise.resolve().then(fn), config: () => cfg,
    holidaysOf: () => [], corporateOf: () => [], limitRatio: () => .1, writable: () => true,
    historyFor: async () => ({ candles: [1] }), loadReport: () => env.report, saveReport: (id, r) => { env.report = r; },
    clock: () => env.now, calculate: async () => {
      env.attempts++;
      env.interrupt?.();
      return { tuning: { accepted: env.accept, reasons: env.accept ? [] : ['未达标'], selected: { ...rules, buyScore: 63 } } };
    } });
  return env;
}

test('每周只处理一次，显式开启且验证通过后才改参数，停买、暂停、名单改变均不能应用', async () => {
  for (const scenario of ['pass', 'reject', 'off', 'pause', 'changed', 'halted', 'manual', 'today', 'yesterday']) {
    const e = runner();
    if (scenario === 'today' || scenario === 'yesterday') {
      e.account.adminAuto.daily = { day: scenario === 'today' ? end : A.prevTradingDay(end), halted: true };
    }
    if (scenario === 'off') e.account.adminAuto.autoTune = false;
    if (scenario === 'reject') e.accept = false;
    if (scenario === 'pause') e.interrupt = () => { e.account.adminAuto.enabled = false; e.account.adminAuto.version = 'new'; };
    if (scenario === 'changed') e.interrupt = () => { e.list = []; };
    if (scenario === 'halted') e.account.adminAuto.risk = { haltedAt: 1 };
    if (scenario === 'manual') e.worker.start(e.user, { days: 120, optimize: true, rules });
    else e.worker.tick();
    await e.worker.idle();
    if (scenario !== 'manual') { e.worker.tick(); await e.worker.idle(); }
    assert.equal(e.attempts, scenario === 'off' ? 0 : 1, scenario);
    assert.equal(e.account.adminAuto.rules.buyScore, ['pass', 'yesterday'].includes(scenario) ? 63 : 55, scenario);
    assert.equal(e.account.trades.length, 0);
    if (scenario === 'manual') {
      assert.equal(e.worker.status(e.user).changed, false);
      e.account.capital.injected += 100;
      assert.equal(e.worker.status(e.user).changed, true);
    }
  }
});

test('历史回测接口仅本人管理员可用，拒绝外部股票池、非法回撤和无自选任务', async t => {
  const app = await startApp({ env: { ALLOW_REGISTER: '1' } });
  t.after(() => app.stop());
  const p = '/api/admin/paper/quant/backtest';
  const admin = await bootstrapAdmin(app);
  const c = app.client();
  assert.equal((await c.get(p)).status, 401);
  await c.post('/api/auth/register', { username: 'normal', password: 'pass123456' });
  const body = { days: 120, optimize: true, rules };
  assert.equal((await c.post(p, body)).status, 403);
  assert.equal((await c.get(p)).status, 403);
  assert.equal((await admin.get(p)).body.phase, 'idle');
  assert.equal((await admin.post(p, body)).status, 400);
  await admin.post('/api/portfolio', { watchlist: [{ secid: ids[0], name: '样本甲' }] });
  assert.equal((await admin.post(p, { ...body, watchlist: [] })).status, 400);
  assert.equal((await admin.post(p, { ...body, rules: { ...rules, drawdownPct: 0 } })).status, 400);
  assert.equal((await admin.post(p, { ...body, days: 10000 })).status, 400);
});

test('回测归档可按本人任务号读取，取消等待的任务不会写入策略',async()=>{
  const e=runner();
  const cmd={days:120,optimize:true,rules};
  e.worker.start(e.user,cmd);
  await e.worker.idle();
  const first=e.worker.status(e.user);
  assert.equal(first.history.length,1);
  e.worker.start(e.user,cmd);
  e.worker.cancel(e.user);
  await e.worker.idle();
  assert.equal(e.worker.status(e.user).phase,'failed');
  assert.equal(e.worker.status(e.user,first.runId).phase,'done');
  assert.equal(e.attempts,1);
  assert.equal(e.account.adminAuto.rules.buyScore,rules.buyScore);
  assert.throws(()=>e.worker.status({id:'other'},first.runId),/管理员/);
});
