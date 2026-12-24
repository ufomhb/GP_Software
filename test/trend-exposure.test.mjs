import test from 'node:test';
import assert from 'node:assert/strict';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import R from '../src/services/paper-risk.js';
import E from '../src/services/paper-quant-execution.js';
import S from '../src/services/stock-strategy.js';
import X from '../src/services/trend-exposure.js';
import Pool from '../src/services/trend-pool.js';
import Panel from '../src/services/stock-breadth-panel.js';
import Training from '../src/services/stock-training.js';
import BT from '../src/services/paper-backtest.js';
import {createQuantRunner} from '../src/services/paper-quant-runner.js';
import M from '../lib/quant/stock-model.js';
import Trend from '../lib/quant/stock-trend.js';
import {sample,market,at,id} from './helpers/adaptive-stock.mjs';

const raw={...Q.DEFAULTS,engine:'trend',budgetPct:20,lossPct:5,maxBuys:5,riskBps:10,edgeBps:10};
const cfg={fees:L.normalizeFees({slippageBps:0}),trading:{t1:true}};
const data=sample(),day=data.end,now=at(day),previous=data.index.at(-2).d;
const ids=Array.from({length:12},(_,i)=>'1.'+(600001+i));
const model=()=>({
  ready:true,version:Trend.VERSION,day,through:previous,samples:120,up:.48,volPct:2,
  quality:{n:50,passed:true,through:previous},
  trend:{rising:false,passed:true,anchor:.48,r20:-1,relative:1,effect:0,tilt:0},
  market:{active:false,stress:false,ma20:-1,ma60:-1,volPct:1},
  breadth:{n:12,size:12,above:7,rising:3,sufficient:true},
  cycle:{price:10,rank:5,ma20:1,room:3,r5:1,r20:1,r60:1,tilt:0}
});
function fixture(t,n=7){
  const {histories,quotes}=market(data,day),watch=[],predictions=new Map();
  const history=histories.get(id);
  for (const b of history.candles)Object.assign(b,{c:10,o:10,l:9.9,h:10.1});
  for (const [i,secid] of ids.slice(0,n).entries()){
    const name='模拟样本'+i;
    watch.push({secid,name});
    quotes.set(secid,{...quotes.get(id),secid,code:secid.slice(2),name,price:10,prevClose:10,open:10,
      high:10.1,low:9.9,pct:0,industry:'行业'+(i%2),volume:500000,amount:500000000});
    histories.set(secid,history);
    predictions.set(secid,{...model(),up:.49-i*.01});
  }
  // 替换同一时点的模型输出，其余行情校验、计划、撮合和会计均走实际执行器。
  t.mock.method(Panel,'stage',()=>{});
  t.mock.method(Panel,'live',rows=>{for(const row of rows)if(row.score!=null)row.prediction=predictions.get(row.secid);});
  const wallet=(p={})=>({...L.normalizeAccount(null,{globalInitial:1000000}),
    adminAuto:{enabled:true,version:'recorded',rules:{...raw,...p}},orders:[],plans:[],conditions:[]});
  const run=(account=wallet(),opts={})=>Q.evaluate({account,watch,quotes,histories,cfg,now,holidays:[],
    limitRatio:()=>.1,...opts});
  const position=(shares=20000,cost=10,secid=id,p={})=>{
    const acc=wallet(p);acc.cash-=shares*10;
    acc.positions[secid]={shares,cost,code:secid.slice(2),name:'既有仓',lockedDate:previous,lockedShares:shares};
    return acc;
  };
  return {wallet,run,position,quotes,histories,watch,predictions};
}

test('趋势版旧设置默认 20%，服从原总上限，显式 0 关闭，其他引擎不带该字段',()=>{
  assert.equal(Q.settings(raw).minExposurePct,20);
  assert.equal(Q.settings({...raw,exposurePct:8}).minExposurePct,8);
  assert.equal(Q.settings({...raw,minExposurePct:0}).minExposurePct,0);
  assert.equal(Q.settings({...raw,minExposurePct:100}).minExposurePct,100);
  for(const minExposurePct of [-1,21,2.5,'5',true,null,NaN,Infinity]){
    assert.throws(()=>Q.settings({...raw,exposurePct:20,minExposurePct}),{status:400,message:/最低仓位/});
  }
  for(const engine of ['adaptive','breadth','multi','rules']){
    const base={...Q.DEFAULTS,engine};
    assert.equal(X.minimum(base),0);assert.equal(Object.hasOwn(Q.settings(base),'minExposurePct'),false);
    assert.throws(()=>Q.settings({...base,minExposurePct:20}),{status:400});
  }
  assert.deepEqual(S.previousRules(Q.settings(raw)),Q.settings({...raw,engine:'breadth'}));
});

test('弱市从通过短期验证的候选中按概率补足，计费后取最小整手，重复扫描不重复开仓',t=>{
  const {wallet,run,watch,predictions,quotes}=fixture(t);
  predictions.get(id).quality.passed=false;
  const off=run(wallet({minExposurePct:0}));
  assert.equal(off.trades.length,0);assert.equal(off.exposureFloor,undefined);
  const a=wallet();
  const x=run(a,{watch:[...watch].reverse().concat(watch)});
  assert.equal(x.rows.length,watch.length);
  assert.deepEqual(x.trades.map(f=>f.secid),ids.slice(1,6));
  assert.deepEqual(x.trades.map(f=>f.shares),[4900,4900,4900,4900,400]);
  assert.equal(x.account.adminAuto.daily.buys,5);
  assert.equal(x.exposureFloor.filled,5);assert.equal(x.exposureFloor.gap,0);
  assert.equal(x.exposureFloor.value,200000);
  assert.equal(x.exposureFloor.equity,1000000-x.account.adminAuto.daily.fees);
  assert.ok(x.exposureFloor.currentPct>=20&&x.exposureFloor.currentPct<20.1);
  assert.equal(x.exposureFloor.reason,'');
  for(const f of x.trades){
    assert.ok(f.signal.topUp&&f.signal.prediction.quality.passed);
    assert.equal(f.source,'quant');assert.equal(f.signal.rules.minExposurePct,20);
    assert.match(f.note,/最低仓位补仓/);assert.ok(f.amount+f.fee<=50000);
    assert.equal(L.availableShares(x.account,f.secid,day),0);
  }
  assert.equal(a.trades.length,0);
  quotes.get(ids[1]).price=9.9;
  const again=run(x.account);
  assert.equal(again.trades.length,0);
  assert.ok(again.exposureFloor.gap>0);
  assert.match(again.exposureFloor.reason,/次数已满/);
  assert.match(again.rows[1].reason,/已有成交/);
});

test('低于目标时保留原止损、止盈、防守退出和急跌暂停，普通整笔退出须留足底仓',t=>{
  const {position,run,predictions}=fixture(t,1);
  const a=position(),hold=run(a);
  assert.equal(hold.trades.length,0);assert.equal(hold.exposureFloor.retained,1);
  assert.equal(hold.rows[0].retained,true);
  assert.equal(hold.rows[0].action,'hold');assert.equal(hold.rows[0].intent,'');
  assert.equal(run(position(20000,10,id,{minExposurePct:0})).trades[0].side,'sell');
  for(const cost of [10.6,8]){
    const x=run(position(20000,cost));assert.equal(x.trades[0].side,'sell');
    assert.equal(x.exposureFloor.retained,0);assert.equal(x.exposureFloor.currentPct,0);
  }
  const p=predictions.get(id);
  p.market.stress=true;
  assert.equal(run(a).trades[0].side,'sell');
  p.market.stress=false;
  const defensive=position();
  defensive.adminAuto.risk={...R.observe(null,1000000,0,10,now-1),nav:.949};
  p.cycle.ma20=-1;
  assert.equal(run(defensive).trades[0].side,'sell');
  a.positions[id].lockedDate=day;
  assert.match(run(a).rows[0].reason,/T\+1/);
});

test('持续急跌、触发回撤或日亏停买、缺失持仓估值、除权未核对均不补仓',t=>{
  const {run,wallet,position,predictions,quotes}=fixture(t);
  for(const p of predictions.values())p.market.stress=true;
  let x=run();assert.equal(x.trades.length,0);assert.match(x.exposureFloor.reason,/急跌/);
  for(const p of predictions.values())p.market.stress=false;
  const a=wallet();
  a.adminAuto.daily={...Q.daily(null,day),halted:true};
  x=run(a);assert.equal(x.trades.length,0);assert.match(x.exposureFloor.reason,/日亏/);
  a.adminAuto.daily.halted=false;
  a.adminAuto.risk={...R.observe(null,1000000,0,10,now-1),haltedAt:now-1};
  x=run(a);assert.equal(x.trades.length,0);assert.match(x.exposureFloor.reason,/回撤/);
  x=run(position(100,10,ids[11]));
  assert.ok(x.incomplete);assert.equal(x.trades.length,0);assert.equal(x.exposureFloor.currentPct,undefined);
  x=run(position(100),{corporate:[{id:'div',exDate:day,secid:id}]});
  assert.ok(x.incomplete);assert.equal(x.trades.length,0);
  quotes.delete(M.INDEX);x=run();
  assert.equal(x.trades.length,0);assert.match(x.exposureFloor.reason,/指数行情/);
});

test('择优不绕过时效、已有委托、当天成交、模型样本、追涨、十日空间和滑点限制',t=>{
  const {wallet,run,predictions,quotes}=fixture(t,12);
  const a=wallet(),p=i=>predictions.get(ids[i]);
  quotes.get(id).quoteAt=now-90001;
  a.orders.push({secid:ids[1],status:'pending',side:'buy',shares:100,limitPrice:10});
  a.conditions.push({secid:ids[2],status:'active'});
  a.trades.push({secid:ids[3],ts:now-2000,source:'manual',side:'sell'});
  p(4).samples=M.MIN_TRAIN-1;p(5).quality.n=M.MIN_TEST-1;
  p(6).cycle.r20=10;p(7).cycle.r60=11;p(8).cycle.room=.11;
  p(9).quality.passed=false;p(10).trend.tilt=NaN;
  const q=quotes.get(ids[11]);q.high=q.price=11;
  const x=run(a);assert.equal(x.trades.length,0);
  assert.match(x.rows[0].reason,/过期/);assert.match(x.rows[1].reason,/挂单/);
  assert.match(x.rows[3].reason,/已有成交/);
  q.price=10.99;
  assert.equal(run(a,{slippage:()=>100}).trades.length,0);
  assert.deepEqual(run(a).trades.map(t=>t.secid),[ids[11]]);
});

test('全户已有的其他持仓计入分母和市值但不会自动卖出，注资不作为收益',t=>{
  const {run,position,quotes}=fixture(t);
  const outside=ids.at(-1),a=position(29000,10,outside);
  a.cash=1210000;a.capital.injected=1000000;
  quotes.set(outside,{...quotes.get(id),secid:outside,code:outside.slice(2)});
  const x=run(a);
  assert.deepEqual(x.trades.map(f=>f.shares),[1000]);
  assert.equal(x.exposureFloor.equity,1499995);
  assert.equal(x.exposureFloor.value,300000);
  assert.equal(x.exposureFloor.gap,0);
  assert.equal(x.account.positions[outside].shares,29000);
  assert.ok(!x.rows.some(r=>r.secid===outside));
});

test('可用现金、行业、总上限、动态缩仓和余下次数同时约束，不能为凑底仓突破硬限制',t=>{
  const {wallet,run,predictions,quotes}=fixture(t);
  const a=wallet({minExposurePct:20,industryPct:6});
  const b=run(a);
  for(const industry of ['行业0','行业1']){
    const value=b.trades.reduce((s,f)=>s+(quotes.get(f.secid).industry===industry?f.shares*10:0),0);
    assert.ok(value>58000&&value<=b.exposureFloor.equity*.06);
  }
  assert.ok(b.exposureFloor.gap>0);
  assert.match(b.exposureFloor.reason,/行业/);
  for(const q of quotes.values())delete q.industry;
  assert.equal(run(a).trades.length,0);
  const cap=run(wallet({exposurePct:20,minExposurePct:20}));
  assert.equal(cap.exposureFloor.value,199000);assert.ok(cap.exposureFloor.currentPct<20);
  const frozen=wallet();
  frozen.orders.push({side:'buy',status:'pending',secid:ids.at(-1),shares:99200,limitPrice:10});
  const x=run(frozen);
  assert.equal(x.trades[0].shares,700);
  assert.ok(x.account.cash>=L.frozenOf(x.account,cfg.fees).cash);
  const stopped=wallet();stopped.adminAuto.risk={...R.observe(null,1000000,0,10,now-1),nav:.92};
  for(const p of predictions.values())p.cycle.ma20=-1;
  assert.equal(run(stopped).trades.length,0);
  for(const p of predictions.values())p.cycle.ma20=1;
  const limited=run(stopped);
  assert.equal(limited.trades.length,5);assert.ok(limited.exposureFloor.currentPct<3);
  assert.ok(limited.trades.every(f=>f.amount+f.fee<=5000));
  assert.equal(run(wallet(),{cfg:{...cfg,trading:{volumeCap:true,volumeCapPct:1}},
    quotes:new Map([...quotes].map(([id,q])=>[id,{...q,amount:50000}]))}).trades.length,0);
});

test('剩一个名额优先用能补足的合格股票，信号质量更高但容量不足时不浪费名额',t=>{
  const {wallet,run,predictions}=fixture(t);
  predictions.get(ids[1]).volPct=.7;
  const a=wallet({minExposurePct:10});
  a.adminAuto.daily={...Q.daily(null,day),buys:4};
  const x=run(a);
  assert.deepEqual(x.trades.map(f=>[f.secid,f.shares]),[[ids[1],10000]]);
  assert.equal(x.exposureFloor.gap,0);
});

test('同一轮先处理硬退出，触及日亏停买后即使低于目标也不能再开仓',t=>{
  const {run,position}=fixture(t);
  const a=position(50000,14);
  const x=run(a);
  assert.equal(x.trades.length,1);
  assert.equal(x.trades[0].side,'sell');
  assert.ok(x.account.adminAuto.daily.halted);assert.match(x.exposureFloor.reason,/日亏/);
});

test('盘后和次日盘前按收盘价与入金展示仓位，不改扫描、订单或次日交易参数',t=>{
  const {position}=fixture(t);
  const user={id:'account',username:'仓位测试'};
  const a=position(20000,10);
  a.equityCloseFrom=day;
  a.equity={[day]:1000000};
  a.adminAuto.lastScan={at:at(day,'14:56'),version:a.adminAuto.version,
    exposureFloor:{targetPct:20,currentPct:20.01,filled:0,equity:1000100,gap:0},rows:[]};
  const funded=L.applyCapitalInjection(a,{at:at(day,'18:30'),amount:3000000}).account;
  const reference={day,flow:3000000,equity:4000000,value:200000,currentPct:5};
  const copy=structuredClone(funded);
  let time=at(day,'20:00');
  const r=createQuantRunner({users:()=>[user],isAdmin:()=>true,portfolio:()=>({watchlist:[]}),
    accountOf:()=>funded,clock:()=>time,writable:()=>true,config:()=>cfg,holidaysOf:()=>[]});
  for (const v of [r.live(user),r.status(user)]) {
    assert.deepEqual(v.closeExposure,reference);
    assert.equal(v.exposureFloor.currentPct,20.01);assert.equal(v.exposureFloor.equity,1000100);
  }
  assert.deepEqual(funded,copy);
  time=at('2026-12-19','11:00');assert.deepEqual(r.live(user).closeExposure,reference);
  time=at('2026-12-21','09:29');assert.deepEqual(r.status(user).closeExposure,reference);
  assert.equal(r.status(user).exposureFloor.currentPct,undefined);
  for (const clock of ['09:30','11:45','14:57','15:10']) {
    time=at('2026-12-21',clock);assert.equal(r.status(user).closeExposure,undefined);
  }
  time=at(day,'20:00');
  funded.corporate={a:{at:at(day,'15:01')}};
  assert.equal(r.live(user).closeExposure,undefined);
  funded.corporate={};funded.trades.push({ts:at(day,'15:01')});
  assert.equal(r.status(user).closeExposure,undefined);
  funded.trades.pop();
  delete funded.equityCloseFrom;assert.equal(r.status(user).closeExposure,undefined);
  funded.equityCloseFrom=day;
  funded.capital.events=Array(50).fill({at:at(day,'18:30'),amount:60000});
  assert.equal(r.status(user).closeExposure,undefined);
});

test('观察模式只保存拟成交，启用后按已存设置执行，落选补仓股重启后继续跟踪',async t=>{
  const {wallet,watch,quotes,histories}=fixture(t);
  t.mock.method(Training,'compute',async()=>new Map());
  let a=wallet(),date=day,ranked=watch.map((r,i)=>({...r,score:80-i}));
  const user={id:'admin',username:'模拟测试',primary:true};
  a.adminAuto.observeOnly=true;
  const runner=()=>createQuantRunner({
    users:()=>[user],isAdmin:()=>true,portfolio:()=>({watchlist:[]}),accountOf:()=>structuredClone(a),
    save:(_,p)=>{a=JSON.parse(JSON.stringify(p));},clock:()=>at(date),lock:async fn=>fn(),
    writable:()=>true,config:()=>cfg,corporateOf:()=>[],holidaysOf:()=>[],limitRatio:()=>.1,
    trendPool:{info:()=>({day:date,phase:ranked.length?'ready':'missed',ranked})},
    historyFor:async id=>histories.get(id),quotesFor:async ids=>ids.map(id=>quotes.get(id))
  });
  let r=runner();
  const ready=r.status(user);
  assert.equal(ready.rules.minExposurePct,20);assert.equal(ready.exposureFloor.gap,200000);
  assert.equal((await r.tick()).error,'');
  const plan=r.live(user);
  assert.equal(plan.exposureFloor.currentPct,0);assert.ok(plan.exposureFloor.plannedPct>=20);
  assert.equal(plan.exposureFloor.simulated,true);
  assert.equal(plan.items.filter(row=>row.planned==='buy'&&row.topUp).length,5);
  assert.equal(a.trades.length,0);assert.equal(a.cash,1000000);assert.equal(a.adminAuto.risk,undefined);
  const paused=await r.change(user,{enabled:false});
  await assert.rejects(r.change(user,{enabled:true,confirm:true,version:paused.version,
    rules:{...raw,exposurePct:15,minExposurePct:20}}),{status:400});
  await r.change(user,{enabled:true,confirm:true,version:paused.version,
    rules:{...raw,minExposurePct:13},observeOnly:false});
  assert.equal((await r.tick()).error,'');
  r=runner();
  const after=r.live(user);
  assert.equal(after.rules.minExposurePct,13);assert.equal(after.exposureFloor.gap,0);
  assert.deepEqual(r.status(user).exposureFloor,after.exposureFloor);
  assert.equal(a.trades.length,3);assert.equal(after.today.buys,3);
  assert.equal(after.exposureFloor.topUpsToday,3);
  assert.equal((await r.tick()).error,'');
  assert.equal(r.live(user).exposureFloor.filled,0);
  assert.equal(r.live(user).exposureFloor.topUpsToday,3);
  assert.ok(a.trades.every(f=>f.signal.topUp&&f.signal.origin==='selected'&&f.signal.selection.round===1));
  date='2026-12-21';ranked=[];delete a.adminAuto.poolOwned;
  assert.equal(runner().live(user).pool.carried,3);
  assert.equal(runner().live(user).exposureFloor.topUpsToday,0);
  assert.equal(runner().live(user).exposureFloor.currentPct,undefined);
  assert.deepEqual(Pool.scope([],a,{day:date,ranked}).watch.map(x=>x.secid),ids.slice(0,3));
});

test('盘中提高最低仓位和开仓上限后只用剩余次数，曲线从重启算，全户按昨收算',async t=>{
  const {wallet,watch,quotes,histories,predictions}=fixture(t,12);
  t.mock.method(Training,'compute',async()=>new Map());
  // 前四只足以补到 20%。随后每笔最多买 4,900 股，剩余六笔不能补到 50%。
  for(const secid of ids.slice(0,4))predictions.get(secid).volPct=1.9;
  let account=wallet(),time=now;
  account.equity={[previous]:account.cash};
  const user={id:'admin',primary:true};
  const ranked=watch.map((q,i)=>({...q,score:80-i}));
  const runner=createQuantRunner({
    users:()=>[user],isAdmin:()=>true,portfolio:()=>({watchlist:[]}),accountOf:()=>structuredClone(account),
    save:(_,p)=>{account=structuredClone(p);},clock:()=>time,lock:async fn=>fn(),
    writable:()=>true,config:()=>cfg,corporateOf:()=>[],holidaysOf:()=>[],limitRatio:()=>.1,
    trendPool:{info:()=>({day,phase:'ready',ranked})},historyFor:async key=>histories.get(key),
    quotesFor:async keys=>keys.map(key=>({...quotes.get(key),quoteAt:time}))
  });
  assert.equal((await runner.tick()).error,'');
  const initial=runner.live(user);
  assert.equal(initial.today.buys,4);
  assert.equal(initial.exposureFloor.gap,0);
  const before=structuredClone(account.trades);
  const paused=await runner.change(user,{enabled:false});
  time+=120000;
  const changed=await runner.change(user,{enabled:true,confirm:true,version:paused.version,
    rules:{...raw,minExposurePct:50,maxBuys:10},observeOnly:false});
  assert.equal(changed.today.buys,4);
  assert.equal(changed.exposureFloor.targetPct,50);
  assert.equal(changed.exposureFloor.currentPct,undefined);
  assert.equal((await runner.tick()).error,'');
  const live=runner.live(user);
  assert.equal(live.operations.length,6);
  assert.equal(live.today.buys,10);
  assert.equal(live.exposureFloor.topUpsToday,10);
  assert.equal(live.exposureFloor.filled,6);
  assert.ok(live.exposureFloor.gap>0);
  assert.match(live.exposureFloor.reason,/次数已满/);
  assert.deepEqual(account.trades.slice(0,4),before);
  assert.equal(new Set(account.trades.map(f=>f.secid)).size,10);
  assert.ok(account.trades.slice(4).every(f=>f.signal.rules.minExposurePct===50&&f.shares===4900));
  assert.equal(live.curve.since,time);
  assert.equal(live.curve.points.length,1);
  assert.equal(live.curve.points[0].buys,6);
  assert.equal(live.equityChange.pnl,L.round2(initial.equityChange.pnl+live.curve.points[0].pnl));
  time+=60000;
  assert.equal((await runner.tick()).error,'');
  assert.equal(account.trades.length,10);
  const next=Pool.scope([],account,{day:'2026-12-21',ranked:[]});
  assert.equal(next.pool.carried,10);
  assert.deepEqual(next.watch.map(r=>r.secid),account.trades.map(f=>f.secid));
});

test('日线和五分钟均用上一时点信号补仓，成交端和盘中共用股数、成本及次数限制',t=>{
  const {run,watch,quotes}=fixture(t);
  const expected=run(),rules=Q.settings(raw);
  const series=watch.map(({secid,name},i)=>{
    const p={...model(),up:.49-.01*i},price=quotes.get(secid).price;
    const point={price,score:65,amount:1e8,prediction:p};
    const points=Array.from({length:47},(_,j)=>({...point,prediction:j===0?p:{...p,ready:false}}));
    return {secid,samples:[{name,bar:{o:price,c:price},ratio:.1,prev:price,score:65,signalDay:previous,
      prediction:{...p,day:previous},points}]};
  });
  const input={cfg,series,dates:[day],sizes:[watch.length],multi:true,enhanced:true,trend:true,events:[],principal:1000000};
  const signature=f=>[f.secid,f.shares,f.price,f.fee];
  for(const interval of [null,'5m']){
    const d={...input,interval};
    const trial=BT.simulate(d,rules,0,1,{details:true});
    assert.deepEqual(trial.fills.map(signature),expected.trades.map(signature));
    assert.ok(trial.fills.every(f=>f.topUp&&f.prediction.quality.passed));
    assert.equal(trial.equity,expected.exposureFloor.equity);
    if(interval)assert.ok(trial.fills.every(f=>f.signalTime==='09:35'&&f.fillTime==='09:40'));
    assert.equal(BT.simulate(d,{...rules,minExposurePct:0},0,1).buys,0);
    assert.ok(BT.simulate(d,rules,0,1,{hold:true,details:true}).fills.every(f=>!f.topUp));
  }
});

test('普通四分之一试仓不足时为合格补仓保留名额，达到目标后原信号照常执行且不重复入账',t=>{
  const {wallet,run,predictions}=fixture(t);
  for(const p of predictions.values()){
    Object.assign(p.market,{active:true,ma20:1});
    Object.assign(p.breadth,{above:8,rising:6});
    p.trend.r20=-1;
  }
  const off=run(wallet({minExposurePct:0}));
  assert.equal(off.trades.length,5);
  assert.ok(off.trades.every(f=>!f.signal.topUp&&f.shares===1200));
  const on=run();
  assert.equal(on.trades.length,5);assert.equal(on.exposureFloor.gap,0);
  assert.equal(new Set(on.trades.map(t=>t.secid)).size,5);
  assert.ok(on.trades.filter(f=>f.signal.topUp).length>=4);
  const normal=run(wallet({minExposurePct:5}));
  assert.deepEqual(normal.trades.map(t=>[t.secid,t.shares]),off.trades.map(t=>[t.secid,t.shares]));
  assert.equal(normal.exposureFloor.filled,0);
  for(const p of predictions.values())p.quality.passed=false;
  const noExtra=run();
  assert.equal(noExtra.exposureFloor.filled,0);
  assert.deepEqual(noExtra.trades.map(t=>t.shares),off.trades.map(t=>t.shares));
});

test('主板和科创板逐股枚举核对补仓量，含最低佣金、过户费、滑点、行业限额、冻结资金及成交量',()=>{
  const caps=[10,20,40,80,100],dayFees={...cfg.fees,slippageBps:7,transferRate:.00001};
  let exact=0,partial=0,blocked=0;
  for(const secid of [id,'1.688999'])for(let i=0;i<256;i++){
    const {min,step}=L.lotRuleOf(secid),price=10+(i%11)*.77;
    const q={secid,code:secid.slice(2),price,prevClose:price,priceMode:'live',name:'量限',industry:'行业甲',
      amount:Math.round(price*(100+i%29*22)*100)};
    const quotes=new Map([[secid,q]]),account=L.normalizeAccount(null,{globalInitial:100000});
    account.cash=8000+i%71*83;
    const budget=4500+i%29*323,cap=caps[(i*3)%5],industryPct=caps[(i*7+2)%5];
    const rules=Q.settings({...raw,exposurePct:cap,industryPct,minExposurePct:1+(i*11)%cap});
    const trading={volumeCap:i%2===0,volumeCapPct:1};
    if(i%3===0)account.orders=[{secid:ids[10],side:'buy',status:'pending',shares:600,limitPrice:10}];
    const topUp=X.measure(account,{equity:account.cash},rules.minExposurePct);
    const result=E.plan({account,quotes,q,side:'buy',cfg:{fees:dayFees,trading},rules,day,ratio:.1,
      budget,cap,topUp,prediction:{...model(),cycle:{...model().cycle,room:10}}});
    const offer=L.roundToTick(L.slippagePrice(price,'buy',dayFees),secid);
    const cash=Math.min(budget,account.cash-L.frozenOf(account,dayFees).cash);
    let best=0,reached=false;
    for(let n=min;n<=Math.floor(cash/offer);n+=step){
      if(trading.volumeCap&&n>Math.floor(q.amount*.01/price))break;
      const paid=L.buyCostOf(offer*n,dayFees,secid),value=n*price;
      if(paid>cash+.00001||value>(account.cash-paid+value)*Math.min(industryPct,cap)/100+.005)break;
      best=n;
      if(value+.005>=(L.round2(account.cash-paid)+value)*rules.minExposurePct/100){reached=true;break;}
    }
    assert.equal(result.order?.shares??0,best,secid+' #'+i+' '+(result.reason||''));
    if(!best)blocked++;else if(reached)exact++;else partial++;
  }
  assert.ok(exact>0&&partial>0&&blocked>0);
});
