import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Sweep from '../src/services/paper-sweep.js';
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

test('隔离 SQLite 服务先拒绝 14:57 行情，入账后复查并更正一次，不产生额外模拟成交',async t=>{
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
      advance=(time,quoted,price)=>writeFileSync(join(work,'closing-fixture.json'),
        JSON.stringify({now:at(time),quoteAt:at(quoted),price}));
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
});
