import { test } from 'node:test';
import assert from 'node:assert/strict';
import ensemble from '../lib/quant/ensemble.js';
import { walkForward } from '../lib/quant/model.js';
import { FACTOR_KEYS, QUANT_MODEL_VERSION } from '../lib/quant/factors.js';
import quant from '../src/services/strategy-quant.js';

const date = d => new Date(Date.UTC(2025,0,1+d)).toISOString().slice(0,10);
function fixture() {
  return Array.from({length:120},(_,i)=>Array.from({length:3},(_,j)=>({
    date:date(i), nextDate:date(i+(j===1?4:1)), code:String(j), y:(i+j)%3,
    x:FACTOR_KEYS.map((_,k)=>k===0 ? (i+j)%3 : k%4 ? Math.cos(i*k+j) : null)
  }))).flat();
}
const opts = {folds:4, k:3, fitFold:ensemble.train, predictFold:ensemble.predict};

test('双层前推按交易日隔离，在分界处清除迟到标签，篡改未来数据不会影响首段预测和权重', () => {
  const samples = fixture();
  const result = walkForward(samples,opts);
  assert.equal(result.folds,3);
  assert.equal(result.purged,18);
  const { windows, reference,baseline,improved,skill } = ensemble.diagnostics(result.predictions);
  assert.equal(windows.length,3);
  for (const [i,w] of windows.entries()) {
    assert.ok(w.knownBy < w.from && w.trainEnd < w.from);
    if (i>0) assert.ok(windows[i-1].to < w.from);
    assert.equal(w.n,90);
    assert.equal(w.training,90*(i+1)-6);
    assert.ok(w.blend.days < w.training);
    assert.equal(w.blend.weights.reduce((s,v)=>s+v,0),1);
    assert.ok(w.multiBrier >= 0 && w.multiBrier <= 2);
  }
  assert.equal(windows[0].blend.method,'fixed');
  assert.equal(windows[1].blend.method,'nested');
  assert.ok(improved >= 2 && skill>0 && reference.multiBrier < baseline.multiBrier);
  for (const row of result.predictions) {
    for (const p of [row.p,row.prior,row.reference]) {
      assert.ok(p.every(v=>Number.isFinite(v)&&v>=0&&v<=1));
      assert.ok(Math.abs(p.reduce((s,v)=>s+v)-1)<1e-6);
    }
  }
  const changed = samples.map(r => r.nextDate>=date(30)?{...r,y:(r.y+1)%3}:r);
  const alt = walkForward(changed,opts).predictions;
  const first = rows=>rows.slice(0,90).map(r=>[r.p,r.reference,r.prior,r.blend]);
  assert.deepEqual(first(alt),first(result.predictions));
});

test('最终模型可序列化，15 因子对照不读取扩展特征；非法概率和旧模型不启用', () => {
  const rows=fixture();
  const model=ensemble.train(rows);
  assert.equal(model.W[0].length,20);
  assert.equal(model.reference.W[0].length,15);
  const before=ensemble.predict(model,rows.at(-1).x);
  const changed=rows.at(-1).x.map((x,i)=>i<15?x:1e5);
  assert.deepEqual(ensemble.predict(model,changed).reference,before.reference);
  assert.deepEqual(ensemble.predict(JSON.parse(JSON.stringify(model)),rows.at(-1).x),before);
  for (const probabilities of [[0.8,0.1,0.9],[-0.2,0.4,0.8],[NaN,0.5,0.5],[0.5,0.5]]) {
    assert.equal(quant.predictionOf(probabilities),null);
  }
  assert.notEqual(QUANT_MODEL_VERSION,'q2');
  const old=quant.clampQuantConfig({model:{version:'q2'},usable:true,trainedAt:100});
  assert.equal(old.model,null);
  assert.equal(old.usable,false);
  assert.match(old.reason,/重新训练/);
});

test('跟踪校准限当次训练，覆盖观察和否决预测，排除回测与缺净值，保留 0% 回报', () => {
  const forecast=(pUp,pDown,evalPct,trainedAt=123)=>({quant:{pUp,pDown,trainedAt},evalPct});
  const rec={date:'2026-12-10',bands:{addBand:0.3,cutBand:0.3},eval:{
    items:[forecast(1,0,-1)],
    forecasts:[forecast(0.6,0.1,1),forecast(0.1,0.6,-1),forecast(0.1,0.1,0),
      forecast(0,1,null),forecast(1,0,1,999),forecast(-0.1,0.3,0)]
  }};
  const live=quant.liveCalibration([rec,{...rec,source:'backfill'}],{trainedAt:123});
  assert.equal(live.n,3);
  assert.equal(live.days,1);
  assert.equal(live.missing,1);
  assert.equal(live.auc,1);
  assert.equal(live.downAuc,1);
  assert.equal(live.brier,0.06);
  assert.equal(live.downBrier,0.06);
  assert.equal(quant.liveCalibration([rec],{trainedAt:456}),null);
});

test('实时预测按日期校验，上限四路，跳过过期指数、旧净值、未知涨跌和未来数据', async()=>{
  const model={...ensemble.train(fixture()),marketRequired:true,trainedAt:123};
  const bars=Array.from({length:40},(_,i)=>({d:date(i),c:100+i%7,v:20}));
  const asOf=bars.at(-1).d;
  const rows=['a','b','c','d','e','f','bad','old','future','none','stale','late','a'].map(code=>({
    code,held:true,pctDate:code==='late'?date(34):asOf,pctStale:code==='stale',decisionPct:code==='none'?null:0,
  }));
  let calls=0,max=0,running=0;
  async function barsOf(code) {
    max=Math.max(++running,max);
    calls++;
    await new Promise(resolve=>setImmediate(resolve));
    running--;
    if (code==='bad') throw new Error('retry');
    if (code==='old') return bars.slice(0,-1);
    if (code==='future') return [...bars,{d:date(40),c:999}];
    return bars;
  }
  const options={rows,barsOf,model,asOf};
  assert.equal(await quant.predictLive({...options,marketBars:bars.slice(0,-1)}),rows);
  assert.equal(calls,0);
  const out=await quant.predictLive({...options,marketBars:bars});
  assert.equal(calls,9);
  assert.equal(max,4);
  assert.deepEqual(out.map(r=>r.code),rows.map(r=>r.code));
  assert.equal(out.filter(r=>r.quant).length,7);
  assert.equal(out[0].quant.trainedAt,123);
  assert.deepEqual(out.slice(6,12),rows.slice(6,12));
  assert.equal(rows.some(r=>r.quant),false);
});

test('持仓签名不受行顺序和市价波动干扰，对代码、成本、份额变化敏感',()=>{
  const rows=[{code:'abc',shares:'10',cost:2,price:5},{code:'abc2',shares:12,cost:null}];
  const key=quant.holdingKey(rows);
  assert.equal(quant.holdingKey([rows[1],{...rows[0],price:50},{code:'abc3',shares:0}]),key);
  for (const patch of [{cost:3},{shares:11},{code:'new'}]) {
    assert.notEqual(quant.holdingKey([{...rows[0],...patch},rows[1]]),key);
  }
});

test('成组抽样按交易日配对，重复同日样本不制造虚假精度，少于 20 天隐藏区间',()=>{
  const rows=Array.from({length:40},(_,i)=>({
    date:date(i),p:i%2?[1,0,0]:[0,1,0],reference:i%2?[0,1,0]:[1,0,0],y:0,
  }));
  const a=ensemble.pairedInterval(rows);
  assert.ok(a.low<0 && a.high>0);
  assert.equal(a.delta,0);
  assert.deepEqual(ensemble.pairedInterval([...rows].reverse()),a);
  assert.deepEqual(ensemble.pairedInterval([...rows,...new Array(99).fill(rows[0])]),a);
  assert.equal(ensemble.pairedInterval(rows.slice(0,19)),null);
  const consistent=ensemble.pairedInterval(rows.map(r=>({...r,p:[1,0,0],reference:[0,1,0]})));
  assert.equal(consistent.low,2);
  assert.equal(consistent.high,2);
});

test('组合频率按训练段内单只基金样本收缩，历史和实时路径都使用本标的频率，未知标的回退组合',()=>{
  const data=fixture().map(r=>({...r,y:Number(r.code)}));
  const model=ensemble.train(data);
  assert.equal(model.blend.priorWeight,60);
  const group=model.prior;
  assert.ok(Math.abs(model.pooled['0'][0]-(120+60*group[0])/180)<1e-10);
  assert.equal(model.pooled['0'][2],group[2]/3);
  model.blend.weights=[0,0,1];
  assert.deepEqual(ensemble.predict(model,data[0].x,'0').p,model.pooled['0']);
  assert.deepEqual(ensemble.predict(model,data[0].x,'1').p,model.pooled['1']);
  assert.deepEqual(ensemble.predict(model,data[0].x,'unknown').p,model.prior);
  assert.deepEqual(ensemble.predict(JSON.parse(JSON.stringify(model)),data[0].x,'0').p,model.pooled['0']);
  const pooled=walkForward(data,{...opts,fitFold:rows=>{
    const m=ensemble.train(rows);
    m.blend.weights=[0,0,1];
    return m;
  }});
  assert.ok(pooled.predictions.every(row=>row.p[Number(row.code)]>row.prior[Number(row.code)]));
  const summary=ensemble.diagnostics(pooled.predictions);
  assert.equal(summary.fundPrior.multiBrier,summary.multiBrier);
  assert.equal(summary.paired.fundPrior.delta,0);
  assert.equal(summary.paired.fundPrior.low,0);
  assert.equal(summary.paired.fundPrior.high,0);
  const global=ensemble.train(data,{pooled:false});
  assert.equal(global.pooled,null);
  assert.equal(global.blend.priorMode,'global');
});

test('内层验证可完全退回单基金频率，只有稳定的增益才会提高技术权重', () => {
  const days = right => new Map(Array.from({ length: 25 }, (_, i) => [date(i), [{
    y: 0, full: right(i) ? [1, 0, 0] : [0, 0, 1], reference: [0, 1, 0], prior: [0.65, 0.2, 0.15],
  }]]));
  assert.deepEqual(ensemble.selectBlend(days(() => false)).weights, [0, 0, 1]);
  assert.deepEqual(ensemble.selectBlend(new Map([...days(() => true)].slice(0, 9))).weights, [0, 0, 1]);
  assert.deepEqual(ensemble.selectBlend(days(() => true)).weights, [1, 0, 0]);
  const flat = days(() => false);
  for (const rows of flat.values()) rows[0].full = rows[0].reference = rows[0].prior;
  assert.deepEqual(ensemble.selectBlend(flat).weights, [0, 0, 1]);
  const windows = walkForward(fixture(), opts);
  const diag = ensemble.diagnostics(windows.predictions);
  assert.equal(diag.funds.length, 3);
  assert.equal(diag.funds.reduce((n, f) => n + f.n, 0), windows.predictions.length);
  assert.ok(diag.funds.every(f => Number.isFinite(f.skill)));
});

test('复核日期只在交易日收盘后留足半小时才向前推进', async () => {
  const { cutDay } = await import('../scripts/quant-benchmark.mjs');
  assert.equal(cutDay(Date.parse('2026-12-17T15:29:59+08:00')), '2026-12-16');
  assert.equal(cutDay(Date.parse('2026-12-17T15:30:00+08:00')), '2026-12-17');
});
