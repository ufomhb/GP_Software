// 复用前次封存的 40 只股票 × 10 日 × 五分钟原始数据。仅做样例，不能作长期结论。
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readCache,inputFor} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {digest} from './stock-comparison-data.mjs';
import {plan,pack} from './stock-trend-input.mjs';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';

export function minutes(){
  const source=readCache().minutes;
  const x=inputFor(source,1,2);
  const events=readActions().events.filter(a=>x.stocks.some(s=>s.secid===a.secid)
    &&a.exDate<=x.end&&a.exDate>=x.index[0].d);
  const raw={...x,events,cfg:plan.costs,rules:plan.arms.trend};
  const d=BT.prepare(raw);
  assert.equal(d.interval.period,'5m');
  const from=d.dates[0];
  const results=pack(k=>{
    const r=BT.simulate(d,plan.arms[k],0,d.dates.length,{details:true});
    const {curve,fills,blockedBy,missingQuotes,...record}=r;
    assert.equal(r.sells+r.buys,fills.length);
    for(const f of fills){
      assert.ok(f.signalTime<f.fillTime&&f.bps>=plan.costs.fees.slippageBps);
      assert.ok(Math.abs((f.price-f.mid)*f.shares*(f.side==='buy'?1:-1)-f.impact-f.slippage)<.011);
    }
    assert.equal(L.round2(fills.reduce((s,f)=>s+f.fee,0)),r.fees);
    assert.equal(r.equity,curve.at(-1).equity);
    return {...record,fillHash:digest(fills.map(f=>[f.day,f.signalTime,f.fillTime,f.secid,f.side,f.price,f.shares,f.fee]))};
  });
  return {from,to:x.end,days:d.dates.length,interval:d.interval,stocks:d.series.length,omitted:d.omitted.length,
    events:events.filter(a=>a.exDate>=from).length,data:digest(raw),results};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  console.log(JSON.stringify(minutes()));
}
