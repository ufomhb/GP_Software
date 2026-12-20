'use strict';

// 只研究正式净值的历史规律，不还原当日估值、重仓或交易建议。预训练数据、
// 留出结果和权重独立于实盘样本，不能据此放行。正式候选也必须另过原有检验。
const { buildFactors } = require('../../lib/quant/factors');
const { trainSoftmax, predictOne, auc } = require('../../lib/quant/model');

const VERSION = 'nav-lag2-v1';
const DOWN_THRESHOLD = 0.55;
const FEATURES = ['ma20Dist','ret5','ret20','consec','dd20','eff10','atrPct','volShift',
  'downShare','shock','rel5','rel20','mktRet1','mktMa20Dist'];
const CLASSES = ['up','flat','down'];
const LAG = 2, LOOKBACK = 21;
const isDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
const ratio = (a,b) => b ? a / b : null;
const validProb = p => Array.isArray(p) && p.length === 3
  && p.every(v => Number.isFinite(v) && v >= 0 && v <= 1)
  && Math.abs(p[0]+p[1]+p[2]-1) < 1e-6;

// 预先固定，不在历史留出段或实盘窗口搜索最有利的阈值。
function bearish(probs) {
  return validProb(probs) && probs[2] >= DOWN_THRESHOLD;
}

function indexByDate(bars, before) {
  const map = new Map();
  for (const bar of bars || []) {
    if (!isDate(bar?.d) || bar.d >= before) continue;
    // 冲突日期保留在交易日历中但不取值，不能向前跨过一个交易日改算。
    map.set(bar.d,map.has(bar.d) ? null : bar);
  }
  return map;
}

// 指数断档时，已有的净值日可证明该交易日存在。保留缺口作为无效日期，
// 避免窗口跳过它，把 D+2 错当成 D+1。额外日期只用于拦截，不能补指数。
function calendar(index, funds) {
  const all = new Set(index.keys());
  const market = [...all].sort();
  for (const [,nav] of funds) for (const d of nav.keys()) {
    if (isDate(d) && d >= market[0] && d <= market.at(-1)) all.add(d);
  }
  return all.size === market.length ? market : [...all].sort();
}

function reported(row) {
  const nav = row?.nav ?? row?.c;
  return Number.isFinite(nav) && nav > 0 && !row.est && row.verified !== false
    && row.reported !== false && Number.isFinite(row.pct) && row.pct > -100;
}

// 历史与实时共用同一特征函数。日历以指数交易日为准，D 日下午只取截至
// D-2 的 21 个交易日。净值按正式日涨跌幅连乘，避免把分红、拆分当成下跌。
function observation(nav, index, dates, i) {
  const end = i - LAG, start = end - LOOKBACK + 1;
  if (start < 0) return null;
  const bars = [], marketBars = [];
  let price = 100;
  for (let j=start; j<=end; j++) {
    const d = dates[j], row = nav.get(d), market = index.get(d);
    if (!reported(row) || (row.knownDate && row.knownDate >= dates[i])
      || !Number.isFinite(market?.c) || market.c <= 0) return null;
    price *= 1 + row.pct/100;
    if (!Number.isFinite(price) || price <= 0) return null;
    bars.push({d,c:price,pct:row.pct});
    marketBars.push({d,c:market.c});
  }
  const {ready,values} = buildFactors({bars,marketBars});
  if (!ready || !Number.isFinite(values.mktRet1)) return null;
  const pct = bars.at(-1).pct;
  return {x:[pct,...FEATURES.map(k => values[k] ?? null)],pct};
}

function fit(rows) {
  if (new Set(rows.map(r => r.y)).size !== 3) return null;
  return trainSoftmax({X:rows.map(r => r.x), y:rows.map(r => r.y), opts:{
    k:3, l2:0.12, maxIter:160, dates:rows.map(r => r.date), labelDates:rows.map(r => r.knownBy),
  }});
}

function holdoutOf(rows, addBand) {
  const dates = [...new Set(rows.map(r => r.date))];
  const start = dates[Math.floor(dates.length*0.8)];
  // 留出最后 20% 的交易日，边界前仍未披露的标签不能进入拟合、标准化或基准。
  const train = rows.filter(r => r.knownBy < start);
  const test = rows.filter(r => r.date >= start);
  const model = fit(train);
  if (!model || !test.length) return null;
  const prior = CLASSES.map((_,i) => train.filter(r => r.y === i).length / train.length);
  const loss = (p,y) => p.reduce((s,v,i) => s + (v - Number(i === y))**2,0);
  const total = test.length, dipDays = new Set(), risks = [], down = [];
  const priorDips = train.filter(row => row.dip && Math.abs(row.ret)>=addBand);
  let right = 0, brier = 0, baselineBrier = 0, triggered = 0;
  let neutral = 0, hitRisk = 0, missRisk = 0;
  const dip = {right:0,decided:0,filteredRight:0,filteredDecided:0,avoided:0,missed:0};
  for (const row of test) {
    const p = predictOne(model,row.x);
    if (!validProb(p)) return null;
    right += Number(p.indexOf(Math.max(...p)) === row.y);
    brier += loss(p,row.y);
    baselineBrier += loss(prior,row.y);
    const block = bearish(p);
    triggered += Number(block);
    // D-2 的回落只是研究情形，不等同于实盘发出的回调加仓。加仓两侧均按 addBand 评判。
    if (!row.dip) continue;
    if (Math.abs(row.ret) < addBand) { neutral++; continue; }
    const hit = row.ret >= addBand;
    risks.push(p[2]);
    down.push(Number(!hit));
    if (hit) hitRisk += p[2]; else missRisk += p[2];
    dipDays.add(row.date);
    dip.decided++;
    dip.right += Number(hit);
    if (block) {
      if (hit) dip.missed++;
      else dip.avoided++;
    } else {
      dip.filteredDecided++;
      dip.filteredRight += Number(hit);
    }
  }
  // 对照两端都用同一组可判定样本，保留未舍入概率。无样本的均值、极值不显示成 0。
  const downAuc = auc(risks,down);
  risks.sort((a,b) => a-b);
  const mid = Math.floor(risks.length/2);
  const risk = {threshold:DOWN_THRESHOLD, triggered:dip.avoided + dip.missed, neutral,
    downAuc, trainDown:priorDips.filter(row=>row.ret<=-addBand).length, trainDecided:priorDips.length,
    min:risks[0] ?? null, max:risks.at(-1) ?? null,
    median:risks.length ? (risks[mid] + risks[Math.floor((risks.length-1)/2)])/2 : null,
    meanRight:ratio(hitRisk,dip.right),meanWrong:ratio(missRisk,dip.decided-dip.right)};
  return {
    holdout:{from:start,to:test.at(-1).date,days:new Set(test.map(r => r.date)).size,
      trainKnownBy:train.reduce((d,r) => d > r.knownBy ? d : r.knownBy,''),
      right,total,triggered,accuracy:right/total,brier:brier/total,baselineBrier:baselineBrier/total},
    dip:{...dip,days:dipDays.size,hitRate:ratio(dip.right,dip.decided),risk},
  };
}

function trainPretraining({navByCode,marketBars,before,bands={},addDip=1.2}={}) {
  const summary = {version:VERSION,ready:false,reason:'',before,addDip,rows:0,days:0,from:'',to:'',
    counts:{up:0,flat:0,down:0},labelThrough:'',knownBy:'',holdout:null,dip:null};
  const fail = reason => ({model:null,summary:{...summary,reason}});
  const {addBand=0.3,cutBand=0.3} = bands;
  if (!(navByCode instanceof Map) || !Array.isArray(marketBars) || !isDate(before)
    || ![addBand,cutBand,addDip].every(x => Number.isFinite(x) && x > 0)) {
    return fail('缺少有效的预训练区间或行情');
  }
  const index = indexByDate(marketBars,before);
  const funds = [...navByCode].filter(([,nav]) => nav instanceof Map)
    .sort(([a],[b]) => String(a).localeCompare(String(b)));
  const dates = calendar(index,funds);
  const rows = [];
  // D+1 标签另留两个完整交易日，最后一个缓冲日必须早于正式验证起点。
  // 无原始披露时刻的远期净值只在独立研究段采用这个假设。
  for (let i=LOOKBACK+LAG-1; i+1+LAG<dates.length; i++) {
    const date = dates[i], label = dates[i+1], buffer = dates[i+1+LAG];
    if (!dates.slice(i-1,i+2+LAG).every(d => index.get(d))) continue;
    for (const [code,nav] of funds) {
      const next = nav.get(label);
      if (!reported(next)) continue;
      const knownBy = next.knownDate > buffer ? next.knownDate : buffer;
      if (!isDate(knownBy) || knownBy >= before) continue;
      const obs = observation(nav,index,dates,i);
      if (!obs) continue;
      const ret = next.pct, y = ret >= addBand ? 0 : ret <= -cutBand ? 2 : 1;
      rows.push({date,code:String(code),knownBy,x:obs.x,y,ret,dip:obs.pct <= -addDip});
      summary.counts[CLASSES[y]]++;
      summary.labelThrough = label;
      if (knownBy > summary.knownBy) summary.knownBy = knownBy;
    }
  }
  summary.rows = rows.length;
  summary.days = new Set(rows.map(r => r.date)).size;
  summary.from = rows[0]?.date || '';
  summary.to = rows.at(-1)?.date || '';
  if (summary.days < 32 || rows.length < 60 || Object.values(summary.counts).some(n => n < 10)) {
    return fail('独立预训练至少需要 32 个决策日、60 条样本且每类至少 10 条');
  }
  const metrics = holdoutOf(rows,addBand);
  if (!metrics) return fail('历史前段的三类样本不足，无法完成时间留出检验');
  // 先完成独立的时间留出检验，再按同一固定规格在正式样本之前的全部历史上重拟合。
  const fitted = fit(rows);
  if (!fitted) return fail('历史模型无法拟合');
  const codes = [...new Set(rows.map(r => r.code))].sort();
  const model = {...fitted,version:VERSION,before,knownBy:summary.knownBy,codes};
  return {model,summary:{...summary,...metrics,ready:true}};
}

function predictPretraining({model,code,bars,marketBars,date}={}) {
  if (model?.version !== VERSION || !isDate(date) || !isDate(model.before) || !isDate(model.knownBy)
    || model.knownBy >= model.before || date < model.before || !Array.isArray(model.codes)
    || !model.codes.includes(String(code)) || !Array.isArray(bars) || !Array.isArray(marketBars)) return null;
  if (!marketBars.some(b => b?.d === date)) return null;
  const index = indexByDate(marketBars,date);
  const nav = indexByDate(bars,date);
  const dates = calendar(index,[[code,nav]]);
  if (!index.get(dates.at(-1))) return null;
  for (const d of nav.keys()) if (d > dates.at(-1)) return null;
  dates.push(date);
  const obs = observation(nav,index,dates,dates.length-1);
  const vector = (v,n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite);
  if (!obs || model.k !== 3 || !Array.isArray(model.W) || model.W.length !== 3 || !vector(model.b,3)
      || ![model.mean,model.std,...model.W].every(r => vector(r,obs.x.length))
      || model.std.some(v => v <= 0)) return null;
  const p = predictOne(model,obs.x);
  return validProb(p) ? p : null;
}

module.exports = { trainPretraining, predictPretraining, bearish };
