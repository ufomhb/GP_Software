#!/usr/bin/env node
// 附加诊断。只运行一次 200 只冷启动，沿用基准的节奏与超时。仅记录公开样本的汇总计时。
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {startApp,bootstrapAdmin} from '../helpers/app.mjs';
import {oneRound,timings} from '../../scripts/session-profile.mjs';
import A from '../../src/services/paper-automation.js';

const sample = JSON.parse(fs.readFileSync(new URL('../../scripts/fixtures/session-universe.json',import.meta.url)));
const version = JSON.parse(fs.readFileSync(new URL('../../package.json',import.meta.url))).version;
const sources = ['sohu','sina','eastmoney'];
const countBy = (rows,fn) => {
  const out = {};
  for (const row of rows) {const k=fn(row); out[k]=(out[k]||0)+1;}
  return out;
};

export function summarize(logs, deferred, completed) {
  const events = [];
  for (const line of logs.split(/\r?\n/)) {
    if (!line.startsWith('GP_DAILY_LATENCY ')) continue;
    const [position,source,ms,status] = JSON.parse(line.slice('GP_DAILY_LATENCY '.length));
    assert.ok(Number.isInteger(position) && position>=1 && position<=200 && sources.includes(source)
      && Number.isSafeInteger(ms) && ms>=0 && typeof status==='string' && /^(?:[1-5]\d\d|interrupted|unknown)$/.test(status));
    events.push({position,source,ms,status});
  }
  const all = {}, overBudget = new Set();
  for (const source of sources) {
    const rows = events.filter(r=>r.source===source);
    const slow = rows.filter(r=>r.ms>=2000);
    for (const r of slow) overBudget.add(r.position);
    all[source] = {durationMs:timings(rows.map(r=>r.ms)),outcomes:countBy(rows,r=>r.status),
      atLeast2s:slow.length,atLeast2sAlsoDeferred:slow.filter(r=>deferred.has(r.position)).length};
  }
  const positions = [...deferred];
  const eventsOf = pos => events.filter(e=>e.position===pos);
  return {finishedNetworkRequests:events.length,uniquePositions:new Set(events.map(e=>e.position)).size,bySource:all,
    deferredPositions:positions.length,withRequestAtLeast2s:positions.filter(i=>overBudget.has(i)).length,
    resolvedAfterRetry:positions.filter(i=>completed.has(i)).length,
    retriedScoreSources:countBy(positions,i=>completed.get(i)||'unresolved'),
    deferredChains:countBy(positions,i=>eventsOf(i).map(e=>e.source+'-'+e.status).join(' / ')||'no-finished-request')};
}

async function trace() {
  assert.equal(A.tradingSessionInfo(Date.now(),[]).open,true,'仅在交易时段手动运行');
  assert.equal(new Set(sample.map(id=>id.slice(2))).size,200);
  const startedAt=new Date().toISOString();
  const app=await startApp({mode:'sqlite',
    env:{GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_PAPER_HOURS_DISABLE:'0',GP_PAPER_INDUSTRY_DISABLE:'0',
      GP_DATA_DIR:'',GP_INSTANCE:'',GP_ROLE_FILE:'',GP_TRACE_TEMP_DAILY:'1',
      NODE_OPTIONS:'--disable-warning=ExperimentalWarning --require=./session-latency.cjs'},
    beforeStart:({work})=>{
      assert.equal(fs.realpathSync(path.dirname(work)),fs.realpathSync(os.tmpdir()));
      assert.match(path.basename(work),/^gp-test-[a-zA-Z0-9]{6}$/);
      fs.copyFileSync(new URL('./session-latency.cjs',import.meta.url),path.join(work,'session-latency.cjs'),fs.constants.COPYFILE_EXCL);
    }});
  try {
    assert.match(app.base,/^http:\/\/127\.0\.0\.1:\d+$/);
    const client=await bootstrapAdmin(app,'watchdiagnostics');
    const deferred=new Set(),completed=new Map(),batches=[];
    const round=await oneRound(200,'cold',false,async (phase,ids)=>{
      const start=performance.now();
      const url=app.base+'/api/watchlist?risk=balanced&phase='+phase+'&secids='+encodeURIComponent(ids.join(','));
      try {
        const res=await fetch(url,{headers:{Cookie:client.cookie},redirect:'error',
          signal:AbortSignal.timeout(phase==='scores'?20000:25000)});
        const body=await res.json();
        const map=new Map((body.items||[]).filter(i=>i?.quote).map(i=>[i.quote.secid,i]));
        const items=ids.map(id=>map.get(id)).filter(Boolean);
        const ms=Math.round(performance.now()-start);
        if(phase==='scores'){
          const retry=ids.every(id=>deferred.has(sample.indexOf(id)+1));
          const slow=items.filter(i=>i.scoreDeferred);
          batches.push({ms,size:ids.length,deferred:slow.length,retry});
          for(const i of slow)deferred.add(sample.indexOf(i.quote.secid)+1);
          for(const i of items)if(Number.isFinite(i.advice?.score)){
            completed.set(sample.indexOf(i.quote.secid)+1,sources.includes(i.scoreSource)?i.scoreSource:'other');
          }
        }
        return {ms,status:res.status,items};
      } catch (err) {return {ms:Math.round(performance.now()-start),status:err.name,items:[]};}
    });
    // 给尚在读取响应的日线留出结束时间，排空日志不会计入实际评分用时。
    await pause(round.deferred?4200:150);
    const stats=summarize(app.logs(),deferred,completed);
    assert.ok(stats.finishedNetworkRequests>0,'没有捕获固定样本的日线请求');
    return {version,node:process.version,startedAt,finishedAt:new Date().toISOString(),isolated:true,
      sampleSha256:createHash('sha256').update(JSON.stringify(sample)).digest('hex'),
      method:'cold-200-passive-daily-timing',round,batches,stats};
  } finally {await app.stop();}
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)
  console.log(JSON.stringify(await trace()));
