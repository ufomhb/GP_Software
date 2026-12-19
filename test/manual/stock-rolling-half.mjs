// 仅用于新增时间和名单检验的离线研究分支。算法封存后另行取数。不得在服务进程内替换决策。
// 单一候选只改变谨慎档中「上涨恰好 5 天、广度至少一半」的过渡情形。
// 原来要求 47.5% 并采用四分之一预算，该情形试验 45% 和二分之一预算。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isMainThread} from 'node:worker_threads';
import S from '../../src/services/stock-strategy.js';
import B from '../../lib/quant/stock-breadth.js';
import M from '../../lib/quant/stock-model.js';
import {names,publications,end} from './stock-rolling-early.mjs';
import {groups,list} from './stock-rolling-second.mjs';
import {digest} from './stock-comparison-data.mjs';
import {verifyPlan} from './stock-rolling-plan.mjs';

const path = new URL('../../docs/verification/stock-rolling-challenge-20261219.json',import.meta.url);
const published = S.decide;
export function half(ctx) {
  const d=published(ctx);
  const {prediction:p,rules:r,held,risk,score}=ctx;
  if (!S.enhanced(r) || held || !p?.ready || p.version!==B.VERSION || !risk || risk.haltedAt
      || !Number.isFinite(risk.current) || !(p.quality?.n>=M.MIN_TEST) || !Number.isFinite(score)
      || !Number.isFinite(p.up) || p.up<.45 || p.up>1 || !Number.isFinite(p.volPct) || p.volPct<=0
      || p.market?.stress || !p.breadth?.sufficient || p.breadth.rising!==5 || p.breadth.above*2<p.breadth.n
      || S.regime(p)?.exit!==false || !(p.samples>=M.MIN_TRAIN)) return d;
  const c=p.cycle;
  const {factor,defensive,cap}=S.allocation(r,risk);
  if (defensive || S.coarsePrice(c.price) || c.r20>=10 || c.r60>=10 || !(c.room>r.edgeBps/100)
      || ![c.price,c.tilt,c.r20,c.r60,c.room,c.ma20,c.r5,c.rank].every(Number.isFinite)) return d;
  return {side:'buy',rank:score+(p.quality.passed?5*c.tilt:0),
    budgetPct:factor*.5*Math.min(r.budgetPct,r.riskBps/p.volPct),cap:Math.min(cap,50*factor),
    reason:'仅离线研究 · 广度过半的中间档'};
}

export function compareHalf(replay) {
  assert.ok(!isMainThread,'仅限独立研究线程');
  assert.equal(S.decide,published);
  try {
    S.decide=half;
    return replay();
  } finally {
    S.decide=published;
  }
}

function proposal() {
  const plan=verifyPlan();
  const scripts=['stock-rolling-half.mjs','stock-rolling-early.mjs','stock-rolling-second.mjs','stock-comparison-early.mjs'];
  return {base:digest(plan), sources:publications, earlyEnd:end,
    earlyFees:{...plan.costs.fees,taxRate:.001,transferRate:.00002},
    recentFees:plan.costs.fees, alternative:'仅增加中间档，固定其余信号、模型参数、成交和风控',
    groups:Object.fromEntries([...[10,11].map(g=>[g,names(g).map(s=>s.secid)]),...groups.map(g=>[g,list(g)])]),
    hashes:Object.fromEntries(scripts.map(k=>[k,digest(readFileSync(new URL(k,import.meta.url),'utf8').replace(/\r\n/g,'\n'))])),
    selection:'新增股票和独立历史两个样本分别要求平均收益及连续收益均改善，平均回撤增加不超过 0.25 个百分点，最差回撤及停买数不增加，严格通过组数不下降。否则保留已封存版本。'};
}
export function verifyChallenge() {
  const file=JSON.parse(readFileSync(path));
  const {recordedAt,...rest}=file;
  assert.deepEqual(rest,proposal());
  return file;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if (process.argv[2]==='--record') writeFileSync(path,JSON.stringify({recordedAt:new Date().toISOString(),...proposal()},null,2)+'\n',{flag:'wx'});
  console.log('独立检验方案',digest(verifyChallenge()));
}
