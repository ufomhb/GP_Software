// 原始行情和外部响应只留在 .probe。归档仅记录复算所需文件名、字节数和内容指纹。
// 使用解压后的字节计算哈希，重新压缩不会改变数据身份。--sources 同时核实补充来源。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=new URL('../../.probe/',import.meta.url);
const list=new URL('../../docs/verification/stock-trend-snapshots-20261219.json',import.meta.url);
const names=['actions-by-period','multi','rolling-early','rolling-pool','rolling-second','vintage',
  'trend-calendar','trend-halts',...['fresh','past'].flatMap(k=>['prices','actions','halts'].map(p=>'trend-'+k+'-'+p)),
  'trend-extension-prices',...[20,21,22].map(g=>'trend-extension-events-'+g)];
const name=k=>'stock-'+k+'-20261219.json.gz';
const hash=b=>createHash('sha256').update(b).digest('hex');
function fingerprint(key){
  const path=new URL(name(key),root);
  if(!existsSync(path))throw Error('缺少本地行情副本 .probe/'+name(key)+'。无原始数据时请用 verify-stock-trend.mjs --archive 仅核对归档。');
  const b=gunzipSync(readFileSync(path),{maxOutputLength:64*1024*1024});
  return {file:name(key),bytes:b.length,sha256:hash(b)};
}
function check(keys,entries){
  assert.equal(keys.length,entries.length);
  for(const [i,k]of keys.entries())assert.deepEqual(fingerprint(k),entries[i],'本地数据与封存记录不一致 '+name(k));
}
export function verifySnapshots(){
  const meta=JSON.parse(readFileSync(list));
  check(names,meta.replay);
  return meta;
}
async function cross(){
  const {pooled}=await import('./stock-trend-prices.mjs');
  const merged=pooled();
  const raw=gunzipSync(readFileSync(new URL(name('trend-extension-prices'),root)));
  assert.equal(hash(JSON.stringify(merged)),hash(raw),'分股行情或跨来源比对与合并行情不一致');
  // 同一股日各来源的价格应当一致。保留一处手数差异，另有独立回放验证。
  for(const row of Object.values(merged.comparisons)){
    assert.ok(row.days>1000);
    assert.equal(row.price,0);
    assert.equal(row.missing,0);
  }
  return merged.comparisons;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const flag=process.argv[2];
  assert.ok([undefined,'--record','--sources'].includes(flag));
  const extra=['trend-exchange'];
  if(flag==='--record'){
    const data={hash:'SHA-256 of uncompressed bytes',replay:names.map(fingerprint),
      supplementary:extra.map(fingerprint),comparisons:await cross()};
    writeFileSync(list,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  }
  const meta=verifySnapshots();
  if(flag){
    check(extra,meta.supplementary);
    assert.deepEqual(await cross(),meta.comparisons);
    console.log('补充数据和跨来源价格核验通过',meta.comparisons);
  }
  console.log('复算输入核验通过',meta.replay.length,'份');
}
