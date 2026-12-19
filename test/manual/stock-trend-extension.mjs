// 补测 2020–2023 年。已有同日期 G0 用于开发。本次以当时的报告固定独立名单，
// 不按后市存续、退市、行情是否返回或收益表现换股。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {digest,members} from './stock-comparison-data.mjs';
import M from '../../lib/quant/stock-model.js';
import {verify} from './stock-trend-plan.mjs';
import {readCache} from './verify-stock-comparison.mjs';
import A from '../../src/services/stock-actions.js';
import H from '../../src/services/stock-suspensions.js';
import X from '../../src/services/stock-halt-sources.js';

const root=new URL('../../',import.meta.url);
const archive=new URL('docs/verification/stock-trend-extension-20261219.json',root);
const path=k=>new URL('.probe/stock-trend-extension-'+k+'-20261219.json.gz',root);
const write=(k,x)=>writeFileSync(path(k),gzipSync(JSON.stringify(x)),{flag:'wx'});
const read=k=>JSON.parse(gunzipSync(readFileSync(path(k)),{maxOutputLength:48*1024*1024}));
const ids=[20,21,22];
const end='2023-11-15',from='2020-10-16';
const ranges=[['2019-06-01','2021-11-30'],['2021-12-01',end]];
const spec={
  source:'https://static.cninfo.com.cn/finalpage/2020-08-28/1208317597.PDF#page=34',
  fileSha256:'cbe6ce4cc3669eb3eadb52a749d1a3c0416a9f5e3399b2db08fe9f06c96544ff',
  publication:'2020-08-28',report:'大成中证500沪市ETF 2020 年中报 7.3.1',
  selection:'剔除当期开发组 G0 后，取指数持仓前 120 名，按顺序交替分为三个 40 股池。允许其他时期出现相同证券。禁止补位。',
  market:'仅沪市。沿用 G0 日期和研究费率。按披露当时名称建池，已核实的风险警示按公告生效日调整。停复牌按原规则单列复核。',
  from,end,ranges,ids,base:digest(verify())
};
function check(list){
  const old=members(1);
  assert.equal(list.length,120);
  assert.equal(new Set(list.map(x=>x[1])).size,120);
  assert.deepEqual(Array.from({length:123},(_,i)=>i+1).filter(i=>!list.some(x=>x[0]===i)),[23,83,86]);
  for(const [i,[rank,code,name]]of list.entries()){
    assert.ok(rank<=123&&(!i||rank>list[i-1][0])&&/^6\d{5}$/.test(code)&&name&&!old.includes('1.'+code));
  }
}
export function extensionPlan(){
  const {recordedAt,list,...fixed}=JSON.parse(readFileSync(archive,'utf8'));
  assert.deepEqual(fixed,spec);
  check(list);
  return {recordedAt,list,...fixed};
}
const names=g=>extensionPlan().list.filter((_,i)=>i%3===g-20).map(([,code,name])=>({secid:'1.'+code,name,ratio:.1}));
async function retry(fn){
  for(let attempt=0;;attempt++)try{return await fn();}
  catch(e){if(attempt>=3)throw e;await pause([5000,30000,90000][attempt]);}
}
// 原日线服务未能完整返回全部名单。补测统一使用东方财富日线与成交额，不拼接个股价格。
async function daily(secid){
  const p=new URLSearchParams({secid,fields1:'f1,f2,f3,f4,f5,f6',fields2:'f51,f52,f53,f54,f55,f56,f57',
    klt:'101',fqt:'0',beg:ranges[0][0].replaceAll('-',''),end:end.replaceAll('-','')});
  const reply=await fetch('https://push2his.eastmoney.com/api/qt/stock/kline/get?'+p,
    {signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!reply.ok)throw Error('日线服务返回 '+reply.status+' '+secid);
  const {data}=await reply.json();
  assert.equal(data?.code,secid.slice(2));
  assert.equal(data.market,1);
  const bars=data.klines.map(line=>{
    const [d,...fields]=line.split(','),[o,c,h,l,v,a]=fields.map(Number);
    assert.equal(fields.length,6);
    return {d,o,c,h,l,v,a};
  });
  assert.ok(bars.length>0&&bars.every((b,i)=>b.d>=ranges[0][0]&&b.d<=end&&(!i||b.d>bars[i-1].d)
    &&M.validBar(b)&&Number.isFinite(b.v)&&b.v>=0&&Number.isFinite(b.a)&&b.a>=0),secid);
  bars.forEach((b,i)=>{b.pct=i?100*(b.c/bars[i-1].c-1):null;});
  return bars;
}
async function prices(){
  const market=readCache().past.market;
  assert.equal(market.bars.at(-750).d,from);
  assert.equal(market.bars.at(-1).d,end);
  const all=ids.flatMap(names);
  for(const [i,{secid}]of all.entries()){
    const key='east-'+secid.slice(2);
    if(existsSync(path(key)))continue;
    await pause(2250);
    write(key,await retry(()=>daily(secid)));
    if(i%10===9)console.log('已核实',i+1,'只');
  }
  const stocks=all.map(s=>({...s,bars:read('east-'+s.secid.slice(2)),source:'eastmoney'}));
  write('prices',{stocks,market});
}
const gaps=(data,selected,records)=>X.candidates({calendar:data.market.bars.slice(-750).map(b=>b.d),
  stocks:data.stocks.filter(s=>selected.includes(s.secid)),records});
async function collect(){
  if(!existsSync(path('prices')))await prices();
  const data=read('prices');
  for(const g of ids){
    const selected=names(g).map(s=>s.secid),key='events-'+g;
    if(existsSync(path(key)))continue;
    const actions=await retry(()=>A.request(selected,data.market.bars[0].d,end));
    const halts=await retry(()=>H.request(selected,from,end));
    const records=H.convert(halts,selected,from,end);
    const all=gaps(data,selected,records),exchange=[];
    for(const gap of all){
      await pause(650);
      exchange.push(await retry(()=>X.request(gap)));
    }
    write(key,{actions,halts,exchange});
    console.log('G'+g,actions.length,'行分配记录',records.length,'段停牌',exchange.length,'段补查');
  }
}

export function extend(g){
  assert.ok(ids.includes(g));
  const data=read('prices'),selected=names(g).map(s=>s.secid);
  assert.deepEqual(data.stocks.map(({secid,name})=>[secid,name]),ids.flatMap(names).map(s=>[s.secid,s.name]));
  const {actions,halts,exchange}=read('events-'+g);
  const records=H.convert(halts,selected,from,end);
  const events=A.convert(actions,selected,data.market.bars[0].d,end);
  const raw=gaps(data,selected,records);
  assert.equal(raw.length,exchange.length);
  const sse=raw.map((gap,i)=>X.confirm(gap,exchange[i])).filter(Boolean);
  return {ids:selected,data,events,records,sse,evidence:digest([actions,halts,exchange])};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const command=process.argv[2];
  if(command==='--record'){
    const list=JSON.parse(readFileSync(process.argv[3],'utf8'));
    check(list);
    writeFileSync(archive,JSON.stringify({recordedAt:new Date().toISOString(),...spec,list},null,2)+'\n',{flag:'wx'});
  }
  console.log('补测方案指纹',digest(extensionPlan()));
  if(command==='--fetch')await collect();
  if(command!=='--record')for(const g of ids){
    const x=extend(g);console.log(g,x.ids.length,'股票',x.events.length,'事件',x.sse.length,'补证',digest(x));
  }
}
