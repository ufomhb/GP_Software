import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Sweep from '../src/services/paper-sweep.js';
import L from '../src/services/paper-ledger.js';
import A from '../src/services/paper-automation.js';
import Monitor from '../src/services/paper-quant-monitor.js';
import Insights from '../src/services/paper-insights.js';
import Risk from '../src/services/paper-risk.js';
import {bootstrapAdmin,startApp} from './helpers/app.mjs';

const day='2026-12-24', at=time=>Date.parse(day+'T'+time+'+08:00'), close=at('15:00:00');
const id='1.600001', other='0.000001';
const account=()=>({cash:8500,positions:{[id]:{shares:100,cost:9},[other]:{shares:100,cost:5}},
  equity:{'2026-12-23':10000},trades:[],capital:{events:[]}});
const prices=(change={})=>new Map([id,other].map((secid,i)=>[secid,{secid,price:i?5.01:10,
  priceMode:'live',quoteAt:close,quoteDate:day,...(i?change:{})}]));

test('全户结算要求每笔在仓股票有真实收盘报价，集合竞价、过期、昨日及未来报价不入账',()=>{
  const review=Sweep.createCloseReview(),a=account(),saved=structuredClone(a);
  const now=at('15:00:59');
  assert.equal(review.due('u',a,day,close-1),false);
  assert.equal(review.due('u',a,day,close),true);
  assert.equal(review.due('u',a,day,close+9*3600000),false);
  assert.equal(review.evaluate('u',a,day,prices(),close-1),null);
  for(const change of [{quoteAt:at('14:57:00')},{quoteAt:close-1},{quoteAt:now+1},{quoteAt:null},
    {quoteAt:NaN},{quoteAt:String(close)},{stale:true},{secid:id},{priceMode:'prevClose'},
    {price:0},{price:Infinity},{price:NaN},{quoteDate:'2026-12-23'}]){
    assert.equal(review.evaluate('u',a,day,prices(change),now),null);
  }
  const missing=prices();
  missing.delete(other);
  assert.equal(review.evaluate('u',a,day,missing,now),null);
  assert.equal(review.evaluate('u',a,day,prices(),now),10001);
  assert.deepEqual(a,saved);
  a.positions[other].shares=0;
  assert.equal(review.evaluate('u',a,day,missing,now),9500);
  a.positions={};
  assert.equal(review.evaluate('u',a,day,new Map(),now),8500);
});

test('已有快照经两轮独立报价一致才更正到分，中间缺价或新价变化重新确认，账户和交易日隔离',()=>{
  const review=Sweep.createCloseReview(),a=account(),start=at('15:02:00');
  a.equity[day]=10000.99;
  assert.equal(review.due('u',a,day,start-1),false);
  const check=(n,q=prices(),who='u')=>review.evaluate(who,a,day,q,start+n*1000);
  assert.equal(check(0),null);
  assert.equal(check(29),null);
  assert.equal(check(35,new Map()),null);
  assert.equal(check(60),null);
  assert.equal(check(120,prices({price:5.03})),null);
  assert.equal(check(180),null);
  assert.equal(check(240,prices(),'u2'),null);
  assert.equal(check(240),10001);
  assert.equal(check(300),10001,'写入失败时保留重试资格');
  a.equity[day]=10001;
  assert.equal(check(360),null);
  assert.equal(review.due('u',a,day,start+420000),false);
  assert.equal(review.due('u2',a,day,start+420000),true);
  assert.equal(Sweep.createCloseReview().due('u',a,day,start),true);
  assert.equal(review.due('u',a,'2026-12-25',start+86400000),true);
  assert.equal(a.equity['2026-12-23'],10000);
});

test('收盘后追加现金不抬高收盘权益，盘后持仓变动或入金流水不完整时保留原值',()=>{
  const a=account(),review=Sweep.createCloseReview(),now=at('15:05:00');
  a.cash+=150;
  a.capital.events=[{at:close,amount:100},{at:close+1,amount:50}];
  assert.equal(review.evaluate('u',a,day,prices(),now),10101);
  a.equity[day]=10101;
  assert.equal(review.evaluate('u',a,day,prices(),now),null);
  a.capital.events=Array.from({length:50},(_,i)=>({at:close+1+i,amount:10}));
  assert.equal(review.evaluate('v',a,day,prices(),now),null);
  assert.equal(review.evaluate('v',a,day,prices(),now+60000),null);
  a.trades=[{ts:close+1000}];
  assert.equal(review.due('v',a,day,now+120000),false);
});

test('盘后加资不重算已结算权益，次日价格不变时排行榜、量化监控和回撤均无虚假涨幅',()=>{
  const next='2026-12-25', prior='2026-12-23', total=2453033.35;
  const start={...L.normalizeAccount(null),cash:1297758.35,equity:{[prior]:2453682.72,[day]:total},
    capital:{injected:2000000,events:[{at:at('09:00:00')-2*86400000,amount:2000000}]}};
  const funded=L.applyCapitalInjection(start,{at:at('18:39:33'),amount:3000000}).account;
  const loaded={...L.normalizeAccount(funded),...A.normalizeAutomationFields(funded)};
  assert.equal(loaded.equityCloseFrom,day);
  assert.deepEqual(loaded.equity,start.equity);
  assert.equal(loaded.cash,4297758.35);
  const read=(d,at,value)=>Monitor.view({...loaded,adminAuto:{monitor:{
    day:d,version:'v',observation:false,points:[{at,equity:value,pnl:0}]}}},'v').equityChange;
  const settled=read(day,at('14:56:58'),2453085.35);
  assert.equal(settled.flow,0);assert.equal(settled.pnl,-649.37);
  const flat=total+3000000;
  const open=read(next,at('09:30:00')+86400000,flat);
  assert.equal(open.flow,3000000);assert.equal(open.pnl,0);
  const s=A.periodStats({account:loaded,totalNow:flat,todayKey:next});
  assert.equal(s.todayPct,0);
  assert.equal(s.mdd,A.periodStats({account:start,totalNow:total,todayKey:day}).mdd);
  assert.equal(A.periodStats({account:loaded,totalNow:flat+54530.33,todayKey:next}).todayPct,1);
  assert.equal(L.snapshotFromCalendar(loaded,day,flat),total);
  const audit=Insights.auditEquity(loaded,{rows:[{d:day,mv:flat}]},next);
  assert.equal(audit.different,0);assert.equal(audit.compared,1);
  const before=Risk.observe(null,total,2000000,10,close);
  const risk=Risk.observe(before,flat,5000000,10,close+86400000);
  assert.ok(Math.abs(risk.nav-before.nav)<1e-12);
  assert.equal(risk.current,0);assert.equal(risk.haltedAt,null);
});

test('旧晚间入金已在快照内，切换后按收盘时点扣款，周末、当日多笔、15:00 整和流水截断分别处理',()=>{
  const fri='2026-12-25',mon='2026-12-28';
  let a={...L.normalizeAccount(null,{globalInitial:10000}),
    equity:{'2026-12-23':15000,[day]:16000,[fri]:18000},
    capital:{injected:5000,events:[{at:at('19:00:00')-86400000,amount:5000}]}};
  assert.equal(A.periodStats({account:a,totalNow:15000,todayKey:day}).todayPct,0);
  for(const [t,v] of [[close,1000],[close+1,500],[close+2,500],[close+86400000,1000],
    [close+86400001,400],[close+2*86400000,100]]) {
    a=L.applyCapitalInjection(a,{at:t,amount:v}).account;
  }
  assert.equal(a.equityCloseFrom,day);
  assert.equal(L.snapshotFromCalendar(a,'2026-12-23',15000),15000);
  assert.equal(L.snapshotFromCalendar(a,day,17000),16000);
  assert.equal(L.snapshotFromCalendar(a,fri,18400),18000);
  assert.equal(L.capitalBetween(a,L.snapshotTime(a,day),L.snapshotTime(a,fri)),2000);
  const stats=A.periodStats({account:a,totalNow:18500,todayKey:mon});
  assert.deepEqual([stats.todayPct,stats.weekPct,stats.monthPct,stats.yearPct,stats.mdd],[0,0,0,0,0]);
  const cut={...a,capital:{events:Array.from({length:50},(_,i)=>({at:close+86400001+i,amount:1}))}};
  assert.equal(A.periodStats({account:cut,totalNow:18050,todayKey:mon}).todayPct,null);
  assert.equal(L.snapshotFromCalendar(cut,fri,18050),null);
  assert.equal(Insights.auditEquity(cut,{rows:[{d:fri,mv:18050}]},mon).estimated,1);
});

test('隔离 SQLite 服务拒绝 14:57，复核后更正一次，盘后加资次日的收益与导出不计资金流',async t=>{
  // 测试子进程使用固定交易日，价格和时间戳分开推进，不访问真实行情或账户。
  const fake=String.raw`
    const fs=require('node:fs'),Original=Date;
    const state=()=>JSON.parse(fs.readFileSync('closing-fixture.json','utf8'));
    global.Date=class extends Original{
      constructor(...args){super(...(args.length?args:[state().now]))}
      static now(){return state().now}
    };
    global.fetch=async url=>{
      if(!String(url).includes('/api/qt/ulist.np/get'))throw new Error('offline');
      const s=state();
      const diff=new URL(url).searchParams.get('secids').split(',').map(id=>({
        f13:Number(id[0]),f12:id.slice(2),f14:'模拟股票',f2:s.price,f18:100,f5:30000,
        f6:300000000,f15:105,f16:96,f17:100,f3:s.price-100,f4:s.price-100,f124:s.quoteAt/1000
      }));
      return Response.json({data:{diff}});
    };
  `;
  let advance;
  const app=await startApp({mode:'sqlite',env:{NODE_OPTIONS:'--require=./closing-ticks.cjs',
    GP_PAPER_HOURS_DISABLE:'0',GP_PAPER_CLOCK:'',GP_SWITCH_DISABLE:'1',GP_NAS_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_ROLE_FILE:''},
    beforeStart({work}){
      writeFileSync(join(work,'closing-ticks.cjs'),fake);
      advance=(time,quoted,price,offset=0)=>writeFileSync(join(work,'closing-fixture.json'),
        JSON.stringify({now:at(time)+offset,quoteAt:at(quoted)+offset,price}));
      advance('14:50:00','14:50:00',100);
    }});
  let db;
  t.after(async()=>{db?.close();await app.stop()});
  const client=await bootstrapAdmin(app);
  assert.equal((await client.post('/api/paper/trade',{secid:'1.600519',side:'buy',shares:100})).status,200);
  db=new DatabaseSync(join(app.dataDir,'gp.sqlite'),{readOnly:true});
  const read=()=>JSON.parse(db.prepare("SELECT value_json FROM user_extras WHERE key='paper'").get().value_json);
  const before=read();
  async function sweep(time,quoted,price){
    advance(time,quoted,price);
    const res=await client.post('/api/paper/sweep',{});
    assert.equal(res.status,200);
    const after=read();
    assert.deepEqual({...after,equity:before.equity},before);
    return after.equity[day];
  }
  assert.equal(await sweep('15:00:03','14:57:00',99),undefined);
  assert.equal(await sweep('15:01:03','15:00:00',100),before.cash+10000);
  assert.equal(await sweep('15:02:03','15:00:02',101),before.cash+10000);
  assert.equal(await sweep('15:03:03','15:00:03',101),before.cash+10100);
  assert.equal(await sweep('15:04:03','15:00:03',101),before.cash+10100);
  const settled=read();
  advance('18:39:33','15:00:03',101);
  const cmd={amount:3000000,batchId:'after-market'};
  const result=await client.post('/api/admin/paper/inject',cmd);
  assert.equal(result.status,200);assert.equal(result.body.users,1);
  assert.equal((await client.post('/api/admin/paper/inject',cmd)).body.duplicate,true);
  const cash=before.cash+cmd.amount;
  const funded=read();
  assert.equal(funded.cash,cash);assert.equal(funded.equityCloseFrom,day);
  assert.deepEqual(funded.equity,settled.equity);
  assert.deepEqual(funded.positions,settled.positions);
  assert.deepEqual(funded.trades,settled.trades);
  assert.equal(funded.capital.events.length,1);
  advance('15:01:03','15:00:00',101,86400000);
  assert.equal((await client.post('/api/auth/login',{username:'testadmin',password:'testpass123'})).status,200);
  assert.equal((await client.post('/api/paper/sweep',{})).status,200);
  const next=read();
  assert.deepEqual(next.equity,{[day]:before.cash+10100,'2026-12-25':cash+10100});
  assert.equal(next.equityCloseFrom,day);
  const api=await client.get('/api/paper');
  assert.equal(api.status,200);assert.equal(api.body.periods.todayPct,0);
  const csv=await client.get('/api/paper/export?type=equity');
  assert.equal(csv.status,200);
  assert.equal(csv.body.count,2);
  assert.deepEqual(csv.body.csv.trim().split('\n').at(-1).split(','),['2026-12-25',String(cash+10100),'0','0']);
});
