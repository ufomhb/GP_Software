// 默认从封存行情重新回放并验签。--resume 可读取同版本的中间结果，
// --archive 可在没有行情副本的环境核对汇总和窗口。--record 仅能首次生成。
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {digest} from './stock-comparison-data.mjs';
import {dest,verifyArchive} from './stock-trend-archive.mjs';
import {verifySnapshots} from './stock-trend-snapshots.mjs';
const args=process.argv.slice(2);
assert.ok(args.every(k=>['--resume','--archive','--record'].includes(k)));
if(!args.includes('--archive')){
  verifySnapshots();
  const resume=args.includes('--resume');
  const {groups,build}=await import('./stock-trend-replay.mjs');
  const {auditAll}=await import('./stock-trend-audit.mjs');
  const {testAll}=await import('./stock-trend-tests.mjs');
  const {budgetAll}=await import('./stock-trend-budget.mjs');
  const {collect}=await import('./stock-trend-summary.mjs');
  for(const run of [build,auditAll,testAll,budgetAll])await run(groups,resume);
  const data=collect((name,s)=>console.log(name,s.annual.all.trend.pct,s.annual.all.trend.mdd,
    s.validation.trend.strict.passed,s.validation.trend.review.passed));
  const value=JSON.parse(JSON.stringify(data));
  verifyArchive(value);
  if(args.includes('--record'))writeFileSync(dest,JSON.stringify(value)+'\n',{flag:'wx'});
  assert.equal(digest(value),digest(verifyArchive()));
}
console.log('核验通过',digest(verifyArchive()));
