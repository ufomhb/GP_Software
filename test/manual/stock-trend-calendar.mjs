// 公开个股日历补查。查询名单仅依赖交易日和行情缺口，独立保存补证前后的结果。
import assert from 'node:assert/strict';
import {readFileSync,existsSync,writeFileSync} from 'node:fs';
import {gzipSync,gunzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {tradingHistory,plan} from './stock-trend-input.mjs';
import {digest} from './stock-comparison-data.mjs';
import X from '../../src/services/stock-halt-sources.js';
import C from '../../src/services/stock-halt-calendar.js';

const source=new URL('../../.probe/stock-trend-calendar-20261219.json.gz',import.meta.url);
const archive=new URL('../../docs/verification/stock-trend-calendar-20261219.json',import.meta.url);
function settings(raw){
  const calendar=raw.data.market.bars.slice(-plan.continuous).map(x=>x.d);
  const stocks=raw.data.stocks.filter(x=>raw.ids.includes(x.secid));
  const gaps=X.candidates({calendar,stocks,records:raw.records},C.sz);
  return {from:calendar[0],to:calendar.at(-1),gaps};
}
async function collect(){
  const all=[];
  for(let g=0;g<20;g++){
    const {from,to,gaps}=settings(tradingHistory(g)),rows=[];
    for(const b of C.batches(gaps)){
      await pause(500);
      for(let attempt=1;attempt<=3;attempt++)try{
        rows.push(...await C.request(b.ids,from,to));break;
      }catch(e){
        if(attempt===3)throw e;
        await pause(1500*attempt);
      }
    }
    all.push(rows);
    console.log(g,'深市',gaps.length,'待查',rows.length,'原始记录');
  }
  writeFileSync(source,gzipSync(JSON.stringify(all)),{flag:'wx'});
}
export function readCalendar(){
  const rows=JSON.parse(gunzipSync(readFileSync(source)));
  const meta=JSON.parse(readFileSync(archive,'utf8'));
  assert.equal(digest(rows),meta.data);
  return {rows,meta};
}
function review(raw,rows){
  const {from,to,gaps}=settings(raw);
  const records=gaps.length?C.confirm(gaps,rows,from,to):[];
  return {from,to,gaps:gaps.map(({days,...g})=>g),records,hash:digest(rows)};
}
export function confirmCalendar({rows,meta},g,raw){
  const item=review(raw,rows[g]);
  assert.deepEqual(item,meta.groups[g]);
  return item.records;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='--fetch'&&!existsSync(source))await collect();
  const rows=JSON.parse(gunzipSync(readFileSync(source)));
  const groups=rows.map((x,g)=>review(tradingHistory(g),x));
  const result={source:'https://data.eastmoney.com/stockcalendar/000546.html',
    dataset:'RPT_STOCKCALENDAR',data:digest(rows),groups};
  if(process.argv[2]==='--fetch')writeFileSync(archive,JSON.stringify(result)+'\n',{flag:'wx'});
  assert.deepEqual(readCalendar().meta,result);
  console.log('深市补证',groups.flatMap(x=>x.records).length,'/',groups.flatMap(x=>x.gaps).length);
}
