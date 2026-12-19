// 对本批全部股票单独取同一来源的未复权价格，不用跨来源插值。成交量为手、金额为万元。
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {extensionPlan} from './stock-trend-extension.mjs';
import {readCache} from './verify-stock-comparison.mjs';
import M from '../../lib/quant/stock-model.js';

const file=k=>new URL('../../.probe/stock-trend-extension-'+k+'-20261219.json.gz',import.meta.url);
const read=k=>JSON.parse(gunzipSync(readFileSync(file(k))));
async function fetchPrices(code,from,to){
  const p=new URLSearchParams({code:'cn_'+code,start:from.replaceAll('-',''),end:to.replaceAll('-',''),
    stat:'1',order:'D',period:'d',rt:'json'});
  const r=await fetch('https://q.stock.sohu.com/hisHq?'+p,{signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!r.ok)throw Error(code+' HTTP '+r.status);
  const raw=JSON.parse(new TextDecoder('gb18030').decode(await r.arrayBuffer()));
  assert.equal(raw?.length,1);
  assert.equal(raw[0].code,'cn_'+code);
  assert.equal(raw[0].status,0);
  const bars=raw[0].hq.reverse().map(([d,o,c,,,l,h,v,a])=>({d,o:+o,c:+c,l:+l,h:+h,v:+v,a:+a}));
  assert.ok(bars.length>0&&bars.every((b,i)=>b.d>=from&&b.d<=to&&(!i||b.d>bars[i-1].d)
    &&M.validBar(b)&&Number.isFinite(b.v)&&b.v>=0&&Number.isFinite(b.a)&&b.a>=0),code);
  bars.forEach((b,i)=>b.pct=i?100*(b.c/bars[i-1].c-1):null);
  return bars;
}
export function pooled(){
  const p=extensionPlan(),market=readCache().past.market;
  const from=market.bars.at(-750-M.HISTORY).d;
  const stocks=p.ids.flatMap(g=>p.list.filter((_,i)=>i%3===g-20).map(([,code,name])=>({
    secid:'1.'+code,name,source:'sohu',ratio:.1,bars:read('sohu-'+code)
  })));
  const comparisons={};
  for(const [src,key]of [['eastmoney','east-'],['tencent','stage-sh']]){
    const diff={matchedStocks:0,days:0,missing:0,price:0,unit:0};
    for(const s of stocks){
      const id=key+s.secid.slice(2);
      if(!existsSync(file(id)))continue;
      diff.matchedStocks++;
      const base=new Map(read(id).filter(x=>x.d>=from).map(x=>[x.d,x]));
      for(const b of s.bars){
        if(b.d<from)continue;
        const x=base.get(b.d);
        if(!x){diff.missing++;continue;}
        diff.days++;
        if(['o','c','h','l'].some(k=>x[k]!==b[k]))diff.price++;
        if(Math.abs(x.v-b.v)>1)diff.unit++;
        base.delete(b.d);
      }
      diff.missing+=base.size;
    }
    comparisons[src]=diff;
  }
  return {market,stocks,comparisons};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const p=extensionPlan();
  if(process.argv[2]==='--fetch')for(const [i,[,code]]of p.list.entries()){
    const f=file('sohu-'+code);
    if(existsSync(f))continue;
    await pause(1600);
    let bars;
    for(let j=0;j<3;j++)try{
      bars=await fetchPrices(code,p.ranges[0][0],p.end);break;
    }catch(e){
      console.error('价格未取全',code,j,e.message);
      if(j===2)throw e;
      await pause((j+1)*8000);
    }
    writeFileSync(f,gzipSync(JSON.stringify(bars)),{flag:'wx'});
    if(i%10===9)console.log('已核实',i+1,'只');
  }
  const data=pooled();
  console.log('复核',data.comparisons);
  if(process.argv[2]==='--record'){
    assert.ok(Object.values(data.comparisons).some(v=>v.days>1000));
    writeFileSync(file('prices'),gzipSync(JSON.stringify(data)),{flag:'wx'});
  }
}
