'use strict';

// 深市的备用凭证。个股日历可能保留较早的停牌事件，字段为自然语言，
// 只接受日期、交易所、整日时段和行情缺口全部对得上的单条记录。
const Q = require('./paper-quant');
const sz = id => typeof id==='string' && id.startsWith('0.') && Q.isStock(id);
const date = d => typeof d==='string' && /^\d{4}-\d\d-\d\d$/.test(d)
  && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().slice(0,10)===d;
const fail = () => { throw new Error('深市个股日历停复牌区间未核实'); };

function range(ids,from,to){
  if(!ids?.length||!Array.isArray(ids)||ids.length>40||new Set(ids).size!==ids.length
    ||!ids.every(sz)||!date(from)||!date(to)||from>to)fail();
}

async function request(ids,from,to,transport=fetch){
  range(ids,from,to);
  const codes=ids.map(id=>'"'+id.slice(2)+'"').join(',');
  const filter='(SECURITY_CODE in ('+codes+'))(EVENT_TYPE_CODE="023")(NOTICE_DATE>=\''+from
    +'\')(NOTICE_DATE<=\''+to+'\')';
  const p=new URLSearchParams({reportName:'RPT_STOCKCALENDAR',
    columns:'SECUCODE,SECURITY_CODE,NOTICE_DATE,EVENT_TYPE,EVENT_TYPE_CODE,LEVEL1_CONTENT',
    filter,pageNumber:'1',pageSize:'500',sortColumns:'NOTICE_DATE,SECURITY_CODE',sortTypes:'-1,1',source:'WEB',client:'WEB'});
  const r=await transport('https://datacenter-web.eastmoney.com/api/data/v1/get?'+p,
    {signal:AbortSignal.timeout(12000),redirect:'error'});
  if(!r.ok)fail();
  const body=await r.json();
  if(body?.code===9201&&body.result===null&&body.message==='返回数据为空')return [];
  const v=body?.result;
  if(body?.success!==true||body.code!==0||v?.pages!==1||!Array.isArray(v.data)||v.count!==v.data.length||v.count>500)fail();
  return v.data;
}

function confirm(gaps,rows,from,to){
  const ids=[...new Set(gaps.map(g=>g.secid))];
  range(ids,from,to);
  const byId=new Map(ids.map(id=>[id,[]]));
  for(const row of rows){
    const code=row?.SECURITY_CODE,notice=String(row?.NOTICE_DATE).slice(0,10);
    if(typeof code!=='string'||!byId.has('0.'+code)||row.SECUCODE!==code+'.SZ'||row.EVENT_TYPE_CODE!=='023'
      ||row.EVENT_TYPE!=='停牌日期'||!date(notice)||notice<from||notice>to||row.NOTICE_DATE!==notice+' 00:00:00'
      ||typeof row.LEVEL1_CONTENT!=='string'||row.LEVEL1_CONTENT.length>300)fail();
    const m=/^[^，\r\n]*(停牌一天|连续停牌)，(\d{4})年(\d\d)月(\d\d)日 +0?9:30-(\d{4})年(\d\d)月(\d\d)日 +15:00停牌$/.exec(row.LEVEL1_CONTENT);
    const start=m&&m.slice(2,5).join('-'),last=m&&m.slice(5,8).join('-');
    const valid=m&&date(start)&&date(last)&&notice===start&&last>=start&&(m[1]==='连续停牌'||start===last);
    // 半天停牌、文字异常仍占用当日，避免把同一天的其他说明误作唯一凭证。
    byId.get('0.'+code).push({start:notice,last:valid?last:notice,valid:!!valid});
  }
  const found=[];
  for(const {secid,start,last,resume}of gaps){
    if(!date(start)||!date(last)||!date(resume)||start>last||last>=resume||start<from||resume>to)fail();
    const candidates=byId.get(secid).filter(r=>r.start<=resume&&r.last>=start);
    const first=candidates[0];
    if(candidates.length===1&&first.valid&&first.start===start&&first.last===last){
      found.push({secid,start,last,resume,source:'eastmoney-calendar'});
    }
  }
  return found;
}

function batches(gaps){
  const ids=[...new Set(gaps.map(g=>g.secid))],parts=[];
  for(let i=0;i<ids.length;i+=40){
    const codes=ids.slice(i,i+40);
    parts.push({ids:codes,gaps:gaps.filter(g=>codes.includes(g.secid))});
  }
  return parts;
}

async function supplement({gaps,from,to,check,transport}){
  const detail={gaps:gaps.length,checked:0,added:0,unavailable:false},records=[];
  for(const batch of batches(gaps)){
    check();
    try{
      const rows=await request(batch.ids,from,to,transport);
      const valid=confirm(batch.gaps,rows,from,to);
      records.push(...valid);
      detail.checked+=batch.gaps.length;
      detail.added+=valid.length;
    }catch{
      detail.unavailable=true;
      break;
    }
  }
  check();
  return {detail,records};
}

module.exports={sz,request,confirm,batches,supplement};
