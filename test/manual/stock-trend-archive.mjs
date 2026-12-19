// 离线一致性检查。不读账户、不联网，也不依赖本机保存的原始行情。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {digest} from './stock-comparison-data.mjs';
import {verify} from './stock-trend-plan.mjs';
import {mean,sum,round} from './stock-trend-paired.mjs';
import H from '../../src/services/stock-suspensions.js';
import Trial from '../../src/services/stock-budget-trials.js';

export const dest=new URL('../../docs/verification/stock-trend-20261219.json',import.meta.url);
export const read=(tag='')=>JSON.parse(readFileSync(new URL('stock-trend'+tag+'-20261219.json',dest)));
const arms=['control','multi','breadth','trend'],models=arms.slice(1);
const verifyWindows=(r,k,limit)=>{
  const v=r.validation[k],w=r.windows;
  assert.equal(r.w<3,true);
  assert.equal(w.length,3);
  const pairs=w.map(({control:baseline,days,...other})=>{
    const candidate=other[k],excess=round(candidate.pct-baseline.pct);
    assert.equal(candidate.excess,excess);
    assert.equal(candidate.adequate,days>=10&&baseline.sells>=2&&candidate.sells>=2&&!baseline.missingDays&&!candidate.missingDays);
    assert.equal(candidate.passed,candidate.adequate&&excess>0&&candidate.mdd<=baseline.mdd&&!candidate.haltedAt);
    assert.equal(candidate.passed,!candidate.issues.length);
    const test=H.compare(candidate,baseline,days,limit);
    assert.deepEqual(test,candidate.audit);
    assert.equal(test.passed,!test.issues.length);
    return {candidate,baseline,days,excess};
  });
  const average=mean(pairs,x=>x.excess);
  assert.equal(v.wins,sum(w,y=>+y[k].passed));
  assert.equal(v.completed,sum(w,y=>+y[k].adequate));
  assert.equal(v.meanExcess,average);
  assert.equal(v.passed,v.wins>=2&&v.completed===3&&average>0&&!w.some(y=>y[k].haltedAt));
  assert.equal(v.all,v.passed&&v.wins===3);
  assert.deepEqual(H.summary(pairs,limit),v.review);
};

function auditGroup(p,g,plan){
  assert.equal(p.meta.g,g);
  assert.equal(p.rows.length,3);
  assert.equal(p.stability.flat().length,30);
  const records=[...p.meta.records,...p.meta.sse,...p.meta.sz];
  for(const [i,r]of [...p.rows,p.continuous].entries()){
    assert.equal(r.g,g);assert.equal(r.w,i);
    assert.equal(r.count+r.omitted.length,r.universe);
    assert.equal(r.universe,p.meta.ids.length);
    if(i<3){
      assert.equal(p.trials[i].base.pct,r.annual.trend.pct);
      assert.equal(p.trials[i].risk.fast.pct,p.budget[i].fast.all.trend.pct);
      assert.deepEqual(r.windows.map(w=>w.days),[41,41,75]);
      for(const k of models)verifyWindows(r,k,plan.arms[k].drawdownPct);
    }
    assert.equal(p.budget[i].default.pct,r.annual.trend.pct);
    for(const k of arms){
      const a=r.annual[k];
      assert.equal(a.pct,round((a.equity/plan.principal-1)*100));
      assert.ok(a.costs.cashDividend>=0&&a.costs.bonusShares>=0&&a.fees>=0&&a.costs.slippage>=0&&a.costs.impact>=0);
      assert.match(a.fillHash,/^[0-9a-f]{64}$/);
      for(const z of [a,...(r.windows||[]).map(w=>w[k])]){
        assert.ok(z.review.stressMdd>=z.mdd);
        for(const e of z.review.details){
          if(!e.verified){assert.ok(e.reason&&!z.review.complete);continue;}
          assert.ok(e.first<=e.last&&e.last<e.resume);
          assert.equal(e.jump,round((e.open/e.previous-1)*100));
          assert.equal(records.filter(t=>t.secid===e.secid&&t.start===e.first&&t.last===e.last&&t.resume===e.resume).length,1);
        }
      }
    }
  }
}

export function verifyArchive(x=read()){
  const plan=verify(),spec=read('-budget-plan');
  assert.equal(x.version,plan.version);
  assert.equal(x.plan,digest(plan));
  assert.equal(x.extension,digest(read('-extension')));
  assert.equal(x.exchange,digest(read('-exchange')));
  assert.equal(x.calendar,digest(read('-calendar')));
  assert.equal(x.budget,digest(spec));
  assert.deepEqual(spec.settings,Trial.settings);
  assert.deepEqual(Object.values(x.cohorts).flatMap(y=>y.groups).sort((a,b)=>a-b),Array.from({length:23},(_,i)=>i));
  assert.equal(Object.keys(x.data).length,23);
  for(const [g,p]of Object.entries(x.data))auditGroup(p,+g,plan);
  for(const {groups,summary:s}of Object.values(x.cohorts)){
    const rows=groups.flatMap(g=>x.data[g].rows);
    const wins=rows.flatMap(r=>r.windows);
    assert.equal(s.paired.days,750);
    for(const k of arms){
      const a=s.annual.all[k],rising=s.signals.common.rising[k];
      assert.equal(a.n,rows.length);
      assert.equal(a.pct,mean(rows,r=>r.annual[k].pct));
      assert.equal(a.mdd,mean(rows,r=>r.annual[k].mdd));
      assert.equal(s.annual.positive[k].pct,mean(rows.filter(x=>x.index>0),r=>r.annual[k].pct));
      assert.equal(s.windows.positive[k].n,wins.filter(x=>x.index>0).length);
      assert.equal(s.continuous[k].pct,mean(groups,g=>x.data[g].continuous.annual[k].pct));
      assert.equal(s.stability.all[k].n,rows.length*10);
      assert.equal(s.costs[k].fees,mean(rows,r=>r.annual[k].fees));
      assert.equal(rising.accuracy,round(100*(rising.trueUp+rising.trueDown)/rising.n));
      assert.equal(rising.precision,round(100*rising.trueUp/rising.predictedUp));
      assert.equal(rising.recall,round(100*rising.trueUp/rising.up));
      if(k==='control')continue;
      for(const key of ['strict','review','first']){
        const use=v=>key==='strict'?v:v[key];
        for(const f of ['wins','passed','all','completed'])assert.equal(s.validation[k][key][f],sum(rows,r=>+use(r.validation[k])[f]));
      }
    }
    for(const key of spec.keys){
      const data=groups.flatMap(g=>x.data[g].budget.slice(0,3).map(row=>row[key]));
      const z=s.budget[key];
      assert.equal(z.annual.trend.pct,mean(data,x=>x.all.trend.pct));
      assert.equal(z.validation.fixed.review,sum(data,x=>+x.fixed.review.passed));
      assert.equal(z.validation.fixed.strict,sum(data,x=>+x.fixed.passed));
      assert.equal(z.validation.trend.review,sum(data,x=>+x.validation.trend.review.passed));
    }
  }
  return x;
}
