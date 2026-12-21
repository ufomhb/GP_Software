// 先封存信号、执行、名单及评估口径，之后才获取 6–8 组的日线和分派。
// 使用已有的 250 日切分和评估门槛，所有组合独立空仓启动。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {groups,list} from './stock-rolling-pool.mjs';
import {digest} from './stock-comparison-data.mjs';
import {studySource} from './stock-archive-inputs.mjs';
import Q from '../../src/services/paper-quant.js';
import Strategy from '../../src/services/stock-strategy.js';

const root = new URL('../../',import.meta.url);
const path = new URL('docs/verification/stock-rolling-plan-20261219.json',root);
const json = url => JSON.parse(readFileSync(url,'utf8'));
const prior = json(new URL('stock-multi-20261219.json',path));
const other = json(new URL('stock-vintage-20261219.json',path));
const files = [
  'lib/quant/stock-model.js','lib/quant/stock-multi.js','lib/quant/stock-breadth.js',
  'src/services/stock-breadth-panel.js','src/services/stock-strategy-classic.js','src/services/stock-strategy.js',
  'src/services/paper-quant-execution.js','src/services/paper-risk.js','src/services/paper-ledger.js',
  'src/services/paper-automation.js','src/services/paper-backtest.js','src/services/stock-diagnostics.js',
  'src/services/stock-actions.js','src/services/stock-evidence.js','test/manual/stock-rolling-pool.mjs',
];

// v2.47 保留了增强版的全部决策代码。两处与新引擎共享的回放入口以原文归档，
// 延续校验 v2.46 发布时的源文件，旧档案的逐笔重放仍然通过当前生产入口执行。
const releaseFiles = {
  'src/services/stock-strategy.js':'src/services/stock-strategy-breadth.js',
  'src/services/stock-breadth-panel.js':'test/manual/baseline-v246/stock-breadth-panel.js.txt',
  'src/services/paper-backtest.js':'test/manual/baseline-v246/paper-backtest.js.txt',
};

export function specification() {
  const rules = Q.settings({...prior.rules,engine:'breadth'});
  const lookup = Object.fromEntries(groups.map(g=>[g,list(g)]));
  const ids = Array.from({length:40},(_,i)=>groups.map(g=>lookup[g][i])).flat();
  assert.equal(digest(ids),'ac82128c15846c95164e28c372a6f4a814fae4e55f3b50f7d2c657328f3295f9');
  return {
    version:Strategy.version(rules), previous:Strategy.version(Strategy.previousRules(rules)),
    rules, control:Q.DEFAULTS, capital:1000000, costs:other.fillCosts, stressBps:[10,15],
    days:250, periods:3, last:other.end, rolling:[[93,134],[134,175],[175,250]],
    pass:'3/3 充分，胜出至少 2 段，平均超额为正，无回撤停买。原技术评分为对照。双方均须卖出至少两笔且持仓不缺价。',
    stability:{days:60,step:20,starts:10}, resampling:{unit:'day',block:5,repeats:2000},
    publicSource:'https://static.cninfo.com.cn/finalpage/2023-08-31/1217730977.PDF#page=39',
    development:'旧名单 1、2 组及更早的 1 组，含重排和重叠期',
    diagnostic:'已检视的第 3、4、5 组，复核原九组与成本口径',
    additional:'与前次研究不同的股票，相同历史期间。缺失不补位。',
    ids:lookup, orderHash:digest(ids), previousHash:digest(prior),
    files:Object.fromEntries(files.map(file=>[file,digest(studySource(releaseFiles[file] || file))])),
  };
}

export function verifyPlan() {
  const plan=json(path);
  const {recordedAt,...fixed}=plan;
  assert.deepEqual(specification(),fixed,'固定口径或实现变化，须单列版本，不应改写原始结果');
  return plan;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  if(process.argv[2]==='--record') {
    const plan={recordedAt:new Date().toISOString(),...specification()};
    writeFileSync(path,JSON.stringify(plan,null,2)+'\n',{flag:'wx'});
  }
  console.log('验证方案指纹',digest(verifyPlan()));
}
