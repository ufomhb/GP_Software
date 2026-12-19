// 三家成交量口径差异最大的同一行，单独做等价性复核。成交额保持同源。
import assert from 'node:assert/strict';
import {input,tradingHistory,arms,plan,pack} from './stock-trend-input.mjs';
import {digest} from './stock-comparison-data.mjs';
import {extensionPlan} from './stock-trend-extension.mjs';
import BT from '../../src/services/paper-backtest.js';
function signature(result){
  const {pct,mdd,fills,curve,fees,costs,missingDays}=result;
  return digest({pct,mdd,fees,costs,missingDays,curve,fills:fills.map(f=>[f.day,f.secid,f.side,f.price,f.shares,f.fee])});
}
function view(d){
  const all=pack(k=>signature(BT.simulate(d,plan.arms[k],0,d.dates.length,{details:true})));
  const windows=plan.rolling.map(([a,b])=>pack(k=>signature(BT.simulate(d,plan.arms[k],a,b,{details:true}))));
  const result=BT.assessment(d);
  return {all,windows,signals:digest(result.regimes)};
}
export function volumeCheck(){
  const secid='1.601099',day='2023-08-04';
  const pos=extensionPlan().list.findIndex(x=>x[1]===secid.slice(2));
  assert.ok(pos>=0);
  const g=20+pos%3;
  const raw=tradingHistory(g),x=input(raw,g,2);
  const security=x.stocks.find(s=>s.secid===secid);
  const bar=security.bars.find(b=>b.d===day);
  assert.equal(bar.v,24042676);
  const before=view(BT.prepare(x));
  const alternate=structuredClone(x);
  alternate.stocks.find(s=>s.secid===secid).bars.find(b=>b.d===day).v=24042674;
  const after=view(BT.prepare(alternate));
  assert.equal(Object.keys(after.all).length,arms.length);
  return {g,secid,day,observed:24042676,alternative:24042674,annual:digest(before.all)===digest(after.all),
    rolling:digest(before.windows)===digest(after.windows),sameSignals:before.signals===after.signals,
    comparisons:raw.data.comparisons,original:digest(before),modified:digest(after)};
}
