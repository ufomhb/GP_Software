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
