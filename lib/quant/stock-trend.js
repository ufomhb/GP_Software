'use strict';

// 趋势状态只取信号时点已知的沪深 300。标签仍为 D+1 开盘至 D+2 开盘，
// 识别上涨环境与事后查看涨跌区间是两个独立步骤。
const M = require('./stock-model');
const B = require('./stock-breadth');
const VERSION = 'stock-trend-4';
const clip = x => Math.max(-2, Math.min(2,x));
const round = x => Math.round(x*1e6)/1e6;
const invalid = reason => ({ ready:false, version:VERSION, reason });

function marketState(index,end=index.length-1) {
  if (end < 20 || end >= index.length) return null;
  const bar = index[end];
  let sum = 0, energy = 0;
  for (let i=end; i>end-20; i--) {
    const b=index[i], prev=index[i-1];
    if (!M.validBar(b) || !M.validBar(prev) || !(prev.d < b.d)) return null;
    sum += b.c;
    energy += (100*(b.c/prev.c-1))**2;
  }
  const r20 = 100*(bar.c/index[end-20].c-1);
  const rising = bar.c > sum/20 && r20 > 0;
  const vol = Math.max(.5,Math.sqrt(energy/20));
  const move = 100*(bar.c/index[end-1].c-1);
  const recovery = 100*(bar.c/bar.l-1);
  return { day:bar.d, rising, r20:round(r20),
    pullback:rising ? -.025*clip(move/vol) : 0,
    offLow:rising ? .01*clip((.65-recovery)/.65) : 0 };
}

// 只在上升趋势中加入回调幅度、当日低点反弹幅度和五日相对成交量。
// 量比基于同一来源的近 60 根有效日线。盘中当日量用已过交易时间换算。
function adjustment(state,bars,end=bars.length-1) {
  if (!state || end < 59 || bars[end]?.d !== state.day) return null;
  let recent=0, total=0;
  for (let i=end; i>end-60; i--) {
    const b=bars[i];
    if (!(b?.v>0) || !Number.isFinite(b.v) || (i<end && !(b.d<bars[i+1].d))) return null;
    if (i>end-5) recent+=b.v;
    total+=b.v;
  }
  const relative=12*recent/total;
  if (!Number.isFinite(relative)) return null;
  const volume=state.rising ? .005*clip((1-relative)/.5) : 0;
  return { ...state, relative:round(relative), volume, delta:state.pullback+state.offLow+volume };
}

function snapshot(context,bar,index) {
  if (!context || !bar || !index || bar.d!==index.d || !(context.previous<bar.d)) return null;
  return adjustment(marketState([...context.index,index]),[...context.bars,bar]);
}

function adjusted(input, change) {
  if (!input || !change || change.day!==input.day || !Number.isFinite(change.delta)) return null;
  return { ...input, own:input.own+change.delta };
}

// 单股预热只保存独立输入。广度和验证由本账户当日的名单重算，绝不跨账户缓存。
function history(record,bars,index) {
  const at = new Map(bars.map((b,i)=>[b.d,i]));
  const dates = new Map(index.map((b,i)=>[b.d,i]));
  const inputs=new Map(), changes=new Map();
  for(const [day,input] of record.inputs) {
    if (!at.has(day) || !dates.has(day)) continue;
    const change = adjustment(marketState(index,dates.get(day)),bars,at.get(day));
    const row = adjusted(input,change);
    if (!row) continue;
    inputs.set(day,row);
    changes.set(day,change);
  }
  return { inputs,changes,outcomes:record.outcomes };
}

function forecast(multi,input,group,check,change,prior) {
  const row=adjusted(input,change);
  if (!row || !prior?.ready || prior.version!==B.VERSION || prior.day!==input.day || !check) {
    return invalid(prior?.reason || '待沪深 300 和个股趋势数据齐备');
  }
  if (change.rising) row.parts=[...input.parts,['上升期指数回调',change.pullback],
    ['上升期指数离低点',change.offLow],['个股五日相对成交量',change.volume]];
  const result=B.forecast(multi,row,group,check);
  if (!result.ready) return invalid(result.reason);
  return { ...result,version:VERSION,trend:{ rising:change.rising, r20:change.r20, relative:change.relative,
    effect:round(change.delta), anchor:prior.up, tilt:prior.cycle.tilt, passed:prior.quality.passed } };
}

module.exports={VERSION,marketState,adjustment,snapshot,history,forecast,invalid};
