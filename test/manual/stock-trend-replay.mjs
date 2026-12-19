// 每个证券池使用独立进程内账本。默认从原始快照重算，每组独立缓存供中断恢复。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {plan,studies,arms,tradingHistory} from './stock-trend-input.mjs';
import {computeGroup} from './stock-trend-study.mjs';
import {digest} from './stock-comparison-data.mjs';

export const groups=Object.values(studies).flat();
assert.equal(new Set(groups).size,23);
const code=digest([plan,...['input','study','data'].map(k=>
  readFileSync(new URL('./stock-trend-'+k+'.mjs',import.meta.url),'utf8').replace(/\r\n/g,'\n'))]);
const file=g=>new URL('../../.probe/stock-trend-replays/'+code+'-'+g+'.json.gz',import.meta.url);
export function cached(g){
  const data=JSON.parse(gunzipSync(readFileSync(file(g)),{maxOutputLength:8*1024*1024}));
  assert.equal(data.meta.g,g);
  assert.equal(data.meta.hash,digest(tradingHistory(g)));
  return data;
}
function replay(g){
  const result=computeGroup(g,r=>{
    console.log('G'+g,r.to,r.w===3?'连续':'250 日',...arms.map(k=>r.annual[k].pct+'/'+r.annual[k].mdd),
      ...(r.validation?[r.validation.trend.wins,r.validation.trend.review.wins]:[]));
  });
  const serialized=JSON.stringify(result);
  mkdirSync(new URL('.',file(g)),{recursive:true});
  if(!existsSync(file(g)))writeFileSync(file(g),gzipSync(serialized),{flag:'wx'});
  else assert.equal(digest(cached(g)),digest(JSON.parse(serialized)),'重复计算结果不一致 G'+g);
}
export async function build(requested=groups,resume=false,threads=3){
  const queue=requested.filter(g=>!(resume&&existsSync(file(g))));
  async function next(){
    while(queue.length){
      const g=queue.shift();
      assert.ok(groups.includes(g));
      await new Promise((done,fail)=>{
        const worker=new Worker(new URL(import.meta.url),{workerData:{trendGroup:g}});
        let finished=false;
        worker.once('error',fail);
        worker.once('message',()=>{finished=true;});
        worker.once('exit',exit=>exit||!finished?fail(Error('重放失败 G'+g)):done());
      });
    }
  }
  await Promise.all(Array.from({length:Math.min(threads,queue.length)},next));
}
if(!isMainThread&&workerData?.trendGroup!=null){
  replay(workerData.trendGroup);
  parentPort.postMessage(true);
}else if(isMainThread&&process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const req=process.argv.slice(2).filter(v=>/^\d+$/.test(v)).map(Number);
  await build(req.length?req:groups,process.argv.includes('--resume'));
}
