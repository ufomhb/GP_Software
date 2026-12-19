// 连续 750 个交易日保留持仓、回撤高点与停买状态。固定检验短期排序的边际影响。
// 只在本地数据副本上运行，无账户、行情或交易接口。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';
import M from '../../lib/quant/stock-model.js';
import Q from '../../src/services/paper-quant.js';
import { members, digest } from './stock-comparison-data.mjs';
import { readCache, inputFor } from './verify-stock-comparison.mjs';

const archive = new URL('../../docs/verification/stock-continuous-20261219.json', import.meta.url);
const read = path => JSON.parse(readFileSync(path,'utf8'));
function single(data, rules, start, end) {
  const v = BT.simulate(data,rules,start,end,{details:true});
  const {pct,mdd,haltedAt,averageExposurePct,buys,sells,missingDays,fees,winPct} = v;
  return { pct,mdd,haltedAt:haltedAt ? L.shanghaiDateKey(haltedAt) : null,
    averageExposurePct,buys,sells,missingDays,fees,winPct };
}

export function runContinuous(snapshots, family) {
  const list = [], days = 750;
  for (const name of ['development','holdout','past']) {
    const d = snapshots[name];
    assert.equal(digest(d),family.groups[name].digest);
    for (const group of d.groups) {
      const ids = new Set(members(group));
      const input = { ...inputFor(d,group,2),days,index:d.market.bars.slice(-days-M.HISTORY),
        stocks:d.stocks.filter(s => ids.has(s.secid)).map(s => ({ ...s,bars:s.bars.slice(-days-M.HISTORY) })) };
      const data = BT.prepare(input);
      const first = family.groups[name].rows.filter(row => row.group === group);
      assert.ok(first.every((row,i) => row.from === data.dates[i*250] && row.to === data.dates[i*250+249]));
      const result = {name,group,from:data.dates[0],to:data.dates.at(-1),included:data.series.length,gaps:data.gaps};
      for (const [key,settings] of [['strategy',input.rules],['previous',{ ...input.rules,engine:'adaptive' }],
        ['control',Q.DEFAULTS],['limited',family.limited]]) {
        result[key] = single(data,settings,0,days);
      }
      // 关闭唯一的短期排序修正，其余特征、筛选、决策、费用和风控相同。
      let eligible = 0;
      for (const stock of data.series) for (const sample of stock.samples) {
        const c = sample.prediction?.cycle;
        if (c?.tilt) { c.tilt = 0; eligible++; }
      }
      result.withoutTilt = single(data,input.rules,0,days);
      result.tiltSamples = eligible;
      list.push(result);
    }
  }
  return { days, inputs:digest(family), rows:list };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const family = read(new URL('./stock-multi-20261219.json',archive));
  const results = runContinuous(readCache(),family);
  for (const r of results.rows) console.log(r.name,r.group,r.strategy.pct,r.withoutTilt.pct,r.strategy.mdd,
    r.withoutTilt.mdd,r.control.haltedAt,r.tiltSamples);
  if (process.argv[2] === '--export') writeFileSync(archive,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(results,read(archive));
}
