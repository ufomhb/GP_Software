// 用封存的 5 分钟回放逐个时点投递预测，模拟只观察时跨日核对的先后顺序。
// 不提交成交，也不从事后的交易或收益反推预测。明细截断不应影响同日合计。
import assert from 'node:assert/strict';
import {inputFor,readCache} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {read} from './stock-trend-archive.mjs';
import {digest} from './stock-comparison-data.mjs';
import {plan} from './stock-trend-input.mjs';
import BT from '../../src/services/paper-backtest.js';
import Minute from '../../src/services/paper-intraday.js';
import Live from '../../src/services/stock-trend-evidence.js';
import M from '../../lib/quant/stock-model.js';

const x=inputFor(readCache().minutes,1,2);
const events=readActions().events.filter(e=>x.stocks.some(s=>s.secid===e.secid)
  &&e.exDate<=x.end&&e.exDate>=x.index[0].d);
const raw={...x,events,cfg:plan.costs,rules:plan.arms.trend};
assert.equal(digest(raw),read().minute.data);
const data=BT.prepare(raw),expected=BT.assessment(data);
let state,received=0;
for(const [i,day]of [...data.dates,'2026-12-21'].entries()){
  const price=bars=>({candles:bars.filter(b=>b.d<day)});
  const histories=new Map([[M.INDEX,price(x.index)],...x.stocks.map(s=>[s.secid,price(s.bars)])]);
  const context={day,histories,holidays:[],corporate:events,rules:raw.rules};
  if(day>x.end){
    // 下一交易日开始时只交付上一交易日已收盘的日线，不使用此日任何报价。
    state=Live.advance(state,{...context,rows:[]});
    continue;
  }
  for(const [j,time]of Minute.times.entries()){
    const rows=[];
    for(const s of data.series){
      const point=s.samples[i].points?.[j];
      if(!point?.prediction?.ready)continue;
      assert.equal(point.prediction.day,day);
      assert.ok(point.prediction.through<day);
      rows.push({secid:s.secid,quoteAt:Date.parse(day+'T'+time+':00+08:00'),score:point.score,
        prediction:point.prediction,previousUp:point.previousPrediction?.up});
    }
    received+=rows.length;
    state=Live.advance(state,{...context,rows});
  }
  state=JSON.parse(JSON.stringify(state));
}
const summary=Live.summary(state);
assert.ok(received>expected.ready);
assert.equal(summary.pending,expected.pending);
assert.equal(summary.excluded,expected.excluded);
assert.equal(summary.regimes.unclassified,0);
assert.equal(summary.all.n+summary.pending+summary.excluded,expected.ready);
for(const key of ['all','rising','other']){
  const actual=key==='all'?summary.panel:summary.regimes[key],ref=expected.regimes[key];
  for(const name of ['model','previous','commonModel','commonPrevious','commonScore'])assert.deepEqual(actual[name],ref[name]);
  console.log(key,actual.commonModel.n,actual.commonModel.accuracy,actual.commonPrevious.accuracy,actual.commonScore.accuracy);
}
console.log('逐时点核对通过',received,'次有效报价预测',expected.ready,'条首次信号',summary.all.n,'条已核对',summary.pending,'条待核对',summary.excluded,'条已排除');
