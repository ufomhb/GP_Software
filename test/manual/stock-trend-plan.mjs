// 在取新样本价格前，先把候选函数、证券顺序、区间和评价方法固定为只读研究记录。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {digest} from './stock-comparison-data.mjs';
import {studySource} from './stock-archive-inputs.mjs';
import {verifyPlan} from './stock-rolling-plan.mjs';
import {groups,ids,last,sources} from './stock-trend-universe.mjs';
import Q from '../../src/services/paper-quant.js';
import S from '../../src/services/stock-strategy.js';
import H from '../../src/services/stock-suspensions.js';

const root=new URL('../../',import.meta.url);
const path=new URL('docs/verification/stock-trend-plan-20261219.json',root);
const files=['lib/quant/stock-model.js','lib/quant/stock-multi.js','lib/quant/stock-breadth.js','lib/quant/stock-trend.js',
  'src/services/stock-strategy-classic.js','src/services/stock-strategy-breadth.js','src/services/stock-strategy.js',
  'src/services/stock-breadth-panel.js','src/services/paper-backtest.js','src/services/paper-quant-execution.js',
  'src/services/paper-risk.js','src/services/paper-ledger.js','src/services/paper-automation.js','src/services/paper-quant.js',
  'src/services/stock-actions.js','src/services/stock-evidence.js','src/services/stock-suspensions.js',
  'src/services/stock-diagnostics.js','test/manual/stock-trend-universe.mjs','test/manual/stock-comparison-data.mjs',
  'test/manual/stock-comparison-early.mjs'];
export function proposal(){
  const v=verifyPlan();
  // 封存方案早于最低仓位。核验时显式关闭补仓，按原字段集合比较指纹。
  const {minExposurePct,...trend}=Q.settings({...v.rules,engine:'trend',minExposurePct:0});
  assert.equal(minExposurePct,0);
  const arms={control:Q.DEFAULTS,multi:S.previousRules(v.rules),breadth:v.rules,trend};
  assert.deepEqual(S.previousRules(trend),v.rules);
  return {
    version:S.version(trend),previousSpec:digest(v),arms,
    principal:v.capital,days:v.days,periods:v.periods,rolling:v.rolling,
    independent:'各组和窗口独立从现金开始。日线以前一日信号在下一日开盘回放。禁止用停复牌表选股或交易。',
    strict:v.pass,win:'候选净收益严格高于技术评分，最大回撤不高于评分，无候选停买。每窗至少 10 日。',
    review:'单列。缺价仅限前收、全程停牌、复牌首个交易日均在窗口内且已核对的持仓，无跨除权和报价冲突。候选停牌折价压力回撤仍须低于停买线，计胜时不高于原评分回撤。',
    haircut:H.HAIRCUT,costs:v.costs,stressBps:v.stressBps,
    dividends:'已实施现金分红按税前额，登记日持仓于除权日入账，同步无偿送转。价格未复权，特征按当时已发生的除权衔接。',
    earlierFees:{taxRate:.001,transferRate:.00002},
    earlierFeesNote:'早期为统一近似情景，税费沿用 2017 年研究设定。2020–2023 年和 2014–2017 年跨费率变更，非逐日交割单。',
    stability:v.stability,continuous:750,
    signals:'指数收盘高于 20 日均线且高于 20 日前收盘为上升期，预测次日开盘至再下一日开盘是否上涨。四方共同样本按同股同日计算方向正确率、看涨精确率、上涨召回率、平衡准确率和 Brier。另计包含评分观望的模型配对样本。',
    market:'按各固定回放期沪深 300 期初开盘至末日收盘涨跌划分，事后描述上涨区间净收益。区间标签不参与信号。',
    uncertainty:{pairedBy:'相同日跨池先合并',repeats:2000,signalBlockDays:5,profitBlockDays:20},
    development:[0,1,2,6,7,8,10,11],priorNine:[3,4,5],otherKnown:[9,12,13,14],
    novelStocks:[15,16,17],earlierDates:[18,19],
    selection:'2023 年报告剔除此前使用股票后前 120 只，按序交替分三池。2013 年报告各前 40 只，单列未看过的时期，允许证券代码跨时期重复。保留缺价、合并、停牌和退市记录，不补位。',
    sources,groups:Object.fromEntries(groups.map(g=>[g,{end:last(g),ids:ids(g)}])),
    fingerprints:Object.fromEntries(files.map(f=>[f,digest(studySource(f))])),
  };
}

export function verify(){
  const plan=JSON.parse(readFileSync(path,'utf8'));
  const {recordedAt,...fixed}=plan;
  assert.deepEqual(proposal(),fixed,'名单、策略或评估口径已变，不能覆盖已封存的验证结果');
  return plan;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv[2]==='--record'){
    writeFileSync(path,JSON.stringify({recordedAt:new Date().toISOString(),...proposal()},null,2)+'\n',{flag:'wx'});
  }
  console.log('方案指纹',digest(verify()));
}
