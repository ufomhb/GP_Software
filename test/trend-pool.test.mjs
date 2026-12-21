import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {startApp,bootstrapAdmin} from './helpers/app.mjs';
import S from '../src/services/trend-selection.js';
import Pool from '../src/services/trend-pool.js';
import Monitor from '../src/services/paper-quant-monitor.js';
import L from '../src/services/paper-ledger.js';
import { createQuantRunner } from '../src/services/paper-quant-runner.js';
import M from '../lib/quant/stock-model.js';
import Trend from '../lib/quant/stock-trend.js';
import Live from '../src/services/stock-trend-evidence.js';
import { sample, at, quote, rules, cfg } from './helpers/adaptive-stock.mjs';

const user={id:'master',primary:true,username:'模拟管理员'};
const day='2026-12-21', previous='2026-12-18', data=sample();
const stocks={source:'sina',candles:data.stocks[0].bars.slice(-M.HISTORY)};
const index={source:'sina',candles:data.index.slice(-M.HISTORY)};
function fixture() {
  const price=stocks.candles.at(-1).c;
  const rows=Array.from({length:4053},(_,i)=>{
    const code=String(i<1000?600000+i:i<2000?601000+i-1000:i<3000?300000+i-2000:
      i<4000?301000+i-3000:920000+i-4000);
    return {code,symbol:(i<2000?'sh':i<4000?'sz':'bj')+code,name:'样本'+i,open:price-.1,high:price+.1+i%7*.12,
      low:price-.2,price,pct:i%5-2,amountYi:20+i%37,turnover:3,volume:10000};
  });
  rows[1].name='*ST样本';
  rows[2].volume=0;
  rows[3].name='N新股';
  rows[4].pct=10;
  const overseas=new Map(S.BENCHMARKS.map(([id],i)=>[id,{candles:[
    {d:'2026-12-17',c:100},{d:previous,c:i<2?101:98},{d:day,c:999},
  ]}]));
  const excluded=new Set(['1.600009']);
  const params={day,previous,holidays:[],excluded,countOf:async()=>rows.length,
    pageOf:async p=>rows.slice((p-1)*100,p*100),check:()=>{},sleep:async()=>{},
    historyFor:async id=>id===M.INDEX?index:overseas.get(id)||stocks};
  return {params,rows,overseas};
}
const ready=async()=>S.collect(fixture().params);

test('沪深全市场筛选覆盖改码后的创业板股票，自选排重仍然生效', async()=>{
  const {params,rows}=fixture();
  const price=rows[2000].price;
  Object.assign(rows[2000],{code:'302132',symbol:'sz302132',name:'中航成飞',amountYi:500,turnover:3,pct:4,
    open:price-.01,high:price,low:price-.02});
  const all=await S.collect(params);
  assert.equal(all.market.eligible,3995);
  assert.equal(all.verified.has('0.302132'),true);
  const own=await S.collect({...params,excluded:new Set([...params.excluded,'0.302132'])});
  assert.equal(own.market.eligible,3994);
  assert.equal(own.verified.has('0.302132'),false);
});

test('沪深北按页核全，指数使用最近已收盘日；自选、停牌、风险股、新股和近涨停不进入新增排名', async()=>{
  const {params,rows}=fixture();
  let attempts=0;
  const a=await S.collect({...params,pageOf:p=>p===2&&!attempts++?[]:params.pageOf(p)});
  assert.equal(attempts,2);
  assert.equal(a.market.scanned,4053);
  assert.deepEqual(a.market.markets,{sh:2000,sz:2000,bj:53});
  assert.equal(a.market.active,4052);
  assert.equal(a.market.eligible,3995);
  assert.equal(a.market.verified,200);
  assert.equal(a.market.prepared,200);
  assert.equal(a.market.outside,-.5);
  assert.ok(a.market.external.every(x=>x.day===previous));
  assert.equal(a.ranked.length,130);
  assert.equal(new Set(a.ranked.map(r=>r.secid)).size,130);
  assert.equal(a.verified.size,201);
  assert.ok(!a.ranked.some(r=>params.excluded.has(r.secid)||r.secid.startsWith('0.92')));
  const future={...stocks,candles:[...stocks.candles,{d:day,c:100000}]};
  assert.deepEqual(S.refine({...a.ranked[0],score:.5},stocks,{...params,market:a.market}),
    S.refine({...a.ranked[0],score:.5},future,{...params,market:a.market}));
  assert.equal(S.refine({...a.ranked[0],price:10},stocks,{...params,market:a.market}),null);
  const sort=outside=>S.screen({rows,excluded:params.excluded,context:{indexPct:0,outside}});
  const good=sort(4),bad=sort(-4);
  assert.equal(good.market.pressure,0);
  assert.equal(bad.market.pressure,1);
  assert.notDeepEqual(good.ranked.slice(0,100).map(x=>x.secid),bad.ranked.slice(0,100).map(x=>x.secid));
  assert.deepEqual(good.ranked,sort(4).ranked);
});

test('全市场总数、分页、唯一性、行情时点和日线复核不通过时均拒绝发布',async()=>{
  const {params,rows,overseas}=fixture();
  await assert.rejects(S.collect({...params,countOf:async()=>3000}),/总数/);
  await assert.rejects(S.collect({...params,pageOf:p=>p===1?[]:params.pageOf(p)}),/缺失/);
  await assert.rejects(S.collect({...params,pageOf:p=>params.pageOf(p===2?1:p)}),/唯一性/);
  await assert.rejects(S.collect({...params,historyFor:id=>id===M.INDEX?{...index,stale:true}:params.historyFor(id)}),/沪深 300/);
  await assert.rejects(S.collect({...params,historyFor:id=>id===M.INDEX?index:overseas.get(id)||{...stocks,stale:true}}),/日线覆盖/);
  for(const h of overseas.values())h.stale=true;
  await assert.rejects(S.collect(params),/外围/);
  for(const r of rows)r.volume=0;
  assert.throws(()=>S.screen({rows,context:{},excluded:new Set()}),/有效行情/);
});

function setup(result){
  const e={user,active:true,time:at(day,'05:30'),holidays:[],stored:null,runs:0,writes:0,
    watchlist:[{secid:'1.600009'}],account:{positions:{'1.600001':{shares:100}}}};
  e.start=()=>Pool.createTrendPool({
    owner:()=>e.user,accountOf:()=>e.account,clock:()=>e.time,portfolio:()=>({watchlist:e.watchlist}),
    writable:()=>e.active,holidaysOf:()=>e.holidays,read:()=>structuredClone(e.stored),
    write:(id,r)=>{assert.equal(id,user.id);e.stored=structuredClone(r);e.writes++;},
    collect:async p=>{e.runs++;assert.ok(p.excluded.has('1.600009')&&p.excluded.has('1.600001'));
      await e.effect?.(p);return result;},
  });
  return e;
}

test('只在交易日主机盘前发布一次，重启复用，节假日、旧日和过期名单均不会进入当日扫描',async()=>{
  const result=await ready(),e=setup(result),p=e.start();
  e.time=at(previous,'05:29');await p.tick();
  e.time=at('2026-12-19','05:30');await p.tick();
  e.time=at(day,'05:30');e.holidays=[day];await p.tick();e.holidays=[];
  e.active=false;await p.tick();e.active=true;
  e.user={...user,primary:false};await p.tick();e.user=user;
  assert.equal(e.runs,0);
  assert.equal(p.info({...user,primary:false}),null);
  assert.equal(Pool.applies(user,{engine:'breadth'}),false);
  await Promise.all([p.tick(),p.tick()]);
  assert.equal(e.runs,1);
  assert.equal(e.writes,1);
  assert.equal(p.info(user).phase,'ready');
  assert.equal(e.stored.archive[0].ids.length,100);
  assert.ok(p.history(M.INDEX,day));
  const restart=e.start();await restart.tick();
  assert.equal(e.writes,1);
  assert.equal(restart.info(user).ranked.length,130);
  e.time=at('2026-12-22','09:15');await p.tick();
  assert.equal(p.info(user).phase,'missed');
  assert.equal(p.info(user).ranked.length,0);
  assert.equal(p.history(M.INDEX,'2026-12-22'),null);
  assert.equal(e.runs,1);
  assert.equal(Pool.preopen(at(day,'08:49'),[]),false);
  assert.equal(Pool.preopen(at(day,'08:50'),[]),true);
  assert.equal(Pool.preopen(at(day,'09:30'),[]),false);
  assert.equal(Pool.preopen(at(day,'09:15'),[day]),false);
});

test('失败五分钟后再试；主备切换、过时、主账号更换、存档数据被破坏均不能换仓',async()=>{
  const result=await ready(),e=setup(result),p=e.start();
  e.effect=()=>{throw new Error('缺页');};
  assert.match((await p.tick()).error,/缺页/);
  assert.equal(p.info(user).phase,'retry');
  e.time+=299999;await p.tick();assert.equal(e.runs,1);
  e.time++;e.effect=null;await p.tick();
  assert.equal(e.writes,1);
  for(const edit of [o=>o.ranked.splice(0,31),o=>o.ranked[1]=o.ranked[0],o=>o.ranked[0].name='ST坏',
    o=>o.market.scanned--,o=>o.market.external[0].day=day,o=>o.market.external[1]=null,o=>o.market.verified=149,
    o=>o.market.pressure=NaN,o=>o.previous=day,o=>o.at=e.time+1]){
    const row=structuredClone(e.stored);edit(row);
    assert.equal(Pool.valid(row,day,[],e.time),false);
  }
  for(const change of [o=>o.active=false,o=>o.user={...user,id:'replacement'},o=>o.time=at(day,'09:15')]){
    const f=setup(result);f.effect=()=>change(f);
    assert.ok((await f.start().tick()).error);
    assert.equal(f.writes,0);
  }
});

test('重复自选用候补补齐，轮换后管理原仓；清仓后再手工建仓不跟单',async()=>{
  const result=await ready();
  const [held,self,manual]=result.ranked;
  const q={secid:held.secid,price:held.price,code:held.secid.slice(2),name:held.name};
  let acc=L.applyBuy(L.normalizeAccount(null),{quote:q,shares:100,at:at(previous)}).account;
  const owned=Pool.recordFills(acc,[{...held,origin:'selected'}],acc.trades);
  assert.deepEqual(owned,{[held.secid]:1});
  acc={...L.normalizeAccount(acc),adminAuto:{poolOwned:owned}};
  assert.equal(acc.realized[held.secid],undefined);
  acc.positions[manual.secid]={shares:200};
  const pick={ranked:result.ranked.slice(1)};
  const view=Pool.scope([self,self],acc,pick);
  assert.deepEqual(view.pool,{self:1,selected:100,carried:1});
  assert.equal(view.watch.length,102);
  assert.equal(view.watch[0].origin,'watch');
  assert.equal(view.watch.at(-1).secid,held.secid);
  assert.equal(view.watch.at(-1).origin,'carry');
  assert.ok(!view.watch.some(x=>x.secid===manual.secid));
  assert.equal(Pool.scope([],acc,{ranked:[]}).watch[0].secid,held.secid);
  const sale=L.applySell(acc,{quote:q,shares:100,at:at(day),t1:true}).account;
  assert.deepEqual(Pool.recordFills(sale,[],[]),{});
  const rebuy=L.applyBuy(sale,{quote:q,shares:100,at:at(day)}).account;
  assert.equal(rebuy.realized[held.secid].rounds,2);
  assert.deepEqual(Pool.scope([],rebuy,result).watch.filter(x=>x.secid===held.secid),[]);
});

test('全户日盈亏按前收扣除区间入金，已实现与接管后的盈亏保持各自口径，估值不全不臆算',()=>{
  const version='version1', now=at(day,'14:00');
  const today={day,realized:-6800,buys:0,sells:4};
  const acc={...L.normalizeAccount(null),equity:{[previous]:250000},capital:{events:[
    {at:at(previous,'14:59'),amount:50},{at:at(previous,'15:01'),amount:1000},
    {at:at(day,'11:00'),amount:500},{at:at(day,'14:30'),amount:500},{at:at(day,'15:10'),amount:4000},
  ]},adminAuto:{days:[today],realized:today.realized,monitor:{version,observation:false,day,points:[
    {at:now,pnl:-450,equity:250600},
  ]}}};
  const v=()=>Monitor.view(acc,version);
  assert.deepEqual(v().equityChange,{previous,opening:250000,day,closed:false,end:250600,flow:1500,pnl:-900});
  assert.equal(v().history[0].cumulative,-6800);
  assert.equal(v().curve.points[0].pnl,-450);
  delete acc.adminAuto.monitor.points[0].equity;
  assert.equal(v().equityChange,null);
  acc.equity[day]=251200;
  assert.equal(v().equityChange.pnl,-800);
  assert.equal(v().equityChange.closed,true);
  assert.equal(Monitor.view(acc,'new').equityChange,null);
  acc.adminAuto.observeOnly=true;
  acc.adminAuto.monitor.observation=true;
  assert.equal(v().equityChange,null);
});

test('交易日预热 125 只不下单，盘中分批取价，两种来源同用趋势版和日内开仓上限',async()=>{
  const tradeDay='2026-09-29', watchlist=Array.from({length:25},(_,i)=>({secid:'1.'+(601000+i),name:'自选'+i}));
  const ranked=Array.from({length:130},(_,i)=>({secid:'1.'+(600001+i),name:'候选'+i,score:85-i/100}));
  const info={phase:'ready',day:tradeDay,ranked};
  const batches=[],history=[],signals=[];
  let now=at(tradeDay,'08:50'), bad=true;
  let acc={...L.normalizeAccount(null),orders:[],conditions:[],plans:[],equity:{'2026-09-28':1000000}};
  const runner=createQuantRunner({
    users:()=>[user],isAdmin:()=>true,portfolio:()=>({watchlist}),accountOf:()=>structuredClone(acc),
    save:(_user,account)=>{signals.push(account.trades.length);acc={...account,...L.normalizeAccount(account)};},
    clock:()=>now,lock:async fn=>fn(),config:()=>cfg,corporateOf:()=>[],holidaysOf:()=>[],
    limitRatio:()=>.1,writable:()=>true,trendPool:{info:()=>info},
    quotesFor:async ids=>{
      batches.push(ids);
      return ids.map(k=>({...quote(data,k,tradeDay),stale:bad&&k.startsWith('1.601')&&k!=='1.601000'}));
    },
    historyFor:async(k,depth)=>{
      history.push(k);
      const list=k===M.INDEX?data.index:data.stocks[0].bars;
      return {source:'sina',candles:list.filter(b=>b.d<tradeDay).slice(-depth)};
    },
  });
  const options={enabled:true,confirm:true,rules:{...rules,engine:'trend',maxBuys:3},observeOnly:false,version:''};
  await runner.change(user,options);
  for(let i=0;i<7;i++){
    const report=await runner.tick();
    assert.equal(report.error,'');
    now+=60000;
  }
  assert.deepEqual(signals,[0]);
  assert.equal(history.length,126);
  assert.equal(runner.status(user).pool.warmed,125);
  assert.deepEqual(batches,[]);
  now=at(tradeDay);
  await runner.tick();
  assert.deepEqual(batches.map(a=>a.length),[50,50,26]);
  assert.equal(new Set(batches.flat()).size,126);
  assert.equal(acc.trades.length,3,runner.status(user).items[25].reason);
  assert.ok(acc.trades.some(t=>t.signal.origin==='watch'));
  const selected=acc.trades.filter(t=>t.signal.origin==='selected');
  assert.equal(selected.length,2);
  assert.equal(selected[0].signal.selection.day,tradeDay);
  assert.equal(Object.keys(acc.adminAuto.poolOwned).length,2);
  assert.equal(acc.positions[selected[0].secid].lockedShares,selected[0].shares);
  now+=60000;bad=false;
  await runner.tick();
  const status=runner.live(user);
  assert.equal(acc.trades.length,3);
  assert.equal(status.eligible,125);
  assert.equal(status.model.ready,125);
  assert.equal(status.today.buys,3);
  assert.equal(status.items.filter(x=>x.origin==='selected').length,100);
  assert.equal(status.items.filter(x=>x.origin==='watch').length,25);
  const summary=runner.status(user).model.evidence;
  assert.equal(summary.origins.watch.pending,25);
  assert.equal(summary.origins.selected.pending,100);
  assert.equal(summary.origins.carry.pending,0);
  assert.ok(status.items.some(x=>/今日开仓次数已满/.test(x.reason)));
  assert.equal(status.curve.points.length,2);
  assert.equal(status.equityChange.pnl,status.curve.points.at(-1).pnl);
  assert.equal(status.pool.carried,0);
  info.ranked=[];
  assert.equal(runner.live(user).pool.carried,2);
  assert.equal(runner.live(user).items.length,27);
});

test('隔夜换榜 100 + 25 + 5，重启后优先预热落选仓，缺报不卖、补报后止损并退出范围',async()=>{
  const first='2026-09-29',next='2026-09-30';
  const roster=(code,n)=>Array.from({length:n},(_,i)=>({secid:'1.'+(code+i),name:'样本'+i,score:90-i/100}));
  const watchlist=roster(601000,25), initial=roster(600001,130), rotated=roster(603100,130);
  const history=[],batches=[];
  let date=first,hm='08:50',ranked=initial,missing='',held=new Set();
  let raw={...L.normalizeAccount(null),orders:[],conditions:[],plans:[],equity:{'2026-09-28':1000000}};
  const start=()=>createQuantRunner({
    users:()=>[user],isAdmin:()=>true,portfolio:()=>({watchlist}),clock:()=>at(date,hm),
    accountOf:()=>({...structuredClone(raw),...L.normalizeAccount(raw)}),
    save:(_,value)=>{raw=JSON.parse(JSON.stringify(value));},lock:async fn=>fn(),
    writable:()=>true,config:()=>cfg,corporateOf:()=>[],holidaysOf:()=>[],limitRatio:()=>.1,
    trendPool:{info:()=>({day:date,phase:ranked.length?'ready':'missed',ranked})},
    historyFor:async(id,depth)=>{
      history.push(id);
      const bars=id===M.INDEX?data.index:data.stocks[0].bars;
      return {source:'sina',candles:bars.filter(x=>x.d<date).slice(-depth)};
    },
    quotesFor:async ids=>{
      batches.push(ids);
      return ids.filter(id=>id!==missing).map(id=>{
        const q=quote(data,id,date,hm);
        if(date===first&&watchlist.some(w=>w.secid===id))q.stale=true;
        if(held.has(id)){
          q.price=q.low=11.30;
          q.pct=100*(q.price/q.prevClose-1);
        }
        return q;
      });
    },
  });
  let runner=start();
  const warm=async()=>{for(let i=0;i<7;i++){hm='08:5'+i;assert.equal((await runner.tick()).error,'')}};
  await runner.change(user,{enabled:true,confirm:true,observeOnly:false,version:'',
    rules:{...rules,engine:'trend',budgetPct:20,maxBuys:5,lossPct:5}});
  await warm();hm='14:40';await runner.tick();
  assert.equal(raw.trades.length,5);
  assert(raw.trades.every(t=>t.side==='buy'&&t.signal.origin==='selected'));
  assert(raw.trades.every(t=>t.signal.selection.round===1));
  held=new Set(raw.trades.map(t=>t.secid));
  assert.equal(held.size,5);
  assert.equal(runner.live(user).eligible,125);
  assert.equal(runner.live(user).pool.carried,0);
  const original=structuredClone(raw);
  date=next;hm='08:50';ranked=rotated;
  history.length=0;batches.length=0;
  runner=start();
  const verifyScope=()=>{
    const live=runner.live(user);
    assert.equal(live.eligible,130);
    assert.deepEqual(live.pool.valuationOnly,[]);
    assert.equal(live.pool.selected,100);assert.equal(live.pool.self,25);assert.equal(live.pool.carried,5);
    assert.equal(new Set(live.items.map(t=>t.secid)).size,130);
    assert.deepEqual(live.items.filter(t=>t.origin==='carry').map(t=>t.secid),[...held]);
  };
  verifyScope();
  // 主标记缺失，仍可用本轮趋势版的买入凭据恢复。读取状态不能写回账户。
  delete raw.adminAuto.poolOwned[[...held][2]];
  verifyScope();
  delete raw.adminAuto.poolOwned;
  delete raw.trades[0].signal.selection.round; // 已落盘的旧版首轮成交
  verifyScope();
  assert.equal(raw.adminAuto.poolOwned,undefined);
  ranked=initial;verifyScope(); // 隔夜持仓即使和次日排名重叠，也不能挤占新增名额
  ranked=[];assert.equal(runner.live(user).eligible,30);
  ranked=rotated;
  await warm();
  assert.equal(runner.live(user).pool.warmed,130);
  assert.deepEqual(new Set(history.slice(0,6)),new Set([M.INDEX,...held]));
  assert.equal(batches.length,0);assert.equal(raw.trades.length,5);
  hm='09:31';missing=[...held][0];
  await runner.tick();
  assert.deepEqual(batches.map(x=>x.length),[50,50,31]);
  assert.equal(new Set(batches.flat()).size,131);
  const rows=raw.adminAuto.lastScan.rows.filter(r=>r.origin==='carry');
  assert.equal(rows.length,5);
  assert.equal(rows.filter(r=>r.action==='sell'&&r.prediction?.ready&&/止损/.test(r.reason)).length,4);
  assert.match(rows.find(r=>r.secid===missing).reason,/缺报/);
  assert.equal(raw.adminAuto.daily.buys,0);
  assert.equal(runner.live(user).eligible,126);
  const scan=runner.live(user).scans[0];
  assert.deepEqual([scan.count,scan.carried,scan.carryQuoted,scan.carryReady,scan.buys,scan.sells],[130,5,4,4,0,4]);
  assert.deepEqual(raw.adminAuto.poolOwned,{[missing]:1});
  hm='09:32';missing='';
  await runner.tick();
  assert.equal(raw.trades.filter(t=>t.side==='sell'&&t.signal.origin==='carry').length,5);
  assert.deepEqual(raw.adminAuto.poolOwned,{});
  assert.equal(runner.live(user).operations.filter(t=>t.side==='sell'&&t.origin==='carry').length,5);
  assert.equal(runner.live(user).scans[0].sells,1);
  assert.equal(runner.live(user).pool.carried,0);
  assert.equal(runner.live(user).eligible,125);
  batches.length=0;hm='09:33';await runner.tick();
  assert(!batches.flat().some(id=>held.has(id)));
  assert.equal(raw.trades.filter(t=>t.side==='sell').length,5);
  // 流水截断时保留主标记，加入自选的落选仓只出现一次，移出后仍在当轮跟踪。
  raw=original;raw.trades=[];
  const one=watchlist.pop();
  watchlist.push({secid:[...held][0],name:'持仓转自选'});
  assert.equal(runner.live(user).pool.carried,4);
  assert.equal(runner.live(user).eligible,129);
  watchlist.pop();watchlist.push(one);verifyScope();
  delete raw.adminAuto.poolOwned;
  assert.equal(runner.live(user).eligible,125);
  assert.deepEqual(new Set(runner.live(user).pool.valuationOnly),held);
  assert(!runner.live(user).items.some(x=>held.has(x.secid)));
});

test('入选来源按持仓轮次恢复，部分卖出继续，清仓手动重买、其他策略与伪造凭据不能接管',()=>{
  const id='1.600001',q={secid:id,price:12,code:'600001',name:'买入样本'};
  const add=(a,when,round)=>L.applyBuy(a,{quote:q,shares:200,at:at(when),today:when,source:'quant',
    clientOrderId:'quant-'+when+'-'+id,orderId:'oq-'+when+'-'+id,
    signal:{rules:{engine:'trend'},origin:'selected',selection:{day:when,rank:5,round}}}).account;
  const sell=(a,n)=>L.applySell(a,{quote:q,shares:n,at:at(day),today:day,t1:true}).account;
  const view=a=>Pool.scope([],a,{ranked:[]}).pool.carried;
  const a=add(L.normalizeAccount(null),previous,1);
  assert.equal(view(a),1);
  for(const mutate of [t=>t.source='manual',t=>t.signal.origin='watch',t=>t.signal.rules.engine='multi',
    t=>t.signal.selection.rank=101,t=>t.signal.selection.round=2,t=>t.signal.selection.day=day,
    t=>t.orderId='',t=>t.clientOrderId='',t=>t.ts=at(day)]){
    const bad=structuredClone(a);mutate(bad.trades[0]);assert.equal(view(bad),0);
  }
  const part=sell(a,100);
  assert.equal(view(part),1);
  const flat=sell(part,100);
  assert.equal(view(flat),0);
  flat.adminAuto={poolOwned:{[id]:1}};
  const manual=L.applyBuy(flat,{quote:q,shares:100,source:'manual',at:at(day),today:day}).account;
  assert.equal(view(manual),0);
  const again=add(flat,day,2);
  assert.equal(view(again),1);
  assert.deepEqual(Pool.recordFills(again,[],[]),{[id]:2});
  delete again.trades.at(-1).signal.selection.round;
  assert.equal(view(again),0);
});

test('盘前检查仅依据已兑现的样本数量，跳过除权日和样本不足的股票并按原排名补位',async()=>{
  const {params}=fixture();
  const a=await S.collect(params);
  const [first,second]=a.ranked;
  const b=await S.collect({...params,corporate:[{secid:first.secid,exDate:day}],
    historyFor:id=>id===second.secid?{...stocks,candles:stocks.candles.slice(-180)}:params.historyFor(id)});
  assert.equal(b.market.verified,200);
  assert.equal(b.market.prepared,198);
  assert.deepEqual(b.ranked.slice(0,128),a.ranked.slice(2));
});

test('按首次判断的股票来源核对，落选后仍结算；旧记录不补标签，分批到期不重复计数',()=>{
  const signal=data.index.at(-4).d, ids=['1.600001','1.600002','1.600003','1.600004'];
  const histories=new Map([[M.INDEX,index],...ids.slice(1).map(id=>[id,stocks])]);
  const rows=ids.map((secid,i)=>({secid,quoteAt:at(signal),score:90,origin:['selected','watch','carry'][i],
    selection:i===0?{rank:2}:undefined,previousUp:.49,
    prediction:{version:Trend.VERSION,ready:true,day:signal,up:.51,base:.49,expected:.3,quality:{passed:true},trend:{rising:true}}}));
  const context={day:signal,rules:{...rules,engine:'trend'},rows,histories,corporate:[],holidays:[]};
  let book=Live.advance(null,context);
  rows[0].origin='watch';
  rows[0].selection=null;
  book=Live.advance(book,context);
  assert.equal(book.pending[0].items[0].selectionRank,2);
  const next={...context,day:data.end,rows:[]};
  book=Live.advance(book,next);
  const partial=Live.summary(book);
  assert.equal(partial.origins.selected.pending,1);
  assert.equal(partial.origins.selected.model.n,0);
  assert.equal(partial.origins.watch.model.n,1);
  assert.equal(partial.origins.carry.model.n,1);
  assert.equal(partial.panel.model.n,3);
  histories.set(ids[0],stocks);
  book=Live.advance(book,next);
  const all=Live.summary(book);
  assert.equal(all.origins.selected.pending,0);
  assert.equal(all.origins.selected.model.n,1);
  assert.equal(all.origins.selected.days,1);
  assert.equal(all.regimes.rising.model.n,4);
  assert.equal(all.panel.model.n,4);
  assert.equal(all.recent.find(x=>x.secid===ids[0]).selectionRank,2);
  assert.deepEqual(Live.advance(book,next),book);
});

test('隔离服务从全市场原始响应筛选，SQLite 保存名单，盘前只预热，开盘 125 只共同进入观察',async t=>{
  const date='2026-09-29',now=at(date,'09:31');
  const bars=a=>a.filter(b=>b.d<date).slice(-241);
  const daily=a=>bars(a).map(b=>({day:b.d,open:b.o,close:b.c,high:b.h,low:b.l,volume:b.v*100,amount:b.a}));
  const tick=id=>{
    const q=quote(data,id,date,'09:31');
    return {f13:1,f12:q.code,f14:q.name,f2:q.price,f18:q.prevClose,f5:q.volume,f6:q.amount,
      f15:q.high,f16:q.low,f17:q.open,f3:q.pct,f4:q.price-q.prevClose,f124:now/1000};
  };
  const stock=daily(data.stocks[0].bars),price=stock.at(-1).close;
  const snapshot=fixture().rows.map(r=>({...r,trade:price,open:price,high:price+.1,low:price-.15,
    pricechange:0,changepercent:r.pct,amount:r.amountYi*1e8,turnoverratio:r.turnover}));
  const input={now,ticks:{[M.INDEX]:tick(M.INDEX)},bySymbol:{sh000300:daily(data.index)},
    selection:{daily:stock,rows:snapshot,tick:tick('1.600001'),
      external:bars(data.index).slice(-5).map(b=>[b.d,b.o,b.c,b.h,b.l,b.v])}};
  let setClock;
  const app=await startApp({mode:'sqlite',env:{
    NODE_OPTIONS:'--require=./test-exchange.cjs',GP_PAPER_HOURS_DISABLE:'0',GP_LOGS_LOCAL:'1',
    GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_NAS_DISABLE:'1',GP_PAPER_CLOCK:String(now),GP_ROLE_FILE:'',
  },beforeStart({work}){
    copyFileSync(new URL('./helpers/quant-exchange.cjs',import.meta.url),join(work,'test-exchange.cjs'));
    writeFileSync(join(work,'market-fixture.json'),JSON.stringify(input));
    setClock=time=>writeFileSync(join(work,'session-clock'),String(at(date,time)));
    setClock('00:09');
  }});
  t.after(()=>app.stop());
  const admin=await bootstrapAdmin(app);
  const watchlist=Array.from({length:25},(_,i)=>({name:'原自选'+i,secid:'1.'+(603100+i)}));
  assert.equal((await admin.post('/api/portfolio',{watchlist})).status,200);
  const url='/api/admin/paper/quant',read=async()=>(await admin.get(url+'/live')).body;
  const start=await admin.post(url,{enabled:true,confirm:true,version:'',observeOnly:true,rules:{...rules,engine:'trend'}});
  assert.equal(start.status,200);
  assert.equal((await read()).pool?.phase,'waiting');
  const until=async condition=>{
    const end=Date.now()+45000;
    let x;
    while(Date.now()<end){
      await pause(250);x=await read();
      if(condition(x))return x;
      if(x.pool?.phase==='retry')break;
    }
    assert.fail(JSON.stringify([x?.pool?.phase,x?.pool?.message,x?.pool?.warmed,x?.scored,x?.error,x?.items?.[0]?.reason]));
  };
  setClock('00:10');
  const captured=await until(v=>v.pool?.phase==='captured');
  assert.equal(captured.pool.captured.scanned,4053);
  assert.equal(captured.pool.selected,0);
  assert.equal(captured.lastAt,null);
  setClock('05:30');
  const selected=await until(v=>v.pool?.phase==='ready');
  assert.equal(selected.pool.selected,100);
  assert.equal(selected.pool.market.capturedAt,at(date,'00:10'));
  assert.equal(selected.pool.market.external.length,4);
  assert.equal(selected.items.length,125);
  assert.equal(selected.lastAt,null);
  assert.equal((await admin.get('/api/portfolio')).body.watchlist.length,25);
  setClock('08:50');
  const warm=await until(v=>v.pool?.warmed===125);
  assert.equal(warm.lastAt,null);
  assert.equal(warm.operations.length,0);
  setClock('09:31');
  const active=await until(v=>v.lastAt===now);
  assert.equal(active.pool.at,selected.pool.at);
  assert.equal(active.observeOnly,true);
  assert.equal(active.today.buys,0);
  assert.equal(active.items.length,125);
  assert.equal(active.scored,125);
  assert.equal(active.model.ready,125);
  assert.equal(active.curve.points[0].pnl,null);
  assert.equal(active.curve.points[0].quoted,125);
  assert.equal(active.error,'');
});
