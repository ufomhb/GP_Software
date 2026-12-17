import test from 'node:test';
import assert from 'node:assert/strict';
import monitor from '../src/services/alert-latency.js';

test('单轮排队和跨轮规则等待分开统计，取消后不再计时，接口无用户标识',()=>{
  let now=1000;
  const latency=monitor.createLatency(()=>now);
  const stats={at:now},round=latency.start(stats);
  const rules=['one','two'].map(id=>({id,secid:'1.600000',scope:'stock',kind:'volume'}));
  for (let i=0;i<20;i++) {
    now=1000+i*10;
    const done=round.owner();
    now+=2;
    done();
  }
  round.defer('private',rules[0]);
  round.defer('private',rules[1]);
  round.finish();
  assert.equal(stats.maxQueueMs,190);
  assert.equal(stats.p95QueueMs,180);
  assert.equal(stats.maxAccountMs,2);
  assert.equal(stats.oldestDeferredMs,192);
  now+=60000;
  const next={at:now},nextRound=latency.start(next);
  nextRound.schedule('private',rules[0]);
  nextRound.schedule('another',rules[0]);
  nextRound.finish();
  assert.equal(next.maxRuleWaitMs,60192);
  assert.equal(next.resumedRules,1);
  assert.doesNotMatch(JSON.stringify(next),/private|another|600000/);
  const last={at:now},check=latency.start(last);
  check.schedule('private',rules[1]);
  check.finish();
  assert.equal(last.resumedRules,0);
  assert.equal(last.maxRuleWaitMs,0);
});

test('趋势预警按证券复用同一轮日线，缺失、过期、异常不会永久缓存',async()=>{
  let loads=0;
  const stats={trendLoads:0,trendUnavailable:0};
  const fetch=id=>{
    loads++;
    if (id==='bad') throw new Error('timeout');
    return {candles:[{}],stale:id==='stale'};
  };
  const first=monitor.sharedKline(fetch,stats);
  const [a,b,c]=await Promise.all(['a','a','bad','stale','bad'].map(first));
  assert.equal(a,b);
  assert.equal(c,null);
  assert.equal(loads,3);
  assert.deepEqual(stats,{trendLoads:3,trendUnavailable:2});
  await monitor.sharedKline(fetch,stats)('bad');
  assert.equal(loads,4);
});

test('四户同时预取日线也最多只有四个请求，某只失败不会阻塞其它标的',async()=>{
  const stats={trendLoads:0,trendUnavailable:0};
  let running=0,max=0;
  const query=monitor.sharedKline(async id=>{
    max=Math.max(max,++running);
    await new Promise(resolve=>setImmediate(resolve));
    running--;
    if (id===3) throw new Error('invalid');
    return {candles:[{id}]};
  },stats);
  const values=await Promise.all(Array.from({length:32},(_,i)=>query(i%15)));
  assert.equal(max,4);
  assert.deepEqual(stats,{trendLoads:15,trendUnavailable:1});
  assert.equal(values[3],null);
  assert.equal(values.at(-1).candles[0].id,1);
});
