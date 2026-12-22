// 2026-12-19 两份研究使用改码覆盖修正前的证券识别与申报规则，当时也未启用最低仓位。
// 保存当日原文并继续和原方案核对。当前实现单独锁定，后续修改也需要重新复核。
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {digest} from './stock-comparison-data.mjs';

const root=new URL('../../',import.meta.url);
const read=file=>readFileSync(new URL(file,root),'utf8').replace(/\r\n/g,'\n');
const current=new Map([
  ['src/services/paper-automation.js','ec2990b8e3fbeb2255fe6dac0315a4d36ddaaa19938178c7a4b83c6c87e90ff4'],
  ['src/services/paper-quant.js','4327595388550c6d0e935b49dbaf92ca9d8a71d3b5b8b63d80383f2ea491df54'],
  ['src/services/stock-strategy.js','bdb8fcc23718d13d64972ac1704aff29d68418e971ecbaec50be6097451cfb66'],
  ['src/services/paper-quant-execution.js','e7624e1f73421848b85d10f45ae57d7e100c8e584cee5a9145cff1420fca8f06'],
  ['src/services/paper-backtest.js','904306ceec31982e560d479cf536a3034f89280fd2369af7bd1ee6bf5883971e'],
]);

export function studySource(file) {
  const live=read(file);
  if(!current.has(file))return live;
  assert.equal(digest(live),current.get(file),file+' 当前实现已变，需要独立复核');
  return read('test/manual/baseline-20261219/'+file.split('/').at(-1)+'.txt');
}
