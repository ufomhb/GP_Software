// 2026-12-19 两份研究使用改码覆盖修正前的证券识别与申报规则。
// 保存当日原文并继续和原方案核对。当前实现单独锁定，后续修改也需要重新复核。
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {digest} from './stock-comparison-data.mjs';

const root=new URL('../../',import.meta.url);
const read=file=>readFileSync(new URL(file,root),'utf8').replace(/\r\n/g,'\n');
const current=new Map([
  ['src/services/paper-automation.js','ec2990b8e3fbeb2255fe6dac0315a4d36ddaaa19938178c7a4b83c6c87e90ff4'],
  ['src/services/paper-quant.js','b2de285551ad3106ed0a7487e0f51996e5243cb7023f9093cb5313a4b8a4f671'],
]);

export function studySource(file) {
  const live=read(file);
  if(!current.has(file))return live;
  assert.equal(digest(live),current.get(file),file+' 当前实现已变，需要独立复核');
  return read('test/manual/baseline-20261219/'+file.split('/').at(-1)+'.txt');
}
