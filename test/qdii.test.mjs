import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import q from '../lib/quant/qdii.js';
import fit from '../lib/quant/qdii-fit.js';
import service from '../src/services/strategy-qdii.js';
import { createStrategyLog } from '../src/services/strategy-log.js';
import { startApp, bootstrapAdmin } from './helpers/app.mjs';

const bands = {addBand:0.3,cutBand:0.3};
const profile = q.profileOf({code:'000041',name:'全球股票(QDII)人民币'});
function fixture(n=252) {
  const ds = [];
  for (let t=Date.parse('2025-01-01');ds.length<n+3;t+=86400000)
    if (new Date(t).getUTCDay()%6) ds.push(q.dayKey(t));
  const today=ds[n];
  const at=q.clock(today,'10:16');
  const quotes={};
  let seed=104;
  const random=()=>((seed=Math.imul(seed,16807)>>>0)/2**32)-0.5;
  const returns={};
  for(const k of ['cn', ...profile.keys]) {
    let close=200;
    returns[k]=ds.map(()=>random()*(profile.fx.includes(k)?0.4:5));
    quotes[k]={updatedAt:at-1000,candles:ds.map((d,i)=>({d,c:close*=1+returns[k][i]/100}))};
  }
  const full=ds.map((d,i)=>({d,c:1+i/1000,pct:0.55*returns.sp[i]+0.33*returns.nd[i]+0.11*returns.hk[i]+returns.cnh[i]+random()*0.1}));
  return {series:{profile,points:full.slice(0,n-1),quotes,at,bands},ds,n,full,today};
}
function move(series,at,points) {
  const v=structuredClone(series);
  for(const data of Object.values(v.quotes)) data.updatedAt=at-2000;
  return { ...v,at,points };
}

test('只识别场外 QDII，使用类别、跟踪指数和份额币种，不把联接基金认作场内',()=>{
  const pick=(name,extra={})=>q.profileOf({code:'000012',name,...extra});
  for(const name of ['全球精选','美元债','科技龙头','恒生科技港股通','海外精选']) assert.equal(pick(name),null);
  assert.equal(pick('标普500(QDII)',{type:'etf'}),null);
  assert.equal(pick('标普500(QDII)',{code:'513001'}),null);
  assert.equal(pick('环球精选混合(QDII)A',{code:'519696'}).group,'全球股票');
  assert.equal(pick('QDII 原油').keys.length,0);
  assert.equal(pick('标普500ETF联接',{ftype:'指数型-海外股票'}).markets[0],'sp');
  assert.equal(pick('日经225联接(QDII)').fx.includes('yen'),true);
  assert.deepEqual(pick('美国成长(QDII)美元').fx,[]);
  assert.deepEqual(pick('QDII 标普500人民币对冲').fx,[]);
  assert.equal(pick('标普500人民币未对冲(QDII)').fx.includes('cnh'),true);
  assert.equal(q.profileOf({code:'000012',name:'QDII全球'},{FCODE:'000013'}),null);
  assert.deepEqual(profile.markets,['sp','nd','hk','jp','de']);
});

test('按上一个已收盘交易日截断，美股夏令和冬令时均不碰当日日线',()=>{
  for(const d of ['2026-06-11','2026-12-17']) {
    const before=q.clock(d,'08:59')+86400000, after=before+60000;
    const row={updatedAt:before,candles:[{d,c:100}]};
    const build=()=>q.prepareMarkets(profile,{sp:row},after).sp;
    assert.ok(!build().has(d));
    row.updatedAt=after;
    assert.ok(build().has(d));
    row.candles[0].availableAt=after+1000;
    assert.ok(!build().has(d));
    row.stale=true;
    assert.equal(build(),undefined);
  }
});
test('日历排除周末、无效日期、重复日期、未到期及陈旧快照',()=>{
  const t=q.clock('2026-12-18');
  const dates=['2026-12-18','2026-12-17','2026-12-17','2026-12-13','2026-11-31','2026-12-21'];
  const data={updatedAt:t,candles:dates.map(d=>({d,c:3}))};
  assert.deepEqual(q.calendarOf(data,t),['2026-12-18']);
  assert.deepEqual(q.calendarOf({...data,stale:true},t),[]);
  assert.deepEqual(q.calendarOf({...data,updatedAt:t+1},t),[]);
});

test('三段向前验证，估算与预测目标分离，未来市场、净值和晚到标签不能进入早期训练',()=>{
  const {series,ds,n,today}=fixture();
  const base=q.analyze({...series,includeRows:true});
  assert.equal(base.ledger.length,2);
  for (const entry of base.ledger) {
    assert.equal(entry.errorBand.n,60);
    assert.ok(entry.errorBand.radius>0);
    const h=base.summary[entry.kind].history;
    assert.ok(h.errorBand.n>50 && h.errorBand.n<h.n-39);
    assert.ok(h.errorBand.coverage>0 && h.errorBand.coverage<1);
    assert.ok(h.errorBand.meanWidth>0);
  }
  assert.equal(base.ledger[0].target,ds[n-1]);
  assert.equal(base.ledger[1].target,'');
  assert.equal(base.ledger[1].base,today);
  assert.ok(base.summary.pendingNav.history.passed);
  assert.ok(base.summary.pendingNav.history.accuracy>0.87);
  for(const kind of ['pendingNav','nextNav']) {
    const {history,scored,actual}=base.summary[kind];
    assert.equal(history.windows.length,3);
    assert.equal(history.windows.reduce((sum,v)=>sum+v.n,0),history.n);
    assert.equal(actual.n,0);
    for(const f of scored) {
      assert.ok(ds.indexOf(f.trainedThrough)+5<=ds.indexOf(f.date));
      assert.ok(f.probs.every(p=>p>0&&p<=1));
      assert.ok(Math.abs(f.probs.reduce((a,b)=>a+b)-1)<2e-6);
    }
  }
  const mod=structuredClone(series);
  for(const key of profile.keys) mod.quotes[key].candles[n].c=1e6;
  mod.points.push({d:ds[n+1],c:300,pct:15});
  assert.deepEqual(q.analyze(mod).ledger,base.ledger);
  // 把一个很早的净值标记为最近才披露。发布日期前的预测不能依赖这条净值涨跌。
  mod.points[110].availableAt=q.clock(ds[212]);
  const first=q.analyze({...mod,includeRows:true});
  mod.points[110].pct=-29;
  const second=q.analyze({...mod,includeRows:true});
  for(const kind of ['pendingNav','nextNav']) {
    const filter=v=>v.summary[kind].scored.filter(r=>r.date>ds[115] && r.date<ds[212]);
    assert.deepEqual(filter(first),filter(second));
  }
});

test('晚于采集截止的正式净值和盘中同日估值不影响留存、首见时间及可用状态',()=>{
  const {series,full,n,ds}=fixture();
  const base=q.analyze(series);
  const future=[{...full[n-1],availableAt:series.at+1}, full[n]];
  const out=q.analyze({...series,points:series.points.concat(future)});
  assert.deepEqual(out,base);
  assert.equal(q.navData([{...full[n-1],availableAt:'unknown'}],series.at).dates.length,0);
  assert.equal(q.navData([{...full[n-1],availableAt:series.at}],series.at).dates[0],ds[n-1]);
  const prior=structuredClone(base);
  prior.observations.seen[ds[n-2]].at=series.at+60000;
  // 读到时钟超前的旧观测时，实时训练也不得越过预测时点。
  const retrained=q.analyze({...series,previous:{observations:prior.observations}});
  assert.ok(retrained.ledger.every(item=>item.trainedThrough<ds[n-2]));
});

test('误差带只统计当时可用的历史回放，缺少四十次时不显示，也不引入拟合误差',()=>{
  const history=Array.from({length:150},(_,i)=>({x:[0.2],y:0.15,target:String(i),absoluteError:null}));
  const forecast=()=>fit.predict(history,{x:[0.4],proxy:0.3},'pendingNav',bands).errorBand;
  assert.equal(forecast(),null);
  for (let i=0;i<39;i++) history[i].absoluteError=1;
  assert.equal(forecast(),null);
  history[39].absoluteError=5;
  assert.deepEqual(forecast(),{n:40,radius:1});
  for (let i=90;i<150;i++) history[i].absoluteError=i-89;
  assert.deepEqual(forecast(),{n:60,radius:49});
});

test('净值估算的分类若不及直接按份额换算的指数，不能只靠战胜类别频率而通过',()=>{
  const rows=Array.from({length:90},(_,i)=>{
    const label=i%3, y=label-1, predicted=i%9===0?1:label;
    return {date:'t'+i,label,y,expected:y,proxy:y+0.05,bands,prior:[0.34,0.33,0.33],
      probs:[0,1,2].map(j=>predicted===j?0.8:0.1)};
  });
  const h=fit.evaluate(rows,'pendingNav');
  assert.ok(h.accuracy>h.baseline && h.mae<h.proxyMae && h.brier<h.baselineBrier);
  assert.ok(h.accuracy<h.proxyAccuracy && !h.passed);
  assert.deepEqual(h.reasons,['方向命中率未优于参考指数']);
});

test('正式涨跌优先，不能用空值、错误日期、节假日断档或分红后价格推算',()=>{
  const {series,ds,n}=fixture();
  const target=ds[n-2],base=ds[n-3];
  function label(v) {
    const rows=[{d:base,c:29,pct:1},{d:target,c:0.1,pct:v}];
    return q.labelFor(q.navData(rows,series.at),base,target,series.at);
  }
  for(const v of [null,undefined,false,' ','--','44','Infinity']) assert.equal(label(v),null);
  assert.equal(label('0.00').y,0);
  assert.equal(label('1.22').y,1.22);
  const nav=q.navData(series.points,series.at);
  assert.equal(q.labelFor(nav,ds[n-4],target,series.at),null);
  assert.equal(fit.bucket(0.3,bands),2);
  assert.equal(fit.bucket(-0.3,bands),0);
  assert.equal(fit.bucket(-0.29,bands),1);
});

test('跨市缺收盘、外汇、净值过期、国内休市和越过留存时段均拒绝新预测',()=>{
  const {series,n,today,full}=fixture(150);
  for (const corrupt of [v=>v.quotes.jp.candles.splice(n-1,1),v=>delete v.quotes.cnh,v=>{v.quotes.cn.updatedAt-=3600000;},
    v=>{v.quotes.cn.stale=true;},v=>v.points.splice(-5),v=>v.quotes.cn.candles.splice(n,1),
    v=>{v.quotes.euro.candles[n-1].c=null;},v=>{v.quotes.sp.candles[n-1].availableAt=series.at+10;}]) {
    const v=structuredClone(series); corrupt(v);
    assert.equal(q.analyze(v).ledger.length,0);
  }
  for(const t of ['09:59','14:55','16:00']) assert.equal(q.analyze(move(series,q.clock(today,t),series.points)).ledger.length,0);
  const disclosed=q.analyze({...series,points:full.slice(0,n)});
  assert.deepEqual(disclosed.ledger.map(r=>r.kind),['nextNav']);
  assert.equal(q.analyze(fixture(65).series).ledger.length,0);
});


test('每天每个目标仅留存第一份，披露后按原阈值核对，修订不能追改成绩',()=>{
  const {series,n,full,ds,today}=fixture();
  const first=q.analyze(series);
  const altered=move(series,q.clock(today,'13:00'),series.points);
  altered.quotes.sp.candles[n-1].c*=1.04;
  const again=q.analyze({...altered,previous:first});
  assert.deepEqual(again.ledger,first.ledger);
  const sameDay=q.analyze({...altered,previous:first,bands:{addBand:2,cutBand:1}});
  assert.deepEqual(sameDay.ledger,first.ledger);
  assert.equal(sameDay.summary.pendingNav.current,null);
  const evening=move(series,q.clock(today,'20:31'),full.slice(0,n));
  const settled=q.analyze({...evening,previous:first});
  assert.equal(settled.summary.pendingNav.actual.n,1);
  assert.equal(settled.summary.nextNav.actual.n,0);
  assert.equal(settled.ledger[0].y,full[n-1].pct);
  assert.equal(settled.ledger[0].firstSeen,evening.at);
  assert.equal(settled.ledger[0].label,fit.bucket(full[n-1].pct,bands));
  const last=move(series,q.clock(ds[n+2],'20:31'),structuredClone(full));
  last.points[n-1].pct+=2;
  const after=q.analyze({...last,previous:settled});
  assert.deepEqual(after.ledger[0],settled.ledger[0]);
  assert.equal(after.ledger[1].target,ds[n+1]);
  assert.equal(after.ledger[1].y,full[n+1].pct);
  assert.equal(after.summary.nextNav.actual.n,1);
  assert.equal(after.observations.seen[ds[n-1]].revised,true);
  const late=move(series,last.at,full.filter(p=>p.d!==ds[n+1]));
  assert.equal(q.analyze({...late,previous:first}).ledger[1].status,'excluded');
  const early=move(series,last.at,structuredClone(full));
  early.points[n-1].availableAt=series.at-1;
  assert.equal(q.analyze({...early,previous:first}).ledger[0].status,'excluded');
});

function setup() {
  const {series,full,today,n,ds}=fixture(190);
  const held={code:profile.code,held:true,name:profile.name,type:'open',shares:2};
  const state={meta:{quant:{enabled:true,autoTrain:true},rules:{quantWeight:0.5}},current:held,series,write:true};
  const deps={
    currentHoldings:()=>state.current ? [state.current]:[],
    strategyStore:{loadMeta:()=>structuredClone(state.meta),saveMeta:m=>{state.meta=m;},loadRecords:()=>[]},
    nowQdii:()=>state.series.at, canWrite:()=>state.write,
    getQdiiBasic:async code=>({FCODE:code,SHORTNAME:profile.name,FTYPE:'QDII-混合'}),
    getQdiiNav:async()=>state.series.points,
    getKline:async secid=>state.series.quotes[Object.entries(q.MARKET).find(([,m])=>m[0]===secid)[0]],
    defaultRules:{quantWeight:0.5},normalizeStrategyRules:r=>r||{},
  };
  return {state,deps,series,full,today,n,ds};
}

test('独立线程、重启与读写隔离，不给前端下发内部账本或持仓成本',async()=>{
  const {state,deps,series}=setup();
  const log=createStrategyLog(deps);
  const [a,b]=await Promise.all([log.refreshQdii(),log.refreshQdii()]);
  assert.ok(a.ok);
  assert.equal(b.ok,false);
  assert.equal(a.qdii.items.length,1);
  assert.equal(a.qdii.analyticalOnly,true);
  assert.equal(a.qdii.running,false);
  assert.equal(JSON.stringify(a.qdii).includes('ledger'),false);
  assert.ok(!('funds' in a.qdii));
  const first=structuredClone(state.meta.qdii.funds[profile.code]);
  assert.equal(first.ledger.length,2);
  assert.equal(state.meta.rules.quantWeight,0.5);
  assert.equal(state.meta.quant.enabled,true);
  log.saveQuantConfig({enabled:false});
  assert.deepEqual(state.meta.qdii.funds[profile.code],first);
  const restored=createStrategyLog(deps);
  assert.equal(restored.snapshot().qdii.items.length,1);
  assert.equal(restored.getQuantModel([state.current]),null);
  state.series.at+=86400000;
  assert.equal(restored.snapshot().qdii.items[0].pendingNav.current,null);
  state.current=null;
  assert.equal(restored.snapshot().qdii.changed,true);
  assert.equal(restored.snapshot().qdii.items.length,0);
  assert.equal(series.points.length>0,true);
});

test('训练中持仓变化、失去写权限和净值源故障均不能篡改留存记录',async()=>{
  const {state,deps,series}=setup();
  const s=service.createQdiiService(deps,()=>bands);
  assert.equal((await s.refresh()).ok,true);
  const saved=structuredClone(state.meta.qdii.funds);
  delete series.quotes.cnh;
  const partial=await s.refresh();
  assert.ok(partial.qdii.partial);
  assert.match(partial.qdii.items[0].reason,/人民币/);
  assert.deepEqual(state.meta.qdii.funds,saved);
  for (const change of [()=>{state.write=false;},()=>{state.current=null;}]) {
    state.write=true;
    const altered=service.createQdiiService({...deps,getQdiiNav:async()=>{change();return series.points;}},()=>bands);
    assert.equal((await altered.refresh()).ok,false);
    assert.deepEqual(state.meta.qdii.funds,saved);
  }
});

test('完整持仓单批覆盖 30 只，超量持仓轮转且资料错误不按简称猜测，不丢掉以前的记录',async()=>{
  const held=Array.from({length:74},(_,i)=>({code:String(100000+i)}));
  const a=service.batch(held),b=service.batch(held,a.cursor),c=service.batch(held,b.cursor);
  assert.deepEqual([a.remaining,b.remaining,c.remaining,c.cursor],[44,14,0,'']);
  assert.deepEqual([...a.selected,...b.selected,...c.selected],held);
  const {state,deps}=setup();
  const svc=service.createQdiiService(deps,()=>bands);
  await svc.refresh();
  const previous=structuredClone(state.meta.qdii.funds);
  for (const raw of [null,{FCODE:'888888',FTYPE:'QDII'}, {FCODE:profile.code,SHORTNAME:profile.name,stale:true}]) {
    const fail=service.createQdiiService({...deps,getQdiiBasic:async()=>raw},()=>bands);
    const out=await fail.refresh();
    assert.equal(out.qdii.missing,1);
    assert.match(out.qdii.items[0].reason,/未核实/);
    assert.deepEqual(state.meta.qdii.funds,previous);
  }
});

test('取数和训练期间跨过留存截止时间，禁止倒签预测',async()=>{
  const {state,deps,today}=setup();
  const end=q.clock(today,'14:55');
  let i=0;
  const svc=service.createQdiiService({...deps,nowQdii:()=>++i<=2?end-100:end},()=>bands);
  const result=await svc.refresh();
  assert.equal(result.ok,false);
  assert.match(result.reason,/截止/);
  assert.equal(state.meta.qdii,undefined);
});

test('自动留存遵循双开关、分时段防重和最终写权限检查',async()=>{
  const {state,deps,series,today}=setup();
  let count=0;
  const svc=service.createQdiiService({...deps,getQdiiNav:async()=>{count++;return series.points;}},()=>bands);
  svc.tick({enabled:false,autoTrain:true});
  svc.tick({enabled:true,autoTrain:false});
  assert.equal(svc.state().running,false);
  const quant={enabled:true,autoTrain:true};
  svc.tick(quant);svc.tick(quant);
  assert.equal(svc.state().running,true);
  const ready=async()=>{for(let i=0;i<200 && svc.state().running;i++) await new Promise(r=>setTimeout(r,15));};
  await ready();
  assert.equal(count,1);
  const first=state.meta.qdii.at;
  state.series=move(series,q.clock(today,'10:48'),series.points);
  svc.tick(quant);
  assert.equal(svc.state().running,false);
  state.series=move(series,q.clock(today,'13:31'),series.points);
  svc.tick(quant);
  state.meta.quant.enabled=false;
  await ready();
  assert.equal(count,2);
  assert.equal(state.meta.qdii.at,first);
  assert.equal(state.meta.quant.enabled,false);
});

for (const mode of ['json','sqlite']) test(mode + ' 持仓策略 API 限制到管理员并要求显式确认，保存配置仍保留 QDII',async t=>{
  const app=await startApp({mode});
  t.after(()=>app.stop());
  const endpoint='/api/admin/strategy/qdii/train';
  const admin=await bootstrapAdmin(app);
  const anon=app.client();
  assert.ok([401,403].includes((await anon.post(endpoint,{confirm:true})).status));
  assert.equal((await admin.post(endpoint,{confirm:1})).status,400);
  const r=await admin.post(endpoint,{confirm:true});
  assert.equal(r.status,200);
  assert.ok(r.body.ok && r.body.qdii.at>0);
  assert.equal((await admin.post('/api/admin/strategy/quant/config',{enabled:false})).status,200);
  const after=(await admin.get('/api/admin/strategy')).body.qdii;
  assert.equal(after.at,r.body.qdii.at);
  assert.equal(after.changed,false);
  if (mode==='json') {
    const file=join(app.work,'data','strategy-log.json');
    assert.ok(existsSync(file));
    assert.equal(JSON.parse(readFileSync(file)).qdii.at,after.at);
  }
});


test('单次净值接口完整性检查，异常才使用分页备用源，保留空涨跌值',async()=>{
  const {qdiiNav}=await import('../src/services/qdii-nav.js');
  const {series}=fixture();
  const code=profile.code;
  const rows=series.points.slice(-25).reverse().map(p=>({FSRQ:p.d,DWJZ:p.c,JZZZL:p.pct}));
  rows[0].JZZZL='--';
  let fallbacks=0;
  const fallback=async(id,n)=>{fallbacks++;assert.equal(id,code);assert.equal(n,2);return rows;};
  const read=async url=>{assert.ok(url.includes('pageSize=25'));return {Datas:rows,ErrCode:0};};
  const a=await qdiiNav(code,25,read,fallback);
  assert.equal(a.at(-1).pct,'--');
  assert.equal(fallbacks,0);
  const bad=async()=>({Datas:[rows[0],...rows],ErrCode:0});
  assert.deepEqual(await qdiiNav(code,25,bad,fallback),a);
  assert.equal(fallbacks,1);
  await assert.rejects(qdiiNav('1234&&',25,read,fallback),/参数/);
});

function laggingIndex() {
  const base=setup();
  const {series,n,today}=base;
  const cn=series.quotes.cn, all=cn.candles;
  const previous=all[n-1], current={...all[n],v:200};
  cn.candles=all.slice(0,n);
  const evidence={holidays:[],candles:[previous,current].map(p=>({...p})),
    quote:{secid:'1.000001',quoteDate:today,quoteAt:series.at-4000,priceMode:'live',
      prevClose:previous.c,price:current.c,volume:1000}};
  return {...base,cn,evidence};
}

test('盘中上证日线滞后时用另一来源的真实日线和及时指数验证，仅日历变化，估算和预测值不受当日价格影响',async()=>{
  const {series,cn,evidence,n,today,deps,state}=laggingIndex();
  const before=structuredClone(cn);
  assert.equal(q.analyze(series).ledger.length,0);
  const valid=service.supplementCalendar(cn,evidence,series.at);
  assert.deepEqual(cn,before);
  assert.deepEqual(valid.candles.at(-1),{d:today,c:evidence.candles[1].c,availableAt:series.at});
  assert.equal(q.calendarOf(valid,series.at).at(-1),today);
  const compute=c=>q.analyze({...series,quotes:{...series.quotes,cn:c}});
  const a=compute(valid);
  assert.equal(a.ledger.length,2);
  evidence.quote.price*=1.03;
  evidence.candles[1].c*=1.03;
  const b=compute(service.supplementCalendar(cn,evidence,series.at));
  assert.deepEqual(a.ledger,b.ledger);
  assert.ok(a.ledger.every(e=>e.through===cn.candles[n-1].d));
  let seen=0;
  const svc=service.createQdiiService({...deps,getQdiiCalendar:async()=>{seen++;return evidence;}},()=>bands);
  const output=await svc.refresh();
  assert.equal(seen,1);
  assert.equal(output.qdii.partial,false);
  assert.equal(output.qdii.items[0].sessionProof.quoteAt,evidence.quote.quoteAt);
  assert.deepEqual(state.meta.qdii.funds[profile.code].ledger,a.ledger);
  cn.candles=valid.candles;
  await svc.refresh();
  assert.equal(seen,1);
  assert.deepEqual(state.meta.qdii.funds[profile.code].ledger,a.ledger);
});

test('拒绝过期、错指数、错昨收、停市、重复、未来与过时日历的开市补充',()=>{
  const {series,cn,evidence,today}=laggingIndex();
  const {at}=series;
  const check=(o={},base=cn)=>service.supplementCalendar(base,{...evidence,...o},at);
  assert.ok(check());
  for (const patch of [{secid:'0.000001'},{quoteDate:'2020-01-01'},{quoteAt:at-90001},{quoteAt:at+1},
    {priceMode:'prevClose'},{stale:true},{volume:0},{price:0},{prevClose:evidence.quote.prevClose+0.05}])
    assert.equal(check({quote:{...evidence.quote,...patch}}),null);
  const [last,bar]=evidence.candles;
  for (const candles of [[bar],[last,last,bar],[last,bar,bar],[last,{...bar,v:0}],
    [last,{...bar,availableAt:at+1}],[{...last,c:last.c-0.1},bar],[bar,last]])
    assert.equal(check({candles}),null);
  for (const holidays of [[today],[last.d],null]) assert.equal(check({holidays}),null);
  for (const patch of [{updatedAt:at+1},{updatedAt:at-900001},{stale:true},
    {candles:[...cn.candles,last]},{candles:[...cn.candles,{d:today,c:0}]},{candles:cn.candles.slice(0,-1)}])
    assert.equal(check({},{...cn,...patch}),null);
  for(const hh of ['09:30','12:00','14:55','20:30']){
    const t=q.clock(today,hh);
    assert.equal(service.supplementCalendar({...cn,updatedAt:t},{...evidence,quote:{...evidence.quote,quoteAt:t}},t),null);
  }
});

test('开市核对不上时只回放，每十五分钟至多重试一次，恢复后不追改当天留存',async()=>{
  const {series,deps,state,evidence}=laggingIndex();
  let attempts=0;
  const svc=service.createQdiiService({...deps,getQdiiCalendar:async()=>{
    if(++attempts===1)throw new Error('离线');
    return {...evidence,quote:{...evidence.quote,quoteAt:state.series.at-1000}};
  }},()=>bands);
  const output=await svc.refresh();
  assert.equal(output.qdii.partial,true);
  assert.equal(output.qdii.items[0].nextNav.actual.open,0);
  assert.ok(output.qdii.items[0].pendingNav.history.n>0);
  state.series=move(series,series.at+14*60000,series.points);
  svc.tick(state.meta.quant);
  assert.equal(svc.state().running,false);
  state.series=move(series,series.at+15*60000,series.points);
  svc.tick(state.meta.quant);
  assert.equal(svc.state().running,true);
  for(let i=0;i<250 && svc.state().running;i++) await new Promise(r=>setTimeout(r,15));
  assert.equal(attempts,2);
  assert.equal(state.meta.qdii.partial,false);
  const rows=structuredClone(state.meta.qdii.funds[profile.code].ledger);
  assert.equal(rows.length,2);
  state.series=move(series,series.at+31*60000,series.points);
  svc.tick(state.meta.quant);
  assert.equal(svc.state().running,false);
  await svc.refresh();
  assert.deepEqual(state.meta.qdii.funds[profile.code].ledger,rows);
});

test('旧版同一时段开市未确认的记录可以续验，换日与失去写权限仍阻断',async()=>{
  const {deps,state,evidence}=laggingIndex();
  const old=service.createQdiiService(deps,()=>bands);
  await old.refresh();
  state.meta.qdii.partial=false;
  const unchanged=structuredClone(state.meta);
  const svc=service.createQdiiService({...deps,getQdiiCalendar:async()=>{state.write=false;return evidence;}},()=>bands);
  svc.tick(state.meta.quant);
  assert.equal(svc.state().running,true);
  for(let i=0;i<250 && svc.state().running;i++) await new Promise(r=>setTimeout(r,15));
  assert.equal(state.write,false);
  assert.deepEqual(state.meta,unchanged);
  state.write=true;
  const next=service.createQdiiService({...deps,getQdiiCalendar:async()=>{
    state.series.at+=86400000;return evidence;
  }},()=>bands);
  const changed=await next.refresh();
  assert.equal(changed.ok,false);
  assert.deepEqual(state.meta,unchanged);
});
