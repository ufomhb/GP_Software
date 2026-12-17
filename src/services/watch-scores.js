'use strict';

// 多户共享 6 个取日线名额。到期先返回已完成的评分，未发出的工作从队列撤销。
// 正在取数的请求可填入原有 K 线缓存，完成前仍计入并发，避免超时重试放大流量。
function createWatchScores({concurrency=6,waitMs=2000}={}) {
  let active=0;
  const queue=new Set();
  function pump() {
    while (active<concurrency && queue.size) {
      const job=queue.values().next().value;
      queue.delete(job);
      active++;
      Promise.resolve().then(job.run).then(job.ok,job.fail).finally(()=>{
        active--;
        pump();
      });
    }
  }
  return function collect(quotes,score) {
    if (!quotes.length) return Promise.resolve([]);
    return new Promise(resolve=>{
      const items=quotes.map(quote=>({quote,advice:null,reason:'日线待补',scoreDeferred:true}));
      const tasks=new Set();
      let finished=false;
      const finish=()=>{
        if (finished) return;
        finished=true;
        clearTimeout(timer);
        for (const t of tasks) queue.delete(t);
        tasks.clear();
        resolve(items);
      };
      const timer=setTimeout(finish,waitMs);
      quotes.forEach((quote,i)=>{
        const accept=value=>{
          if (finished) return;
          items[i]=value;
          tasks.delete(task);
          if (!tasks.size) finish();
        };
        const task={run:()=>score(quote),ok:accept,fail:()=>accept({quote,advice:null,reason:'日线暂不可用'})};
        tasks.add(task);
        queue.add(task);
      });
      pump();
    });
  };
}

module.exports = {createWatchScores};
