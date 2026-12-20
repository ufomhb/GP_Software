'use strict';

// 五个模拟盘引擎只提供决策时可验证的信号。原始股票与报价不随基金记录持久化。
const { MIN_COVERED, MIN_TOTAL_WEIGHT } = require('./fund-estimate');
const { trainSoftmax, predictOne } = require('../../lib/quant/model');
const { bearish } = require('./fund-pretraining');
const { createHash } = require('node:crypto');
const { QUANT_GATES } = require('./strategy-quant');
const { MIN_DAYS } = require('./strategy-readiness');

const VERSION = 'fund-basket-1';
const ENGINES = ['rules','adaptive','multi','breadth','trend'];
const BASIC = 5;
const round = v => Math.round(v * 1e6) / 1e6;
const validSide = side => side === 1 || side === -1;
const covered = (n,w,total) => n >= MIN_COVERED && w + 1e-9 >= MIN_TOTAL_WEIGHT && w*2 + 1e-9 >= total;
const pct = q => Number.isFinite(q?.price) && q.price>0 && Number.isFinite(q.prevClose) && q.prevClose>0
  ? 100*(q.price/q.prevClose - 1) : null;
const isDay = d => typeof d==='string' && /^\d{4}-\d{2}-\d{2}$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;

// 离线样本只按名单、推送时间和研究定义匹配。真实成绩仍受完整决策口径约束。
function scope(rows,slot,rules,bands) {
  const codes=rows.filter(r=>r.held).map(r=>String(r.code)).sort();
  return createHash('sha256').update(JSON.stringify([VERSION,codes,slot,rules.addDip,bands.addBand,bands.cutBand])).digest('hex');
}

// 行情基线与加入五策略后的模型使用完全相同的基金和时刻。单只股票只贡献一次市值权重。
function basketFeatures({plan,signals,quotes,market,fund}) {
  const move = pct(market);
  if (!Number.isFinite(move) || !Number.isFinite(market.high) || !Number.isFinite(market.low)
    || !(market.low>0 && market.low<=market.price && market.price<=market.high)) return null;
  const {stocks,total} = plan;
  if (!(total>0 && total<=100.1) || !Array.isArray(stocks)
    || new Set(stocks.map(s=>s.secid)).size!==stocks.length) return null;
  let weight=0, count=0, sum=0, down=0, squares=0;
  const signed = Object.fromEntries(ENGINES.map(k=>[k,0]));
  for (const {secid,weight:w} of stocks) {
    const votes=signals.get(secid), change=pct(quotes.get(secid));
    if (!votes || !Number.isFinite(w) || !(w>0) || !Number.isFinite(change)) continue;
    count++;
    weight+=w;
    sum+=w*change;
    if (change<0) down+=w;
    squares+=w*change*change;
    for (const name of ENGINES) if (validSide(votes[name])) signed[name]+=w*votes[name];
  }
  if (!covered(count,weight,total) || weight>total+1e-9) return null;
  const avg=sum/weight, range=market.high-market.low;
  const base=[avg, down/weight, Math.sqrt(Math.max(0,squares/weight-avg*avg)),move,
    range ? (market.price-market.low)/range : .5];
  // 只在原引擎通过个股质量、披露覆盖及 65% 同向门槛后计算净方向权重。
  // 强度为有方向的净权重除以总披露权重，缺失不算看跌。周期组三版本不能获得三票。
  const strength = name => validSide(fund.engines[name]?.side) ? signed[name]/total : null;
  const cycles=ENGINES.slice(2).map(strength).filter(Number.isFinite);
  const split=new Set(cycles.map(Math.sign)).size>1;
  const cycle=!cycles.length || split ? null : cycles.reduce((s,v)=>s+v,0)/cycles.length;
  const x=[...base,strength('rules'),strength('adaptive'),cycle,fund.side];
  // 是否达到回调门槛在未舍入的涨跌幅上判断，不能让显示用的四舍五入改变样本。
  return {version:VERSION,x:x.map((v,i)=>v===null || !i ? v : round(v)),count,weight:round(weight),total:round(total)};
}

function validInput(basket) {
  const x=basket?.x;
  return basket?.version===VERSION && Number.isInteger(basket.count) && basket.count>=MIN_COVERED && basket.count<=10
    && Number.isFinite(basket.weight) && Number.isFinite(basket.total)
    && basket.weight<=basket.total && basket.total<=100.1 && covered(basket.count,basket.weight,basket.total)
    && Array.isArray(x) && x.length===9
    && x.slice(0,BASIC).every(Number.isFinite) && x[0]>-100 && x[3]>-100
    && x[1]>=0 && x[1]<=1 && x[2]>=0 && x[4]>=0 && x[4]<=1
    && x.slice(BASIC,8).every(v=>v===null || (Number.isFinite(v) && Math.abs(v)<=1))
    && (validSide(x[8]) || x[8]===0);
}

function isPullback(basket,addDip) {
  return validInput(basket) && Number.isFinite(addDip) && addDip>0 && basket.x[0]<=-addDip;
}

function fitBasket(rows, before, bands) {
  if (!isDay(before) || ![bands?.addBand,bands?.cutBand].every(v=>Number.isFinite(v) && v>0)) return null;
  const sample=rows.filter(r=>isDay(r.day) && isDay(r.known) && r.day<r.known && r.known<before && Number.isFinite(r.ret)
    && validInput(r.basket)).sort((a,b)=>a.day.localeCompare(b.day) || a.code.localeCompare(b.code));
  const dates=sample.map(r=>r.day);
  if (new Set(sample.map(r=>r.day+'/'+r.code)).size!==sample.length) return null;
  const y=sample.map(r=>r.ret>=bands.addBand ? 0 : r.ret<=-bands.cutBand ? 2 : 1);
  const counts=[0,1,2].map(i=>y.filter(v=>v===i).length);
  if (new Set(dates).size<MIN_DAYS || sample.length<QUANT_GATES.minSamples
    || Math.min(...counts)<QUANT_GATES.minPerClass) return null;
  const opts={k:3,l2:.12,maxIter:160,dates,labelDates:sample.map(r=>r.known)};
  const X=sample.map(r=>r.basket.x);
  const full=trainSoftmax({X,y,opts});
  const base=trainSoftmax({X:X.map(x=>x.slice(0,BASIC)),y,opts});
  if (!base || !full) return null;
  const byCode=new Map();
  for (const [i,{code}] of sample.entries()) {
    if (!byCode.has(code)) byCode.set(code,[0,0,0]);
    byCode.get(code)[y[i]]++;
  }
  const individual=Object.fromEntries([...byCode].map(([code,n])=>[code,n.map(c=>c/(n[0]+n[1]+n[2]))]));
  return {version:VERSION,full,base,individual,prior:counts.map(c=>c/sample.length),days:new Set(dates).size,
    known:sample.map(r=>r.known).sort().at(-1),through:dates.at(-1)};
}

const valid=p=>Array.isArray(p) && p.length===3 && p.every(v=>Number.isFinite(v) && v>=0 && v<=1)
    && Math.abs(p[0]+p[1]+p[2]-1)<1e-6;

function validModel(m,day) {
  const vec=(x,n)=>Array.isArray(x) && x.length===n && x.every(Number.isFinite);
  const ok=(f,n)=>f?.k===3 && vec(f.mean,n) && vec(f.std,n) && f.std.every(v=>v>0)
    && vec(f.b,3) && Array.isArray(f.W) && f.W.length===3 && f.W.every(w=>vec(w,n));
  return m?.version===VERSION && isDay(m.through) && isDay(m.known) && isDay(day)
    && m.through<m.known && m.known<day && Number.isInteger(m.days) && m.days>=MIN_DAYS
    && Number.isInteger(m.full?.samples) && m.full.samples>=Math.max(m.days,QUANT_GATES.minSamples)
    && m.full.samples===m.base?.samples && valid(m.prior)
    && m.prior.every(p=>p*m.full.samples+1e-9>=QUANT_GATES.minPerClass)
    && ok(m.full,9) && ok(m.base,BASIC);
}

function validPrediction(p,day) {
  return p?.version===VERSION && isDay(p.through) && isDay(p.known) && isDay(day)
    && p.through<p.known && p.known<day && [p.full,p.base,p.prior,p.individual].every(valid)
    && p.risk===bearish(p.full);
}

// 单纯没有触发风险绝不是支持加仓的证据。只有明确看涨，才试算是否保留原建议。
function supportsAdd(p) {
  return valid(p?.full) && p.risk===false && p.full[0]>=.55;
}

function predictBasket(model,basket,day,code) {
  if (!validInput(basket) || !validModel(model,day)) return null;
  const full=predictOne(model.full,basket.x);
  const base=predictOne(model.base,basket.x.slice(0,BASIC));
  const p={version:VERSION,through:model.through,known:model.known,full,base,prior:model.prior,
    individual:model.individual?.[code] ?? model.prior,risk:bearish(full)};
  return validPrediction(p,day) ? p : null;
}

module.exports = {VERSION,ENGINES,scope,basketFeatures,validInput,isPullback,fitBasket,predictBasket,validModel,validPrediction,supportsAdd};
