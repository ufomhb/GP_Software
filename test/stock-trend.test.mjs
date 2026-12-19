import test from 'node:test';
import assert from 'node:assert/strict';
import T from '../lib/quant/stock-trend.js';
import B from '../lib/quant/stock-breadth.js';
import Multi from '../lib/quant/stock-multi.js';
import M from '../lib/quant/stock-model.js';
import BT from '../src/services/paper-backtest.js';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import S from '../src/services/stock-strategy.js';
import E from '../src/services/stock-evidence.js';
import Training from '../src/services/stock-training.js';
import {sample,minuteBars,market,id,at,rules as adaptive} from './helpers/adaptive-stock.mjs';

const rules=Q.settings({...adaptive,engine:'trend'}),previous=S.previousRules(rules);
function input() {
  const x=sample(390);
  x.rules=rules;
  x.stocks=Array.from({length:10},(_,i)=>({...structuredClone(x.stocks[0]),secid:'1.'+(600001+i)}));
  x.cfg.trading={volumeCap:true,volumeCapPct:1,slippageScale:true};
  return x;
}
const data=input(),daily=BT.prepare(data);
const examples=daily.series[0].samples;
const i=examples.findIndex((s,j)=>j>=20&&s.prediction.trend?.rising&&s.prediction.trend.effect!==0);
const {prediction:p,signalDay:day,previousPrediction:anchor}=examples[i];

test('趋势状态只使用截至信号的连续量价，非上升期不调整概率，拒绝不完整的历史',()=>{
  assert.ok(i>0);
  assert.equal(S.version(rules),T.VERSION);
  assert.equal(S.version(previous),B.VERSION);
  assert.equal(S.version(S.previousRules(previous)),Multi.VERSION);
  assert.equal(S.version(S.previousRules(S.previousRules(previous))),M.VERSION);
  assert.deepEqual(Q.settings(Q.DEFAULTS),Q.DEFAULTS);
  assert.throws(()=>BT.run({...data,optimize:true}),/不参与/);
  assert.equal(p.quality.through,daily.dates[i-2]);
  assert.equal(p.through,daily.dates[i-2]);
  assert.equal(p.trend.anchor,anchor.up);
  assert.ok(Math.abs(p.up-anchor.up-p.trend.effect)<.000002);
  for(const s of examples)if(s.prediction.ready&&!s.prediction.trend.rising){
    assert.equal(s.prediction.trend.effect,0);
    assert.equal(s.prediction.up,s.previousPrediction.up);
  }
  const m=data.index.filter(b=>b.d<=day),bars=data.stocks[0].bars.filter(b=>b.d<=day);
  const state=T.marketState(m);
  assert.ok(state.rising);
  assert.equal(T.marketState(m.slice(-20)),null);
  assert.equal(T.marketState([...m,m.at(-1)]),null);
  assert.equal(T.adjustment(state,bars.slice(-59)),null);
  assert.equal(T.adjustment(state,[...bars.slice(0,-1),{...bars.at(-1),v:0}]),null);
  assert.equal(T.snapshot({previous:day},bars.at(-1),m.at(-1)),null);
  const expected=12*bars.slice(-5).reduce((s,b)=>s+b.v,0)/bars.slice(-60).reduce((s,b)=>s+b.v,0);
  assert.ok(Math.abs(p.trend.relative-expected)<.000001);
});

test('未来停牌、下一日量价、名单与未兑现标签均不能改写已发出的判断',()=>{
  const x=input(), next=daily.dates[i];
  x.stocks[1].bars=x.stocks[1].bars.filter(b=>b.d!==next);
  x.events=[{id:'after',secid:id,recordDate:day,exDate:next,cashPerShare:.1,shareRatio:0}];
  x.snapshots=[{date:x.index[0].d,items:x.stocks},{date:next,items:x.stocks.slice(0,2)}];
  for(const b of x.index.concat(x.stocks.flatMap(s=>s.bars)))if(b.d>day){b.c=b.h;b.v*=7;}
  const after=BT.prepare(x);
  for(const s of after.series)assert.deepEqual(s.samples[i].prediction,p);
  assert.equal(after.series[0].samples[i].outcome,undefined);
  assert.equal(after.series[1].samples[i].bar,undefined);
  assert.equal(after.series[0].samples[i+3].prediction.breadth.size,2);
  const r=examples[i], raw={day,own:.5,rising:7,parts:[]}, change={day,delta:0,rising:false};
  const f=(q,v=anchor)=>T.forecast(r.originalPrediction,raw,p.breadth,q,change,v);
  assert.equal(f({...p.quality,through:day}).ready,false);
  assert.equal(f(p.quality,{...anchor,day:next}).ready,false);
  assert.equal(f(p.quality,{}).ready,false);
});

test('回调只允许谨慎预算，指数未转正收紧开仓，止损、停买、防守与急跌始终优先',()=>{
  const strong={...p,volPct:2,up:.53,trend:{...p.trend,anchor:.47,effect:.06,r20:1,rising:true},
    market:{...p.market,active:true,stress:false,ma20:1,volPct:1},
    breadth:{...p.breadth,n:10,size:10,sufficient:true,rising:5,above:6},
    cycle:{...p.cycle,r20:1,r60:1,r5:1,ma20:1,price:10,room:2}};
  const base={rules,prediction:strong,held:false,change:null,risk:{current:0},score:70};
  const go=(v={},extra={})=>S.decide({...base,prediction:{...strong,...v},...extra});
  const q=go();
  assert.equal(q.side,'buy');
  assert.equal(q.budgetPct,rules.budgetPct/4);
  assert.equal(q.cap,25);
  assert.equal(go({up:.5}).blocked,true);
  assert.equal(go({market:{...strong.market,stress:true}}).blocked,true);
  for(const patch of [{price:1.99},{r20:10},{r60:10},{room:.01}])assert.equal(go({cycle:{...strong.cycle,...patch}}).blocked,true);
  for(const risk of [null,{current:1,haltedAt:1}])assert.equal(go({},{risk}).blocked,true);
  for(const patch of [{rising:null},{effect:.12},{relative:Infinity},{anchor:-.1},{tilt:3}]) {
    assert.equal(go({trend:{...strong.trend,...patch}}).blocked,true);
  }
  const full={breadth:{...strong.breadth,rising:6}};
  assert.equal(go(full).budgetPct,rules.budgetPct);
  const damp={...full,up:.47,trend:{...strong.trend,rising:false,r20:-.1,effect:0}};
  assert.equal(go(damp).budgetPct,rules.budgetPct/4);
  const owned={held:true,change:1};
  const retreat={breadth:{...strong.breadth,rising:3,above:3}};
  assert.equal(go(retreat,owned).side,'');
  for(const change of [-rules.stopLoss,rules.takeProfit]) {
    assert.equal(S.decide({...base,...owned,change,prediction:null}).side,'sell');
    assert.equal(go(retreat,{...owned,change}).side,'sell');
  }
  assert.equal(go(retreat,{...owned,risk:{current:rules.drawdownPct/2}}).side,'sell');
  const falling={trend:damp.trend,up:.47,market:{...strong.market,ma20:-1.01}};
  assert.equal(go(falling,owned).side,'sell');
  assert.equal(go({...falling,market:{...falling.market,ma20:-.9}},owned).side,'');
});

test('同一报告的三个对照逐项等于独立回放，四方同样本比较和费用归集一致',()=>{
  const a=BT.run(data),b=BT.run({...data,rules:previous});
  assert.deepEqual(a.previous,b.strategy);
  assert.deepEqual(a.original,b.previous);
  assert.deepEqual(a.control,b.control);
  assert.deepEqual(a.entries.original,b.entries.previous);
  assert.deepEqual(a.validation.previous.wins,b.validation.wins);
  assert.deepEqual(a.validation.original.wins,b.validation.previous.wins);
  a.stress.forEach((v,i)=>assert.deepEqual(v.original,b.stress[i].previous));
  for(const [j,w] of a.validation.windows.entries()){
    assert.deepEqual(w.previous,b.validation.windows[j].candidate);
    assert.deepEqual(w.original,b.validation.windows[j].previous);
    assert.deepEqual(w.originalIssues,b.validation.windows[j].previousIssues);
  }
  const {all,rising,other}=a.model.regimes;
  assert.ok(rising.commonModel.n>0&&other.commonModel.n>0);
  assert.equal(all.commonModel.n,a.model.panel.commonModel.n);
  for(const field of ['commonModel','commonPrevious','commonOriginal','commonScore']){
    assert.equal(rising[field].n,rising.commonModel.n);
    assert.equal(rising[field].up,rising.commonModel.up);
    for(const count of ['n','hitUp','hitOther','predictedUp','up'])assert.equal(all[field][count],rising[field][count]+other[field][count]);
  }
  assert.ok(a.fills.length);
  for (const f of a.fills) {
    assert.ok(f.day>f.signalDay);
    assert.equal(f.prediction.version,T.VERSION);
    assert.equal(L.round2((f.price-f.mid)*f.shares*(f.side==='buy'?1:-1)),L.round2(f.slippage+f.impact));
  }
  for(const k of ['impact','slippage'])assert.equal(a.strategy.costs[k],L.round2(a.fills.reduce((s,f)=>s+f[k],0)));
});

test('盘中扫描与同一时点日线一致，跨账户名单和各代观测相互隔离',async()=>{
  const {histories,quotes}=market(data,day);
  for(const s of data.stocks){
    quotes.set(s.secid,{...quotes.get(id),secid:s.secid,code:s.secid.slice(2)});
    histories.set(s.secid,histories.get(id));
  }
  const models=await Training.compute({day,market:histories.get(M.INDEX),holidays:[],corporate:[],
    stocks:data.stocks.map(s=>({secid:s.secid,history:histories.get(s.secid),limit:.1,enhanced:true}))});
  const frozen=structuredClone(models.get(id).breadth);
  const scan=watch=>{
    const account=L.normalizeAccount(null,{globalInitial:data.principal});
    account.adminAuto={enabled:true,rules};
    return Q.evaluate({account,watch,quotes,histories,models,cfg:data.cfg,now:at(day),holidays:[],limitRatio:()=>.1}).rows;
  };
  const rows=scan(data.stocks);
  assert.equal(rows[0].previousUp,anchor.up);
  for(const k of ['up','version','trend','breadth','quality','cycle','through'])assert.deepEqual(rows[0].prediction[k],p[k],k);
  for(const k of ['trendChange','input','trendCheck','originalPrediction','previousPrediction'])assert.ok(!(k in rows[0]));
  assert.equal(scan(data.stocks.slice(0,9))[0].prediction.breadth.n,9);
  assert.deepEqual(models.get(id).breadth,frozen);
  const state=E.advance(null,{day,rows,histories,corporate:[],holidays:[],rules});
  assert.equal(E.summary(state,T.VERSION).pending,10);
  assert.equal(E.summary(state,B.VERSION),null);
  assert.equal(state.pending[0].items[0].previousUp,anchor.up);
  quotes.delete(M.INDEX);
  assert.equal(scan(data.stocks)[0].prediction.ready,false);
});

test('五分钟线只用已到达的快照，四方对照不共享后续成交',()=>{
  const x=input();
  x.interval='5m';x.days=10;x.minutes=minuteBars(x.index);
  for(const s of x.stocks)s.minutes=minuteBars(s.bars);
  const a=BT.run(x),b=BT.run({...x,rules:previous});
  assert.equal(a.model.version,T.VERSION);
  assert.deepEqual(a.previous,b.strategy);
  assert.deepEqual(a.original,b.previous);
  assert.deepEqual(a.control,b.control);
  assert.equal(a.validation.windows.length,0);
  assert.equal(a.model.ready,100);
  const get=()=>BT.prepare(x).series[0].samples[1].points[2];
  const before=get();
  assert.equal(before.prediction.version,T.VERSION);
  assert.equal(before.previousPrediction.version,B.VERSION);
  assert.equal(before.originalPrediction.version,Multi.VERSION);
  for(const b of x.minutes.slice(60))b.c=b.h;
  for(const s of x.stocks)for(const b of s.minutes.slice(60)){b.c=b.l;b.v*=4;}
  assert.deepEqual(get(),before);
});
