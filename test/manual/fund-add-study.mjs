// 离线研究。只接收公开的报告公告日、未复权日线、盘中已结束的分时柱和已公布的公司行动。
// 用前一日及以前的日线训练，分时只截到指定时刻。此处没有账户、实推记录或交易入口。
import assert from 'node:assert/strict';
import Q from '../../src/services/paper-quant.js';
import A from '../../src/services/paper-automation.js';
import M from '../../lib/quant/stock-model.js';
import Training from '../../src/services/stock-training.js';
import { scoreSnapshot } from '../../src/services/fund-stock-signals.js';
import { aggregate } from '../../src/services/fund-paper-data.js';
import { basketFeatures } from '../../src/services/fund-add-signal.js';
import { MIN_COVERED, MIN_TOTAL_WEIGHT } from '../../src/services/fund-estimate.js';

const times = ['09:45','10:00','10:15','10:30','10:45','11:00','11:15','11:30',
  '13:15','13:30','13:45','14:00','14:15','14:30','14:45'];
const date = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s));
const barOK = b => M.validBar(b) && Number.isFinite(b.v) && b.v > 0;
const ratio = id => /^(30|68)/.test(id.slice(2)) ? .2 : .1;

// 公告日只有日期时，从下一交易日开始可用。披露缺失或过旧不向前穿透。
export function planAt(code, reports, day) {
  const known = reports.filter(r => date(r.period) && date(r.published)
    && r.period < r.published && r.published < day).sort((a,b) => b.period.localeCompare(a.period));
  const r = known[0];
  if (!r || !r.valid || known[1]?.period === r.period || Date.parse(day)-Date.parse(r.period)>135*86400000
    || !Array.isArray(r.stocks) || r.stocks.length!==10 || new Set(r.stocks.map(s=>s.secid)).size!==10
    || !r.stocks.every(s=>s.secid && Number.isFinite(s.weight) && s.weight > 0)) return null;
  const total = r.stocks.reduce((s,p)=>s+p.weight,0);
  const stocks = r.stocks.filter(s=>Q.isStock(s.secid));
  if (total < MIN_TOTAL_WEIGHT || total > 100.1 || stocks.length < MIN_COVERED) return null;
  return {code,stocks,total,proxy:code===r.source?'':r.source,published:r.published,period:r.period};
}

// 分时成交量转换成手后传入，价和量都必须完整。避免高低价、收盘价或成交量偷看收盘。
export function cutoffQuote({id,day,time,previous,bars,interval=15}) {
  const schedule=interval===15 ? times : interval===30 ? times.filter((_,i)=>i%2) : [];
  const n=schedule.indexOf(time)+1;
  if (!n || !barOK(previous) || !(previous.d<day)) return null;
  const slice=bars.filter(b=>b.d===day && b.t<=time);
  if (slice.length!==n || !slice.every((b,i)=>b.t===schedule[i] && barOK(b))) return null;
  const price = slice.at(-1).c;
  return {secid:id,code:id.slice(2),name:id,price,open:slice[0].o,prevClose:previous.c,
    high:Math.max(...slice.map(b=>b.h)),low:Math.min(...slice.map(b=>b.l)),
    pct:(price/previous.c-1)*100,volume:slice.reduce((s,b)=>s+b.v,0),
    quoteAt:Date.parse(day+'T'+time+':00+08:00'),quoteSource:'history-'+interval+'m'};
}

export function replayDay({day,previous,periods=['14:45','14:30'],interval=15,reports,daily,intraday,corporate,holidays,
  excludeOnly=false}) {
  assert(date(day) && date(previous) && previous === A.prevTradingDay(day,holidays));
  assert(A.isTradingDay(day,holidays));
  const plans = Object.entries(reports).map(([code,r])=>planAt(code,r,day)).filter(Boolean);
  const ids = [...new Set(plans.flatMap(p=>p.stocks.map(s=>s.secid)))];
  assert(ids.length<=80);
  const histories=new Map();
  for (const id of [M.INDEX,...ids]) {
    const candles=(daily.get(id)||[]).filter(b=>b.d<day).slice(-M.HISTORY);
    if (candles.at(-1)?.d!==previous || !candles.every((b,i)=>barOK(b)&&(!i||candles[i-1].d<b.d)))continue;
    histories.set(id,{candles,source:'sohu'});
  }
  const since=histories.get(M.INDEX)?.candles[0].d;
  assert(since && since<previous);
  const events=corporate.filter(e=>ids.includes(e.secid)&&e.exDate>=since&&e.exDate<=day
    &&e.createdAt<Date.parse(day+'T00:00:00+08:00'));
  const ex=new Set(events.filter(e=>e.exDate===day).map(e=>e.secid));
  const stocks=ids.filter(id=>histories.has(id)).map(secid=>({secid,history:histories.get(secid),
    limit:ratio(secid),multi:true,enhanced:true}));
  const models=Training.train({stocks,market:histories.get(M.INDEX),day,holidays,corporate:excludeOnly?[]:events});
  return periods.map(time=>{
    const quotes = new Map();
    for(const [id,h] of histories){
      if(ex.has(id))continue;
      const q=cutoffQuote({id,day,time,previous:h.candles.at(-1),bars:intraday.get(id)||[],interval});
      if(q)quotes.set(id,q);
    }
    const signals=scoreSnapshot({ids,quotes,histories,models,day,previous});
    const funds=plans.map(plan=>{
      const items=plan.stocks.map(s=>({secid:s.secid,weight:s.weight,
        pct:quotes.get(s.secid)?.pct,signals:signals.get(s.secid)}));
      const fund=aggregate(plan,signals);
      const basket=basketFeatures({plan,signals,quotes,market:quotes.get(M.INDEX),fund});
      return {...fund,published:plan.published,period:plan.period,total:plan.total,items,basket};
    });
    return {day,time,stocks:ids.length,quotes:quotes.size-Number(quotes.has(M.INDEX)),market:quotes.has(M.INDEX),
      models:models.size,scored:signals.size,funds};
  });
}
