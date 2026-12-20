'use strict';

// 净值历史、重建分时、准点实推是三套账。重建模型可从首日做前瞻预测，
// 永远不能用于干预。真实模型只用推送时存下的特征和决策日前已确认的次日标签。
const Signal = require('./fund-add-signal');
const { QUANT_GATES:G } = require('./strategy-quant');
const { MIN_DAYS } = require('./strategy-readiness');
const { auc, ece } = require('../../lib/quant/model');
const A = require('./paper-automation');
const cnDay = ms => new Date(ms + 8*3600000).toISOString().slice(0,10);
const nextOf = (d,h) => A.nextWorkday(A.dateAddDays(d,1),h);
const unique = rows => new Set(rows.map(r=>r.day)).size;
const mean = xs => xs.length ? xs.reduce((s,v)=>s+v,0)/xs.length : null;

// paired 已按推送是否成功、时间、完整配置、次日净值及披露时刻核对。额外核对
// 分时截点和交易日。丢失一次行情时仍将当日的加仓留在对照分母，不能只挑有预测的日子。
function observations(paired, rules, holidays) {
  const samples=[];
  for (const day of paired) {
    const {record,p,labels,date}=day;
    const comparable = p.trial?.version===Signal.VERSION
      && A.isTradingDay(date,holidays) && p.next===nextOf(date,holidays);
    const actual = comparable && Number.isFinite(p.at) && p.at>0 && p.at<=record.sentAt
      && p.at>=Date.parse(date+'T'+record.slotTime+':00+08:00')
      && ['collect','research','live'].includes(p.trial.source);
    day.phase = comparable ? p.trial.source : '';
    day.forecasts = new Map();
    if (!actual) continue;
    const funds=p.funds || [];
    const codes=new Set(funds.map(f=>f.code));
    if (codes.size!==funds.length) continue;
    for (const f of funds) {
      const label=labels.get(f.code);
      if (!label || !Signal.isPullback(f.basket,rules.addDip)) continue;
      const forecast=Signal.validPrediction(f.forecast,date) ? f.forecast : null;
      if (forecast) day.forecasts.set(f.code,forecast);
      samples.push({day:date,code:f.code,known:cnDay(label.verifiedAt),ret:label.evalPct,
        basket:f.basket,phase:day.phase,forecast});
    }
  }
  return samples;
}

function readiness(samples,bands) {
  const counts={up:0,flat:0,down:0};
  for (const r of samples) counts[r.ret>=bands.addBand?'up':r.ret<=-bands.cutBand?'down':'flat']++;
  const days=unique(samples), rows=samples.length;
  return {days,rows,counts,ready:days>=MIN_DAYS && rows>=G.minSamples
    && Math.min(...Object.values(counts))>=G.minPerClass};
}

function modelOf({store,key,rows,slotTime,asOf,seed}) {
  const q=store.quant;
  if (!q?.enabled || store.paperMode==='off') return {source:'off'};
  const real=q.basket;
  if (q.autoTrain && real?.origin==='push' && real.key===key && real.days===q.days && Signal.validModel(real.model,real.asOf)
    && real.asOf<=asOf && real.asOf>=A.dateAddDays(asOf,-7)) {
    return {source:'live',model:real.model};
  }
  // 配置和时点不一致时不可借用另一组合的预训练。研究种子不继承任何「通过」状态。
  if (seed?.scope && seed.scope===Signal.scope(rows,slotTime,store.rules,store.bands)
    && Signal.validModel(seed.model,asOf)) return {source:'research',model:seed.model};
  return {source:'collect'};
}

function annotate(funds, choice, date, rules) {
  if (choice.source==='off') return funds.map(({basket,forecast,...f})=>f);
  return funds.map(({basket,forecast,...fund})=>{
    if (!Signal.isPullback(basket,rules.addDip)) return fund;
    const pred=Signal.predictBasket(choice.model,basket,date,fund.code);
    return {...fund,basket,...(pred?{forecast:pred}:{})};
  });
}

function engineStats(days) {
  const items=days.flatMap(d=>d.items.filter(i=>i.action==='add'));
  return Signal.ENGINES.map(name=>{
    const covered=items.filter(i=>i.engines?.[name]);
    const direction=covered.filter(i=>Math.abs(i.engines[name].side)===1);
    const negative=direction.filter(i=>i.engines[name].side===-1);
    const missed=negative.filter(i=>i.right).length;
    return {name,total:items.length,covered:covered.length,directed:direction.length,
      negative:negative.length,avoided:negative.length-missed,missed};
  });
}

function calibration(samples,bands) {
  const all=samples.filter(s=>s.phase==='live' && s.forecast);
  const counts=readiness(all,bands);
  const losses=all.map(r=>{
    const y=r.ret>=bands.addBand?0:r.ret<=-bands.cutBand?2:1;
    const loss=p=>p.reduce((s,v,i)=>s+(v-Number(i===y))**2,0);
    const p=r.forecast;
    return {day:r.day,y,p:p.full,full:loss(p.full),base:loss(p.base),prior:loss(p.prior),individual:loss(p.individual)};
  });
  const errors=(rows,k)=>mean(rows.map(x=>x[k]));
  const direction=c=>{
    const scores=losses.map(x=>x.p[c]), labels=losses.map(x=>Number(x.y===c));
    return {auc:auc(scores,labels),ece:ece(scores,labels,5).ece};
  };
  const days=[...new Set(losses.map(x=>x.day))].sort();
  const windows=Array.from({length:4},(_,i)=>{
    const group=new Set(days.slice(Math.floor(i*days.length/4),Math.floor((i+1)*days.length/4)));
    const rows=losses.filter(x=>group.has(x.day));
    return group.size>=8 && errors(rows,'full')<errors(rows,'prior') && errors(rows,'full')<errors(rows,'base');
  });
  const brier=errors(losses,'full'),base=errors(losses,'base'),prior=errors(losses,'prior');
  const individual=errors(losses,'individual'), up=direction(0),down=direction(2);
  const better=[base,prior,individual].every(x=>Number.isFinite(x) && brier<x);
  const passed = counts.ready && better && windows.filter(Boolean).length>2
    && [up,down].every(m=>Number.isFinite(m.auc) && m.auc>=G.minAuc && Number.isFinite(m.ece) && m.ece<=G.maxEce);
  return {...counts,brier,base,prior,individual,up,down,passed,improved:windows.filter(Boolean).length};
}

function study({samples,validation=samples,days,choice,bands,addEvidence,overall,formal,original}) {
  const training=readiness(samples,bands);
  const calibrationTest=calibration(validation,bands);
  const source=choice.source;
  const sample=days.filter(d=>d.phase===source);
  const scores=sample.flatMap(d=>d.items.filter(i=>i.action==='add')
    .map(i=>d.forecasts.get(i.code)?.full[2]).filter(Number.isFinite));
  const scored=sample.map(d=>({...d,items:d.items.map(i=>{
    const p=d.forecasts.get(i.code);
    return i.action!=='add' ? i : {...i,covered:!!p,conflict:p?.risk===true};
  })}));
  // 两种独立试算。单看概率没有否决权限。若所有证据齐全，最多保护原本会被误拦的加仓，
  // 不再拦截其他基金。缺预测时使用原五策略决定，检验时也必须这样做。
  const risk=addEvidence(scored);
  const joint=sample.map(d=>({...d,items:d.items.map(i=>{
    const p=d.forecasts.get(i.code);
    return i.action==='add' && Signal.supportsAdd(p) ? {...i,conflict:false} : i;
  })}));
  const baseline=addEvidence(sample), selective=addEvidence(joint);
  const changed=sample.map(d=>d.items.filter(i=>i.action==='add' && i.conflict
    && Signal.supportsAdd(d.forecasts.get(i.code))));
  const saved=changed.flat();
  const improve=(a,b,min=0)=>a.decided>0 && b.decided>0 && b.hitRate>a.hitRate
    && b.hitRate-a.hitRate>=min-1e-9 && b.hitRate*Math.sqrt(b.coverageRate)>a.hitRate*Math.sqrt(a.coverageRate);
  const adds=ds=>ds.filter(d=>d.items.some(i=>i.action==='add'));
  const pairs=adds(sample), candidates=adds(joint);
  const split=Math.floor(pairs.length/2);
  const compare=(a,b)=>improve(addEvidence(a).filtered,addEvidence(b).filtered);
  const win=saved.length>=4 && changed.filter(rows=>rows.length).length>=3
    && improve(baseline.filtered,selective.filtered,.03) && selective.dayGain>baseline.dayGain
    && compare(pairs.slice(0,split),candidates.slice(0,split)) && compare(pairs.slice(split),candidates.slice(split));
  const reason=source==='off' ? '五策略概率对照已暂停'
    : source!=='live' ? '仅积累准点实推，历史模型不能改变建议'
    : !formal ? '正式基金模型尚未通过原有验证'
    : !calibrationTest.passed ? '实推涨跌概率、校准或分段误差尚未达标'
    : !original || !overall(sample).passed || !baseline.passed ? '原五策略总体或加仓对照尚未达标'
    : !risk.passed || !selective.passed || !overall(joint).passed ? '独立风险或联合加仓对照尚未达标'
    : !win ? '相对原五策略的加仓增益尚未达标' : '';
  return {source,training,calibration:calibrationTest,risk,selective,baseline,engines:engineStats(days),
    predicted:scores.length,maxDown:scores.length?Math.max(...scores):null,
    passed:!reason,reason:reason || '原有验证和增量对照均通过',
    model:choice.model ? {days:choice.model.days,rows:choice.model.full.samples,through:choice.model.through} : null};
}
module.exports={observations,readiness,modelOf,annotate,study,calibration};
