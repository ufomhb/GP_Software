'use strict';

// 只包裹调度本身。业务侧仍负责权限、主备判断和幂等。
function createMonitor(labels, clock = Date.now) {
  const rows = new Map(Object.entries(labels).map(([key,label])=>[key,{key,label,failures:0,skips:0,runs:0}]));
  const events = [];
  async function run(key, task, summary = () => ({})) {
    const r = rows.get(key);
    if (r.running) { r.skips++; return; }
    r.running=true;
    r.at=clock();
    r.runs++;
    try {
      const result = await task();
      const info = summary(result) || {};
      r.detail = info.detail || '';
      if (info.error || result?.ok === false) throw new Error(info.error || '任务执行失败');
      r.success=clock();
      if (r.failures) events.unshift({key,at:r.success,message:'已恢复'});
      r.failures=0;
      r.error='';
      return result;
    } catch(err) {
      r.failures++;
      r.error=String(err.message || '执行异常').slice(0,160);
      if (r.failures===1) events.unshift({key,at:clock(),message:r.error});
      console.error('[task]',key,r.error);
    } finally {
      r.running=false;
      r.ms=clock()-r.at;
      events.length=Math.min(events.length,40);
    }
  }
  function status() {
    const now=clock();
    return { at:now, tasks:[...rows.values()].map(r=>({...r,late:!!r.at && now-r.at>150000,
      ms:r.running?now-r.at:r.ms})), events:events.slice(0,10) };
  }
  return { run,status };
}
module.exports={createMonitor};
