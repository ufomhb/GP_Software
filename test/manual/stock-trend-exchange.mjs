// 在已封存的主检验之外独立复核沪市。查询全部未覆盖的完整日线缺口，不按收益、
// 持仓、是否达标来筛选。只保存公开交易提示字段。主来源结果单列，复核不改撮合。
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import {setTimeout as pause} from 'node:timers/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest} from './stock-comparison-data.mjs';
import {tradingHistory,plan} from './stock-trend-input.mjs';
import X from '../../src/services/stock-halt-sources.js';

const file=new URL('../../.probe/stock-trend-exchange-20261219.json.gz',import.meta.url);
const archive=new URL('../../docs/verification/stock-trend-exchange-20261219.json',import.meta.url);
const gapsFor=raw=>X.candidates({calendar:raw.data.market.bars.slice(-plan.continuous).map(b=>b.d),
  stocks:raw.data.stocks.filter(s=>raw.ids.includes(s.secid)),records:raw.records});
async function collect(){
  const rows=[];
  for(let g=0;g<20;g++){
    const gaps=gapsFor(tradingHistory(g)),group=[];
    for(const gap of gaps){
      await pause(500);
      let set;
      for(let i=0;i<3;i++){
        try{set=await X.request(gap);break;}
        catch(e){if(i===2)throw e;await pause((i+1)*2000);}
      }
      group.push(set);
    }
    rows.push(group);
    console.log(g,gaps.length);
  }
  writeFileSync(file,gzipSync(JSON.stringify(rows)),{flag:'wx'});
}
function clean(rows){
  return rows.map(v=>Object.fromEntries(['productCode','controlType','type','stopTime','startStopDate','endStopDate'].map(k=>[k,v[k]])));
}
export const readExchange=()=>JSON.parse(readFileSync(archive,'utf8'));
export function confirmSupplement(data,g,raw){
  const items=data.groups[g];
  const gaps=gapsFor(raw);
  assert.equal(gaps.length,items.length);
  const records=[];
  for(const [i,gap]of gaps.entries()){
    const {days,...key}=gap;
    assert.deepEqual(key,items[i].gap);
    const r=X.confirm(gap,items[i].evidence);
    if(r)records.push(r);
    assert.equal(!!r,items[i].verified);
  }
  return records;
}
function reduce(){
  const rows=JSON.parse(gunzipSync(readFileSync(file)));
  const groups=rows.map((raw,g)=>{
    const gaps=gapsFor(tradingHistory(g));
    assert.equal(raw.length,gaps.length);
    return gaps.map(({days,...gap},i)=>{
      const evidence=clean(raw[i]);
      return {gap,evidence,verified:!!X.confirm({...gap,days},evidence)};
    });
  });
  return {source:'https://www.sse.com.cn/disclosure/dealinstruc/suspension/stock/',data:digest(rows),groups};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='--fetch'&&!existsSync(file))await collect();
  const result=reduce();
  if(process.argv[2]==='--fetch')writeFileSync(archive,JSON.stringify(result)+'\n',{flag:'wx'});
  assert.deepEqual(readExchange(),result);
  console.log('补核通过',result.groups.flat().filter(x=>x.verified).length,'/',result.groups.flat().length);
}
