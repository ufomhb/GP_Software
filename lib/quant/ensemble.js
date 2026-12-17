'use strict';

const { trainSoftmax, predictOne, auc, brier, ece, accuracy } = require('./model');
const { FACTOR_KEYS } = require('./factors');
const conditional = require('./conditional');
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

// 以连续五个可验证日为一组，计算配对损失差的标准误。末组天数不足时按实际天数加权。
function pairedSE(losses, best) {
  const n = losses.length;
  const diff = losses.map((x, i) => x - best[i]);
  const mean = diff.reduce((a, b) => a + b, 0) / n;
  let squares = 0;
  const blocks = Math.ceil(n / 5);
  for (let i = 0; i < n; i += 5) {
    const sum = diff.slice(i, i + 5).reduce((s, x) => s + x - mean, 0);
    squares += sum * sum;
  }
  return blocks > 1 ? Math.sqrt(squares * blocks / (blocks - 1)) / n : Infinity;
}

// 同一组内层验证日上，先找误差最低者，再选与它的差距在一个标准误以内、技术权重最小的方案。
// 技术因子没有额外信息时，允许完全退回训练段的频率估计。不会向量化决策强塞固定的技术权重。
function selectBlend(byDay) {
  const days = byDay.size;
  if (days < 10) return { weights: [0, 0, 1], days, method: 'fixed' };
  const scores = [];
  for (let total = 0; total <= 4; total++) {
    for (let full = 0; full <= total; full++) {
      const weights = [full / 4, (total - full) / 4, 1 - total / 4];
      const losses = [];
      for (const samples of byDay.values()) {
        let sum = 0;
        for (const row of samples) sum += loss(combine(row.full, row.reference, row.prior, weights), row.y);
        losses.push(sum / samples.length);
      }
      scores.push({ weights, losses, risk: losses.reduce((a, b) => a + b, 0) / days });
    }
  }
  const best = scores.reduce((a, b) => a.risk <= b.risk ? a : b);
  const selected = scores.filter(c => c.risk - best.risk <= pairedSE(c.losses, best.losses) + 1e-12)
    .sort((a, b) => b.weights[2] - a.weights[2] || a.risk - b.risk)[0];
  return { weights: selected.weights, days, method: 'nested', selection: 'paired-one-se',
    baseline: round(scores[0].risk), selected: round(selected.risk), minimum: round(best.risk) };
}

// 权重只使用外层训练段内部的两次前推结果。每个交易日等权，避免某天持仓数量多导致权重失真。
function calibrate(rows,pooled) {
  const dates=[...new Set(rows.map(s=>s.date))];
  const byDay=new Map();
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
  return selectBlend(byDay);
}

function train(rows, {pooled=true, adaptive=pooled}={}) {
  const model=models(rows,pooled);
  if (!model) return null;
  const regime=adaptive ? conditional.fit(rows) : null;
  return {...model,regime,blend:{...calibrate(rows,pooled),priorMode:pooled?'pooled':'global',priorWeight:pooled?60:0,
    conditionalWeight:regime?.weight||0}};
}

function predict(model,x,code) {
  const full=predictOne(model,x);
  if (!model?.blend || !model.reference || !full) return {p:full};
  const reference=predictOne(model.reference,x);
  const fundPrior=priorOf(model,code);
  const q4=combine(full,reference,fundPrior,model.blend.weights);
  const p=conditional.predict(model.regime,x,q4,fundPrior);
  return {p,q4,adjusted:p!==q4,reference,prior:model.prior,fundPrior,blend:model.blend};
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
function pairedInterval(rows,key='reference',metric='brier') {
  const groups=new Map();
  for (const row of rows) {
    if (!row.date || !Array.isArray(row[key]) || !Array.isArray(row.p)) return null;
    const delta=metric==='accuracy'
      ? Number(row.p.indexOf(Math.max(...row.p))===row.y)-Number(row[key].indexOf(Math.max(...row[key]))===row.y)
      : loss(row[key],row.y)-loss(row.p,row.y);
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
    const baseline=describe(rows,'prior'), reference=describe(rows,'reference'), q4=describe(rows,'q4');
    return {from:rows[0].date,to:rows.at(-1).date,trainEnd,knownBy,training,blend,n:rows.length,...m,baseline,reference,q4,
      improved:m.multiBrier < baseline.multiBrier};
  });
  const overall=describe(predictions,'p'), reference=describe(predictions,'reference'), baseline=describe(predictions,'prior');
  const fundPrior=describe(predictions,'fundPrior');
  const byCode = new Map();
  for (const row of predictions) {
    if (row.code == null) continue;
    if (!byCode.has(row.code)) byCode.set(row.code, []);
    byCode.get(row.code).push(row);
  }
  const funds = [...byCode].map(([code, rows]) => {
    const predicted = describe(rows, 'p'), frequency = describe(rows, 'fundPrior');
    return { code, n: rows.length, from: rows[0].date, to: rows.at(-1).date, accuracy: predicted.accuracy,
      multiBrier: predicted.multiBrier, prior: frequency?.multiBrier ?? null,
      skill: frequency?.multiBrier > 0 ? round(1 - predicted.multiBrier / frequency.multiBrier) : null };
  });
  const q4=describe(predictions,'q4');
  return {windows,q4,adjusted:predictions.filter(r=>r.adjusted).length,
    accuracyInterval:pairedInterval(predictions,'q4','accuracy'),
    improved:windows.filter(w=>w.improved).length,reference,baseline,fundPrior,funds,
    multiBrier:overall.multiBrier,downBrier:overall.downBrier,
    paired:{q4:pairedInterval(predictions,'q4'),reference:pairedInterval(predictions),baseline:pairedInterval(predictions,'prior'),fundPrior:pairedInterval(predictions,'fundPrior')},
    skill:baseline.multiBrier>0?round(1-overall.multiBrier/baseline.multiBrier):null};
}

module.exports={train,predict,describe,diagnostics,pairedInterval,selectBlend};
