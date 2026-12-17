import test from 'node:test';
import assert from 'node:assert/strict';
import conditional from '../lib/quant/conditional.js';
import ensemble from '../lib/quant/ensemble.js';
import {FACTOR_KEYS,QUANT_MODEL_VERSION} from '../lib/quant/factors.js';
import {pick} from '../scripts/quant-benchmark.mjs';
import {walkForward} from '../lib/quant/model.js';
const day=i=>new Date(Date.UTC(2023,0,1+i)).toISOString().slice(0,10);
function features(atr,ret,nav=false) {
  const fields={atrPct:atr,ret1Atr:ret,volShift:1,shock:0.5,volRatio:nav?null:1};
  return FACTOR_KEYS.map(k=>k in fields?fields[k]:0);
}
const rows=Array.from({length:100},(_,i)=>[0,1,2].map(code=>({
  date:day(i),nextDate:day(i+(code===1?3:1)),x:features(1+(i%4)/2,i%2-0.5,code===2),
  code:String(code),y:(i+code)%3,
}))).flat();
const base=[0.37,0.25,0.38];

test('q5 场内和场外分别估计震荡概率，波动越高震荡概率越低，极端输入仍是合法概率',()=>{
  assert.equal(QUANT_MODEL_VERSION,'q5');
  const model=conditional.fit(rows);
  assert.equal(model.fits.traded.n,200);
  assert.equal(model.fits.nav.n,100);
  for (const nav of [false,true]) {
    const p=(atr,ret)=>conditional.predict(model,features(atr,ret,nav),base,base);
    assert.ok(p(0.5,0)[1]>p(2,0)[1]);
    assert.deepEqual(p(2,-2),p(2,-1e7));
    assert.ok(p(1,-1)[0]>p(1,1)[0]);
    for(const q of [p(100,100),p(.0001,-40)]) {
      assert.ok(q.every(n=>n>=0&&n<=1));
      assert.ok(Math.abs(q.reduce((a,b)=>a+b,0)-1)<1e-12);
    }
  }
});

test('因子不足、阈值不对称、短窗口或缺类时保留原模型，缺失值不按零处理',()=>{
  const model=conditional.fit(rows);
  for (const invalid of [null,NaN,0,-2,Infinity]) assert.deepEqual(conditional.predict(model,features(invalid,1),base,base),base);
  assert.equal(conditional.fit(rows.slice(0,24)),null);
  assert.equal(conditional.fit(rows.map(r=>({...r,asymmetric:true}))),null);
  assert.equal(conditional.fit(rows.filter(r=>r.y!==2)),null);
  assert.equal(conditional.fit(rows.map((r,i)=>i%3?r:{...r,x:[]})),null);
  const old=ensemble.train(rows,{adaptive:false});
  const result=ensemble.predict(old,rows[0].x,'0');
  assert.deepEqual(result.q4,result.p);
  assert.equal(result.adjusted,false);
});

test('同一前推折比较 q4 与 q5，不读取验证日之后才公布的结果',()=>{
  const run=(s,adaptive)=>walkForward(s,{folds:4,k:3,fitFold:r=>ensemble.train(r,{adaptive}),predictFold:ensemble.predict}).predictions;
  const a=run(rows,true),before=run(rows,false);
  const damaged=run(rows.map(r=>r.nextDate>=day(25)?{...r,y:(r.y+1)%3}:r),true);
  assert.ok(a.every(r=>r.knownBy<r.date));
  // 第一折只有 24 个场外样本，不能拿场内参数填充。后续样本充足再启用。
  assert.ok(a.every(r=>r.adjusted===(r.date>=day(50) || r.code!=='2')));
  assert.deepEqual(a.map(r=>r.q4),before.map(r=>r.p));
  const first=s=>s.filter(r=>r.date<day(50)).map(r=>r.p);
  assert.deepEqual(first(a),first(damaged));
  const diag=ensemble.diagnostics(a);
  assert.equal(diag.adjusted,a.length-25);
  assert.equal(diag.accuracyInterval.days,75);
  assert.ok(diag.paired.q4.low<=diag.paired.q4.high);
  const model=ensemble.train(rows);
  assert.deepEqual(ensemble.predict(model,rows[0].x,'0'),ensemble.predict(JSON.parse(JSON.stringify(model)),rows[0].x,'0'));
});
test('四组共 52 只 ETF，确认组与以往样本没有代码重叠',()=>{
  const ids=['development','holdout','audit','confirmation'].flatMap(k=>pick(k).flat());
  assert.equal(ids.length,52);
  assert.equal(new Set(ids).size,52);
});

test('逐只检查只统计当日留存的估值，不跨越未公布的首个标签，也不补齐组合日期', async()=>{
  const {default:quant}=await import('../src/services/strategy-quant.js');
  const history={dates:[day(2)],asOf:day(5),openObservations:new Map([
    ['A',new Map([[day(0),{observed:true,navDate:day(0)}],[day(1),{observed:false}],
      [day(2),{observed:true}],[day(4),{observed:true}],[day(6),{observed:true}]])],
    ['B',new Map([[day(2),{observed:true}]])],
  ]),navByCode:new Map([
    ['A',new Map([[day(1),{pct:0}],[day(3),{pct:0.4,knownDate:day(7)}],[day(4),{pct:-1}],[day(5),{pct:-0.3}]])],
    ['B',new Map([[day(4),{pct:0.3}]])],
  ])};
  const copy=structuredClone(history);
  const result=quant.estimateCoverage(history);
  assert.deepEqual(result.counts,{up:1,flat:1,down:1});
  assert.equal(result.days,3);
  assert.equal(result.paired,3);
  assert.deepEqual(result.funds.map(f=>[f.code,f.observed,f.paired,f.unknownNavDate]),[['B',1,1,1],['A',3,2,2]]);
  assert.deepEqual(history,copy);
  assert.equal(quant.estimateCoverage({}),null);
});
test('旧模型保留自动训练选择，清除不兼容的比较与样本统计',async()=>{
  const {default:quant}=await import('../src/services/strategy-quant.js');
  const out=quant.clampQuantConfig({enabled:true,autoTrain:true,trainedAt:1,days:120,usable:true,
    model:{version:'q2'},compare:{method:'walk-forward'},metrics:{},live:{},factors:[{}],sample:{rows:785}});
  assert.equal(out.autoTrain,true);
  assert.equal(out.trainedAt,0);
  assert.equal(out.usable,false);
  for(const k of ['metrics','model','sample','live','compare'])assert.equal(out[k],null);
  assert.deepEqual(out.factors,[]);
});
