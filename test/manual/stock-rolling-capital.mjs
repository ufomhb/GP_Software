// 仅做敏感性检查。所有情景事先共用同一套策略与信号，包括税前除权衔接。
// 分红八折只在除权后入账时扣减现金，不假设能精确还原个人持有期及补扣税款。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import BT from '../../src/services/paper-backtest.js';
import L from '../../src/services/paper-ledger.js';
import {inputFor,describe,validate,rollingStats} from './verify-stock-rolling.mjs';
import {timeline,source} from './verify-stock-extra.mjs';
import {correct} from './stock-rolling-attribution.mjs';
import {digest} from './stock-comparison-data.mjs';

const dest=new URL('../../docs/verification/stock-rolling-capital-20261219.json',import.meta.url);
const read=suffix=>JSON.parse(readFileSync(new URL('stock-rolling-'+suffix+'-20261219.json',dest)));
const base=read('plan'),challenge=read('challenge'),extra=read('extra'),audit=read('attribution');
const keys=['control','multi','enhanced'];
const rules={control:base.control,multi:{...base.rules,engine:'multi'},enhanced:base.rules};
const scenarios={small:[100000,1],standard:[1000000,1],large:[10000000,1],discount:[1000000,.8]};
const pack=(names,f)=>Object.fromEntries(names.map(k=>[k,f(k)]));
const scenariosOf=f=>pack(Object.keys(scenarios),f);
const groups={diagnostic:[3,4,5],first:[6,7,8],second:[12,13,14],early:[10,11]};
const avg=ns=>L.round4(ns.reduce((s,x)=>s+x,0)/ns.length);

function summarize(rows) {
  return scenariosOf(name=>{
    const samples=rows.map(r=>r[name]);
    const results=describe(samples);
    for(const k of keys){
      results[k].limits=samples.reduce((s,r)=>s+r[k].limits,0);
      results[k].lot=samples.reduce((s,r)=>s+r[k].lot,0);
      results[k].impactBps=avg(samples.map(r=>10000*r[k].costs.impact/scenarios[name][0]));
      results[k].feeBps=avg(samples.map(r=>10000*r[k].fees/scenarios[name][0]));
    }
    const roll=pack(['multi','enhanced'],k=>rollingStats(samples.map(r=>r.validation[k])));
    return {results,roll};
  });
}
function run(name) {
  const rows=[];
  for(const g of groups[name]){
    const raw=source(g);
    const current=(name==='diagnostic'?extra.historicalNames:extra[name]);
    assert.equal(digest(raw),current.inputDigest[g]);
    for(let w=0;w<3;w++) {
      let input=inputFor(raw,500-w*250);
      const early=name==='early';
      if(early||name==='diagnostic')input=timeline(input,early);
      if(g===12)input=correct(input);
      const original=BT.prepare(input);
      const ref=(g===12?audit.fresh.summary.correction:current).rows.find(r=>r.g===g&&r.w===w);
      const fees=early?challenge.earlyFees:{...input.cfg.fees,transferRate:.00001};
      assert.equal(fees.slippageBps,5);
      const replay=scenario=>{
        const [principal,portion]=scenarios[scenario];
        const data={...original,principal,cfg:{...original.cfg,fees},events:original.events.map(e=>({
          ...e,cashPerShare:L.round4(e.cashPerShare*portion)
        }))};
        const result=pack(keys,k=>{
          const raw=BT.simulate(data,rules[k],0,250,{details:true});
          const {curve,blockedBy,fills,...v}=raw;
          assert.equal(v.equity,curve.at(-1).equity);
          assert.ok(fills.every(f=>f.bps>=5&&f.day>f.signalDay));
          if(scenario==='standard'&&g!==12)for(const prop of ['pct','mdd','sells','missingDays','haltedAt']){
            assert.equal(v[prop],(early?ref:ref.transfer)[k][prop]);
          }
          const count=pattern=>blockedBy.filter(t=>pattern.test(t.reason)).reduce((s,t)=>s+t.count,0);
          return {...v,limits:count(/单笔数量或成交量限制/),lot:count(/单股预算或可用现金不足/)};
        });
        result.validation=pack(['multi','enhanced'],k=>validate(data,k));
        return result;
      };
      rows.push({g,w,...scenariosOf(replay)});
      console.log(g,w,'本金复核');
    }
  }
  return rows;
}
if(!isMainThread)parentPort.postMessage(run(workerData.capitalSet));
else{
  const parts={};
  for(const batch of [['early','diagnostic'],['first','second']]){
    await Promise.all(batch.map(capitalSet=>new Promise((done,reject)=>{
      const w=new Worker(new URL(import.meta.url),{workerData:{capitalSet}});
      w.once('error',reject);
      w.once('message',rows=>{parts[capitalSet]=rows;done();});
      w.once('exit',code=>reject(new Error('本金复核未返回结果 '+capitalSet+' '+code)));
    })));
  }
  const summary=pack(Object.keys(groups),k=>summarize(parts[k]));
  summary.fresh=summarize([...parts.first,...parts.second]);
  const rows=Object.keys(groups).flatMap(k=>parts[k]).map(r=>({g:r.g,w:r.w,...scenariosOf(s=>{
    const {validation,...v}=r[s];
    const outcome=pack(['multi','enhanced'],k=>({passed:validation[k].passed,wins:validation[k].wins}));
    return {...v,validation:outcome};
  })}));
  const result={base:digest(base),scenarios,summary,rows};
  const json=JSON.stringify(result);
  if(process.argv[2]==='--record')writeFileSync(dest,json+'\n',{flag:'wx'});
  else assert.equal(digest(JSON.parse(json)),digest(JSON.parse(readFileSync(dest))));
  console.log('本金与分红敏感性',digest(result));
}
