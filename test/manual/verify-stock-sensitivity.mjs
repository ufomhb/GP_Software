// 手动研究工具。仅对离线的历史信号副本做单因素对照，不在产品中提供越过策略检查的入口。
// 所有试验都经过同一模拟账本、交易成本、涨跌幅和回撤风控。
import assert from 'node:assert/strict';
import { readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import BT from '../../src/services/paper-backtest.js';
import Q from '../../src/services/paper-quant.js';
import { membership } from '../../src/services/watch-history.js';
import { algorithms, readCache, inputFor } from './verify-stock-comparison.mjs';
import { digest } from './stock-comparison-data.mjs';
import { readActions } from './stock-comparison-actions.mjs';

const archive = new URL('../../docs/verification/stock-sensitivity-20261219.json',import.meta.url);
const read = name => JSON.parse(readFileSync(new URL('./stock-'+name+'-20261219.json',archive)));
const first=read('multi'), adjusted=read('adjusted'), fixed=read('vintage');
const {fillCosts} = fixed;
const plans = {strategy:first.rules, previous:{...first.rules,engine:'adaptive'}, control:Q.DEFAULTS, limited:first.limited};
const status = [
  // https://static.cninfo.com.cn/finalpage/2026-12-03/1225704616.PDF
  {secid:'0.000877',before:'天山股份',after:'ST天山',pause:'2026-12-03',effective:'2026-12-04'},
  // https://www.xyzq.com.cn/xysec/info/article/55ffceee3d824ca7b41a8d15867427bb
  {secid:'0.000820',before:'神雾节能',after:'*ST节能',pause:'2025-04-29',effective:'2025-04-30'},
];

function snapshots(input,change) {
  const start = input.index.at(-input.days-1).d;
  const states = ['2023-11-01',change.pause].filter(d=>d<=input.end).map(date=>({
    date,at:Date.parse(date+'T09:00:00+08:00'),
    items:input.stocks.map(({secid,name,ratio})=>({
      secid,name:secid!==change.secid ? name : date<change.pause ? change.before : change.after,ratio,
    })),
  }));
  assert.ok(states[0].date<=start);
  assert.equal(membership(states,[start])[0].byId.get(change.secid).name,start<change.pause ? change.before : change.after);
  return states;
}

function metrics(data,rules) {
  const v = BT.simulate(data,rules,0,data.dates.length,{details:true});
  return {pct:v.pct,mdd:v.mdd,exposure:v.averageExposurePct,buys:v.buys,sells:v.sells,win:v.winPct,
    missing:v.missingDays,halted:!!v.haltedAt};
}

function all(data) {
  return Object.fromEntries(Object.entries(plans).map(([k,settings])=>[k,metrics(data,settings)]));
}

// 只对事前看涨且预期为正的预测放松短期验证。旧策略模型卖出只会发生在看跌日。
// 不触碰历史预测值、成本门槛、保护性退出、账户限制或任何全局函数。
export function relaxEntry(data) {
  return {...data,series:data.series.map(stock=>({...stock,samples:stock.samples.map(s=>{
    const p=s.previousPrediction;
    if (!p?.ready || p.quality.passed || p.up<=.5 || p.expected<=0) return s;
    return {...s,previousPrediction:{...p,quality:{...p.quality,passed:true}}};
  })}))};
}

export function compare(inputs,events,log=()=>{}) {
  assert.equal(adjusted.base,digest(first));
  assert.equal(adjusted.eventsDigest,digest(events));
  assert.deepEqual(algorithms(),adjusted.algorithms);
  const rows=[];
  for(const key of ['development','holdout','past']) {
    const d=inputs[key];
    assert.equal(digest(d),first.groups[key].digest);
    for(const group of d.groups) for(const w of [0,1,2]) {
      const input=inputFor(d,group,w), ids=new Set(input.stocks.map(s=>s.secid));
      const raw=BT.prepare(input), regular=metrics(raw,plans.previous);
      const previousNoBuffer=metrics(raw,{...plans.previous,edgeBps:0});
      const previousRelaxed=metrics(relaxEntry(raw),plans.previous);
      assert.deepEqual(regular,metrics(raw,plans.previous));
      const archived=first.groups[key].rows.find(a=>a.group===group && a.to===input.end);
      for(const k of ['pct','mdd','buys','sells']) assert.equal(regular[k],archived.previous[k]);
      const distribution=events.filter(e=>ids.has(e.secid) && e.exDate>=input.index[0].d && e.exDate<=input.end);
      const amended=BT.prepare({...input,events:distribution,cfg:fillCosts});
      const costs=all(amended);
      const row={key,group,from:raw.dates[0],to:input.end,previousNoBuffer,previousRelaxed,costs};
      const change = status.find(s=>ids.has(s.secid));
      if(change) {
        const history=BT.prepare({...input,events:distribution,cfg:fillCosts,snapshots:snapshots(input,change)});
        assert.deepEqual(history.dates,amended.dates);
        row.historical=all(history);
      }
      rows.push(row);
      log(key,group,input.end,'旧版 / 缓冲归零 / 放松验证',regular.pct,previousNoBuffer.pct,previousRelaxed.pct,
        '计入分红与冲击',costs.strategy.pct,costs.previous.pct,costs.control.pct);
    }
  }
  return {base:adjusted.base,actions:adjusted.eventsDigest,fillCosts,status,rows};
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const result=compare(readCache(),readActions().events,console.log);
  if(process.argv[2]==='--export') writeFileSync(archive,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  else assert.deepEqual(result,read('sensitivity'));
}
