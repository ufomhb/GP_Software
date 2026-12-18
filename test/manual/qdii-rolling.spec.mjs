// 合成日期与行情，离线验证逐日时点模型及统计口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { asOf, paired, replay } from './qdii-rolling.mjs';
import { profileOf, dayKey } from '../../lib/quant/qdii.js';

const bands={addBand:0.3,cutBand:0.3};
function sample(){
  const sessions=[];
  for(let t=Date.parse('2024-01-02');sessions.length<350;t+=86400000){
    if(new Date(t).getUTCDay()%6)sessions.push(dayKey(t));
  }
  const profile=profileOf({code:'000001',name:'合成美国标普500(QDII)美元'});
  const yieldAt=i=>(((i*17+7)%31)-15)/10;
  const quotes={};
  for(const k of ['cn',...profile.keys]){
    let c=100;
    quotes[k]={updatedAt:Date.parse(sessions.at(-1))+86400000,
      candles:sessions.map((d,i)=>({d,c:c*=1+(k==='nd'?yieldAt(3*i):yieldAt(i))/100}))};
  }
  const points=quotes.sp.candles.map((v,i)=>({...v,pct:yieldAt(i)}));
  return {source:{funds:[{profile,points}],quotes,at:quotes.cn.updatedAt},sessions,profile};
}

test('原始当天收盘、未来价格和未披露净值无法改变决策输入',()=>{
  const {source,sessions,profile}=sample();
  const i=sessions.length-9;
  const before=asOf(source,profile,sessions,i,2);
  for(const q of Object.values(source.quotes))for(const p of q.candles.slice(i))p.c*=19;
  for(const p of source.funds[0].points.slice(i-1))p.pct=-19;
  assert.deepEqual(asOf(source,profile,sessions,i,2),before);
  assert.equal(before.points.length,320);
  assert.equal(before.points.at(-1).d,sessions[i-2]);
  assert.equal(before.quotes.sp.candles.at(-1).d,sessions[i-1]);
  assert.equal(before.quotes.cn.candles.at(-1).c,before.quotes.cn.candles.at(-2).c);
  assert.throws(()=>asOf(source,profile,sessions,i,0));
});

test('相同的决策日和阈值下，提前披露只留下次日目标，最后三日仅用于核对',()=>{
  const {source}=sample();
  const late=replay(source,bands,2,5),early=replay(source,bands,1,5);
  assert.equal(late.pendingNav.retained,5);
  assert.equal(late.pendingNav.allSettled.n,5);
  assert.equal(late.pendingNav.allSettled.proxyAccuracy,1);
  // 净值与首个参考指数完全一致，即使模型全对也不能通过“优于基准”的门槛。
  assert.equal(late.pendingNav.displayed,0);
  assert.equal(late.pendingNav.displayedSettled.n,0);
  assert.equal(early.pendingNav.retained,0);
  assert.equal(early.pendingNav.skips['上期净值已披露'],5);
  for(const out of [early,late]){
    assert.equal(out.snapshots,8);
    assert.ok(out.rechecked>=5);
    assert.equal(out.nextNav.retained,5);
    assert.equal(out.nextNav.allSettled.n,5);
    assert.equal(out.nextNav.open,0);
    assert.equal(out.nextNav.windows.length,3);
  }
});

test('缺少中间净值时显示排除，并且不把缺数当成预测失败或成功',()=>{
  const {source}=sample();
  source.funds[0].points.splice(-4,1);
  const res=replay(source,bands,2,5);
  assert.ok(res.nextNav.excluded['缺少连续两期正式净值']>=1);
  assert.ok(res.nextNav.allSettled.n<res.nextNav.retained);
  assert.ok(res.nextNav.allSettled.n>0);
  // 最后一条仅有目标日，尚未取得更晚净值，保持等待。
  assert.equal(res.nextNav.open,1);
  assert.equal(res.nextNav.allSettled.n+res.nextNav.open+res.nextNav.excluded['缺少连续两期正式净值'],res.nextNav.retained);
});

test('按日期共同抽取，命中率和误差都以正值表示模型改善，无预测不计算区间',()=>{
  const row={date:'2026-10-30',label:2,probs:[0,0,1],prior:[1,0,0],y:3,expected:2,proxy:-1,bands};
  const dates=[row.date,'2026-11-02','2026-11-03','2026-11-04','2026-11-05'];
  const a=paired([row,row],dates,true),b=paired([row],dates,false);
  assert.equal(a.activeDays,1);
  assert.deepEqual(a.hitDifference95,[1,1]);
  assert.deepEqual(a.maeReduction95,[3,3]);
  assert.deepEqual(b.brierReduction95,[2,2]);
  assert.deepEqual(paired([],dates,false),{});
});
