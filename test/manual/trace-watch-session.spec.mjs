// 仅测计时归类和脱敏，不发网络请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceOf} from './session-latency.cjs';
import {summarize} from './trace-watch-session.mjs';
const index=new Map([['600021',1]]);
const sina='https://quotes.sina.cn';
const url='/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=sh600021&scale=240&ma=no&datalen=121';
test('仅保留固定样本、三条日线路径与所需周期，结果不含原 URL、代码或参数',()=>{
  assert.deepEqual(sourceOf(sina,url,index),{source:'sina',position:1});
  assert.deepEqual(sourceOf('https://q.stock.sohu.com','/hisHq?code=cn_600021',index),{source:'sohu',position:1});
  assert.deepEqual(sourceOf('https://push2his.eastmoney.com','/api/qt/stock/kline/get?secid=1.600021&klt=101&fqt=0&lmt=120',index),{source:'eastmoney',position:1});
  assert.equal(sourceOf(sina,url.replace('600021','600022'),index),undefined);
  assert.equal(sourceOf(sina,url.replace('240','30'),index),undefined);
  assert.equal(sourceOf('https://example.invalid',url,index),undefined);
  assert.equal(sourceOf(sina,'/api/watchlist?phase=quotes',index),undefined);
});
test('同一代码的多次日线请求不重复记入延期数量，区分已补查与仍未取得评分',()=>{
  const text=['unrelated log','GP_DAILY_LATENCY [1,"sina",3504,"interrupted"]',
    'GP_DAILY_LATENCY [1,"eastmoney",2180,"200"]','GP_DAILY_LATENCY [2,"sohu",300,"429"]',
    'GP_DAILY_LATENCY [3,"sina",100,"200"]'].join('\r\n');
  const s=summarize(text,new Set([1,2]),new Map([[1,'eastmoney'],[3,'sina']]));
  assert.equal(s.uniquePositions,3);
  assert.equal(s.finishedNetworkRequests,4);
  assert.equal(s.withRequestAtLeast2s,1);
  assert.equal(s.bySource.sina.atLeast2sAlsoDeferred,1);
  assert.equal(s.resolvedAfterRetry,1);
  assert.deepEqual(s.retriedScoreSources,{eastmoney:1,unresolved:1});
  assert.equal(s.deferredChains['sina-interrupted / eastmoney-200'],1);
  assert.equal(s.bySource.sohu.outcomes['429'],1);
  assert.ok(!JSON.stringify(s).includes('unrelated'));
});
test('异常位置、任意文本来源与非 HTTP 状态不能进入结果',()=>{
  for(const raw of [[201,'sina',50,'200'],[100,'abc',90,'404'],[2,'sohu',1,'...']])
    assert.throws(()=>summarize('GP_DAILY_LATENCY '+JSON.stringify(raw),new Set(),new Map()));
});
