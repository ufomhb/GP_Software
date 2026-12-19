import test from 'node:test';
import assert from 'node:assert/strict';
import T from '../lib/quant/stock-trend.js';
import E from '../src/services/stock-evidence.js';
import Live from '../src/services/stock-trend-evidence.js';
import {sample,market,id,at,rules as old} from './helpers/adaptive-stock.mjs';

const data=sample(),rules={...old,engine:'trend'},day='2026-12-01',date='2026-12-04';
const second='0.000002',third='1.600999';
const context=(d=date)=>({rules,day:d,rows:[],histories:market(data,d).histories,holidays:[],corporate:[]});
const row=(secid,rising,d=day,score=90)=>({secid,quoteAt:at(d),score,previousUp:.45,
  prediction:{version:T.VERSION,day:d,ready:true,up:rising ? .6 : .4,base:.49,expected:.12,
    trend:{rising},quality:{passed:true}}});
const save=(rows,prior)=>Live.advance(prior,{...context(day),rows});
const restore=x=>JSON.parse(JSON.stringify(x));

test('上升期由每股首个有效预测确定。重复扫描、相反的后续信号和升级前无标签记录不会改写历史',()=>{
  const invalid=row(id,false);
  invalid.prediction.ready=false;
  const rows=[invalid,row(id,true),row(id,false),row(second,false),row(third,true,day,60)];
  const saved=save(rows);
  const before=structuredClone(saved);
  const again=save([row(id,false),row(second,true)],saved);
  assert.deepEqual(again,before);assert.deepEqual(saved,before);
  const ctx=context();
  for(const code of [second,third])ctx.histories.set(code,ctx.histories.get(id));
  const observed=Live.advance(restore(again),ctx);
  const info=Live.summary(restore(observed));
  assert.equal(info.regimes.rising.model.n,2);
  assert.equal(info.regimes.rising.commonModel.n,1);
  assert.equal(info.regimes.rising.commonModel.predictedUp,1);
  assert.equal(info.regimes.rising.commonPrevious.predictedUp,0);
  assert.equal(info.regimes.other.commonModel.n,1);
  assert.equal(info.regimes.other.commonModel.predictedUp,0);
  assert.equal(info.regimes.unclassified,0);
  assert.equal(info.recent.find(r=>r.secid===id).rising,true);
  const all=E.summary(E.advance(E.advance(null,{...context(day),rows}),ctx),T.VERSION);
  for(const key of ['all','passed','panel','comparison','uncertainty'])assert.deepEqual(info[key],all[key]);
  const past=E.advance(null,{...context(day),rows:[row(id,true)]});
  const migrated=Live.summary(Live.advance(save([row(id,false)],past),ctx));
  assert.equal(migrated.regimes.unclassified,1);
  assert.equal(migrated.regimes.rising.model.n+migrated.regimes.other.model.n,0);
  assert.equal(Live.summary({...saved,version:'older'}),null);
});

test('同日部分股票缺报后逐笔补齐，保留上次计数。除权、停牌和过期待核对分别排除',()=>{
  const ctx=context(),saved=save([row(id,true),row(second,true),row(third,false)]);
  const partial=Live.advance(saved,ctx);
  const pending=Live.summary(partial);
  assert.equal(pending.regimes.rising.commonModel.n,1);
  assert.equal(pending.regimes.rising.pending,1);
  assert.equal(pending.regimes.other.pending,1);
  assert.deepEqual(Live.advance(partial,ctx),partial);
  ctx.histories.set(second,ctx.histories.get(id));
  ctx.histories.set(third,structuredClone(ctx.histories.get(id)));
  ctx.histories.get(third).candles.find(b=>b.d==='2026-12-02').v=0;
  const all=Live.advance(restore(partial),ctx);
  assert.deepEqual(Live.summary(all),Live.summary(Live.advance(saved,ctx)));
  const {rising,other}=Live.summary(all).regimes;
  assert.equal(rising.commonModel.n,2);
  assert.equal(rising.days,1);assert.equal(rising.pending,0);
  assert.equal(other.commonModel.n,0);assert.equal(other.excluded,1);
  const ex=Live.summary(Live.advance(saved,{...ctx,corporate:[{secid:second,exDate:'2026-12-03'}]}));
  assert.equal(ex.regimes.rising.excluded,1);
  assert.equal(ex.excluded,2);
  const late=Live.summary(Live.advance(partial,{...context(),day:'2027-01-04',histories:new Map()}));
  assert.equal(late.pending,0);
  assert.equal(late.regimes.rising.excluded,1);
  assert.equal(late.regimes.other.excluded,1);
});

test('分组数量使用全部已核对记录，超出 60 条明细上限后不丢失。日期范围与总体同步滚动',()=>{
  const ctx=context();
  const rows=Array.from({length:77},(_,i)=>row('1.'+(600010+i),i%2===0));
  for(const x of rows)ctx.histories.set(x.secid,ctx.histories.get(id));
  const batch=Live.summary(Live.advance(save(rows),ctx));
  assert.equal(batch.recent.length,60);
  assert.equal(batch.regimes.rising.commonModel.n,39);
  assert.equal(batch.regimes.other.commonModel.n,38);
  let state;
  const dates=data.index.slice(-75).map(b=>b.d);
  for(const [i,d]of dates.entries()){
    const z=context(d);
    z.rows=[row(id,i<10,d)];
    state=Live.advance(state,z);
  }
  const result=Live.summary(restore(state));
  assert.equal(result.days,60);
  assert.equal(result.regimes.rising.days,0);
  assert.equal(result.regimes.other.days,60);
  assert.equal(result.regimes.other.commonModel.n,result.panel.commonModel.n);
  assert.equal(result.regimes.other.pending,result.pending);
  assert.equal(result.regimes.unclassified,0);
});
