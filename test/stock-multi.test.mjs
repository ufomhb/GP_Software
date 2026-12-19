import assert from 'node:assert/strict';
import test from 'node:test';
import M from '../lib/quant/stock-model.js';
import Multi from '../lib/quant/stock-multi.js';
import S from '../src/services/stock-strategy.js';
import Training from '../src/services/stock-training.js';
import E from '../src/services/paper-quant-execution.js';
import Evidence from '../src/services/stock-evidence.js';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import BT from '../src/services/paper-backtest.js';
import R from '../src/services/paper-research.js';
import { sample, at, market, id, security, cfg, rules as prior, minuteBars } from './helpers/adaptive-stock.mjs';
import { attribution, entryFunnel } from './manual/stock-attribution.mjs';

const data = sample();
const rules = { ...prior, engine:'multi' };
const bars = data.stocks[0].bars;
const day = '2026-12-01', i = bars.findIndex(b => b.d === day);
const point = Multi.walk({ bars, index:data.index, from:day }).signals.get(day);
const risk = { current:0, max:0, haltedAt:null };
const run = (args = {}) => S.decide({ held:false, change:null, score:5, rules, risk, prediction:point, ...args });

test('多周期在日线、独立预热和盘中使用同一截点，校验标签只到上一交易日', async () => {
  assert.equal(point.ready,true);
  assert.equal(point.version,Multi.VERSION);
  assert.equal(point.through,bars[i-1].d);
  assert.equal(point.quality.through,bars[i-1].d);
  assert.equal(point.samples, M.TRAIN);
  assert.equal(point.quality.n,M.TEST);
  const { histories, quotes } = market(data, day);
  const request = { market:histories.get(M.INDEX), stocks:[{ secid:id, limit:.1, history:histories.get(id), multi:true }],
    day, holidays:[], corporate:[] };
  const trained = (await Training.compute(request)).get(id);
  assert.deepEqual(Multi.update(trained.multi, bars[i], data.index[i]), point);
  assert.equal(M.update(trained,bars[i],data.index[i]).version, M.VERSION);
  const input = { quote:quotes.get(id), market:quotes.get(M.INDEX), context:trained.multi, previous:bars[i-1].d, day };
  const live = S.live(input);
  assert.equal(live.up,point.up);
  assert.equal(live.cycle.rank,point.cycle.rank);
  assert.notEqual(S.live({ ...input, quote:{ ...input.quote, price:input.quote.low } }).cycle.rank,point.cycle.rank);
  assert.notEqual(S.live({ ...input, market:{ ...input.market, price:input.market.low } }).up,point.up);
  assert.equal(S.live({ ...input, marketIssue:'报价时间过期' }).ready,false);
  assert.equal(Multi.update({ ...trained.multi, model:{ ...trained.multi.model, through:day } },bars[i],data.index[i]).ready,false);
});

test('更改当日之后的量价和公司行动不改变信号，日线断档与异常跳变不会被填平', () => {
  const future = structuredClone(data);
  for (const list of [future.stocks[0].bars, future.index]) for (const b of list.slice(i+1)) {
    Object.assign(b,{ o:23,h:23,l:23,c:23,v:1 });
  }
  const signal = args => Multi.walk({bars,index:data.index,from:day,...args}).signals.get(day);
  assert.deepEqual(signal({bars:future.stocks[0].bars,index:future.index,exDates:[bars[i+1].d]}),point);
  assert.deepEqual(signal({bars:bars.slice(0,i+1),index:data.index.slice(0,i+1)}),point);
  assert.equal(signal({exDates:[day]}).ready,false);
  assert.equal(signal({index:data.index.filter(b => b.d !== bars[i-2].d)}).ready,false);
  assert.equal(signal({bars:bars.filter(b => b.d !== bars[i-1].d)}).ready,false);
  const broken = structuredClone(bars);
  Object.assign(broken[i-1], { o:5,c:5,h:5,l:5 });
  assert.equal(signal({bars:broken}).ready,false);
  const sparse = Multi.walk({bars:bars.slice(i-120,i+1),index:data.index.slice(i-120,i+1),from:day}).signals.get(day);
  assert.equal(sparse.ready,false);
  const context = Multi.walk({ bars:bars.slice(0,i), index:data.index.slice(0,i), live:true });
  assert.equal(Multi.update(context,{...bars[i],v:0},data.index[i]).ready,false);
  assert.equal(Multi.update(context,bars[i-1],data.index[i]).ready,false);
});

test('现金分红和送转仅在除权日收盘后衔接特征，原价、过往信号、当日与跨除权标签不改写', () => {
  const ex = i-6;
  const before = bars[ex-1], cut = bars[ex].d;
  const original = structuredClone(bars);
  for (const [cashPerShare,shareRatio] of [[.35,0],[0,4],[.17,3]]) {
    const event = {secid:id,exDate:cut,recordDate:before.d,cashPerShare,shareRatio};
    const scale = (before.c - cashPerShare) / before.c / (1 + shareRatio/10);
    const adjusted = bars.map((b,j) => j<ex ? b : {...b,c:b.c*scale,o:b.o*scale,l:b.l*scale,h:b.h*scale});
    const raw = structuredClone(adjusted);
    const params = { bars:adjusted,index:data.index,events:[event],exDates:[cut],from:bars[ex-4].d };
    const a = Multi.walk(params), b = Multi.walk({bars,index:data.index,from:params.from});
    for (let j=ex-4;j<ex;j++) assert.deepEqual(a.signals.get(bars[j].d),b.signals.get(bars[j].d));
    assert.equal(a.signals.get(cut).ready,false);
    const after = a.signals.get(day);
    assert.equal(after.ready,true,after.reason);
    for (const f of ['r20','r60','r120','ma20','vol60','rank']) assert.equal(after.cycle[f],point.cycle[f],f);
    assert.equal(after.cycle.price,adjusted[i].c);
    assert.equal(after.samples,point.samples-3);
    const intraday = Multi.walk({...params,intraday:true});
    assert.deepEqual(Multi.update(intraday.contexts.get(before.d),before,data.index[ex-1]),b.signals.get(before.d));
    assert.equal(Multi.update(intraday.contexts.get(cut),adjusted[ex],data.index[ex]).ready,false);
    assert.deepEqual(Multi.update(intraday.contexts.get(day),adjusted[i],data.index[i]),after);
    const warm = Training.train({ day,corporate:[event],holidays:[],market:{candles:data.index},
      stocks:[{secid:id,history:{candles:adjusted},multi:true,limit:.1}] }).get(id);
    assert.deepEqual(Multi.update(warm.multi,adjusted[i],data.index[i]),after);
    assert.deepEqual(adjusted,raw);
  }
  assert.deepEqual(bars,original);
});

test('冲突分派、登记日不符、除权日停牌或异常参考价不得强行复权', () => {
  const ex = i - 25;
  const event = {secid:id,exDate:bars[ex].d,recordDate:bars[ex-1].d,cashPerShare:.05};
  const run = (events,b=bars) => Multi.walk({events,bars:b,index:data.index,from:day}).signals.get(day);
  assert.equal(run([event]).ready,true);
  assert.equal(run([event,event]).ready,false);
  assert.equal(run([{...event,recordDate:bars[ex-2].d}]).ready,false);
  assert.equal(run([{...event,shareRatio:100}]).ready,false);
  assert.equal(run([{...event,cashPerShare:-.03}]).ready,false);
  assert.equal(run([event],bars.filter((_,j)=>j!==ex)).ready,false);
});

test('多周期、旧量化和技术评分配置互不混用，短期未通过时不加权，不回退到技术分买入', () => {
  assert.deepEqual(Q.settings({ ...Q.DEFAULTS, engine:'multi' }),rules);
  assert.throws(()=>Q.settings({ ...rules, riskBps:0 }));
  assert.throws(()=>Q.settings({ ...rules, cycle:{} }));
  assert.throws(()=>Q.settings({ ...rules, engine:'other' }));
  assert.equal(run().side,'buy');
  assert.deepEqual(run({score:100}),run({score:0}));
  const p = { ...point, quality:{ ...point.quality, passed:false }, cycle:{ ...point.cycle, tilt:2 } };
  assert.equal(run({prediction:p}).rank,p.cycle.rank);
  assert.equal(run({prediction:{ ...p, quality:{ ...p.quality, passed:true } }}).rank,p.cycle.rank+2);
  for (const v of [{version:M.VERSION}, {quality:{n:0}}, {cycle:{...p.cycle,rank:NaN}},
    {cycle:{...p.cycle,price:1.99}}, {market:{...p.market,active:false}}, {market:{...p.market,stress:true}}]) {
    assert.equal(run({score:100,prediction:{...p,...v}}).side,'');
  }
  assert.equal(run({prediction:null,held:true,change:-6}).side,'sell');
  assert.equal(run({prediction:null,held:true,change:13}).side,'sell');
  assert.equal(run({prediction:null,score:100}).side,'');
});

test('全户回撤逐步收紧单笔和组合上限，达到一半时弱势股退出，不能重开或越过手工上限', () => {
  const r = drawdown => ({ ...risk, current:drawdown });
  const budget = x => S.allocation(rules,r(x));
  assert.equal(budget(0).cap,100);
  assert.equal(budget(1).cap,100);
  assert.ok(Math.abs(budget(5).cap-40)<1e-8);
  assert.equal(budget(9).cap,10);
  assert.equal(S.allocation({...rules,exposurePct:25},r(4)).cap,25);
  const prediction = { ...point, cycle:{...point.cycle,ma20:-1} };
  const def = run({risk:r(5),prediction});
  assert.equal(def.side,'');
  assert.match(def.reason,/回撤/);
  assert.equal(run({held:true,risk:r(5),prediction,change:-1}).side,'sell');
  assert.ok(run({risk:r(4),prediction}).budgetPct < run({prediction}).budgetPct);
  assert.equal(run({risk:null}).side,'');
  assert.equal(run({risk:{...risk,haltedAt:123}}).side,'');
  assert.equal(run({held:true,risk:r(5),change:1,prediction:{...point,cycle:{...point.cycle,ma20:1,r60:0}}}).side,'');
});

test('按成交价和整手股数核对双边成本，执行端独立拦截低价股和超过风险预算的买入', () => {
  const q = { ...security, priceMode:'live', code:id.slice(2),price:10,prevClose:10,amount:5000000 };
  const account = L.normalizeAccount(null);
  const args = { account,q,quotes:new Map([[id,q]]),side:'buy',budget:45000,day,
    ratio:.1,rules,cfg,prediction:point,cap:80 };
  const good = E.plan(args);
  assert.ok(good.order.shares > 0 && good.costPct > 0);
  assert.match(E.plan({...args,cap:1}).reason,/总仓位/);
  assert.match(E.plan({...args,cap:undefined}).reason,/风险预算/);
  assert.match(E.plan({...args,budget:1100,prediction:{...point,cycle:{...point.cycle,room:.5}}}).reason,/成本/);
  assert.match(E.plan({...args,q:{...q,price:1.99,prevClose:2}}).reason,/低价股/);
  assert.match(E.plan({...args,prediction:{...point,version:'other'}}).reason,/信号缺失/);
});

test('共同样本的平衡准确率按两类召回率等权，观望样本只参加两模型对照', () => {
  const rows = [{up:.1,previousUp:.9,referenceUp:true,ret:1},
    {up:.1,previousUp:.9,referenceUp:false,ret:0},{up:.1,previousUp:.1,referenceUp:null,ret:-1},
    {up:.8,previousUp:null,referenceUp:true,ret:2}];
  const panel = Evidence.rates(Evidence.panel(rows));
  assert.equal(panel.model.n,3);
  assert.equal(panel.model.accuracy,.666667);
  assert.equal(panel.model.balanced,.5);
  assert.equal(panel.commonModel.n,2);
  assert.equal(panel.commonScore.accuracy,1);
  assert.equal(panel.commonScore.brier,null);
  assert.equal(Evidence.rates(Evidence.panel([])).model.balanced,null);
  const few = Evidence.panelIntervals([Evidence.panel(rows)]);
  assert.equal(few.previous.delta,0);
  assert.equal(few.control.delta,-.5);
  assert.equal(few.previous.low,null);
  const enough = Evidence.panelIntervals(Array(40).fill(Evidence.panel(rows)));
  assert.equal(enough.control.high,-.5);
  assert.equal(enough.previous.low,0);
});

test('三套策略共用取价并独立记账，日线和分时中两个旧基准与单独回测完全相同', () => {
  for (const minutes of [false,true]) {
    const d = sample();
    d.rules = rules;
    if (minutes) {
      d.days = 10;
      d.interval = '5m';
      d.minutes = minuteBars(d.index);
      d.stocks[0].minutes = minuteBars(d.stocks[0].bars);
    }
    const r = BT.run(d), old = BT.run({...d,rules:prior});
    assert.deepEqual(r.control,old.control);
    assert.deepEqual(r.previous,old.strategy);
    assert.deepEqual(r.equal,old.equal);
    assert.equal(old.reduced,undefined);
    const lower = { ...rules,riskBps:5,exposurePct:50 };
    const reduced = BT.simulate(BT.prepare(d),lower,0,d.days,{details:true});
    assert.equal(r.reduced.riskBps,5);
    assert.equal(r.reduced.exposurePct,50);
    for (const k of ['pct','mdd','averageExposurePct','buys','sells','missingDays']) assert.equal(r.reduced[k],reduced[k]);
    assert.equal(r.reduced.fills,undefined);
    assert.equal(r.rules.exposurePct,100);
    assert.deepEqual(r.curve.map(x=>x.previous),old.curve.map(x=>x.pct));
    assert.deepEqual(r.curve.map(x=>x.control),old.curve.map(x=>x.control));
    assert.ok(r.model.panel.model.n && r.model.panel.model.n === r.model.panel.previous.n);
    assert.equal(r.model.version,Multi.VERSION);
    for (const [i,x] of r.stress.entries()) {
      assert.deepEqual(x.previous,old.stress[i].strategy);
      assert.deepEqual(x.control,old.stress[i].control);
    }
    assert.equal(old.liquidity,undefined);
    const before=structuredClone(d.cfg);
    const priceImpact={...d.cfg,fees:{...d.cfg.fees,slippageBps:(d.cfg.fees.slippageBps||0)+5},
      trading:{...d.cfg.trading,slippageScale:true,volumeCap:true,volumeCapPct:1}};
    const adverse=BT.prepare({...d,cfg:priceImpact});
    assert.equal(r.liquidity.extra,5);
    assert.deepEqual(r.liquidity.strategy,BT.simulate(adverse,rules,0,d.days));
    assert.deepEqual(r.liquidity.previous,BT.simulate(adverse,prior,0,d.days));
    assert.deepEqual(r.liquidity.control,BT.simulate(adverse,Q.DEFAULTS,0,d.days));
    assert.equal(BT.run({...d,cfg:priceImpact}).liquidity,undefined);
    assert.deepEqual(d.cfg,before);
    if (minutes) { assert.equal(r.entries,undefined); continue; }
    for (const key of ['strategy','previous','control']) for (const v of r.entries[key]) {
      assert.equal(v.n+v.pending+v.missing,r[key].buys);
    }
    assert.ok(r.fills.length);
    assert.ok(r.fills.every(x=>x.signalDay<x.day && x.prediction?.through<x.signalDay));
    assert.ok(r.fills.filter(x=>x.side==='buy').every(x=>x.cap<=rules.exposurePct && x.prediction.cycle.room>x.costPct+rules.edgeBps/100));
    const prepared = BT.prepare(d);
    const audit = attribution(prepared, BT.simulate(prepared,rules,0,r.days,{details:true}));
    assert.ok(Math.abs(audit.net-audit.exposure-audit.timing-audit.stockAndExecution-audit.fees)<.0003);
    assert.equal(entryFunnel(prepared,rules).ready,r.model.ready);
    for (const key of Object.keys(r.attribution.strategy)) assert.equal(r.attribution.strategy[key],audit[key]);
    assert.deepEqual(r.priorFunnel,entryFunnel(BT.prepare({...d,rules:prior}),prior));
    assert.equal(r.model.panelIntervals.previous.days > 0,true);
  }
});

test('风险对照不放宽用户预算，低于一的结果取一，不能降低时不重复返回', () => {
  const d = sample();
  d.rules = { ...rules, riskBps:1, exposurePct:9 };
  const r = BT.run(d);
  assert.equal(r.reduced.riskBps,1);
  assert.equal(r.reduced.exposurePct,4);
  d.rules.exposurePct = 1;
  assert.equal(BT.run(d).reduced,null);
  d.events = [{ id:'split',secid:id, exDate:d.end, recordDate:d.index.at(-2).d }];
  assert.equal(BT.run(d).attribution,null);
});

test('指定历史截止日只读截点之前的数据，报告可追溯，非法日期和历史缺失不得回退', async () => {
  const history = sample(780);
  const cutoff = history.index.at(-251).d;
  const user = {id:'only',role:'admin'};
  const account = L.normalizeAccount(null);
  let last, clock = at(history.end,'16:00');
  let omit = '';
  const service = R.createResearch({ users:()=>[user], isAdmin:()=>true, portfolio:()=>({watchlist:[security]}),
    accountOf:()=>account, save:()=>assert.fail('不能更改账户'), config:()=>cfg, lock:async fn=>fn(),
    holidaysOf:()=>[], corporateOf:()=>[], limitRatio:()=>.1, writable:()=>true, clock:()=>clock,
    historyFor:async (key,n)=>{assert.equal(n,1000);return {source:'sina',candles:
      (key===M.INDEX?history.index:history.stocks[0].bars).filter(b=>b.d!==omit)};},
    loadReport:()=>last, saveReport:(_id,r)=>{last=r;},
  });
  const req = { days:250, rules, asOf:cutoff, optimize:false };
  for (const change of [{asOf:'2099-01-01'},{asOf:'2025-02-29'},{asOf:0},{asOf:'x'}, {asOf:null},
    {rules:prior},{days:10,interval:'5m'},{optimize:true}]) {
    assert.throws(()=>service.start(user,{...req,...change}), e=>e.status===400);
  }
  service.start(user,req);
  await service.idle();
  const first = service.status(user);
  assert.equal(first.phase,'done',first.error);
  assert.equal(first.report.asOf,cutoff);
  assert.equal(first.report.strategy.to,cutoff);
  for (const list of [history.index, history.stocks[0].bars]) {
    for(const b of list.filter(b=>b.d>cutoff))Object.assign(b,{c:5,h:6,l:4,o:5});
  }
  clock += 4*86400000;
  assert.equal(service.status(user).changed,false);
  service.start(user,req);
  await service.idle();
  assert.deepEqual(service.status(user).report,first.report);
  omit = cutoff;
  service.start(user,req);
  await service.idle();
  assert.equal(service.status(user).phase,'failed');
  assert.match(service.status(user).error,/截止日/);
  assert.equal(service.status(user,first.runId).changed,false);
});
