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
    timeline: () => env.timeline || [],
    historyFor: async () => ({ candles: [1] }), loadReport: () => env.report, saveReport: (id, r) => { env.report = r; },
    clock: () => env.now, calculate: async () => {
      env.attempts++;
      env.interrupt?.();
      return { coverage:env.coverage, tuning: { accepted: env.accept, reasons: env.accept ? [] : ['未达标'], selected: { ...rules, buyScore: 63 } } };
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

import H from '../src/services/watch-history.js';
const clockOf=(day,time='14:59:00')=>Date.parse(day+'T'+time+'+08:00');
const security=i=>({secid:ids[i],name:'样本'+i,ratio:0.1});

test('旧档案仅接纳本人有保存时间的记录，收盘后变动推至下一信号日，空名单不会丢',()=>{
  const u={id:'me'};
  const at=clockOf('2026-12-17');
  const docs=[
    {user:u,savedAt:at,watchlist:[security(0),security(0)]},
    {user:{id:'other'},savedAt:at+2,watchlist:[security(1)]},
    {user:u,savedAt:at+1000000,watchlist:[security(3)]},
    {user:u,rev:at,watchlist:[security(4)]},
  ];
  const first=H.fromSnapshots('me',docs,at+5);
  assert.equal(first.length,1);
  assert.deepEqual(first[0].items,[{secid:ids[0],name:'样本0'}]);
  const after=H.append(first,[],clockOf('2026-12-17','15:00:01'));
  assert.deepEqual(after.map(r=>r.date),['2026-12-17','2026-12-18']);
  const active=H.membership(after,['2026-12-16','2026-12-17','2026-12-18']);
  assert.equal(active[0],null);
  assert.ok(active[1].byId.has(ids[0]));
  assert.equal(active[2].byId.size,0);
  assert.equal(H.append(after,[],clockOf('2026-12-18')),after);
});

test('按信号时点切换名单，空名单不买卖，晚加入不提前买，移出后保留估值，覆盖不足禁止采纳',()=>{
  const x=sample(), cal=x.index.slice(-121);
  x.stocks.push({...x.stocks[0],...security(1)});
  x.snapshots=[[10,[security(0)]],[41,[]],[67,[security(1)]]].map(([i,items])=>({
    date:cal[i].d,at:clockOf(cal[i].d),items
  }));
  const r=BT.run(x);
  assert.equal(r.days,110);
  assert.equal(r.coverage.missing,10);
  assert.equal(r.coverage.emptyDays,26);
  assert.equal(r.coverage.expected,84);
  assert.equal(r.coverage.observed,84);
  assert.equal(r.equal.buys,1);
  assert.ok(r.fills.some(f=>f.secid===ids[0]));
  assert.ok(r.fills.some(f=>f.secid===ids[1]));
  for(const f of r.fills) {
    assert.ok(f.signalDay>=cal[10].d && f.signalDay<f.day);
    assert.ok(f.secid===ids[0]?f.signalDay<cal[41].d:f.signalDay>=cal[67].d);
  }
  assert.equal(r.tuning.accepted,false);
  assert.match(r.tuning.reasons.join(),/历史自选/);
  assert.throws(()=>BT.run({...x,snapshots:[]}),/历史自选/);
  const single=BT.run({...x,snapshots:[{date:cal.at(-2).d,at:clockOf(cal.at(-2).d),items:[security(0)]}]});
  assert.equal(single.days,1);
  assert.equal(single.tuning.accepted,false);
  assert.equal(single.validation.windows.length,0);
});

test('三段验证不重叠，未来行情和新增成员不能改写首段已选参数和早期成交',()=>{
  const input=sample();
  const cal=input.index.slice(-121);
  const snap={date:cal[0].d,at:clockOf(cal[0].d),items:[security(0)]};
  input.snapshots=[snap];
  const r=BT.run(input);
  const w=r.validation.windows;
  assert.equal(w.length,3);
  assert.equal(w[2].from,r.tuning.validation.from);
  for(let i=0;i<w.length;i++) {
    assert.ok(w[i].trainTo<w[i].from);
    if(i) assert.ok(w[i-1].to<w[i].from);
  }
  input.stocks.push({...input.stocks[0],...security(1)});
  input.snapshots.push({date:cal[67].d,at:clockOf(cal[67].d),items:[security(1)]});
  const changed=BT.run(input);
  assert.deepEqual(changed.validation.windows[0],w[0]);
  assert.deepEqual(changed.fills.filter(t=>t.day<=w[0].to),r.fills.filter(t=>t.day<=w[0].to));
  assert.deepEqual(changed.equal,r.equal);
});

for(const mode of ['sqlite','json']) test(mode+' 自选历史从服务端写入，包括清空名单，不接纳客户端伪造的快照',async t=>{
  const app=await startApp({mode});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const path='/api/admin/paper/quant/backtest';
  await c.post('/api/portfolio',{watchlist:[security(0)]});
  const status=(await c.get(path)).body;
  assert.equal(status.available.count,1);
  assert.equal(status.available.first,H.signalDate(Date.now()));
  const body={days:120,optimize:true,rules,mode:'history'};
  assert.equal((await c.post(path,{...body,snapshots:[{date:'2000-01-01',items:[security(0)]}]})).status,400);
  assert.equal((await c.post(path,body)).status,400);
  await c.post('/api/portfolio',{watchlist:[]});
  assert.equal((await c.get(path)).body.available.count,1);
});

test('移出名单的持仓仍估值，后续缺价保留最近价且阻止参数生效',()=>{
  const input=sample();
  const cal=input.index.slice(-121);
  const initial=BT.run(input);
  const buy=initial.fills.find(f=>f.side==='buy');
  const bought=cal.findIndex(b=>b.d===buy.day);
  input.snapshots=[{date:cal[0].d,at:clockOf(cal[0].d),items:[security(0)]},
    {date:buy.day,at:clockOf(buy.day),items:[]}];
  input.stocks[0].bars=input.stocks[0].bars.filter(b=>b.d!==cal[bought+1].d);
  const report=BT.run(input);
  assert.equal(report.gaps,0);
  assert.equal(report.strategy.missingDays,1);
  assert.equal(report.strategy.buys,1);
  const day=report.curve.find(row=>row.estimated);
  assert.equal(day.day,cal[bought+1].d);
  assert.equal(day.equity,report.curve[bought-1].equity);
  assert.equal(report.tuning.accepted,false);
  assert.match(report.tuning.reasons.join(),/持仓缺价/);
});

test('同日多次变更按收盘最终状态压缩，保留边界前最后状态和显式清空，忽略未来项',()=>{
  const rows=H.compact([
    {at:clockOf('2024-10-07'),items:[security(0)]},
    {at:clockOf('2024-10-08'),items:[security(1)]},
    {at:clockOf('2026-12-11','14:01:30'),items:[security(3)]},
    {at:clockOf('2026-12-11','15:00:00'),items:[security(2)]},
    {at:clockOf('2026-12-11','15:00:01'),items:[]},
    {at:clockOf(end),items:[security(4)]}
  ]);
  const plan=H.plan(rows,end,60,()=>0.1);
  assert.deepEqual(plan.stocks.map(s=>s.secid),[ids[1],ids[2]]);
  const days=H.membership(plan.events,['2026-12-10','2026-12-11','2026-12-14']);
  assert.ok(days[0].byId.has(ids[1]));
  assert.ok(days[1].byId.has(ids[2]));
  assert.equal(days[2].byId.size,0);
  assert.equal(plan.digest,H.plan(rows.slice(0,-1),end,60,()=>0.1).digest);
});

test('历史模式不依赖当前自选，存档后重算时检测旧快照变更与名单权限', async()=>{
  const user={id:'historyOnly',role:'admin'};
  const account=L.normalizeAccount(null);
  let saved, timeline=[{date:'2025-12-10',at:clockOf('2025-12-10'),items:[security(0)]}];
  const data=sample();
  const worker=Research.createResearch({
    users:()=>[user],isAdmin:u=>u.role==='admin',portfolio:()=>({watchlist:[]}),
    accountOf:()=>account,save:()=>assert.fail('手动回放不得更改账户'),lock:async fn=>fn(),
    config:()=>cfg,holidaysOf:()=>[],corporateOf:()=>[],limitRatio:()=>0.1,writable:()=>true,
    historyFor:async()=>({candles:data.index,source:'fixture'}),timeline:()=>timeline,
    clock:()=>clockOf(end,'16:00:00'),loadReport:()=>saved,saveReport:(_id,val)=>{saved=val;}
  });
  const body={mode:'history',days:120,optimize:true,rules};
  worker.start(user,body);
  await worker.idle();
  const status=worker.status(user);
  assert.equal(status.phase,'done');
  assert.equal(status.changed,false);
  assert.equal(status.report.coverage.mode,'history');
  assert.equal(status.report.validation.windows.length,3);
  const validation=status.report.validation;
  if (status.report.tuning.accepted) {
    assert.ok(validation.support>=2);
    assert.ok(validation.windows.at(-1).passed);
  }
  timeline=[...timeline,{date:'2026-11-01',at:clockOf('2026-11-01'),items:[]}];
  assert.equal(worker.status(user).changed,true);
  user.role='user';
  assert.throws(()=>worker.status(user),/管理员/);
});

test('每周调参可要求完整历史，拒绝当前名单回退，落地前再次检查覆盖，兼容旧设置',async()=>{
  for (const scenario of ['empty','missing','current','complete','legacy']) {
    const e=runner();
    e.account.adminAuto.tuneHistoryOnly=scenario!=='legacy';
    if (!['empty','legacy'].includes(scenario)) {
      e.timeline=[{date:'2024-10-10',at:Date.parse('2024-10-10T03:30:00Z'),items:e.list}];
    }
    e.coverage={mode:scenario==='current'?'current':'history',covered:scenario==='missing'?249:250,missing:scenario==='missing'?1:0};
    e.worker.tick();
    await e.worker.idle();
    e.worker.tick();
    await e.worker.idle();
    assert.equal(e.attempts,scenario==='empty'?0:1,scenario);
    assert.equal(e.account.adminAuto.lastTune.mode,scenario==='legacy'?'current':'history',scenario);
    assert.equal(e.account.adminAuto.lastTune.applied,['complete','legacy'].includes(scenario),scenario);
    if (!e.account.adminAuto.lastTune.applied) assert.match(e.account.adminAuto.lastTune.reason,/250/);
  }
});
