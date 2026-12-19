// 只下载公开历史行情和事件，不读写正在运行的站点或账户。必须先封存验证方案。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import {setTimeout as pause} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {collect,digest,members} from './stock-comparison-data.mjs';
import {readCache} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {segment} from './stock-comparison-early.mjs';
import {source} from './verify-stock-extra.mjs';
import {ids,list,last} from './stock-trend-universe.mjs';
import A from '../../src/services/stock-actions.js';
import H from '../../src/services/stock-suspensions.js';
import M from '../../lib/quant/stock-model.js';

const path=k=>new URL('../../.probe/stock-trend-'+k+'-20261219.json.gz',import.meta.url);
const read=k=>JSON.parse(gunzipSync(readFileSync(path(k)),{maxOutputLength:48*1024*1024}));
const write=(k,data)=>{
  mkdirSync(new URL('.',path(k)),{recursive:true});
  writeFileSync(path(k),gzipSync(JSON.stringify(data)),{flag:'wx'});
};
const early=[18,19], latest=[15,16,17];
const retry=async fn=>{
  for(let i=0;;i++){
    try { return await fn(); }
    catch(e){ if(i>=2)throw e; await pause(1500*(i+1)); }
  }
};

// 2015-03-27 的腾讯指数最低价等于最高价且高于开收盘。只替换这一条无效行，
// 从中证指数读取同日 OHLC，与东方财富和搜狐日线交叉核对，不插值也不改动交易日。
async function indexCorrection(){
  const url='https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode=000300&startDate=20150326&endDate=20150330';
  const r=await fetch(url,{signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!r.ok)throw Error('中证历史行情查询失败');
  const x=(await r.json()).data.find(x=>x.tradeDate==='20150327'&&x.indexCode==='000300');
  assert.deepEqual([x.open,x.close,x.high,x.low,x.tradingVol],[3957.54,3971.70,3993.03,3932.87,29875606400]);
  return {d:'2015-03-27',o:x.open,c:x.close,h:x.high,l:x.low,v:x.tradingVol/100,a:null};
}
async function validatedSegment(id,symbol,from,to){
  if(id!==M.INDEX||from>'2015-03-27'||to<'2015-03-27')return segment(symbol,from,to);
  return [...await segment(symbol,from,'2015-03-26'),await indexCorrection(),...await segment(symbol,'2015-03-30',to)];
}

async function fetchPast(){
  const end=last(18),stocks=early.flatMap(list),queue=[M.INDEX,...stocks.map(s=>s.secid)];
  const map=new Map();
  async function next(){
    while(queue.length){
      const id=queue.shift(),symbol=(id.startsWith('1.')?'sh':'sz')+id.slice(2);
      const tmp='stage-'+symbol;
      if(existsSync(path(tmp))){map.set(id,read(tmp));continue;}
      const bars=[];
      for(const [from,to] of [['2013-05-01','2015-09-30'],['2015-10-01',end]]){
        await pause(650);
        const part=await retry(()=>validatedSegment(id,symbol,from,to)).catch(e=>{
          console.log('核验',id,from,to,e.message);
          if(id===M.INDEX||e.message!=='缺少未复权行情')throw e;
          console.log('无未复权日线',id,from,to);
          return [];
        });
        assert.ok(part.length<640,'单页可能截断');
        bars.push(...part);
      }
      bars.forEach((b,i)=>{b.pct=i?100*(b.c/bars[i-1].c-1):null;});
      write(tmp,bars);
      map.set(id,bars);
    }
  }
  await Promise.all([next(),next()]);
  const bars=map.get(M.INDEX);
  assert.ok(bars.length>=750+M.HISTORY&&bars.at(-751).d>'2014-03-27'&&bars.at(-1).d===end);
  return {market:{bars,source:'tencent'},stocks:stocks.map(x=>({...x,bars:map.get(x.secid),source:'tencent'}))};
}

// 原数据把后续补充公告日列为通知日期。保留原行，仅在历史复测副本使用当时已公告的实施日。
function convertDistributions(rows,eligible,from,end){
  const checked=rows.map(r=>{
    if(r.SECURITY_CODE!=='601318'||r.EX_DIVIDEND_DATE!=='2015-09-09 00:00:00'
      ||r.NOTICE_DATE!=='2015-09-09 00:00:00')return r;
    // https://static.cninfo.com.cn/finalpage/2015-08-29/1201520565.PDF#page=1
    assert.equal(r.EQUITY_RECORD_DATE,'2015-09-08 00:00:00');
    assert.equal(r.PRETAX_BONUS_RMB,1.8);
    return {...r,NOTICE_DATE:'2015-08-29 00:00:00'};
  });
  return A.convert(checked,eligible,from,end);
}

async function fetchSample(groups,k){
  if(!existsSync(path(k+'-prices'))){
    const data=k==='past'?await fetchPast():await collect(groups,{asOf:last(15),list:ids});
    assert.equal(data.market.bars.at(-1).d,last(groups[0]));
    assert.deepEqual(data.stocks.map(s=>s.secid),groups.flatMap(ids));
    write(k+'-prices',data);
  }
  if(!existsSync(path(k+'-actions'))){
    const data=read(k+'-prices'),from=data.market.bars[0].d,end=last(groups[0]);
    const rows=[];
    for(const g of groups)rows.push(...await retry(()=>A.request(ids(g),from,end)));
    const events=convertDistributions(rows,groups.flatMap(ids),from,end);
    write(k+'-actions',{rows,events});
  }
}

export function marketData(g){
  if(!g)return {ids:members(1),data:readCache().past,events:readActions().events};
  if(g===9){
    const v=JSON.parse(readFileSync(new URL('../../docs/verification/stock-vintage-20261219.json',import.meta.url)));
    const {data,rows}=JSON.parse(gunzipSync(readFileSync(new URL('../../.probe/stock-vintage-20261219.json.gz',import.meta.url))));
    return {ids:v.novel,data,events:A.convert(rows,v.ids,data.market.bars[0].d,v.end)};
  }
  if(g<15)return source(g);
  const k=g>=18?'past':'fresh',data=read(k+'-prices'),{rows,events}=read(k+'-actions');
  assert.deepEqual(convertDistributions(rows,(g>=18?early:latest).flatMap(ids),data.market.bars[0].d,last(g)),events);
  const original=new Map(list(g).map(x=>[x.secid,x]));
  // 采用报告披露的名称，避免用现在的更名结果决定过去的交易资格。
  data.stocks=data.stocks.map(s=>({...s,...original.get(s.secid)}));
  return {ids:ids(g),data,events};
}

async function halts(groups,k){
  if(existsSync(path(k)))return;
  const byGroup={};
  for(const g of groups){
    const {ids,data:{market}}=marketData(g);
    const from=market.bars.at(-750).d,to=market.bars.at(-1).d;
    const rows=await retry(()=>H.request(ids,from,to));
    const records=H.convert(rows,ids,from,to);
    byGroup[g]={from,to,ids,rows};
    console.log(g,from,to,records.length,'段全天记录',digest(records));
    await pause(400);
  }
  write(k,byGroup);
}

export function tradingHistory(g){
  const base=marketData(g);
  const {from,to,ids,rows}=read(g<15?'halts':g<18?'fresh-halts':'past-halts')[g];
  assert.deepEqual(ids,base.ids);
  assert.equal(from,base.data.market.bars.at(-750).d);
  assert.equal(to,base.data.market.bars.at(-1).d);
  return {...base,records:H.convert(rows,ids,from,to)};
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const command=process.argv[2];
  if(command==='--previous')await halts(Array.from({length:15},(_,i)=>i),'halts');
  if(['--fresh','--past'].includes(command)){
    const {verify}=await import('./stock-trend-plan.mjs');
    verify();
    const k=command.slice(2),groups=k==='past'?early:latest;
    await fetchSample(groups,k);
    await halts(groups,k+'-halts');
  }
}
