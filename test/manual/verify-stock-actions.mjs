// 对同一批行情增加已实施的公司行动。保留原策略的可比口径，独立给出敏感性结果。
import assert from 'node:assert/strict';
import { readFileSync,writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import BT from '../../src/services/paper-backtest.js';
import { digest, members } from './stock-comparison-data.mjs';
import { readCache, inputFor, algorithms } from './verify-stock-comparison.mjs';
import { readActions } from './stock-comparison-actions.mjs';

const rawEventPrices = process.argv.includes('--raw');
const file = new URL('../../docs/verification/' + (rawEventPrices ? 'stock-actions-' : 'stock-adjusted-') + '20261219.json',import.meta.url);
function account(v) {
  const {pct,mdd,buys,sells,winPct,averageExposurePct,missingDays} = v;
  return {pct,mdd,buys,sells,winPct,averageExposurePct,missingDays};
}
export function comparison(datasets, actions, log = () => {}) {
  const {events, skipped} = actions;
  const rows = [];
  for (const [name,d] of Object.entries(datasets)) for (const group of d.groups) {
    const ids = new Set(members(group));
    for (const w of d.market.minutes ? [2] : [0,1,2]) {
      const input = inputFor(d,group,w);
      const first = input.index[0].d;
      const selected = events.filter(e => ids.has(e.secid) && e.exDate >= first && e.exDate <= input.end);
      const r = BT.run({...input,events:selected,rawEventPrices});
      const inWindow = selected.filter(e => e.exDate >= r.strategy.from);
      const row = {name,group,from:r.strategy.from,to:r.strategy.to,included:r.included,
        preheat:selected.length-inWindow.length,events:inWindow.length,stockDividends:inWindow.filter(e=>e.shareRatio>0).length,
        strategy:account(r.strategy),previous:account(r.previous),control:account(r.control),limited:account(r.reduced),
        equal:account(r.equal),index:r.index,ready:r.model.ready,common:r.model.panel.commonModel.n,
        accuracy:[r.model.panel.commonModel,r.model.panel.commonPrevious,r.model.panel.commonScore].map(v=>v.accuracy),
        validation:r.validation.passed,stress:r.stress.map(v=>[v.extra,v.strategy.pct,v.previous.pct,v.control.pct])};
      if (!rawEventPrices) {
        row.panel = r.model.panel;
        row.intervals = r.model.panelIntervals;
        // 买入后开盘价的诊断只对日线定义。分时档案中没有这一字段。
        if (d.market.minutes) assert.equal(r.entries,undefined);
        else row.entries = r.entries;
      }
      log(name,group,row.from,row.events,row.stockDividends,...[row.strategy,row.previous,row.control].map(x=>x.pct+'/'+x.mdd),row.ready,row.common);
      rows.push(row);
    }
  }
  return { events:events.length,skipped,eventsDigest:digest(events),
    snapshots:Object.fromEntries(Object.entries(datasets).map(([k,d])=>[k,digest(d)])),rows };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = comparison(readCache(),readActions(),console.log);
  if (!rawEventPrices) {
    const prior = JSON.parse(readFileSync(new URL('./stock-actions-20261219.json',file)));
    const initial = JSON.parse(readFileSync(new URL('./stock-multi-20261219.json',file)));
    assert.equal(result.eventsDigest,prior.eventsDigest);
    assert.deepEqual(result.snapshots,prior.snapshots);
    result.base = digest(initial);
    result.algorithms = algorithms();
    for (const [i,row] of result.rows.entries()) {
      for (const k of ['previous','control','equal','index','events','group','name','from','to']) {
        assert.deepEqual(row[k],prior.rows[i][k]);
      }
    }
  }
  if (process.argv.includes('--export')) writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(result,JSON.parse(readFileSync(file)));
}
