'use strict';

// 趋势版的盘前候选范围。不能产生买卖意向，盘中仍走同一套模型、账户及执行检查。
const A = require('./paper-automation');
const Q = require('./paper-quant');
const Training = require('./stock-training');
const Model = require('../../lib/quant/stock-model');
const Breadth = require('../../lib/quant/stock-breadth');
const Trend = require('../../lib/quant/stock-trend');

const TARGET = 100;
const MINIMUM = 4000;
const BENCHMARKS = [
  ['100.SPX','标普500','us'], ['100.NDX','纳斯达克','us'],
  ['100.HSI','恒生指数','hk'], ['124.HSTECH','恒生科技','hk'],
];
const clamp = n => Math.min(1, Math.max(0,n));
const round = n => Math.round(n*10000)/10000;
const mean = list => list.reduce((s,x)=>s+x,0)/list.length;
const secidOf = s => (s.symbol.startsWith('sh') ? '1.' : '0.') + s.code;
const marketOf = s => String(s.symbol).slice(0,2);
const validBar = b => [b?.o,b?.h,b?.l,b?.c].every(v=>Number.isFinite(v)&&v>0)
  && b.h>=Math.max(b.o,b.c) && b.l<=Math.min(b.o,b.c);

function daily(history,day,previous,holidays) {
  const bars = Training.completed(history,day,holidays);
  if (history?.stale || bars.at(-1)?.d!==previous || bars.length<180 || !bars.slice(-61).every(validBar)) return null;
  return bars;
}

// 美股和港股分别取盘前已经收盘、日期早于本日的最近一根。
// 同一地区内各指数等权，再合并地区，避免同一市场重复占权。
function environment({day,previous,holidays,index,overseas}) {
  const bars=daily(index,day,previous,holidays);
  if (!bars) throw new Error('沪深 300 日线未到上一交易日');
  const returns = a => 100*(a.at(-1).c/a.at(-2).c-1);
  const external=[];
  for (const [id,name,region] of BENCHMARKS) {
    const h=overseas.get(id);
    const a=Array.isArray(h?.candles)?h.candles.filter(b=>b?.d<day && /^\d{4}-\d\d-\d\d$/.test(b.d)):null;
    if (h?.stale || !a || a.length<2 || a.at(-1).d<A.dateAddDays(day,-6)
      || a.at(-1).d<=a.at(-2).d || !a.slice(-2).every(b=>Number.isFinite(b.c)&&b.c>0)
      || Math.abs(returns(a))>30) continue;
    external.push({id,name,region,day:a.at(-1).d,pct:round(returns(a))});
  }
  const regions=['us','hk'].map(g=>external.filter(x=>x.region===g)).filter(a=>a.length);
  if (!regions.length) throw new Error('外围市场没有可核对的收盘数据');
  return { external, missing:BENCHMARKS.filter(([id])=>!external.some(v=>v.id===id)).map(([,name])=>name),
    outside:round(mean(regions.map(a=>mean(a.map(x=>x.pct))))),
    indexPct:round(returns(bars)), index20:round(100*(bars.at(-1).c/bars.at(-21).c-1)) };
}

function tradable(row) {
  return row && typeof row.name==='string' && row.name.trim() && !/^(N|C)|ST|退/i.test(row.name) && Q.isStock(secidOf(row))
    && !row.symbol.startsWith('bj') && row.price>=2 && row.high>=row.price && row.low<=row.price
    && Math.abs(row.pct)<(/^(30|68)/.test(row.code)?19.8:9.8);
}

// 全市场统计含北交所。实际选股限于量化执行器已有风控支持的普通沪深 A 股。
function breadth(rows) {
  const markets={sh:0,sz:0,bj:0};
  const active=[];
  for (const s of rows) {
    const m=marketOf(s);
    if (!Object.hasOwn(markets,m) || !/^\d{6}$/.test(s.code) || s.symbol!==m+s.code) throw new Error('全市场股票标识异常');
    markets[m]++;
    if ([s.price,s.open,s.high,s.low,s.volume,s.amountYi].every(x=>Number.isFinite(x)&&x>0)
      && Number.isFinite(s.pct) && s.high>=Math.max(s.open,s.price) && s.low<=Math.min(s.open,s.price)) active.push(s);
  }
  if (active.length<.85*rows.length) throw new Error('前一交易日有效行情不足');
  if(Object.values(markets).some(n=>!n)) throw new Error('沪深北交易所行情不完整');
  const up=active.filter(s=>s.pct>0).length, down=active.filter(s=>s.pct<0).length;
  return {markets,active,up,down};
}

function screen({rows,context,excluded}) {
  const {markets,active,up,down}=breadth(rows);
  // 退潮和外围下跌时，更多考虑流动性与较小的日内振幅。仅改变筛选排序，不改变模型阈值。
  const pressure=clamp(.5-.18*context.outside-.12*context.indexPct-.35*(up-down)/active.length);
  const ranked=[];
  for (const s of active) {
    if (!tradable(s)) continue;
    const secid=secidOf(s);
    if (excluded.has(secid)) continue;
    const liquidity=clamp((Math.log10(s.amountYi)+.3)/2.4);
    const range=100*(s.high-s.low)/s.price;
    const close=s.high>s.low ? (s.price-s.low)/(s.high-s.low) : .5;
    const strength=clamp(.5+(s.pct-context.indexPct)/7);
    const steady=1-clamp(range/10);
    const turnover=Number.isFinite(s.turnover)?s.turnover:0;
    const flow=clamp(turnover/2)*clamp((18-turnover)/12);
    const normal=.32*liquidity+.23*strength+.20*close+.15*steady+.10*flow;
    const defensive=.47*liquidity+.08*strength+.10*close+.30*steady+.05*flow;
    const score=normal*(1-pressure)+defensive*pressure;
    ranked.push({secid,name:s.name.slice(0,40),price:s.price,pct:s.pct,amountYi:s.amountYi,score});
  }
  ranked.sort((a,b)=>b.score-a.score||a.secid.localeCompare(b.secid));
  return {ranked,market:{...context,pressure:round(pressure),markets,scanned:rows.length,
    active:active.length,up,down,flat:active.length-up-down,eligible:ranked.length}};
}

// 复核候选的历史收盘日及价格。分时行情、后续净值和当日交易一律不进入排序。
function refine(row,history,{day,previous,holidays,market}) {
  const bars=daily(history,day,previous,holidays);
  if (!bars || Math.abs(bars.at(-1).c-row.price)>.011 || !(bars.at(-1).v>0)) return null;
  const ret=n=>100*(row.price/bars.at(-n-1).c-1);
  const r5=ret(5),r20=ret(20),r60=ret(60);
  const sample=bars.slice(-21),changes=sample.slice(1).map((b,i)=>100*(b.c/sample[i].c-1));
  const avg=mean(changes),vol=Math.sqrt(mean(changes.map(v=>(v-avg)**2)));
  if (!(vol>0) || !Number.isFinite(vol)) return null;
  const ma20=mean(sample.slice(1).map(b=>b.c));
  const trend=clamp(.5+(row.price/ma20-1)*6);
  const moderate=1-clamp(Math.abs(r5-1)/10);
  const quiet=1-clamp(vol/6);
  const score=.55*row.score+.15*trend+.10*moderate+.20*(market.pressure*quiet+(1-market.pressure)*clamp(.5+(r20-market.index20)/25));
  // 与趋势版的不追涨限制保持一致。在边界附近仍按当日实时报价重新判定。
  const penalty=r20>=10 || r60>=10 ? .35 : 0;
  return { ...row,score:round(100*(score-penalty)),r5:round(r5),r20:round(r20),r60:round(r60),vol:round(vol) };
}

// 用原趋势版逐日计算检查输入和已兑现样本数。只检查能否计算，不按历史命中率挑股票，
// 不填假开盘价；最新报价、账户广度以及全部交易约束仍须盘中重新核对。
function enoughHistory(row,history,{day,previous,holidays,index,corporate,limitRatio}) {
  const bars=Training.completed(history,day,holidays);
  const events=corporate.filter(e=>e.secid===row.secid&&e.exDate<=day);
  if(events.some(e=>e.exDate===day))return false;
  const code=row.secid.slice(2);
  const limit=limitRatio({code,name:row.name});
  if(!(limit>0))return false;
  const record=Breadth.history({bars,index,events,limit,live:true});
  const adjusted=Trend.history(record,bars,index);
  if(!adjusted.inputs.has(previous))return false;
  let labels=0;
  for(const d of adjusted.inputs.keys()){
    const out=record.outcomes.get(d);
    if(out?.knownBy<day)labels++;
  }
  return labels>=Model.MIN_TEST;
}

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function parallel(input,n,check,fn) {
  const output=new Array(input.length);
  let cursor=0,failed;
  await Promise.all(Array.from({length:n},async()=>{
    while(!failed && cursor<input.length) {
      const i=cursor++;
      try { check(); output[i]=await fn(input[i]); }
      catch(e){ failed=e; }
    }
  }));
  if (failed) throw failed;
  return output;
}

async function universe({countOf,pageOf,check,sleep=wait}) {
  check();
  const expected=await countOf();
  if (!Number.isSafeInteger(expected) || expected<MINIMUM || expected>15000) throw new Error('全市场总数未通过核对');
  const pages=Array.from({length:Math.ceil(expected/100)},(_,i)=>i+1);
  const rows=(await parallel(pages,3,check,async page=>{
    const size=Math.min(100,expected-100*(page-1));
    for(let i=0;i<3;i++){
      await sleep(i?i*900:250);
      check();
      const a=await Promise.resolve().then(()=>pageOf(page)).catch(()=>null);
      if (Array.isArray(a)&&a.length===size) return a;
    }
    throw new Error('全市场第 '+page+' 页缺失或不完整');
  })).flat();
  if(rows.length!==expected || new Set(rows.map(s=>s.symbol)).size!==expected) throw new Error('全市场分页数量或唯一性异常');
  const {active,up,down}=breadth(rows);
  check();
  return {rows,scanned:expected,active:active.length,up,down};
}

async function collect({day,previous,holidays,excluded,countOf,pageOf,historyFor,check,corporate=[],staged,
  limitRatio=q=>/^(30|68)/.test(q.code)?.2:.1,sleep=wait}) {
  const verified=new Map();
  const {rows}=staged||await universe({countOf,pageOf,check,sleep});
  const ids=[Model.INDEX,...BENCHMARKS.map(([key])=>key)];
  const bars=await parallel(ids,3,check,async id=>{
    try{return await historyFor(id,id===Model.INDEX?Model.HISTORY:12);}catch{return null;}
  });
  const context=environment({day,previous,holidays,index:bars[0],overseas:new Map(ids.map((id,i)=>[id,bars[i]]))});
  const {ranked,market}=screen({rows,context,excluded});
  if(ranked.length<TARGET) throw new Error('可交易的候选不足 100 只');
  verified.set(Model.INDEX,bars[0]);
  const shortlist=ranked.slice(0,200);
  const result=(await parallel(shortlist,3,check,async item=>{
    await sleep(180);check();
    let h;
    try{ h=await historyFor(item.secid,Model.HISTORY); }catch{return null;}
    const candidate=refine(item,h,{day,previous,holidays,market});
    if (candidate) verified.set(item.secid,h);
    return candidate;
  })).filter(Boolean);
  if(result.length<TARGET || result.length<shortlist.length*.75) throw new Error('收盘日期、价格或日线覆盖不足，暂不换入新名单');
  result.sort((a,b)=>b.score-a.score||a.secid.localeCompare(b.secid));
  const setup={day,previous,holidays,index:Training.completed(bars[0],day,holidays),corporate,limitRatio};
  const prepared=[];
  for(const [i,row] of result.entries()) {
    if(enoughHistory(row,verified.get(row.secid),setup))prepared.push(row);
    if(i%10===9){await new Promise(resolve=>setImmediate(resolve));check();}
  }
  if(prepared.length<TARGET)throw new Error('满足趋势版样本门槛的候选不足 100 只');
  check();
  return {market:{...market,checked:shortlist.length,verified:result.length,prepared:prepared.length},
    ranked:prepared.slice(0,TARGET+30),verified};
}

module.exports={TARGET,MINIMUM,BENCHMARKS,environment,screen,refine,universe,collect};
