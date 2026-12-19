'use strict';

// 东财汇总可能只返回同一证券最近一段停牌。对沪市仍未覆盖的完整缺口，
// 用上交所的公开交易提示逐段补证。只看原始日历和缺口，不读取持仓或策略。
const H = require('./stock-suspensions');
const Calendar = require('./stock-halt-calendar');
const M = require('../../lib/quant/stock-model');
const Q = require('./paper-quant');
const date = d => typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
const compact = d => d.replaceAll('-','');
const sh = id => typeof id==='string' && id.startsWith('1.6') && Q.isStock(id);
const fail = () => { throw new Error('上交所停复牌区间未核实'); };

function candidates({calendar,stocks,records},eligible=sh){
  const gaps=[];
  if (!calendar?.length || !calendar.every((d,i)=>date(d)&&(!i||d>calendar[i-1]))) return gaps;
  for (const {secid,bars} of stocks) {
    if (!eligible(secid)||!Array.isArray(bars))continue;
    const seen=new Map();
    for (const b of bars) {
      const day=String(b?.d).slice(0,10);
      seen.set(day,seen.has(day)?null:b);
    }
    const valid=b=>M.validBar(b)&&b.v>0&&Number.isFinite(b.v);
    for (let i=1;i<calendar.length-1;i++){
      if (seen.has(calendar[i])||!valid(seen.get(calendar[i-1])))continue;
      const start=calendar[i],a=i;
      while(i+1<calendar.length&&!seen.has(calendar[i+1]))i++;
      const last=calendar[i],resume=calendar[i+1];
      if (!resume||!valid(seen.get(resume)))continue;
      if (records.some(r=>r.secid===secid&&r.start<=resume&&r.resume>=start))continue;
      gaps.push({secid,start,last,resume,days:calendar.slice(a,i+1)});
    }
  }
  return gaps;
}

function validate(gap){
  const {secid,start,last,resume,days}=gap;
  if (!sh(secid) || !Array.isArray(days) || !days.length || !date(resume)
    || days[0]!==start || days.at(-1)!==last || resume<=last
    || !days.every((d,i)=>date(d)&&(!i||d>days[i-1]))) fail();
}

// 站点输出是括号包裹的 JSON。仅解析数据，拒绝回调脚本、缺页、同日重复及半天停牌。
function parse(text){
  if (typeof text!=='string'||text.length>150000)fail();
  const raw=text.trim().replace(/^\(([\s\S]*)\);?$/,'$1');
  const body=JSON.parse(raw);
  const rows=body.result, page=body.pageHelp;
  if (body.sqlId!=='GW_PL_JYTS_TFPXX'||body.errorMsg||!Array.isArray(rows)||!page
    ||page.pageNo!==1||page.pageCount>1||page.total!==rows.length||rows.length>25
    ||!Array.isArray(page.data)||JSON.stringify(page.data)!==JSON.stringify(rows)
    ||page.pageCount!==(rows.length?1:0))fail();
  return rows;
}

async function request(gap,transport=fetch){
  validate(gap);
  const p=new URLSearchParams({isPagination:'true',sqlId:'GW_PL_JYTS_TFPXX','pageHelp.pageSize':'25',
    'pageHelp.pageNo':'1',productCode:gap.secid.slice(2),keyWords:'',
    startStopDate:compact(gap.start),endStopDate:compact(gap.last)});
  const r=await transport('https://query.sse.com.cn/commonSoaQuery.do?'+p,{
    signal:AbortSignal.timeout(10000),redirect:'error',
    headers:{Referer:'https://www.sse.com.cn/disclosure/dealinstruc/suspension/stock/'}
  });
  if(!r.ok)fail();
  return parse(await r.text());
}

function confirm(gap,rows){
  validate(gap);
  const {secid,start,last,resume}=gap;
  const days=gap.days.map(compact);
  let next=0;
  for(const r of [...rows].sort((a,b)=>String(a?.startStopDate).localeCompare(String(b?.startStopDate)))){
    const stop=r?.stopTime,whole=r?.type==='LSTP'&&stop==='WH'&&r.startStopDate===r.endStopDate;
    const continuous=r?.type==='LXTP'&&(stop===''||stop==='WH');
    if (!r||r.productCode!==secid.slice(2)||r.controlType!=='TR'||(!whole&&!continuous)
        ||!days[next]||r.startStopDate!==days[next])return null;
    const end=days.indexOf(r.endStopDate);
    if (end<next)return null;
    next=end+1;
  }
  return next===days.length?{secid,start,last,resume,source:'sse'}:null;
}

async function supplement({ids,from,to,check,transport,calendar,stocks,exchange=fetch}){
  const base=await H.supplement({ids,from,to,check,transport});
  if(!calendar||!stocks)return base;
  const options={calendar:calendar.filter(d=>from<=d&&d<=to),
    stocks:stocks.filter(s=>ids.includes(s.secid)),records:base.records};
  const other=candidates(options,Calendar.sz);
  if(other.length){
    const extra=await Calendar.supplement({gaps:other,from,to,check,transport});
    base.calendar=extra.detail;
    base.records.push(...extra.records);
  }
  const gaps=candidates(options);
  if(!gaps.length)return base;
  const detail={gaps:gaps.length,checked:0,added:0,unavailable:false};
  for(const gap of gaps){
    check();
    let rows;
    try{rows=await request(gap,exchange);}
    catch{
      // 已有的主来源保留，尚未核对的缺口仍旧失败。明确标出外部服务中断。
      detail.unavailable=true;
      break;
    }
    detail.checked++;
    const r=confirm(gap,rows);
    if(r){base.records.push(r);detail.added++;}
  }
  check();
  return {...base,exchange:detail};
}

module.exports={candidates,parse,request,confirm,supplement};
