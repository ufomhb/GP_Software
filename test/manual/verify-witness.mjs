#!/usr/bin/env node
// 真正经过租约有效期的隔离演练。没有 SSH、生产角色、系统时间修改、外部断电或隧道操作。
// 用三个进程、一次性密钥、回环地址和临时 SQLite。独立的测试控制端仅在
// 确认被隔离的旧服务进程已经退出、且不再自动拉起之后，签发演练用隔离回执。
import fs from 'node:fs';
import path from 'node:path';
import { spawn,execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { ROOT,Client } from '../helpers/app.mjs';
import { loopback,role,pair } from '../helpers/witness.mjs';
import { fenceRequest } from '../../scripts/witness.mjs';
import { prepareStandbyDatabase } from '../../scripts/standby-db.mjs';
import { sha256 } from '../../scripts/recovery-check.mjs';
import store from '../../lib/store.js';
import decision from '../../src/lib/switch-decision.js';
import a from '../../src/lib/writer-authority.js';
import w from '../../src/lib/witness.js';
import h from '../../src/lib/witness-host.js';

const start=Date.now();
const f=pair({url:await loopback()});
const {nas,imac}=f;
const events=[];
const record=event=>{events.push({event,ms:Date.now()-start});console.error(event);};
const actors=new Set();
function launch(args,cwd,env={}) {
  const proc=spawn(process.execPath,['--no-warnings',...args],{cwd,stdio:['ignore','pipe','pipe'],
    windowsHide:true,env:{...process.env,...env}});
  actors.add(proc);
  proc.on('exit',()=>actors.delete(proc));
  proc.stdout.resume();
  proc.stderr.on('data',d=>{proc.last=String(d).slice(0,240);});
  return proc;
}
async function stop(proc) {
  if (!proc || !actors.has(proc)) return;
  const done=once(proc,'exit');proc.kill();await done;
}
async function waitUntil(check,limit=12000) {
  const until=Date.now()+limit;
  while(Date.now()<until) {if(await check())return; await pause(200);}
  throw new Error('隔离演练等待超时，前一步 '+events.at(-1)?.event);
}
async function startThird() {
  const proc=launch(['scripts/witness.mjs','serve',f.dir],ROOT);
  await waitUntil(async()=>{
    if (!actors.has(proc)) throw new Error('仲裁进程异常 '+proc.last);
    return h.probe(nas).then(()=>true,()=>false);
  });
  return proc;
}
function init(side,base) {
  side.base=base;
  side.work=path.dirname(side.data);
  for(const src of ['lib','src','scripts','public','server.js','package.json'])
    fs.cpSync(path.join(ROOT,src),path.join(side.work,src),{recursive:true});
  side.db=path.join(side.data,'gp.sqlite');
  const db=new DatabaseSync(side.db);
  try {db.exec(store.SCHEMA);store.runMigrations(db);}
  finally {db.close();}
  side.env={STORE:'sqlite',GP_WRITER_HOME:side.dir,GP_WRITER_DIR:side.states,GP_REQUIRE_WRITER:'1',
    GP_REQUIRE_WITNESS:'1',GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_PAPER_INDUSTRY_DISABLE:'1',
    GP_DATA_DIR:side.data,GP_ROLE_FILE:path.join(side.data,'switch','role.json'),GP_INSTANCE:side.instance};
  side.client=new Client(base);
}
function app(side) {
  const port=new URL(side.base).port;
  side.proc=launch(['server.js','--port='+port,'--host=127.0.0.1'],side.work,side.env);
}
async function health(side,expect) {
  await waitUntil(async()=>{
    if(!actors.has(side.proc))throw new Error('应用异常退出 '+side.proc.last);
    try {
      const r=await side.client.get('/api/health');
      return expect==='locked' ? r.status===503 : r.body?.role===expect && r.body?.instance===side.instance;
    }catch{return false;}
  });
}
async function denied(side) {
  assert.equal((await side.client.post('/api/auth/register',{username:'denied',password:'never-use-123'})).status,503);
}
function copySnapshot() {
  execFileSync(process.execPath,['--no-warnings','scripts/role-agent.mjs','--snapshot','--if-active',
    '--data-dir='+nas.data,'--gp-dir='+nas.work,'--instance=nas'],{cwd:nas.work,env:{...process.env,...nas.env},timeout:18000});
  const {file:original}=h.localSnapshot(nas.data,'nas');
  const name=path.basename(original),dir=path.join(imac.work,'backup/from-nas');
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,name);
  fs.copyFileSync(original,file);
  const st=fs.statSync(file),kind='from-nas';
  const pick=decision.pickSnapshot({candidates:[{name,size:st.size,mtime:st.mtimeMs,kind}],incoming:kind});
  return {...pick.best,file};
}

try {
  init(nas,await loopback()); init(imac,await loopback());
  let third=await startThird();
  role(nas,'active');
  app(nas);app(imac);
  await health(nas,'locked');await denied(nas);
  await health(imac,'standby');await denied(imac);
  record('locked-without-lease');
  await h.renew(nas);
  await health(nas,'active');
  const admin=nas.client;
  assert.equal((await admin.post('/api/auth/register',{username:'demoqa',password:'temporary-local-test-123'})).status,200);
  assert.equal((await admin.post('/api/admin/strategy/qdii/train',{confirm:true})).status,200);
  const check=(await admin.get('/api/admin/strategy')).body.qdii.at;
  assert.ok(check);
  const snapshot=copySnapshot();
  const beat=await h.maintain(nas,{role:'active',hash:sha256});
  assert.equal(beat.registered,snapshot.mtime);
  record('single-writer-and-registered-snapshot');
  await stop(third);
  await assert.rejects(h.renew(nas));
  await denied(imac);
  // 重启时即使尚有未过期的本地回执，也必须新挑战成功。
  await stop(nas.proc);app(nas);
  await health(nas,'locked');await denied(nas);
  record('restart-isolated-from-witness-refused');
  third=await startThird();
  await health(nas,'active');
  assert.equal((await admin.get('/api/admin/strategy')).body.qdii.at,check);
  record('fresh-challenge-after-restart');
  await stop(third);
  await waitUntil(()=>!actors.has(nas.proc),w.TTL+10000);
  assert.equal(nas.proc.exitCode,78);
  assert.ok(Date.now()>=beat.until-w.GUARD);
  assert.equal(nas.status().owns,false);
  record('old-primary-stopped-on-expiry');
  third=await startThird();
  await pause(Math.max(0,beat.until+w.GUARD+100-Date.now()));
  const digest=sha256(snapshot.file);
  const job='sw-fail-1-'+digest.slice(0,16);
  const details={job,digest,snapshotAt:snapshot.mtime};
  await assert.rejects(h.call(imac,'takeover',details));
  await denied(imac);
  record('expired-without-fencing-refused');
  assert.equal(actors.has(nas.proc),false);
  const msg=fenceRequest(f.policy,f.fencer,nas.state(),w.sha('isolated-child-exit-78-'+nas.proc.pid));
  const receipt=await w.exchange(f.policy,{msg});
  const result=w.freshReply(receipt,f.policy,a.unseal(msg,()=>f.policy.fenceKey));
  assert.equal(result.fenced,true);
  await assert.rejects(h.renew(nas));
  const witness=await h.maintain(imac,{role:'standby',hash:sha256,snapshot});
  assert.equal(witness.eligible,true);
  const failover={enabled:true,mode:'auto',requireFreshData:true,maxDataAgeSec:1800,peerLocalUrl:nas.base+'/api/health'};
  const answer=decision.decideFailover({now:Date.now(),config:{failover},writer:imac.status(),witness,snapshot,
    role:{instance:'imac',role:'standby'},publicHealth:{ok:false},localReady:true,peerLocalHealthy:false,failures:10});
  assert.equal(answer.reason,'witness-fenced');
  record('independent-fence-and-hash-verified');
  await stop(imac.proc);
  const stage=prepareStandbyDatabase({snapshot,dbFile:imac.db,instance:'imac',failover});
  try {
    assert.ok(stage.install());
    app(imac);await health(imac,'standby');await denied(imac);
    const grant=await h.takeover({...imac,...details,verify:expected=>stage.verifyFrozen(expected)});
    assert.equal(grant.epoch,2);
    role(imac,'active');
    await health(imac,'active');
    imac.client.cookie=admin.cookie;
    assert.equal((await imac.client.get('/api/admin/strategy')).body.qdii.at,check);
    assert.equal((await imac.client.post('/api/admin/strategy/qdii/train',{confirm:true})).status,200);
    record('new-writer-preserved-session-and-qdii');
  } finally {stage.close();}
  await assert.rejects(h.renew(nas));
  app(nas);await health(nas,'locked');await denied(nas);
  await stop(nas.proc);
  role(nas,'standby');
  await h.rejoin({...nas,stopped:()=>!actors.has(nas.proc)});
  app(nas);await health(nas,'standby'); await denied(nas);
  assert.equal(a.assertPair(imac.status(),nas.status(),'imac'),2);
  record('old-primary-rejoined-read-only');
  console.log(JSON.stringify({ok:true,productionTraffic:false,physicalPowerTest:false,simulatedFence:true,
    elapsedMs:Date.now()-start,leaseMs:w.TTL,guardMs:w.GUARD,epoch:2,events},null,2));
} finally {
  await Promise.all([...actors].map(stop));
  f.clear();
}
