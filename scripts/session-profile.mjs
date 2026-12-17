#!/usr/bin/env node
// 一次性盘中抽测。隔离实例 + 固定公开代码 + 真实行情，不登录线上、不修改任何真实账户。
// --quick 只测 20 只，--quotes 只取首屏，--alerts 独立采两轮预警。默认逐档跑冷、热两轮。
// --browser 使用全新浏览器上下文打开两个视口，可用 --mobile-first 调换冷热顺序。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { startApp, bootstrapAdmin } from '../test/helpers/app.mjs';
import A from '../src/services/paper-automation.js';

const sample=JSON.parse(fs.readFileSync(new URL('fixtures/session-universe.json',import.meta.url),'utf8'));
const version=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const env={ GP_SWITCH_DISABLE:'1', GP_IMAC_DISABLE:'1', GP_ROLE_FILE:'', GP_PAPER_HOURS_DISABLE:'0',
  GP_PAPER_INDUSTRY_DISABLE:'0', GP_DATA_DIR:'', GP_INSTANCE:'' };
const elapsed=since=>Math.round(performance.now()-since);
const iso=()=>new Date().toISOString();

export function timings(input) {
  const rows=input.filter(Number.isFinite).sort((a,b)=>a-b);
  const q=p=>rows[Math.ceil(rows.length*p)-1]??null;
  return {n:rows.length,p50:q(0.5),p95:q(0.95),max:q(1)};
}

export function summarizeQuotes(quotes,now) {
  const age=[],sources={},dates={};
  let live=0,executable=0,stale=0,future=0,undated=0;
  for (const q of quotes) {
    const source=String(q.quoteSource || 'unknown'),date=String(q.quoteDate || 'unknown');
    sources[source]=(sources[source]||0)+1;
    dates[date]=(dates[date]||0)+1;
    if (q.priceMode==='live' && q.price>0) live++;
    if (q.stale) stale++;
    if (A.executableQuote(q,now,[])) executable++;
    if (!Number.isFinite(q.quoteAt)) undated++;
    else if (q.quoteAt>now) future++;
    else age.push(now-q.quoteAt);
  }
  return {received:quotes.length,live,executable,stale,undated,future,sources,dates,ageMs:timings(age)};
}

async function withInstance(action) {
  const app=await startApp({mode:'sqlite',env});
  try {
    if (fs.realpathSync(path.dirname(app.work))!==fs.realpathSync(os.tmpdir()) ||
        !path.basename(app.work).startsWith('gp-test-') || !/^http:\/\/127\.0\.0\.1:\d+$/.test(app.base)) {
      throw new Error('性能抽测只能使用临时回环实例');
    }
    const client=await bootstrapAdmin(app,'sessiontester');
    return await action(app,client);
  } finally { await app.stop(); }
}

async function request(app, client, phase, ids) {
  const started=performance.now();
  const url=app.base+'/api/watchlist?risk=balanced&phase='+phase+'&secids='+encodeURIComponent(ids.join(','));
  try {
    const res=await fetch(url,{headers:{Cookie:client.cookie},redirect:'error',
      signal:AbortSignal.timeout(phase==='scores'?20000:25000)});
    const body=await res.json();
    const map=new Map((body.items||[]).filter(i=>i?.quote).map(i=>[i.quote.secid,i]));
    return {ms:elapsed(started),status:res.status,items:ids.map(id=>map.get(id)).filter(Boolean)};
  } catch (err) { return {ms:elapsed(started),status:err.name,items:[]}; }
}

export async function oneRound(size,cache,quotesOnly,fetchBatch) {
  const at=iso(), started=performance.now();
  const ids=sample.slice(0,size);
  const first=await fetchBatch('quotes',ids);
  const now=Date.now();
  const rows=first.items.map(i=>i.quote);
  const result={at,cache,size,quoteMs:first.ms,quoteStatus:first.status,session:A.tradingSessionInfo(now,[]).open,
    ...summarizeQuotes(rows,now),missing:size-rows.length};
  if (quotesOnly) return result;
  const queue=rows.map(q=>q.secid);
  const ms=[],errors=[],missingReasons={},scoreSources={},scoreDates={},scoreModes={},historyDates={};
  let firstScoresMs = null;
  let scored=0, deferred=0, retried=0;
  const pending=[];
  while (queue.length || pending.length) {
    const retry=!queue.length;
    const batch=(retry ? pending : queue).splice(0,12);
    const res=await fetchBatch('scores',batch);
    ms.push(res.ms);
    if (res.status!==200) errors.push({batch:ms.length,status:res.status});
    for (const item of res.items) {
      if (item.scoreDeferred && !retry) {
        deferred++;
        if (retried<24) {
          pending.push(item.quote.secid);
          retried++;
          continue;
        }
      }
      if (item.historyThrough) {
        const date=String(item.historyThrough).slice(0,10);
        historyDates[date]=(historyDates[date]||0)+1;
      }
      if (Number.isFinite(item.advice?.score)) {
        const mode=item.scoreMode||'unknown';
        scoreModes[mode]=(scoreModes[mode]||0)+1;
        if (firstScoresMs == null) firstScoresMs = elapsed(started);
        scored++;
        const source = item.scoreSource || 'unknown', day = String(item.scoreThrough || 'unknown').slice(0,10);
        scoreSources[source] = (scoreSources[source] || 0) + 1;
        scoreDates[day] = (scoreDates[day] || 0) + 1;
      } else {
        const reason=item.scoreDeferred ? '日线响应超时' : item.reason || '未返回有效评分';
        missingReasons[reason]=(missingReasons[reason]||0)+1;
      }
    }
  }
  return {...result,scored,deferred,retried,scoreMissing:size-scored,firstScoresMs,scoreSources,scoreDates,scoreModes,historyDates,
    missingReasons,errors,scoreBatchesMs:ms,batchMs:timings(ms),
    totalMs:elapsed(started),finishedAt:iso()};
}

function seedAlerts(app) {
  const db=new DatabaseSync(path.join(app.dataDir,'gp.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    const add=db.prepare("INSERT INTO users(id,username,username_lc,salt,hash) VALUES(?,?,?,'disabled','disabled')");
    const save=db.prepare("INSERT INTO user_extras(user_id,key,value_json,updated_at) VALUES(?,'alerts',?,?)");
    // 12 户各 12 条价格和 12 条量比规则，后者共享标的，每轮每户最多 8 条。
    // 无推送配置，阈值设为不可触发的有限值，只测调度与查询。
    for (let i=0;i<12;i++) {
      const id='alert_fixture_'+i;
      add.run(id,id,id);
      const rules=(list,kind)=>list.map((secid,n)=>({id:kind+n,secid,kind,op:'above',active:true,value:Number.MAX_VALUE}));
      const items=[...rules(sample.slice(i*12,i*12+12),'price'),...rules(sample.slice(0,12),'volume')];
      save.run(id,JSON.stringify({enabled:true,items}),Date.now());
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

async function alertRounds(app,client) {
  seedAlerts(app);
  const rounds=[];
  const until=Date.now()+195000;
  while (Date.now()<until && rounds.length<2) {
    await pause(1500);
    const res=await client.get('/api/admin/tasks');
    if (res.status!==200) throw new Error('无法读取隔离预警轮次');
    const row=res.body.alertScan;
    if (!row || row.standby || row.running || row.at===rounds.at(-1)?.at) continue;
    if (row.triggered) throw new Error('抽测预警意外触发');
    rounds.push({...row,session:A.tradingSessionInfo(row.at,[]).open});
  }
  return {rounds,complete:rounds.length===2};
}

async function browserRounds(app,client,size,mobileFirst) {
  const watchlist=sample.slice(0,size).map(secid=>({secid,code:secid.slice(2),name:'抽测样本'}));
  const seeded=await client.post('/api/portfolio',{watchlist});
  if (seeded.status!==200 || seeded.body.conflict) throw new Error('创建临时自选失败');
  const script=fileURLToPath(new URL('session-browser.py',import.meta.url));
  return new Promise((resolve,reject)=>{
    // 仅通过子进程 stdin 传递临时会话，避免出现在命令行或测试报告。
    const child=spawn(process.env.PYTHON || 'python',['-B',script],{windowsHide:true,stdio:['pipe','pipe','inherit'],timeout:260000});
    let output='';
    child.stdout.on('data',bytes=>{output+=bytes;});
    child.on('error',reject);
    child.stdin.on('error',reject);
    child.on('close',code=>{
      if (code!==0) return reject(new Error('隔离浏览器抽测失败，请检查 Python Playwright 和 Chromium'));
      try {
        const result=JSON.parse(output);
        result.rounds.forEach((row,i)=>{row.serverCache=i?'warm':'cold';});
        resolve(result);
      } catch (err) { reject(err); }
    });
    child.stdin.end(JSON.stringify({base:app.base,cookie:client.cookie,size,mobileFirst}));
  });
}

export async function profile(args) {
  if (sample.length!==200 || new Set(sample).size!==200 || sample.some(id=>!(/^[01]\.\d{6}$/.test(id)))) {
    throw new Error('样本应包含 200 个不同的公开证券代码');
  }
  const info={version,startedAt:iso(),isolated:true,upstream:'live',node:process.version,
    sampleSha256:createHash('sha256').update(JSON.stringify(sample)).digest('hex')};
  if (args.includes('--browser')) {
    const size=args.includes('--quick') ? 20 : 200;
    const browser=await withInstance((app,client)=>browserRounds(app,client,size,args.includes('--mobile-first')));
    return {...info,browser,finishedAt:iso()};
  }
  if (args.includes('--alerts')) {
    const alerts=await withInstance(alertRounds);
    return {...info,alerts,finishedAt:iso()};
  }
  const rounds=[];
  for (const size of args.includes('--quick')?[20]:[20,60,200]) {
    await withInstance(async (app,client)=>{
      for (const cache of ['cold','warm']) {
        rounds.push(await oneRound(size,cache,args.includes('--quotes'),(phase,ids)=>request(app,client,phase,ids)));
      }
    });
  }
  return {...info,rounds,finishedAt:iso()};
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  console.log(JSON.stringify(await profile(process.argv.slice(2))));
}
