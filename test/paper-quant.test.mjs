import test from 'node:test';
import assert from 'node:assert/strict';
import Q from '../src/services/paper-quant.js';
import A from '../src/services/paper-automation.js';
import L from '../src/services/paper-ledger.js';
import { createQuantRunner } from '../src/services/paper-quant-runner.js';
import { quoteTimestamp, emNormalizeQuote } from '../lib/marketdata.js';
import { startApp, bootstrapAdmin } from './helpers/app.mjs';

const day = '2026-12-17';
const now = Date.parse(day + 'T10:00:00+08:00');
const id = '1.600001';
const id2 = '0.000001';
const watch = [{ secid: id, name: '模拟甲', code: '600001' }];
const user = { id: 'admin1', username: 'admin1', role: 'admin' };
const cfg = { fees: L.normalizeFees({}), trading: {} };
const common = { limitRatio: () => 0.1, slippage: () => 0 };
function quote(secid = id, extra = {}) {
  return { secid, name: '模拟甲', code: secid.slice(2), priceMode: 'live', price: 10, pct: 2.04,
    quoteAt: now, quoteDate: day, volume: 3000, amount: 3000000, open: 9.9, high: 10, low: 9.8, prevClose: 9.8, ...extra };
}
function history() {
  return { source: 'sohu', candles: Array.from({ length: 80 }, (_, i) => {
    const c = 9.8 - (79 - i) / 50;
    return { d: L.shanghaiDateKey(now - (80 - i) * 86400000), c, o: c, h: c, l: c, v: 1000 };
  }) };
}
function makeAccount() {
  return { ...L.normalizeAccount(null, { globalInitial: 100000 }), orders: [], conditions: [], plans: [],
    adminAuto: { enabled: true, rules: { ...Q.DEFAULTS, buyScore: 55 }, version: 'v' } };
}
function run(opts = {}) {
  return Q.evaluate({ account: makeAccount(), watch, quotes: new Map([[id, quote()]]),
    histories: new Map([[id, history()]]), now, holidays: [], cfg, ...common, ...opts });
}

test('中航成飞新旧代码都按创业板处理，不扩大到其他未确认的证券', () => {
  for (const secid of ['0.300114', '0.301001', '0.302132']) {
    assert.equal(Q.isStock(secid), true);
    assert.equal(A.priceCageRatioOf(secid), 0.02);
    assert.deepEqual(A.orderShareCapOf(secid, 'limit'), { board: '创业板', max: 300000 });
    assert.deepEqual(A.orderShareCapOf(secid, 'market'), { board: '创业板', max: 150000 });
  }
  for (const reject of ['0.302133', '1.302132', '0.3021320', '0.302132.X', '302132', '0.159915', null]) {
    assert.equal(Q.isStock(reject), false);
  }
  const secid = '0.302132';
  const x = run({ watch: [{ secid, name: '中航成飞', code: '302132' }],
    quotes: new Map([[secid, quote(secid, {name: '中航成飞'})]]),
    histories: new Map([[secid, history()]]), limitRatio: () => 0.2 });
  assert.deepEqual(x.trades.map(f => f.secid), [secid]);
});

test('只解析上游完整时间，只有日期、无效日期、缺失时间不可供自动交易', () => {
  for (const stamp of ['20261217100000', '2026-12-17 10:00:00', now / 1000]) assert.equal(quoteTimestamp(stamp), now);
  for (const bad of [day, '20260231100000', '', null, '10:00:00']) assert.equal(quoteTimestamp(bad), null);
  assert.equal(emNormalizeQuote({ f124: now / 1000 }).quoteAt, now);
});

test('自动开仓沿用模拟盘费率、整手、冻结、委托对账与每日防重，卖出按净值记盈亏', () => {
  const a = makeAccount();
  a.cash = 10000;
  a.orders = [{ id: 'pending1', secid: id2, status: 'pending', side: 'buy', shares: 800, limitPrice: 10 }];
  const r = run({ account: a });
  assert.equal(r.trades.length, 1, JSON.stringify(r.rows));
  const t = r.trades[0];
  assert.equal(t.shares, 100);
  assert.equal(t.source, 'quant');
  const order = r.account.orders.find(o => o.source === 'quant');
  assert.equal(t.orderId, order.id);
  assert.equal(order.status, 'filled');
  assert.equal(order.clientOrderId, t.clientOrderId);
  assert.equal(r.account.cash, 8995);
  assert.equal(r.account.positions[id].cost, 10.05);
  assert.equal(r.account.adminAuto.daily.buys, 1);
  assert.equal(run({ account: r.account }).trades.length, 0);
  const later = now + 86400000;
  const h = history();
  h.candles.push({ d: day, o: 10, c: 10.5, h: 10.6, l: 9.9, v: 3500 });
  const q = quote(id, { price: 11.4, high: 11.4, prevClose: 10.5, quoteAt: later, quoteDate: '2026-12-18' });
  const sale = run({ account: r.account, now: later, quotes: new Map([[id, q]]), histories: new Map([[id, h]]) });
  assert.equal(sale.trades[0].side, 'sell');
  assert.match(sale.trades[0].note, /止盈/);
  assert.equal(sale.trades[0].realized, 129.43);
  assert.equal(sale.account.adminAuto.realized, 129.43);
  assert.equal(sale.account.cash, 10129.43);
  assert.equal(sale.account.adminAuto.daily.buys, 0);
  assert.equal(sale.account.adminAuto.daily.sells, 1);
  assert.deepEqual(sale.account.adminAuto.days.map(d => [d.day, d.fees, d.realized]), [[day, 5, 0], ['2026-12-18', 5.57, 129.43]]);
});

test('闭市、竞价、过期、缺量、涨停、日线缺失、昨收回退和无关标的都不交易', () => {
  for (const time of ['09:20', '11:40', '14:58', '15:05']) {
    assert.equal(run({ now: Date.parse(day + 'T' + time + ':00+08:00') }).trades.length, 0);
  }
  assert.equal(run({ holidays: [day] }).trades.length, 0);
  for (const extra of [{ priceMode: 'prevClose' }, { quoteAt: null }, { quoteAt: now - 90001 }, { stale: true },
    { quoteAt: now + 1 }, { volume: 0 }, { amount: null }, { name: '*ST模拟' }, { price: 10.78, high: 10.78 }]) {
    assert.equal(run({ quotes: new Map([[id, quote(id, extra)]]) }).trades.length, 0, JSON.stringify(extra));
  }
  for (const bad of ['1.000001', '0.399001', '1.510300', '0.159915', '105.AAPL', '0.600001', '1.110011']) {
    assert.equal(Q.isStock(bad), false, bad);
  }
  assert.equal(run({ watch: [] }).trades.length, 0);
  assert.equal(run({ histories: new Map() }).trades.length, 0);
  assert.equal(run({ histories: new Map([[id, { ...history(), stale: true }]]) }).trades.length, 0);
  const a = makeAccount();
  a.adminAuto.enabled = false;
  assert.equal(run({ account: a }).trades.length, 0);
});

test('已有手动成交、条件单、挂单、网格及 T+1 均阻断冲突交易', () => {
  for (const key of ['conditions', 'orders', 'plans', 'trades']) {
    const a = makeAccount();
    a[key].push({ secid: id, ts: now - 1000, status: key === 'orders' ? 'partial' : 'active' });
    assert.equal(run({ account: a }).trades.length, 0, key);
  }
  const a = makeAccount();
  a.positions[id] = { shares: 100, cost: 12, lockedDate: day, lockedShares: 100 };
  assert.match(run({ account: a }).rows[0].reason, /T\+1/);
  assert.equal(run({ account: a, corporate: [{ id: 'ex', secid: id, exDate: day }] }).trades.length, 0);
});

test('卖出优先，日内自动卖出净亏损触线后不再买，开仓次数和单股预算有效', () => {
  const a = makeAccount();
  a.positions[id] = { shares: 2000, cost: 12 };
  const two = { account: a, watch: [{ secid: id2 }, ...watch], quotes: new Map([[id, quote()], [id2, quote(id2)]]),
    histories: new Map([[id, history()], [id2, history()]]) };
  const result = run(two);
  assert.deepEqual(result.trades.map(t => t.side), ['sell']);
  assert.equal(result.account.adminAuto.daily.halted, true);
  assert.match(result.rows[0].reason, /暂停买入/);
  assert.equal(run({ ...two, account: result.account }).trades.length, 0);
  const b = makeAccount();
  b.adminAuto.rules.maxBuys = 1;
  const limited = run({ ...two, account: b });
  assert.equal(limited.trades.length, 1);
  assert.equal(limited.trades[0].shares, 400);
  assert.equal(limited.account.adminAuto.daily.buys, 1);
});

function environment() {
  const env = { now, active: true, user: { ...user }, watch, account: makeAccount(), saves: 0, calls: 0 };
  env.runner = createQuantRunner({
    users: () => [env.user], isAdmin: u => u.role === 'admin', portfolio: () => ({ watchlist: env.watch }),
    accountOf: () => structuredClone(env.account), save: (u, a) => {
      if (env.failSave) throw new Error('fixture write failure');
      env.account = a;
      env.saves++;
    },
    lock: fn => Promise.resolve().then(fn), quotesFor: async ids => {
      env.calls++;
      if (env.onQuote) await env.onQuote();
      return ids.map(s => quote(s, env.quote));
    },
    historyFor: async () => history(), config: () => cfg, holidaysOf: () => [], corporateOf: () => env.corporate || [],
    ...common, slippage: () => env.bps || 0, writable: () => env.active, clock: () => env.now,
  });
  return env;
}

test('量化盯盘使用已完成扫描，按分钟盯市计费，缺价断线，加资和手动调仓不产生虚假收益', async () => {
  const e = environment();
  const view = () => e.runner.live(user);
  const tick = async (price, patch = {}) => {
    e.now += 60000;
    e.quote = { price, high: Math.max(price,10), quoteAt: e.now, ...patch };
    await e.runner.tick();
    return view().curve.points.at(-1);
  };
  await e.runner.tick();
  const snapshot = structuredClone(e.account);
  assert.equal(view().curve.points[0].pnl, -5);
  assert.equal(view().operations.length, 1);
  assert.equal(view().items[0].changePct, 2.0408);
  assert.deepEqual(e.account, snapshot);
  assert.equal(e.calls, 1);
  assert.equal(e.saves, 1);
  await e.runner.tick();
  assert.equal(view().curve.points.length, 1);
  assert.equal(view().curve.points[0].buys, 1);
  assert.equal((await tick(10.10)).pnl, 35);
  e.account = L.applyCapitalInjection(e.account, {amount:50000,at:e.now}).account;
  assert.equal((await tick(10.10)).pnl, 35);
  assert.equal(view().curve.principal, 100000);
  assert.equal((await tick(10.20, {stale:true})).pnl, null);
  assert.equal(view().curve.missing, 1);
  assert.equal((await tick(10.30)).pnl, 115);
  e.account.positions[id].shares += 100;
  assert.equal((await tick(10.40)).pnl, 115);
  assert.equal(view().curve.rebased, 1);
  assert.equal((await tick(10.41)).pnl, 120);
  e.watch = [];
  assert.equal((await tick(10.42)).pnl, 120);
  assert.equal(view().items.length, 0);
  e.watch = watch;
  assert.equal((await tick(10.50)).pnl, 120);
  const restored = environment();
  restored.account = structuredClone(e.account);
  assert.deepEqual(restored.runner.live(user).curve, view().curve);
  const pause = await e.runner.change(user, { enabled: false });
  assert.equal(view().enabled, false);
  assert.equal(view().curve.points.at(-1).pnl, 120);
  await e.runner.change(user, { enabled: true, confirm: true, version: pause.version, rules: Q.DEFAULTS });
  assert.equal(view().curve, null);
  assert.equal(view().lastAt, null);
  assert.deepEqual(view().operations, []);
  assert.equal((await tick(10.55)).pnl, 0);
  e.now = now + 86400000;
  assert.equal((await tick(10.65,{quoteDate:'2026-12-18'})).pnl, 0);
  assert.equal(view().curve.points.length, 1);
  assert.equal(view().curve.day, '2026-12-18');
});

test('盯盘将原持仓市价变动和自动卖出已实现盈亏分开，历史截断后累计仍与账本一致', async () => {
  const e = environment();
  e.account.positions[id] = { shares: 500, cost: 9.1 };
  e.account.adminAuto.days = [{day:'2026-12-15', buys:0, sells:1, realized:5}];
  e.account.adminAuto.realized = 123;
  await e.runner.tick();
  assert.equal(e.runner.live(user).curve.points[0].pnl, 0);
  e.now += 60000;
  e.quote = {price:10.35,high:10.35,quoteAt:e.now};
  await e.runner.tick();
  const board = e.runner.live(user);
  const fee = e.account.trades[0].fee;
  assert.equal(board.curve.points[1].pnl, L.round2(175-fee));
  assert.equal(board.operations[0].realized, L.round2(625-fee));
  assert.equal(board.history[0].cumulative, 123);
  assert.equal(board.history.at(-1).cumulative, L.round2(123+625-fee));
  assert.equal(board.operations[0].side, 'sell');
  assert.match(board.operations[0].note, /止盈/);
});

test('盯盘按实际滑点计价，分红未核对的持仓断线，登记日后才买入的持仓不被误判', async () => {
  const e = environment();
  e.bps = 10;
  await e.runner.tick();
  const first = e.runner.live(user);
  const trade = first.operations[0];
  assert.equal(trade.price, 10.01);
  assert.equal(first.curve.points[0].pnl, L.round2(-.01 * trade.shares - trade.fee));
  e.corporate = [
    { id:'old', secid:id, exDate:'2026-12-16', recordDate:'2026-12-15' },
    { id:'other', secid:id2, exDate:day },
  ];
  e.account.positions[id2] = {shares:100,cost:10};
  e.now += 60000;
  e.quote = {price:10.1,high:10.1,quoteAt:e.now};
  await e.runner.tick();
  const second = e.runner.live(user);
  assert.equal(second.incomplete, true);
  assert.equal(second.curve.missing, 0);
  assert.equal(second.curve.points.at(-1).pnl, L.round2(.09 * trade.shares - trade.fee));
  e.corporate.push({ id:'now', secid:id, exDate:day });
  e.now += 60000;
  e.quote = {price:9.8,quoteAt:e.now};
  await e.runner.tick();
  assert.equal(e.runner.live(user).curve.points.at(-1).pnl, null);
  e.account.corporate = {['now:' + id]: { day }};
  e.now += 60000;
  e.quote.quoteAt = e.now;
  await e.runner.tick();
  assert.equal(e.runner.live(user).curve.points.at(-1).pnl, second.curve.points.at(-1).pnl);
});

test('盯盘保留最近成功提交的快照，曲线写入异常不影响模拟成交', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const e = environment();
  await e.runner.tick();
  const first = e.runner.live(user);
  e.failSave = true;
  e.now += 60000;
  e.quote = {price:10.1,high:10.1,quoteAt:e.now};
  await e.runner.tick();
  const failed = e.runner.live(user);
  assert.match(failed.error, /扫描异常/);
  assert.equal(failed.lastAt, first.lastAt);
  assert.deepEqual(failed.curve, first.curve);
  assert.deepEqual(failed.items, first.items);
  e.failSave = false;
  await e.runner.tick();
  const recovered = e.runner.live(user);
  assert.equal(recovered.error, '');
  assert.equal(recovered.curve.points.length, 2);
  const other = environment();
  other.account.adminAuto.monitor = {day, version:'v', observation:false, points:null};
  await other.runner.tick();
  assert.equal(other.account.trades.length, 1);
  assert.equal(other.runner.live(user).curve, null);
  assert.match(other.runner.live(user).error, /曲线未记录/);
  assert.equal(log.mock.callCount(), 2);
});

test('并发扫描只提交一次，报价途中暂停、降权、重置、换主机、移除自选、跨休市均失效', async () => {
  const e = environment();
  await Promise.all([e.runner.tick(), e.runner.tick()]);
  assert.equal(e.saves, 1);
  assert.equal(e.calls, 1);
  assert.equal(e.runner.status(user).trades.length, 1);
  assert.equal(e.runner.status(user).floating, -5);
  for (const action of ['pause', 'demote', 'reset', 'standby', 'remove', 'close']) {
    const s = environment();
    s.onQuote = async () => {
      if (action === 'pause') await s.runner.change(user, { enabled: false });
      if (action === 'demote') s.user.role = 'user';
      if (action === 'reset') delete s.account.adminAuto;
      if (action === 'standby') s.active = false;
      if (action === 'remove') s.watch = [];
      if (action === 'close') s.now += 2 * 3600000;
    };
    await s.runner.tick();
    assert.equal(s.account.trades.length, 0, action);
  }
  e.active = false;
  await e.runner.tick();
  assert.equal(e.calls, 1);
});

test('回撤停买不能通过普通启停解除，必须停机后显式确认，周调参默认关闭', async () => {
  const e = environment();
  e.account.adminAuto.risk = { haltedAt: now };
  const start = async (resetRisk, observeOnly = false) => {
    const paused = await e.runner.change(user, { enabled: false });
    return e.runner.change(user, { enabled: true, rules: Q.DEFAULTS, version: paused.version, confirm: true, resetRisk, observeOnly });
  };
  await assert.rejects(start(true, true), /观察模式不能重设/);
  assert.equal((await start(false, true)).risk.haltedAt, now);
  const resumed = await start(false);
  assert.equal(resumed.risk.haltedAt, now);
  assert.equal(resumed.autoTune, false);
  assert.equal((await start(true)).risk, null);
  await assert.rejects(start(true), /回撤停买/);
});

test('超过 60 只仍轮流获取日线，不按终端评分上限截断', async () => {
  const e = environment();
  e.watch = Array.from({ length: 65 }, (_, i) => ({ secid: '1.' + (600001 + i) }));
  for (let i = 0; i < 4; i++) await e.runner.tick();
  const d = e.runner.status(user);
  assert.equal(d.eligible, 65);
  assert.equal(d.scored, 65);
  assert.ok(d.items[64].score > 0);
  assert.equal(d.trades.length, 3);
  assert.equal(d.days.length, 1);
  assert.equal(d.days[0].buys, 3);
});

for (const mode of ['json', 'sqlite']) {
  test('管理员原模拟盘启停、账户隔离、降权停机与重置（' + mode + '）', async t => {
    const app = await startApp({ mode, env: { ALLOW_REGISTER: '1' } });
    t.after(() => app.stop());
    const admin = await bootstrapAdmin(app);
    const path = '/api/admin/paper/quant';
    const live = path + '/live';
    const other = app.client();
    assert.equal((await other.get(path)).status, 401);
    assert.equal((await other.get(live)).status, 401);
    const r = await other.post('/api/auth/register', { username: 'other', password: 'testpass123' });
    const otherId = r.body.user.id;
    assert.equal((await other.get(path)).status, 403);
    assert.equal((await other.get(live)).status, 403);
    assert.equal((await other.post(path, { enabled: true })).status, 403);
    assert.equal((await admin.get(path)).body.enabled, false);
    const start = { enabled: true, version: '', confirm: true, rules: Q.DEFAULTS };
    assert.equal((await admin.post(path, start)).status, 400);
    await admin.post('/api/portfolio', { watchlist: watch });
    assert.equal((await admin.post(path, { ...start, id: otherId })).status, 400);
    assert.equal((await admin.post(path, { ...start, confirm: false })).status, 400);
    assert.equal((await admin.post(path, { ...start, rules: { ...Q.DEFAULTS, budgetPct: 90 } })).status, 400);
    const orig = (await admin.get('/api/paper')).body;
    const enabled = await admin.post(path, start);
    assert.equal(enabled.status, 200, enabled.text);
    assert.equal(enabled.body.available, orig.availableCash);
    const snapshot = await admin.get(live);
    assert.equal(snapshot.status, 200);
    assert.equal(snapshot.body.version, enabled.body.version);
    assert.equal(snapshot.body.curve, null);
    assert.equal(snapshot.body.venue, 'paper');
    assert.ok((await admin.post(live, { enabled: false })).status >= 400);
    assert.equal((await admin.post(path, start)).status, 409);
    assert.equal((await admin.get(path)).body.enabled, true);
    const role = role => admin.post('/api/admin/users/role', { id: otherId, role });
    await role('admin');
    assert.equal((await other.get(path)).body.enabled, false);
    assert.equal((await other.get(path)).body.items.length, 0);
    assert.equal((await other.get(live + '?username=testadmin')).body.items.length, 0);
    await other.post('/api/portfolio', { watchlist: watch });
    assert.equal((await other.post(path, start)).status, 200);
    await role('user');
    assert.equal((await other.get(path)).status, 403);
    await role('admin');
    assert.equal((await other.get(path)).body.enabled, false);
    assert.equal((await admin.post(path, { enabled: false })).body.enabled, false);
    assert.equal((await admin.post(path, start)).status, 409);
    const latest = (await admin.get(path)).body;
    assert.equal((await admin.post(path, { ...start, version: latest.version })).status, 200);
    assert.equal((await admin.post('/api/paper/reset', {})).status, 200);
    assert.equal((await admin.get(path)).body.enabled, false);
    assert.equal((await admin.get(live)).body.curve, null);
    assert.deepEqual((await admin.get(live)).body.operations, []);
  });
}

test('只观察记录拟成交，不写入持仓、订单、盈亏和日内计数，启用时自动排除周调参', async () => {
  const e=environment();
  const paused=await e.runner.change(user,{enabled:false});
  await e.runner.change(user,{enabled:true,confirm:true,version:paused.version,observeOnly:true,autoTune:true,rules:paused.rules});
  const before=structuredClone(e.account);
  await e.runner.tick();
  const d=e.runner.status(user);
  assert.equal(d.observeOnly,true);
  assert.equal(d.autoTune,false);
  assert.equal(d.scans.at(-1).signals,1);
  assert.match(d.items[0].reason,/拟买入/);
  for (const key of ['cash','positions','trades','orders','realized']) assert.deepEqual(e.account[key],before[key]);
  assert.equal(d.today.buys,0);
  e.now+=60000;
  e.quote={quoteAt:e.now};
  await e.runner.tick();
  const board=e.runner.live(user);
  assert.equal(board.operations.length,1,'重复拟买入只记录首次出现');
  assert.equal(board.operations[0].side,'buy');
  assert.equal(board.curve.points.length,2);
  assert.ok(board.curve.points.every(p=>p.pnl===null && !p.buys && !p.sells && Number.isFinite(p.meanPct)));
  assert.equal(e.account.adminAuto.risk,undefined);
  assert.equal(e.account.trades.length,0);
});

test('总仓位及行业仓位约束使用买入后权益，行业不明时不放行新开仓',()=>{
  const account=makeAccount();
  const quotes=new Map([[id,{price:10,industry:'银行'}],[id2,{price:10,industry:'银行'}]]);
  account.cash=60000;
  account.positions[id2]={shares:4000,cost:9};
  const check=limits=>Q.exposureIssue(account,quotes,id,1000,10,cfg.fees,{...Q.DEFAULTS,...limits});
  assert.match(check({exposurePct:45}),/总仓位/);
  assert.match(check({industryPct:45}),/行业仓位/);
  quotes.get(id2).industry='能源';
  assert.equal(check({industryPct:45}),'');
  quotes.get(id).industry='';
  assert.match(check({industryPct:45}),/核对行业/);
  assert.throws(()=>Q.settings({...Q.DEFAULTS,exposurePct:0}),/参数/);
});

test('管理员可要求每周自动优化只用完整历史，暂停和旧客户端重启不丢失选择',async()=>{
  const e=environment();
  let paused=await e.runner.change(user,{enabled:false});
  const enable=(body={})=>e.runner.change(user,{enabled:true,rules:Q.DEFAULTS,version:paused.version,confirm:true,autoTune:true,...body});
  await assert.rejects(enable({tuneHistoryOnly:'false'}),/自选范围/);
  assert.equal((await enable({tuneHistoryOnly:true})).tuneHistoryOnly,true);
  paused=await e.runner.change(user,{enabled:false});
  assert.equal((await enable()).tuneHistoryOnly,true);
  paused=await e.runner.change(user,{enabled:false});
  assert.equal((await enable({tuneHistoryOnly:false})).tuneHistoryOnly,false);
});
