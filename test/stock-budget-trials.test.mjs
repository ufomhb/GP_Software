import test from 'node:test';
import assert from 'node:assert/strict';
import {sample} from './helpers/adaptive-stock.mjs';
import Trial from '../src/services/stock-budget-trials.js';
import BT from '../src/services/paper-backtest.js';
import Research from '../src/services/paper-research.js';

test('趋势预算按表单风控独立重放，完整同档结果与单独回测一致，固定对照保留表单',async()=>{
  const x=sample(490);
  x.rules={...x.rules,engine:'trend',maxBuys:1,budgetPct:2,drawdownPct:6,stopLoss:7,lossPct:1};
  x.cfg.trading={slippageScale:true,volumeCap:true,volumeCapPct:1};
  x.suspensions={from:x.index[0].d,to:x.end,records:[]};
  const saved=structuredClone(x);
  const basic=BT.run(x),before=structuredClone(basic);
  assert.equal(basic.budgetTrials,undefined);
  const trials=Trial.run(x,basic);
  assert.deepEqual(Object.keys(trials),['split','capped','fast']);
  assert.deepEqual(basic,before);
  assert.deepEqual(x,saved);
  const checked=await Research.compute({...x,budgetTrials:true});
  assert.deepEqual(checked.budgetTrials,trials);
  const {budgetTrials,...plain}=checked;
  assert.deepEqual(plain,basic);
  for(const trial of Object.values(trials)){
    const report=BT.run({...x,rules:{...x.rules,...trial.settings}});
    for(const [arm,key]of Object.entries({trend:'strategy',breadth:'previous',multi:'original',control:'control'})){
      const item=trial.results[arm],result=report[key];
      for(const f of ['pct','mdd','sells','buys','fees','costs','missingDays','haltedAt'])assert.deepEqual(item[f],result[f]);
    }
    for(const f of ['meanExcess','completed','passed','wins','review'])assert.deepEqual(trial.matched[f],report.validation[f]);
    const w=report.validation.windows;
    const avg=w.reduce((s,v,i)=>s+v.candidate.pct-basic.validation.windows[i].baseline.pct,0)/w.length;
    assert.ok(Math.abs(avg-trial.fixed.meanExcess)<.000051);
  }
});

test('无停牌复核时不发复核结论，短周期无滚动结论，非趋势版、分时或调参请求不可试算',()=>{
  const x=sample();
  const args={...x,rules:{...x.rules,engine:'trend'}};
  const normal=Trial.run(args,BT.run(args));
  assert.equal(normal.split.fixed.review,null);
  assert.equal(normal.capped.matched.review,null);
  for(const v of [x,{...args,interval:'5m'},{...args,optimize:true}])assert.throws(()=>Trial.run(v,{}),/日线/);
  const short={...args,days:20};
  const trial=Trial.run(short,BT.run(short));
  assert.equal(trial.fast.fixed,null);
  assert.equal(trial.fast.matched,null);
});
