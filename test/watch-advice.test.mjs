import test from 'node:test';
import assert from 'node:assert/strict';
import { watchAdvice } from '../src/services/watch-advice.js';
import { scoreOf } from '../src/services/paper-quant.js';
import { intradayBar } from '../src/services/ashare-history.js';

const now=Date.parse('2026-12-18T10:00:00+08:00');
const q={secid:'1.600519',name:'样本',price:11,prevClose:10,open:10.1,high:11,low:10,volume:900,
  amount:940000,priceMode:'live',quoteDate:'2026-12-18',quoteAt:now-1000,pct:10};
const candles=Array.from({length:119},(_,i)=>({ d:new Date(now-(119-i)*86400000).toISOString().slice(0,10),
  c:10,h:11,l:9,o:9.9,v:100000,pct:1 }));
const series={updatedAt:now,candles,source:'sina'};

test('行情源只含昨天收盘时用盘中报价评分，不污染缓存，普通 A 股和模拟策略使用相同单位和当日数据',()=>{
  assert.equal(intradayBar(q,q.quoteDate,'sina').v,90000);
  assert.equal(intradayBar(q,q.quoteDate,'sohu').v,900);
  const r=watchAdvice(q,series,{now});
  assert.equal(r.scoreMode,'intraday');
  assert.equal(r.historyThrough,'2026-12-17');
  assert.equal(r.scoreThrough,q.quoteDate);
  assert.equal(r.advice.levels.close,11);
  assert.equal(r.advice.score,scoreOf(q,series,q.quoteDate,'2026-12-17'));
  const cached={...series,candles:[...candles,{...candles.at(-1),d:q.quoteDate,c:10.5}]};
  assert.deepEqual(watchAdvice(q,cached,{now}).advice,r.advice);
  assert.equal(cached.candles.at(-1).c,10.5);
  assert.equal(series.candles.length,119);
  const adjusted=watchAdvice(q,series,{now,adjusted:true});
  assert.equal(adjusted.scoreThrough,'2026-12-17');
  assert.equal(adjusted.advice.levels.close,10);
});

test('最近拉取的十年前日线、未来日线、行情缺报、未来报价和过期报价均不产生评级',()=>{
  for (const d of ['2013-07-18','2026-12-16','2026-12-19','']) {
    const stale=watchAdvice(q,{...series,candles:[...candles,{...candles.at(-1),d}]},{now});
    assert.equal(stale.advice,null);
    assert.equal(stale.reason,'日线未更新');
    assert.equal(stale.historyThrough,d);
  }
  for (const fields of [{priceMode:'prevClose'},{stale:true},{quoteAt:null},{quoteAt:now+1},
      {quoteAt:now-90001},{low:11.1},{quoteDate:'2026-12-17'},{volume:0}]) {
    const r=watchAdvice({...q,...fields},series,{now});
    assert.equal(r.advice,null);
    assert.ok(r.reason);
  }
  assert.equal(watchAdvice(q,{...series,stale:true},{now}).advice,null);
  assert.equal(watchAdvice(q,{...series,candles:candles.slice(-5)},{now}).reason,'日线不足');
});

test('收盘后的交易日、周末和配置休市日按最近一次有效收盘核对，境外品种保留自己的日历',()=>{
  const closed={...series,candles:[...candles,intradayBar(q,q.quoteDate,'sina')]};
  const end=Date.parse('2026-12-18T15:30:00+08:00');
  assert.equal(watchAdvice(q,series,{now:end}).reason,'日线未更新');
  for (const dt of [0,1,2,3]) {
    const r=watchAdvice(q,closed,{now:end+dt*86400000,holidays:['2026-12-21']});
    assert.equal(r.scoreMode,'daily');
    assert.equal(r.scoreThrough,'2026-12-18');
  }
  assert.ok(watchAdvice({...q,secid:'100.HSI'},series,{now:end}).advice);
});
