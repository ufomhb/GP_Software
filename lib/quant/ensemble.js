'use strict';

const { trainSoftmax, predictOne, auc, brier, ece, accuracy } = require('./model');
const { FACTOR_KEYS } = require('./factors');
const round = v => Number.isFinite(v) ? Math.round(v*1e6)/1e6 : null;
const legacyCount = FACTOR_KEYS.indexOf('volShift');

function prior(rows) {
  const counts=[1,1,1];
  for (const {y} of rows) counts[y]++;
  return counts.map(n=>n/(rows.length+3));
}

// 三类概率的 Brier 损失取逐类平方误差之和，取值范围 0 到 2。
function loss(p,y) {
  let sum=0;
  for (let i=0;i<3;i++) sum+=(p[i]-Number(y===i))**2;
  return sum;
}

// 只使用本折训练样本。把单只基金的三类频率向组合频率收缩，小样本避免极端概率。
// 60 是固定的先验样本量，不通过样本外区间搜索。
function pooledPrior(rows,global) {
  const counts=new Map();
  for(const r of rows){
    if (r.code==null) continue;
    const code=String(r.code);
    if(!counts.has(code))counts.set(code,[0,0,0]);
    counts.get(code)[r.y]++;
  }
  const entries=[];
  for(const [code,c] of counts) {
    const n=c[0]+c[1]+c[2], shrink=60;
    entries.push([code,c.map((v,i)=>(v+shrink*global[i])/(n+shrink))]);
  }
  return Object.fromEntries(entries);
}

function priorOf(model,code) {
  return Object.hasOwn(model.pooled || {},code)?model.pooled[code]:model.prior;
}

function models(rows, pooled) {
  const dates=rows.map(s=>s.date);
  const labelDates=rows.map(s=>s.nextDate);
  const X=rows.map(s=>s.x), y=rows.map(s=>s.y);
  // 对照组保留旧版 15 个因子及惩罚项，与新版共用严格的按日切分。
  const reference=trainSoftmax({X:X.map(row=>row.slice(0,legacyCount)),y,opts:{k:3,dates,labelDates}});
  const full=trainSoftmax({X,y,opts:{k:3,l2:0.12,dates,labelDates}});
  const base=prior(rows);
  return reference && full ? {...full,reference,prior:base,pooled:pooled?pooledPrior(rows,base):null} : null;
}

function combine(full,reference,prior,w) {
  return full.map((v,i)=>v*w[0]+reference[i]*w[1]+prior[i]*w[2]);
}

// 权重只使用外层训练段内部的两次前推结果。每个交易日等权，避免某天持仓数量多导致权重失真。
function calibrate(rows,pooled) {
  const dates=[...new Set(rows.map(s=>s.date))];
  const byDay=new Map();
  const defaults=[0.5,0.25,0.25];
  if (dates.length>=30) {
    const cuts=[Math.floor(dates.length*0.6),Math.floor(dates.length*0.8),dates.length];
    for (let i=0;i<2;i++) {
      const first=dates[cuts[i]], end=dates[cuts[i+1]];
      const training=rows.filter(r=>r.date<first && (!r.nextDate || r.nextDate<first));
      const model=models(training,pooled);
      if (!model) continue;
      for (const r of rows) {
        if (r.date<first || (end && r.date>=end)) continue;
        if (!byDay.has(r.date)) byDay.set(r.date,[]);
        byDay.get(r.date).push({y:r.y,full:predictOne(model,r.x),reference:predictOne(model.reference,r.x),prior:priorOf(model,r.code)});
      }
    }
  }
  if (byDay.size<10) return {weights:defaults,days:byDay.size,method:'fixed'};
  let best=Infinity, weights=defaults;
  // 少量候选并向稳健的固定混合收缩。外层检验区间不参与此处选权。
  for (let a=0;a<=4;a++) for (let b=0;b<=4-a;b++) {
    if (!a && !b) continue;
    const w=[a/4,b/4,1-(a+b)/4];
    let risk=0;
    for (const samples of byDay.values()) {
      let score=0;
      for (const row of samples) score+=loss(combine(row.full,row.reference,row.prior,w),row.y);
      risk+=score/samples.length;
    }
    risk+=0.08*w.reduce((s,v,i)=>s+(v-defaults[i])**2,0);
    if (risk<best) { best=risk; weights=w; }
  }
  return {weights,days:byDay.size,method:'nested'};
}

function train(rows, {pooled=true}={}) {
  const model=models(rows,pooled);
  return model && {...model,blend:{...calibrate(rows,pooled),priorMode:pooled?'pooled':'global',priorWeight:pooled?60:0}};
}

function predict(model,x,code) {
  const full=predictOne(model,x);
  if (!model?.blend || !model.reference || !full) return {p:full};
  const reference=predictOne(model.reference,x);
  const p=combine(full,reference,priorOf(model,code),model.blend.weights);
  return {p,reference,prior:model.prior,blend:model.blend};
}

function describe(rows,key) {
  if (!rows.length || !rows.every(row=>Array.isArray(row[key]))) return null;
  const probs=rows.map(r=>r[key]), y=rows.map(r=>r.y);
  const up=probs.map(p=>p[0]), down=probs.map(p=>p[2]);
  const upLabels=y.map(c=>Number(c===0)), downLabels=y.map(c=>Number(c===2));
  return {
    accuracy:accuracy(probs,y),auc:auc(up,upLabels),downAuc:auc(down,downLabels),
    ece:ece(up,upLabels,5).ece,downEce:ece(down,downLabels,5).ece,
    downBrier:brier(down,downLabels),
    multiBrier:round(probs.reduce((s,p,i)=>s+loss(p,y[i]),0)/rows.length),
  };
}

// 以交易日为单位配对。每次抽取连续 5 日，保留同日相关性与短期连续性。
// 用固定种子便于重现，区间只作样本外差值诊断，不反向用于训练、选权或反复调门槛。
function pairedInterval(rows,key='reference') {
  const groups=new Map();
  for (const row of rows) {
    if (!row.date || !Array.isArray(row[key]) || !Array.isArray(row.p)) return null;
    const delta=loss(row[key],row.y)-loss(row.p,row.y);
    if (!Number.isFinite(delta)) return null;
    const day=groups.get(row.date) || {sum:0,n:0};
    day.sum+=delta;
    day.n++;
    groups.set(row.date,day);
  }
  const n=groups.size;
  if (n<20) return null;
  const days=[...groups.keys()].sort().map(date=>groups.get(date).sum/groups.get(date).n);
  const draws=1000,block=5;
  let seed=0x473250;
  const sample=[];
  for (let draw=0;draw<draws;draw++) {
    let sum=0;
    for (let i=0;i<n;i+=block) {
      seed=(Math.imul(1664525,seed)+1013904223)>>>0;
      const start=Math.floor((seed/4294967296)*n);
      for (let j=0;j<block && i+j<n;j++) sum+=days[(start+j)%n];
    }
    sample.push(sum/n);
  }
  sample.sort((a,b)=>a-b);
  return {days:n,block,draws,level:0.95,delta:round(days.reduce((a,b)=>a+b,0)/n),
    low:round(sample[24]),high:round(sample[974])};
}

function diagnostics(predictions) {
  const grouped=new Map();
  for (const r of predictions) {
    if (!grouped.has(r.fold)) grouped.set(r.fold,[]);
    grouped.get(r.fold).push(r);
  }
  const windows=[...grouped.values()].map(rows=>{
    const {trainEnd,knownBy,training,blend}=rows[0];
    const m=describe(rows,'p');
    const baseline=describe(rows,'prior'), reference=describe(rows,'reference');
    return {from:rows[0].date,to:rows.at(-1).date,trainEnd,knownBy,training,blend,n:rows.length,...m,baseline,reference,
      improved:m.multiBrier < baseline.multiBrier};
  });
  const overall=describe(predictions,'p'), reference=describe(predictions,'reference'), baseline=describe(predictions,'prior');
  return {windows,improved:windows.filter(w=>w.improved).length,reference,baseline,
    multiBrier:overall.multiBrier,downBrier:overall.downBrier,
    paired:{reference:pairedInterval(predictions),baseline:pairedInterval(predictions,'prior')},
    skill:baseline.multiBrier>0?round(1-overall.multiBrier/baseline.multiBrier):null};
}

module.exports={train,predict,diagnostics,pairedInterval};
