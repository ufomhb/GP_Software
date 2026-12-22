'use strict';

// 仅用于管理员显式请求的趋势版日线试算。预算组不参与候选排序、周末调参或模拟账户。
const BT = require('./paper-backtest');
const Q = require('./paper-quant');
const H = require('./stock-suspensions');
const L = require('./paper-ledger');

const settings = Object.freeze({
  split:Object.freeze({maxBuys:5,budgetPct:3,riskBps:6,exposurePct:100}),
  capped:Object.freeze({maxBuys:5,budgetPct:4,riskBps:8,exposurePct:80}),
  fast:Object.freeze({maxBuys:5,budgetPct:5,riskBps:10,exposurePct:100}),
});

function roll(windows,limit){
  if(windows.length!==3)return null;
  let wins=0,completed=0;
  for(const {candidate:a,baseline:b,days}of windows){
    const sufficient=days>=10&&a.sells>=2&&b.sells>=2&&!a.missingDays&&!b.missingDays;
    completed+=Number(sufficient);
    wins+=Number(sufficient&&!a.haltedAt&&a.pct>b.pct&&a.mdd<=b.mdd);
  }
  const meanExcess=L.round4(windows.reduce((s,w)=>s+w.excess,0)/3);
  const passed=completed===3&&wins>=2&&meanExcess>0&&!windows.some(w=>w.candidate.haltedAt);
  const review=windows.every(w=>w.candidate.review&&w.baseline.review)?H.summary(windows,limit):null;
  return {completed,wins,meanExcess,passed,all:passed&&wins===3,review};
}
const stat=x=>({pct:x.pct,mdd:x.mdd,buys:x.buys,sells:x.sells,haltedAt:x.haltedAt,missingDays:x.missingDays,
  complete:x.review?.complete??!x.missingDays,fees:x.fees,costs:x.costs,winPct:x.winPct});

function compare(data,reference,base,patch){
  const trial={...base,...patch};
  if (trial.minExposurePct>trial.exposurePct) trial.minExposurePct=trial.exposurePct;
  const rules=Q.settings(trial);
  const {engine,riskBps,edgeBps,minExposurePct,...classic}=rules;
  const previous={...classic,riskBps,edgeBps};
  const arms={trend:rules,breadth:{...previous,engine:'breadth'},multi:{...previous,engine:'multi'},control:classic};
  const sample=Object.fromEntries(Object.entries(arms).map(([k,r])=>
    [k,stat(BT.simulate(data,r,0,data.dates.length))]));
  const paired=BT.rolling(data,rules,false);
  const fixed=paired.windows.map((w,i)=>{
    const prior=reference[i];
    if(!prior||w.from!==prior.from||w.to!==prior.to)throw Error('固定对照的交易日不一致');
    const {days,candidate}=w,baseline=prior.baseline;
    return {days,candidate,baseline,excess:L.round4(candidate.pct-baseline.pct)};
  });
  const matched=roll(paired.windows,rules.drawdownPct);
  if(matched&&(matched.wins!==paired.wins||matched.passed!==paired.passed))throw Error('预算检验与滚动验证不一致');
  return {settings:patch,results:sample,fixed:roll(fixed,rules.drawdownPct),matched};
}

function run(input,report){
  if(!input||input.rules.engine!=='trend'||input.interval||input.optimize)throw Error('仅趋势版手动日线回测支持预算试算');
  const data=BT.prepare({...input,rules:report.rules});
  if(data.dates.length!==report.days||data.dates[0]!==report.strategy.from||data.dates.at(-1)!==report.strategy.to){
    throw Error('预算试算未覆盖相同交易日');
  }
  return Object.fromEntries(Object.entries(settings).map(([key,patch])=>
    [key,compare(data,report.validation.windows,report.rules,patch)]));
}
module.exports={settings,compare,run};
