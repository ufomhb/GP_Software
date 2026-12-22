// 结果只对同股票、同日、同初始资金的四个引擎横向比较。各样本来源单列，不混作独立检验。
import assert from 'node:assert/strict';
import {plan,sealedPlan,arms,pack,studies} from './stock-trend-input.mjs';
import {schedule,budgetSummary,budgetData} from './stock-trend-budget.mjs';
import {sensitivities,trials} from './stock-trend-tests.mjs';
import {volumeCheck} from './stock-trend-volume.mjs';
import {minutes} from './stock-trend-minute.mjs';
import {cached} from './stock-trend-replay.mjs';
import {checked} from './stock-trend-audit.mjs';
import {extensionPlan} from './stock-trend-extension.mjs';
import {readCalendar} from './stock-trend-calendar.mjs';
import {readExchange} from './stock-trend-exchange.mjs';
import {digest} from './stock-comparison-data.mjs';
import {paired,signalProfile,sum,mean,round} from './stock-trend-paired.mjs';

const models=fn=>Object.fromEntries(arms.slice(1).map(k=>[k,fn(k)]));
const n=(rows,filter)=>rows.filter(filter).length;
const min=(rows,key)=>rows.length?Math.min(...rows.map(key)):null;
const max=(rows,key)=>rows.length?Math.max(...rows.map(key)):null;
const odds=(a,b)=>b?round(100*a/b):null;
const values=(rows,cols,fn=mean)=>Object.fromEntries(cols.map(k=>[k,fn(rows,x=>x[k])]));
const stall=r=>!!(r.halt||r.haltedAt);
const up=r=>r.index>0;
const down=r=>r.index<=0;
function net(rows,k){
  const data=rows.map(r=>r[k]),pct=mean(data,x=>x.pct);
  return {n:rows.length,pct,mdd:mean(data,x=>x.mdd),
    sd:rows.length?round(Math.sqrt(sum(data,x=>(x.pct-pct)**2)/rows.length)):null,
    positive:n(data,x=>x.pct>0),worst:min(data,x=>x.pct),maxMdd:max(data,x=>x.mdd),
    halt:n(data,stall),...('complete' in (data[0]||{})?{complete:n(data,x=>x.complete)}:{})};
}
function difference(rows,k){
  const better=x=>x.trend.pct>x[k].pct,lower=x=>x.trend.mdd<=x[k].mdd;
  const delta=x=>x.trend.pct-x[k].pct;
  return {n:rows.length,higher:n(rows,better),noWorse:n(rows,lower),both:n(rows,x=>better(x)&&lower(x)),
    pct:mean(rows,delta),mdd:mean(rows,x=>x.trend.mdd-x[k].mdd),min:round(min(rows,delta)),max:round(max(rows,delta))};
}
function view(rows){
  return {...pack(k=>net(rows,k)),delta:Object.fromEntries(arms.slice(0,3).map(k=>[k,difference(rows,k)]))};
}
function section(rows){
  return {all:view(rows),positive:view(rows.filter(up)),other:view(rows.filter(down))};
}
function year(row){
  return {index:row.index,...row.annual};
}
function totals(periods){
  const rows=periods.map(year);
  return pack(k=>{
    const data=rows.map(x=>x[k]),costs=data.map(x=>x.costs);
    const costsPerRun=values(costs,['slippage','impact','cashDividend','distributions','bonusShares']);
    const entry=[0,1].map(j=>{
      const sample=data.map(x=>x.entry[j]);
      const counts=values(sample,['n','up','pending','missing'],sum);
      return {horizon:sample[0].horizon,...counts,accuracy:odds(counts.up,counts.n),
        avgPct:counts.n?round(sum(sample,x=>x.n*x.avgPct)/counts.n):null};
    });
    const history=data.map(x=>round(x.pct-sum(x.stale,r=>r.writeOff)));
    return {...values(data,['buys','sells','fees','turnoverPct','averageExposurePct','investedDays','winPct']),
      costsPerRun,entry,buysTotal:sum(data,x=>x.buys),sellsTotal:sum(data,x=>x.sells),
      marks:n(data,x=>x.missingDays>0),complete:n(data,x=>x.review.complete),
      missing:sum(data,x=>x.missingDays),proofs:sum(data,x=>x.review.verified),
      unresolved:sum(data,x=>x.review.unverified),stress:mean(data,x=>x.review.stressMdd),
      worstStress:max(data,x=>x.review.stressMdd),stale:n(data,x=>x.stale.length),writeOff:mean(history),
      moves:Object.fromEntries(['damp','rebound','rising','other'].map(f=>[f,sum(data,x=>x.moves[f]||0)]))};
  });
}
function validation(rows){
  const windows=rows.flatMap(r=>r.windows);
  return models(k=>{
    const aggregate=get=>{
      const items=rows.map(r=>get(r.validation[k]));
      return {...values(items,['wins','completed','passed','all'],sum),n:items.length,windows:windows.length,
        sufficient:n(items,v=>v.completed===3)};
    };
    const miss=w=>w[k].missingDays>0||w.control.missingDays>0;
    const lost=w=>w[k].pct<=w.control.pct;
    const dd=w=>w[k].mdd>w.control.mdd;
    const low=w=>w[k].sells<2||w.control.sells<2;
    const incomplete=w=>!w[k].audit.adequate;
    return {strict:aggregate(x=>x),first:aggregate(x=>x.first),review:aggregate(x=>x.review),
      factors:{lost:n(windows,lost),mdd:n(windows,dd),missing:n(windows,miss),low:n(windows,low),
        overlap:n(windows,x=>lost(x)&&miss(x)),halt:n(windows,x=>stall(x[k])),
        unresolved:n(windows,incomplete),
        recovered:n(windows,x=>!x[k].passed&&x[k].audit.passed),
        stress:n(windows,x=>x[k].audit.confirmed&&!x[k].audit.passed),
        mean:n(rows,r=>r.validation[k].meanExcess<=0)}};
  });
}
function episodes(rows){
  const dates=[...new Set(rows.flatMap(r=>r.annual.control.episodes.map(e=>e.from)))];
  return dates.map(from=>{
    const all=rows.filter(r=>r.annual.control.episodes.some(e=>e.from===from));
    const first=all[0].annual.control.episodes.find(e=>e.from===from);
    const {before,to,days}=first;
    return {before,from,to,days,...pack(k=>values(all.map(r=>r.annual[k].episodes.find(e=>e.from===from)),
      ['initial','mean','contribution']))};
  });
}
function merge(row,v){
  const annual=pack(k=>({...row.annual[k],...v.annual[k]}));
  if(row.w===3)return {...row,annual};
  const windows=row.windows.map((win,i)=>({...win,...pack(k=>({...win[k],...v.windows[i][k]}))}));
  const checks=models(k=>{
    const old=row.validation[k],review=v.prior[k];
    assert.equal(old.wins,n(windows,x=>x[k].passed));
    assert.equal(review.wins,n(windows,x=>x[k].audit.passed));
    assert.equal(review.all,review.passed&&review.wins===3);
    return {...old,first:old.review,review};
  });
  return {...row,annual,windows,validation:checks,capital:v.capital};
}
function group(g){
  const primary=cached(g),audit=checked(g);
  assert.equal(digest(primary),audit.base);
  const meta={...primary.meta,sse:audit.sse,sz:audit.sz,replay:audit.base,ledger:digest(audit)};
  const data=primary.periods.map((p,w)=>({...p,row:merge(p.row,audit.runs[w])}));
  return {meta,periods:data.slice(0,3),continuous:data[3].row};
}
export function summarize(raw){
  const periods=raw.flatMap(r=>r.periods),rows=periods.map(p=>p.row),continuous=raw.map(r=>r.continuous);
  const stability=periods.flatMap(p=>p.stability),signals=periods.flatMap(p=>p.byDay);
  const years=rows.map(year),windows=rows.flatMap(r=>r.windows);
  const price=cases=>Object.fromEntries(cases.map(([key,fn])=>[key,view(rows.map(fn))]));
  const compare=fn=>rows.filter(fn).map(year);
  const summary={
    sensitivity:sensitivities(raw),budget:budgetSummary(raw),
    annual:section(years),windows:section(windows),continuous:view(continuous.map(year)),stability:section(stability),
    clean:view(compare(r=>arms.every(k=>r.annual[k].review.complete))),
    costs:totals(rows),longCosts:totals(continuous),episodes:episodes(rows),windowEpisodes:episodes(windows.map(annual=>({annual}))),
    validation:validation(rows),signals:signalProfile(signals,arms),paired:paired(periods,arms,plan),
    stress:price(Object.keys(rows[0].stress).map(key=>[key,r=>r.stress[key]])),
    adjusted:rows[0].adjusted?view(rows.map(x=>x.adjusted)):null,
    capital:rows[0].capital?price(Object.keys(rows[0].capital).map(key=>[key,r=>r.capital[key]])):null,
  };
  for(const k of arms){
    assert.equal(summary.signals.common.rising[k].n,sum(rows,r=>r.metrics.regimes.rising.commonModel.n));
    assert.equal(summary.signals.common.all[k].n,sum(rows,r=>r.metrics.regimes.all.commonScore.n));
  }
  assert.equal(sum(Object.values(summary.costs.trend.moves)),summary.costs.trend.buysTotal);
  assert.equal(summary.paired.breadth.accuracy.delta,
    round(summary.signals.common.rising.trend.accuracy-summary.signals.common.rising.breadth.accuracy));
  return summary;
}

export function collect(log=()=>{}){
  const data={},cohorts={};
  for(const [name,groups] of Object.entries(studies)){
    const raw=groups.map(group);
    cohorts[name]={groups,summary:summarize(raw)};
    for(const {meta,periods,continuous} of raw){
      data[meta.g]={meta,trials:trials(meta.g,meta.replay),budget:budgetData(meta.g,meta.replay,meta.ledger),rows:periods.map(p=>p.row),continuous,stability:periods.map(p=>p.stability)};
    }
    log(name,cohorts[name].summary);
  }
  return {version:plan.version,plan:digest(sealedPlan),extension:digest(extensionPlan()),budget:digest(schedule),
    exchange:digest(readExchange()),calendar:digest(readCalendar().meta),cohorts,data,minute:minutes(),volume:volumeCheck()};
}
