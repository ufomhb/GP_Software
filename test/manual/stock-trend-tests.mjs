// 归因试验只在单独的工作线程中运行。一次移除一项规则，不改变报价、标签或其余条件。
// 额外成本情景保留未复权成交、全部公司行动和历史特征。分红折扣仅作用于现金入账。
import assert from 'node:assert/strict';
import {readFileSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {Worker,isMainThread,workerData,parentPort} from 'node:worker_threads';
import {input,tradingHistory,plan,arms,pack} from './stock-trend-input.mjs';
import {cached,groups} from './stock-trend-replay.mjs';
import {digest} from './stock-comparison-data.mjs';
import {mean} from './stock-trend-paired.mjs';
import BT from '../../src/services/paper-backtest.js';
import S from '../../src/services/stock-strategy.js';
import Prior from '../../src/services/stock-strategy-breadth.js';

const seed=digest([plan,readFileSync(new URL(import.meta.url),'utf8').replace(/\r\n/g,'\n')]);
const path=g=>new URL('../../.probe/stock-trend-trials/'+seed+'-'+g+'.json',import.meta.url);
export function trials(g,base){
  const data=JSON.parse(readFileSync(path(g),'utf8'));
  assert.equal(base,data.base);
  return data.rows;
}
const thin=x=>({pct:x.pct,mdd:x.mdd,buys:x.buys,sells:x.sells,missing:x.missingDays,halt:!!x.haltedAt});
const main=plan.arms.trend;

function probe(d,previous,removed){
  assert.equal(isMainThread,false);
  const decide=S.decide;
  try{
    S.decide=args=>{
      const result=decide(args);
      const p=previous.get(args.prediction);
      if(!p?.ready||!args.prediction.ready)return result;
      const old=Prior.decide({...args,rules:plan.arms.breadth,prediction:p});
      if(removed==='delay'&&args.held&&!result.side&&!result.blocked&&old.side==='sell')return old;
      if(removed==='trial'&&!args.held&&result.side==='buy'&&old.side!=='buy')return old;
      if(removed==='damp'&&!args.held&&result.side==='buy'&&old.side==='buy'&&result.budgetPct<old.budgetPct)return old;
      if(removed==='defense'&&((args.held&&result.side==='sell'&&old.side!=='sell')
        ||(!args.held&&result.blocked&&old.side==='buy')))return old;
      return result;
    };
    return thin(BT.simulate(d,main,0,d.dates.length));
  }finally{
    S.decide=decide;
  }
}
const modes=['delay','trial','damp','defense'];
function run(raw,g,w,expected){
  const d=BT.prepare(input(raw,g,w)),previous=new WeakMap();
  for(const s of d.series)for(const q of s.samples){
    if(q.prediction?.ready&&q.previousPrediction?.ready)previous.set(q.prediction,q.previousPrediction);
  }
  const base=thin(BT.simulate(d,main,0,d.dates.length));
  assert.deepEqual(base,thin(expected.annual.trend));
  const drop=Object.fromEntries(modes.map(k=>[k,probe(d,previous,k)]));
  const variants={fast:{maxBuys:5},slow:{maxBuys:2},smaller:{budgetPct:4,riskBps:8,exposurePct:80}};
  const risk=Object.fromEntries(Object.entries(variants).map(([k,rules])=>[k,
    thin(BT.simulate(d,{...main,...rules},0,d.dates.length))]));
  const cost=(fees,trading={},events=d.events)=>{
    const cfg={fees:{...d.cfg.fees,...fees},trading:{...d.cfg.trading,...trading}};
    return pack(k=>thin(BT.simulate({...d,cfg,events},plan.arms[k],0,d.dates.length)));
  };
  const scenarios={
    flat:cost({},{slippageScale:false}),
    freeSlip:cost({slippageBps:0},{slippageScale:false}),
    reducedCash:cost({},{},d.events.map(e=>({...e,cashPerShare:e.cashPerShare*.8}))),
  };
  const j=plan.rolling[2],acceleration={};
  if(expected.windows[2].from==='2024-08-06'){
    for(const [key,v]of Object.entries(variants))acceleration[key]=thin(BT.simulate(d,{...main,...v},...j));
  }
  assert.deepEqual(base,thin(BT.simulate(d,main,0,d.dates.length)));
  return {base,drop,risk,scenarios,acceleration};
}
function compute(g){
  const raw=tradingHistory(g),result=cached(g);
  const rows=result.periods.slice(0,3).map(({row},w)=>run(raw,g,w,row));
  const entry={base:digest(result),rows};
  mkdirSync(new URL('.',path(g)),{recursive:true});
  if(existsSync(path(g)))assert.deepEqual(trials(g,entry.base),rows);
  else writeFileSync(path(g),JSON.stringify(entry),{flag:'wx'});
  console.log('敏感性',g,mean(rows,x=>x.base.pct),mean(rows,x=>x.risk.fast.pct));
}
function summary(data){
  return {n:data.length,pct:mean(data,x=>x.pct),mdd:mean(data,x=>x.mdd),
    higher:data.filter(x=>x.pct>0).length,buys:mean(data,x=>x.buys),
    halt:data.filter(x=>x.halt).length,worst:Math.min(...data.map(x=>x.pct))};
}
export function sensitivities(pools){
  const data=pools.flatMap(p=>trials(p.meta.g,p.meta.replay));
  const same=key=>Object.fromEntries(Object.keys(data[0][key]).map(k=>[k,summary(data.map(q=>q[key][k]))]));
  const changes=Object.fromEntries(Object.keys(data[0].scenarios).map(k=>[k,pack(name=>summary(data.map(q=>q.scenarios[k][name])))]));
  const sharp=data.filter(x=>x.acceleration.fast);
  return {drop:same('drop'),risk:same('risk'),costs:changes,
    acceleration:sharp.length?Object.fromEntries(['fast','slow','smaller'].map(k=>[k,summary(sharp.map(r=>r.acceleration[k]))])):null};
}

export async function testAll(requested=groups,resume=false){
  const queue=requested.filter(g=>!(resume&&existsSync(path(g))));
  async function next(){
    while(queue.length){
      const g=queue.shift();assert.ok(groups.includes(g));
      await new Promise((done,fail)=>{
        const w=new Worker(new URL(import.meta.url),{workerData:{trial:g}});
        let ok=false;
        w.once('error',fail);w.once('message',()=>{ok=true;});
        w.once('exit',n=>!n&&ok?done():fail(Error('归因中断 G'+g)));
      });
    }
  }
  await Promise.all([next(),next(),next()]);
}
if(!isMainThread&&workerData?.trial!=null){
  compute(workerData.trial);parentPort.postMessage(true);
}else if(isMainThread&&process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const requested=process.argv.slice(2).filter(s=>/^\d+$/.test(s)).map(Number);
  await testAll(requested.length?requested:groups,process.argv.includes('--resume'));
}
