import assert from 'node:assert/strict';
import test from 'node:test';
import B from '../lib/quant/stock-breadth.js';
import M from '../lib/quant/stock-model.js';
import Multi from '../lib/quant/stock-multi.js';
import BT from '../src/services/paper-backtest.js';
import D from '../src/services/stock-diagnostics.js';
import S from '../src/services/stock-strategy.js';
import Q from '../src/services/paper-quant.js';
import L from '../src/services/paper-ledger.js';
import Training from '../src/services/stock-training.js';
import Evidence from '../src/services/stock-evidence.js';
import {sample, minuteBars, market, id, at, rules as adaptive} from './helpers/adaptive-stock.mjs';

const rules=Q.settings({...adaptive,engine:'breadth'});
const prior=S.previousRules(rules);
function basket(count=10) {
  const input=sample(390);
  input.stocks=Array.from({length:count},(_,i)=>({...structuredClone(input.stocks[0]),secid:'1.'+(600001+i)}));
  input.rules=rules;
  input.cfg.trading={volumeCap:true,volumeCapPct:1,slippageScale:true};
  return input;
}
const fixture=basket();
const daily=BT.prepare(fixture);
const predictions=daily.series[0].samples;
const idx=23;
const point=predictions[idx].prediction;
const day=predictions[idx].signalDay;
const previous=daily.dates[idx-2];

test('增强版是独立可选的引擎，老参数和版本分离',()=>{
  assert.equal(S.version(rules),B.VERSION);
  assert.equal(S.version(prior),Multi.VERSION);
  assert.equal(S.version(S.previousRules(prior)),M.VERSION);
  assert.deepEqual(Q.settings(Q.DEFAULTS),Q.DEFAULTS);
  assert.throws(()=>Q.settings({...rules,engine:'other'}),e=>e.status===400);
  assert.throws(()=>Q.settings({...rules,exposurePct:101}),e=>e.status===400);
  assert.throws(()=>Q.settings({...rules,allowed:true}),e=>e.status===400);
  assert.throws(()=>BT.run({...fixture,optimize:true}),/不参与/);
});

test('收盘信号只读当日及更早行情，次日停牌、未来除权与名单变化不会改写广度或验证结果',()=>{
  assert.equal(point.ready,true);
  assert.equal(point.quality.n,M.TEST);
  assert.equal(point.through,previous);
  assert.equal(point.quality.through,previous);
  assert.equal(point.breadth.n,10);
  const x=basket();
  const next=daily.dates[idx];
  x.stocks[1].bars=x.stocks[1].bars.filter(b=>b.d!==next);
  x.events=[{id:'future',secid:id,recordDate:day,exDate:next,cashPerShare:.1,shareRatio:0}];
  for (const b of x.index.filter(b=>b.d>day)) b.c=b.h;
  x.snapshots=[{date:x.index[0].d,items:x.stocks},{date:next,items:x.stocks.slice(0,4)}];
  const result=BT.prepare(x);
  const same=result.series[0].samples[idx];
  assert.deepEqual(same.prediction,point);
  assert.equal(same.outcome,undefined);
  assert.ok(same.exDate);
  assert.equal(result.series[1].samples[idx].bar,undefined);
  assert.deepEqual(result.series[1].samples[idx].prediction,point);
  assert.equal(result.series[0].samples[idx+1].prediction.ready,false);
  const later=result.series[0].samples[idx+3].prediction;
  assert.equal(later.breadth.size,4);
  assert.equal(later.breadth.sufficient,false);
  assert.equal(later.breadth.effect,0);
  assert.ok(later.quality.n<point.quality.n);
});

test('广度在半数且至少十只有效时才生效，未来标签与过期行情不能影响方向',()=>{
  const inputs=Array(10).fill({above:true,positive:true,surge:true});
  assert.equal(B.breadth(inputs,20).sufficient,true);
  assert.equal(B.breadth(inputs,21).effect,0);
  assert.equal(B.breadth(inputs.slice(0,9),9).sufficient,false);
  assert.equal(B.breadth([],0).effect,0);
  const p=predictions[idx].previousPrediction;
  const input={day,own:.5,parts:[],rising:5};
  assert.equal(B.forecast(p,input,point.breadth,{...point.quality,through:day}).ready,false);
  assert.equal(B.forecast({...p,through:day},input,point.breadth,point.quality).ready,false);
  assert.equal(B.forecast(p,{...input,day:previous},point.breadth,point.quality).ready,false);
  assert.equal(B.forecast(p,input,point.breadth,{...point.quality,passed:false}).cycle.tilt,0);
});

test('风险触线、指数压力、价格、追涨、回撤和样本保护优先，仓位上限不会因广度放大',()=>{
  const full={...point,market:{active:true,stress:false},volPct:2,up:.6,
    cycle:{...point.cycle,price:10,r20:4,r60:3,ma20:1,room:1},
    breadth:{...point.breadth,n:10,size:10,above:5,rising:6,sufficient:true}};
  const decide=(patch={},args={})=>S.decide({rules,prediction:{...full,...patch},held:false,score:70,risk:{current:0},...args});
  const group=(rising,above)=>({breadth:{...full.breadth,rising,above}});
  assert.equal(decide().budgetPct,5);
  assert.equal(decide({}, {rules:{...rules,exposurePct:15}}).cap,15);
  assert.equal(decide(group(5,5)).budgetPct,1.25);
  assert.equal(decide(group(5,5)).cap,25);
  assert.equal(decide({...group(5,5),up:.47}).blocked,true);
  assert.equal(decide({...group(5,5),market:{active:false,stress:false}}).side,'buy');
  assert.equal(decide({...group(6,4),market:{active:false,stress:false}}).blocked,true);
  for (const patch of [group(4,3),group(6,11),{breadth:null},{volPct:0},{up:NaN},{version:Multi.VERSION},
    {market:{active:true,stress:true}},{quality:{n:29}},{samples:M.MIN_TRAIN-1},
    ...[{price:1.99},{r20:10},{r60:10},{room:.09}].map(c=>({cycle:{...full.cycle,...c}}))]) {
    assert.ok(decide(patch).blocked,JSON.stringify(patch));
  }
  for(const risk of [null,{},{current:NaN},{current:1,haltedAt:1}]) assert.ok(decide({},{risk}).blocked);
  assert.equal(decide({},{risk:{current:5}}).budgetPct,2);
  for(const change of [-5,12])assert.equal(decide({ready:false},{held:true,change}).side,'sell');
  assert.equal(decide({cycle:{...full.cycle,ma20:-1}},{risk:{current:5},held:true,change:0}).side,'sell');
  assert.equal(decide(group(4,4),{held:true,change:0}).side,'sell');
});

test('预热线程与收盘回放使用相同信息，账户间不共享广度或观测记录',async()=>{
  const {histories,quotes}=market(fixture,day);
  for(const s of fixture.stocks) {
    quotes.set(s.secid,{...quotes.get(id),secid:s.secid,code:s.secid.slice(2)});
    histories.set(s.secid,histories.get(id));
  }
  const models=await Training.compute({day,market:histories.get(M.INDEX),holidays:[],corporate:[],
    stocks:fixture.stocks.map(s=>({secid:s.secid,history:histories.get(s.secid),limit:.1,enhanced:true}))});
  assert.equal(models.size,10);
  assert.equal(models.get(id).breadth.days.at(-1),previous);
  const snapshot=structuredClone(models.get(id).breadth);
  const scan=watch=>{
    const account=L.normalizeAccount(null,{globalInitial:fixture.principal});
    account.adminAuto={enabled:true,rules};
    return Q.evaluate({account,watch,quotes,histories,models,cfg:fixture.cfg,now:at(day),holidays:[],
      limitRatio:()=>.1}).rows;
  };
  const rows=scan([...fixture.stocks,fixture.stocks[0]]);
  assert.equal(rows.length,10);
  assert.equal(rows[0].previousUp,predictions[idx].previousPrediction.up);
  for (const f of ['up','version','breadth','quality','cycle','through']) assert.deepEqual(rows[0].prediction[f],point[f],f);
  for(const f of ['input','check','previousPrediction'])assert.ok(!(f in rows[0]));
  const other=scan(fixture.stocks.slice(0,9));
  assert.equal(other[0].prediction.breadth.n,9);
  assert.equal(other[0].prediction.breadth.sufficient,false);
  assert.deepEqual(models.get(id).breadth,snapshot);
  assert.deepEqual(scan(fixture.stocks)[0].prediction,rows[0].prediction);
  const state=Evidence.advance(null,{day,rows,histories,holidays:[],corporate:[],rules});
  assert.equal(state.pending.length,1);
  assert.equal(state.pending[0].items.length,10);
  assert.ok(state.pending[0].items.every(s=>s.previousUp===rows[0].previousUp));
  assert.equal(Evidence.summary(state,Multi.VERSION),null);
  assert.equal(Evidence.summary(state,B.VERSION).pending,10);
  quotes.delete(M.INDEX);
  assert.equal(scan(fixture.stocks)[0].prediction.ready,false);
});

test('同一次回测中的原多周期和原评分与单独回放一致，成交摩擦从实际成交价拆解',()=>{
  const result=BT.run(fixture);
  const solo=BT.run({...fixture,rules:prior});
  const control=BT.run({...fixture,rules:Q.DEFAULTS});
  assert.deepEqual(result.previous,solo.strategy);
  assert.deepEqual(result.control,control.strategy);
  assert.equal(result.model.version,B.VERSION);
  assert.equal(result.validation.previous.wins,solo.validation.wins);
  assert.equal(result.validation.windows.length,3);
  for (const [i,w] of result.validation.windows.entries()) {
    assert.deepEqual(w.previous,solo.validation.windows[i].candidate);
    assert.deepEqual(w.previousIssues,solo.validation.windows[i].issues);
    assert.equal(w.passed,!w.issues.length);
  }
  assert.ok(result.strategy.sells>0);
  const {fills,strategy}=result;
  for (const f of fills) {
    assert.ok(f.day>f.signalDay);
    assert.equal(f.prediction.version,B.VERSION);
    if(f.side==='buy')assert.ok(f.price*f.shares+f.fee<=fixture.principal*f.budgetPct/100+1);
    assert.equal(L.round2((f.price-f.mid)*f.shares*(f.side==='buy'?1:-1)),L.round2(f.slippage+f.impact));
  }
  const sum=f=>L.round2(fills.reduce((s,row)=>s+row[f],0));
  assert.equal(sum('fee'),strategy.fees);
  assert.equal(sum('slippage'),strategy.costs.slippage);
  assert.equal(sum('impact'),strategy.costs.impact);
  assert.ok(strategy.costs.slippage>0);
  assert.ok(result.stress.every(s=>s.previous&&s.control));
  assert.equal(result.liquidity,undefined);
  const trace=D.executionTrace(fixture.cfg.fees);
  const order={side:'buy',secid:id,price:20.03,shares:200,bps:15};
  assert.deepEqual(trace.fill(order,20),{mid:20,bps:15,slippage:2,impact:4});
  trace.missing(id,day);
  trace.missing(id,day);
  const missing=trace.result();
  assert.equal(missing.missingQuotes[0].days,1);
  const normal={sells:3,pct:1,mdd:2,missingDays:0};
  const issues=D.validationIssues(41,normal,{...normal,...missing,missingDays:1},true);
  assert.match(issues.join(),/对照持仓缺价 1 日.*600001/);
  assert.match(issues.join(),/收益未超过/);
});

test('只给登记日有持仓的股票入账，滑点、分红、送转和冲击各记一次',()=>{
  const initial=BT.simulate(daily,rules,0,120,{details:true});
  const first=initial.fills[0];
  const exDate=daily.dates[daily.dates.indexOf(first.day)+1];
  const event={id:'payout',exDate,recordDate:first.day,secid:first.secid,cashPerShare:.1,shareRatio:2};
  const report=BT.run({...fixture,events:[event]});
  const c=report.strategy.costs;
  assert.equal(c.distributions,1);
  assert.equal(c.cashDividend,L.round2(first.shares*.1));
  assert.equal(c.bonusShares,Math.floor(first.shares*.2));
  assert.ok(!report.fills.some(f=>f.secid===first.secid&&f.day===exDate));
  const noHold=BT.run({...fixture,events:[{...event,recordDate:daily.dates[0],exDate:daily.dates[1]}]});
  assert.equal(noHold.strategy.costs.distributions,0);
  assert.equal(noHold.strategy.costs.cashDividend,0);
  assert.equal(report.attribution,null);
});

test('同一时点合并分时广度，收盘后的行情不会改变前一根信号，旧多周期保持独立',()=>{
  const x=basket();
  x.interval='5m';x.days=10;
  x.minutes=minuteBars(x.index);
  for(const s of x.stocks)s.minutes=minuteBars(s.bars);
  const a=BT.run(x);
  const b=BT.run({...x,rules:prior});
  assert.equal(a.model.version,B.VERSION);
  assert.equal(a.model.ready,100);
  assert.deepEqual(a.previous,b.strategy);
  assert.deepEqual(a.control,b.control);
  assert.ok(a.model.preview.every(v=>v.prediction.breadth.n===10));
  const before=BT.prepare(x).series[0].samples[1].points[2];
  assert.equal(before.prediction.breadth.n,10);
  assert.equal(before.previousPrediction.version,Multi.VERSION);
  assert.ok(!('input' in before));
  for(const s of x.stocks)for(const p of s.minutes.slice(60))p.c=p.h;
  for(const p of x.minutes.slice(60))p.c=p.l;
  assert.deepEqual(BT.prepare(x).series[0].samples[1].points[2],before);
});
