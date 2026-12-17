'use strict';

// 账户排队从本轮开始计时。受日线预算限制的规则从首次延后到实际获调度单独计时。
// 只保留上一轮仍在等待的规则，接口不返回账户、代码和规则标识。
function createLatency(clock = Date.now) {
  let waiting = new Map();
  function start(stats) {
    const waits = [];
    const pending = new Map();
    Object.assign(stats, { maxQueueMs:0, p95QueueMs:0, maxAccountMs:0, maxRuleWaitMs:0,
      oldestDeferredMs:0, resumedRules:0, trendLoads:0, trendUnavailable:0 });
    function owner() {
      const at = clock(), ms = Math.max(0, at-stats.at);
      stats.maxQueueMs = Math.max(stats.maxQueueMs, ms);
      waits.push(ms);
      return () => { stats.maxAccountMs = Math.max(stats.maxAccountMs, clock()-at); };
    }
    const key = (id,rule) => JSON.stringify([id,rule.scope,rule.id,rule.secid,rule.kind]);
    function defer(id, rule) {
      const k = key(id,rule);
      pending.set(k, waiting.get(k) ?? stats.at);
    }
    function schedule(id, rule) {
      const at = waiting.get(key(id,rule));
      if (at != null) stats.resumedRules++;
      stats.maxRuleWaitMs = Math.max(stats.maxRuleWaitMs, clock()-(at ?? stats.at));
    }
    function finish() {
      const now = clock();
      for (const at of pending.values()) stats.oldestDeferredMs = Math.max(stats.oldestDeferredMs, now-at);
      waits.sort((a,b)=>a-b);
      stats.p95QueueMs = waits[Math.ceil(waits.length*0.95)-1] || 0;
      waiting = pending;
    }
    return { owner, defer, schedule, finish };
  }
  return { start, clear:()=>waiting.clear() };
}

function sharedKline(load, stats) {
  const cache = new Map();
  const queue = [];
  let running = 0;
  function pump() {
    while (running < 4 && queue.length) {
      const {id,resolve} = queue.shift();
      running++;
      stats.trendLoads++;
      Promise.resolve().then(()=>load(id)).catch(()=>null).then(result=>{
        if (!result?.candles?.length || result.stale) stats.trendUnavailable++;
        running--;
        resolve(result);
        // 已完成的请求只留少量近期结果，避免按全部用户长期持有日线对象。
        if (cache.size>128) cache.delete(id);
        pump();
      });
    }
  }
  return id => {
    if (!cache.has(id)) {
      const promise = new Promise(resolve=>queue.push({id,resolve}));
      cache.set(id,promise);
      pump();
    }
    return cache.get(id);
  };
}

module.exports = { createLatency, sharedKline };
