import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate } from '../src/services/fund-paper-data.js';
import { basketInWorker } from '../src/services/strategy-quant.js';
import S from '../src/services/fund-add-signal.js';
import T from '../src/services/fund-add-trial.js';
import { cutoffQuote,planAt } from './manual/fund-add-study.mjs';

const bands={addBand:.3,cutBand:.3};
const rules={addDip:1.2};
const day='2026-08-07',code='010010';
const stocks=Array.from({length:10},(_,i)=>({secid:'1.'+(600001+i),weight:5}));
const plan={code,stocks,total:50};
const market={price:99,prevClose:100,high:102,low:98};
const quotes=new Map(stocks.map(({secid},i)=>[secid,{price:i<8?98:100,prevClose:100}]));
function features(overrides={}) {
  const signals=new Map(stocks.map(({secid},i)=>[secid,{rules:i<9?-1:1,adaptive:i<3?1:0,
    multi:-1,breadth:-1,trend:-1}]));
  const input={plan,signals,quotes,market,...overrides};
  return S.basketFeatures({...input,fund:aggregate(input.plan,input.signals)});
}

test('五策略只在原覆盖和方向门槛达标后提供强度，周期投票不重复计权',()=>{
  const b=features();
  assert.ok(S.validInput(b));
  assert.ok(Math.abs(b.x[0]+1.6)<1e-8);
  assert.deepEqual(b.x.slice(1),[.8,.8,-1,.25,-.8,null,-1,-1]);
  assert.deepEqual([b.count,b.weight],[10,50]);
  assert.ok(S.isPullback({...b,x:[-1.6,...b.x.slice(1)]},1.6));
  assert.ok(!S.isPullback({...b,x:[-1.5999999,...b.x.slice(1)]},1.6));
  assert.ok(!S.isPullback(b,1.600001));
  const signals=new Map(stocks.map(({secid})=>[secid,{rules:1,multi:-1,breadth:-1,trend:1}]));
  assert.deepEqual(features({signals}).x.slice(5),[1,null,null,0]);
  for (const input of [{market:{}},{market:{...market,price:101,high:100}},
    {plan:{...plan,stocks:[...stocks,stocks[0]]}},
    {quotes:new Map([...quotes].slice(0,4))},{quotes:new Map()},
    {plan:{...plan,stocks:stocks.map(s=>({...s,weight:1})),total:10}}]){
    assert.equal(features(input),null);
  }
  for (const bad of [{version:'old'},{x:[0,1]},{count:3},{weight:14.9},{weight:24.99},{total:45},
    {x:[NaN,...b.x.slice(1)]},{x:[...b.x.slice(0,8),3]}])assert.equal(S.validInput({...b,...bad}),false);
});

const date=j=>new Date(Date.UTC(2026,0,1+j)).toISOString().slice(0,10);
function sample(days=45) {
  const b=features();
  return Array.from({length:days},(_,i)=>[1,2,3].map((j)=>({
    day:date(i),code:'01000'+j,known:date(i+2),ret:[0,.6,-1][(i+j)%3],
    basket:{...b,x:[-1.2-.01*(i%5),...b.x.slice(1)]},
  }))).flat();
}
test('训练日数、标签披露时间和三类门槛独立检查，线程只用截止日之前的特征和结果',async()=>{
  const a=sample(),before=date(43);
  const model=S.fitBasket(a,before,bands);
  assert.equal(model.days,41);
  assert.equal(model.known,date(42));
  assert.equal(model.full.samples,123);
  assert.equal(model.full.samples,model.base.samples);
  assert.equal(model.full.mean.length,9);
  assert.equal(model.base.mean.length,5);
  assert.ok(S.validModel(model,before));
  assert.ok(!S.validModel(model,date(42)));
  assert.equal(S.fitBasket([...a,a[0]],before,bands),null);
  assert.equal(S.fitBasket(sample(31),before,bands),null);
  assert.equal(S.fitBasket(a.filter(r=>r.ret!==0),before,bands),null);
  assert.equal(S.fitBasket(a.filter((r,i)=>i%3===0),before,bands),null);
  for(const r of a) if(r.known>=before){r.ret=12;r.basket.x[0]=-30;}
  assert.deepEqual(await basketInWorker(a.reverse(),before,bands),model);
  const b=features();
  const p=S.predictBasket(model,b,before,code);
  assert.ok(S.validPrediction(p,before));
  assert.equal(S.validPrediction({...p,known:before},before),false);
  assert.equal(S.validPrediction({...p,risk:!p.risk},before),false);
  assert.equal(S.validPrediction({...p,base:[1,1,-1]},before),false);
  assert.equal(S.validPrediction({...p,full:[.1,.2,.3]},before),false);
  for(const bad of [{full:{}},{version:'other'},{days:31},{known:before},{prior:[1,1,1]},
    {known:'2026-01-99'},{prior:[.5,0,.5]},
    {full:{...model.full,W:[[0],[0],[0]]}},{base:{...model.base,std:[1,1,1,1,0]}}]){
    assert.equal(S.predictBasket({...model,...bad},b,before,code),null);
  }
});

test('重建种子受名单、时点和回调参数约束，不能自报启用。实推模型过期或基线变化时不参与',()=>{
  const model=S.fitBasket(sample(),date(50),bands);
  const rows=[{code,held:true}],slotTime='14:45',key='key';
  const quant={enabled:true,autoTrain:true,days:120};
  const seed={scope:S.scope(rows,slotTime,rules,bands),model,passed:true,source:'live'};
  const select=(q,opts)=>T.modelOf({store:{quant:{...quant,...q},bands,rules},rows,slotTime,key,asOf:day,seed,...opts});
  assert.equal(select().source,'research');
  for(const opts of [{rows:[]},{slotTime:'14:30'},{seed:null},
    {store:{quant,bands,rules:{addDip:1.3}}},{store:{quant,bands:{...bands,addBand:.4},rules}}]){
    assert.equal(select(null,opts).source,'collect');
  }
  const real={model,key,days:120,asOf:day,origin:'push'};
  assert.equal(select({basket:real}).source,'live');
  for(const patch of [{key:'other'},{days:60},{asOf:'2026-07-30'},{asOf:'2026-08-08'},{origin:'research'}]){
    assert.equal(select({basket:{...real,...patch}}).source,'research');
  }
  assert.equal(select({autoTrain:false,basket:real}).source,'research');
  assert.equal(select({enabled:false,basket:real}).source,'off');
  const raw={...plan,basket:features(),forecast:{fake:true}};
  assert.equal(T.annotate([raw],select(),day,rules)[0].forecast.version,S.VERSION);
  assert.equal(T.annotate([raw],select({enabled:false}),day,rules)[0].basket,undefined);
  assert.equal(T.annotate([raw],select(),day,{addDip:4})[0].forecast,undefined);
});

test('历史分时必须截至决策时刻，不能跨缺口取数，公告当天和过期报告都不能穿透',()=>{
  const report={period:'2026-06-30',published:day,valid:true,stocks,source:code};
  assert.equal(planAt(code,[report],day),null);
  assert.ok(planAt(code,[report],'2026-08-10'));
  assert.equal(planAt(code,[report],'2026-12-20'),null);
  assert.equal(planAt(code,[report,report],'2026-08-10'),null);
  const bar={d:day,o:10,c:11,h:12,l:9,v:100};
  const previous={...bar,d:'2026-08-06'};
  const bars=['10:00','10:30','11:00','11:30','13:30','14:00','14:30','15:00'].map(t=>({...bar,t}));
  const args={day,id:'1.600001',time:'14:30',interval:30,previous,bars};
  const example=cutoffQuote(args);
  assert.equal(example.volume,700);
  assert.equal(example.price,11);
  Object.assign(bars.at(-1),{c:300,h:400,l:1,v:500});
  assert.deepEqual(cutoffQuote(args),example);
  assert.equal(cutoffQuote({...args,time:'14:45'}),null);
  assert.equal(cutoffQuote({...args,bars:bars.slice(1)}),null);
  assert.equal(cutoffQuote({...args,bars:[...bars,bars[0]]}),null);
  assert.equal(cutoffQuote({...args,previous:bar}),null);
});
