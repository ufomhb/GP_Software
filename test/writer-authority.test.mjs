import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import authority from '../src/lib/writer-authority.js';
import {decideFailover} from '../src/lib/switch-decision.js';
import {startApp,bootstrapAdmin} from './helpers/app.mjs';
import {sha256} from '../scripts/recovery-check.mjs';

function role(host,value) {
  fs.writeFileSync(path.join(host.data,'switch','role.json'),JSON.stringify({
    schema:1,instance:host.instance,role:value,priority:100,switchAt:Date.now(),roleChangedAt:Date.now(),by:'manual',
  }));
}
function pair(t,data) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'gp-grant-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const create=instance=>{
    const dir=path.join(home,instance);
    const host={dir,instance,data:instance==='imac'&&data?data:path.join(dir,'data')};
    fs.mkdirSync(path.join(host.data,'switch'),{recursive:true});
    role(host,instance==='nas'?'active':'standby');
    host.key=authority.transact(host,'key').publicKey;
    host.status=()=>authority.status(host.data,instance,path.join(dir,'state'));
    return host;
  };
  const nas=create('nas'),imac=create('imac');
  for(const [host,peer] of [[nas,imac],[imac,nas]]) {
    authority.transact({...host,peerKey:peer.key,holder:'nas'},'enroll');
  }
  return {nas,imac};
}
const transfer={epoch:1,job:'sw-dry123',digest:'f'.repeat(64),stopped:()=>true};
function release(host, opts={}) {
  return authority.transact({...host,...transfer,...opts},'release').receipt;
}
function accept(host,receipt,opts={}) {
  return authority.transact({...host,...transfer,receipt,verify:()=>true,...opts},'accept');
}

test('先停写再交接，丢失 SSH 回包后重复签发同一凭证，旧凭证和调包库均被拒绝',t=>{
  const {nas,imac}=pair(t);
  assert.equal(authority.assertPair(nas.status(),imac.status(),'nas'),1);
  assert.throws(()=>release(nas),/备机/);
  role(nas,'standby');
  assert.throws(()=>release(nas,{stopped:()=>false}),/停机/);
  assert.equal(nas.status().owns,true);
  const receipt=release(nas);
  assert.equal(nas.status().owns || imac.status().owns,false);
  assert.equal(release(nas),receipt);
  assert.throws(()=>release(nas,{job:'sw-other'}));
  assert.throws(()=>accept(imac,receipt,{job:'sw-other'}));
  assert.throws(()=>accept(imac,receipt,{verify:()=>false}),/冻结/);
  assert.throws(()=>accept(imac,'a'+receipt.slice(1)));
  const rogue=pair(t);
  assert.throws(()=>accept(rogue.imac,receipt),/签名/);
  accept(imac,receipt);
  assert.equal(authority.assertPair(imac.status(),nas.status(),'imac'),2);
  assert.throws(()=>accept(imac,receipt),/已使用/);
  const back={epoch:2,job:'sw-second'};
  accept(nas,release(imac,back),back);
  assert.equal(authority.assertPair(nas.status(),imac.status(),'nas'),3);
  assert.throws(()=>accept(imac,receipt));
  assert.throws(()=>authority.transact({...nas,holder:'nas',peerKey:imac.key},'enroll'));
});

test('交接中途源端意外重启时保留停写，确认停机后仅能续办原任务',t=>{
  const {nas,imac}=pair(t);
  role(nas,'standby');
  let checks=0;
  assert.throws(()=>release(nas,{stopped:()=>++checks===1}),/进程状态/);
  assert.equal(nas.status().owns||imac.status().owns,false);
  assert.throws(()=>release(nas,{digest:'9'.repeat(64)}));
  accept(imac,release(nas));
  assert.equal(authority.assertPair(imac.status(),nas.status(),'imac'),2);
});

test('两端同时看不见公网和局域网，不利用旧角色、快照或公网回包夺取写入许可',t=>{
  const {nas,imac}=pair(t);
  const params={now:Date.now(),writer:imac.status(),role:{instance:'imac',role:'standby'},
    config:{failover:{enabled:true,mode:'auto',failureThreshold:2}},snapshot:{name:'gp.sqlite',ageSec:1},
    localReady:true,peerLocalHealthy:false,failures:10,publicHealth:{ok:false}};
  assert.equal(decideFailover(params).reason,'handoff-required');
  assert.equal(decideFailover({...params,peerLocalHealthy:true}).reason,'peer-alive-lan');
  assert.equal(decideFailover({...params,publicHealth:{ok:true,instance:'imac'}}).reason,'role-mismatch');
  assert.equal(decideFailover({...params,role:{role:'active',instance:'imac'}}).reason,'invalid-writer');
  assert.equal(decideFailover({...params,writer:nas.status(),role:{role:'active',instance:'nas'},localHealthy:false}).action,'heal');
  fs.copyFileSync(path.join(nas.dir,'state','writer.json'),path.join(imac.dir,'state','writer.json'));
  assert.equal(imac.status().valid,false);
  assert.throws(()=>authority.assertPair(nas.status(),imac.status(),'nas'));
});

test('真实 HTTP 服务冷备不碰数据库，直接篡改角色无法启用业务，双签检查后才可注册',async t=>{
  const env={GP_INSTANCE:'imac',GP_REQUIRE_WRITER:'1'};
  let hosts,db,original;
  const app=await startApp({mode:'sqlite',env,beforeStart:({dataDir})=>{
    hosts=pair(t,dataDir);
    env.GP_WRITER_DIR=path.join(hosts.imac.dir,'state');
    db=path.join(dataDir,'gp.sqlite');
    original=sha256(db);
  }});
  t.after(()=>app.stop());
  const {nas,imac}=hosts;
  assert.equal((await app.client().get('/api/health')).body.role,'standby');
  assert.equal((await app.client().post('/api/auth/register',{})).status,503);
  assert.equal((await app.client().get('/')).status,503);
  role(imac,'active');
  await delay(800);
  assert.equal((await app.client().get('/api/health')).status,503);
  assert.equal(sha256(db),original);
  assert.equal(fs.existsSync(db+'-wal'),false);
  role(imac,'standby');role(nas,'standby');
  accept(imac,release(nas),{verify:()=>sha256(db)===original});
  assert.equal((await app.client().get('/')).status,503);
  role(imac,'active');
  for(let i=0;i<80;i++){
    const response=await app.client().get('/api/health').catch(()=>null);
    if (response?.body.role==='active') break;
    await delay(100);
  }
  assert.equal((await app.client().get('/api/health')).body.role,'active');
  await bootstrapAdmin(app);
  fs.renameSync(path.join(imac.dir,'state','writer.json'),path.join(imac.dir,'state','retired'));
  await delay(900);
  await assert.rejects(fetch(app.base+'/api/health'));
});
