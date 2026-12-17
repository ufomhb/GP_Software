import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import authority from '../src/lib/writer-authority.js';
import w from '../src/lib/witness.js';
import host from '../src/lib/witness-host.js';
import store from '../src/lib/witness-store.js';
import {decideFailover} from '../src/lib/switch-decision.js';
import {serveWitness,fenceRequest} from '../scripts/witness.mjs';
import {pair,loopback,role} from './helpers/witness.mjs';

const digest='8'.repeat(64);
function setup(t,opts) {
  const start=Date.now();
  let now=start;
  const f=pair({now,...opts});
  let db=store.openWitness(f.dir,()=>now);
  t.after(()=>{db.close();f.clear();});
  const submit=(node,op,details={})=>db.handle({msg:node.message(op,details,now)});
  return {...f,submit,start,time:()=>now,move:ms=>{now+=ms;},read:()=>db.read(),
    handle:body=>db.handle(body),restart:()=>{db.close(); db=store.openWitness(f.dir,()=>now);},
    fence:()=>db.handle({msg:fenceRequest(f.policy,f.fencer,{...db.read(),cluster:f.policy.cluster},digest,now)})};
}

test('独立仲裁器只接受两侧一致的签名材料，不能复用节点密钥或静默新建已有集群',t=>{
  const f=setup(t);
  assert.throws(()=>store.initialize({dir:f.dir,...f.raw,url:f.policy.url}));
  assert.throws(()=>store.openWitness(path.join(f.dir,'lost')));
  assert.throws(()=>store.verifyPair(f.raw.nas,f.raw.nas));
  assert.throws(()=>w.verifyPolicy({...f.policy,key:f.nas.publicKey},f.nas.state()));
  assert.throws(()=>w.verifyPolicy({...f.policy,fenceKey:f.policy.key},f.nas.state()));
  for(const url of ['http://192.168.0.1','http://localhost','https://a/b','https://admin:secret@example.com','ftp://example.com'])
    assert.throws(()=>w.origin(url));
  assert.equal(w.origin('https://example.com/'),'https://example.com');
});

test('严格模式缺租约不能启动，拒绝伪造、跨节点、未来、过期、重复和重启后重放',t=>{
  const f=setup(t);
  assert.ok(!f.nas.status().owns && !f.imac.status().owns);
  const msg=f.nas.message('renew',{},f.time());
  const token=f.handle({msg});
  const state=f.nas.state();
  const payload=authority.unseal(msg,()=>f.nas.publicKey);
  assert.throws(()=>w.freshReply(token,f.policy,{...payload,nonce:w.random()},f.time()));
  assert.throws(()=>f.handle({msg}));
  assert.throws(()=>f.handle({msg:authority.seal({...payload,nonce:w.random()},f.imac.key)}));
  assert.throws(()=>f.handle({msg:f.nas.message('renew',{},f.time()+w.SKEW+1)}));
  assert.throws(()=>f.handle({msg:f.nas.message('renew',{},f.time()-w.SKEW-1)}));
  assert.throws(()=>f.submit(f.imac,'renew'));
  assert.throws(()=>w.lease(token,f.policy,f.imac.state(),f.time()));
  assert.throws(()=>w.lease(token,{...f.policy,mode:'shadow'},state,f.time()));
  assert.throws(()=>w.lease(token,f.policy,state,f.time()+w.TTL-w.GUARD));
  assert.throws(()=>w.lease(token,f.policy,state,f.time()-w.SKEW-1));
  assert.throws(()=>w.lease(token.slice(0,-8)+'abcdefgh',f.policy,state,f.time()));
  const result=authority.transact({...f.nas,token},'renew');
  assert.equal(result.owns,true);
  f.restart();
  assert.throws(()=>f.handle({msg}));
  assert.equal(f.read().until,f.time()+w.TTL);
  f.move(-1);
  assert.throws(()=>f.submit(f.nas,'renew'),/时钟/);
});

test('只读挑战不会续租，试运行的回包不能给严格模式签发权限',t=>{
  const f=setup(t,{mode:'shadow'});
  assert.ok(f.nas.status().owns);
  assert.ok(!f.nas.status().witness.auto);
  f.submit(f.nas,'renew');
  const until=f.read().until;
  f.move(12000);
  const query={op:'check',node:'check',nonce:w.random()};
  const token=f.handle({query});
  const r=w.freshReply(token,f.policy,query,f.time());
  assert.equal(r.granted,false);
  assert.equal(r.until,until);
  assert.throws(()=>w.lease(token,f.policy,f.nas.state(),f.time()));
  assert.throws(()=>f.submit(f.imac,'takeover',{job:'sw-fail-1',snapshotAt:f.start,digest}));
  assert.throws(()=>f.handle({query:{...query,op:'renew'}}));
  assert.equal(f.read().epoch,1);
});

test('本地绑定丢失、回滚到未接仲裁的旧授权或丢失租约均不得回退到旧权限',t=>{
  const f=setup(t);
  const h=f.nas;
  authority.transact({...h,token:f.submit(h,'renew')},'renew');
  const current=h.raw();
  fs.writeFileSync(path.join(h.states,'writer.json'),f.raw.nas);
  assert.equal(h.status().valid,false);
  fs.writeFileSync(path.join(h.states,'writer.json'),current);
  fs.unlinkSync(path.join(h.states,'witness.lease'));
  assert.equal(h.status().owns,false);
  assert.throws(()=>authority.transact({...h,policy:{...f.policy,mode:'shadow'}},'attach'));
  fs.unlinkSync(w.marker(h.data));
  assert.equal(h.status().valid,false);
});

test('租约超时、网络断开、备机自签、旧快照均不能单独触发接管',t=>{
  const f=setup(t);
  const details={job:'sw-fail-1',snapshotAt:f.start,digest};
  f.submit(f.nas,'renew',{snapshot:{at:f.start,digest}});
  assert.throws(()=>f.fence());
  f.move(w.TTL+w.GUARD+1);
  assert.throws(()=>f.submit(f.imac,'takeover',details));
  assert.throws(()=>f.submit(f.imac,'fence',{source:'nas',powerOff:true,evidence:digest}));
  f.fence();
  assert.equal(f.read().fenced,true);
  assert.throws(()=>f.submit(f.nas,'renew'));
  assert.throws(()=>f.submit(f.imac,'takeover',{...details,digest:'a'.repeat(64)}));
  assert.throws(()=>f.submit(f.imac,'takeover',{...details,snapshotAt:f.start+10}));
  f.move(1800000);
  assert.throws(()=>f.submit(f.imac,'takeover',details));
  assert.equal(f.read().epoch,1);
});

test('断电证明、持有方快照、签名任期必须匹配，交接应答丢失只可同任务续办',t=>{
  const f=setup(t);
  f.submit(f.nas,'renew',{snapshot:{at:f.start,digest}});
  f.move(10);
  assert.throws(()=>f.submit(f.nas,'renew',{snapshot:{at:f.start,digest:'b'.repeat(64)}}));
  assert.throws(()=>f.submit(f.nas,'renew',{snapshot:{at:f.time()+1,digest}}));
  f.move(w.TTL+w.GUARD);
  f.fence();
  f.fence(); // 相同的隔离证明可重发，新证据不得掩盖原始回执。
  assert.throws(()=>f.handle({msg:fenceRequest(f.policy,f.fencer,
    {...f.read(),cluster:f.policy.cluster},'1'.repeat(64),f.time())}),/替换/);
  f.restart();
  const details={job:'sw-fail-123',snapshotAt:f.start,digest};
  f.submit(f.imac,'takeover',details);
  f.move(1000);
  f.restart();
  assert.equal(f.read().holder,'imac');
  assert.equal(f.read().epoch,2);
  assert.equal(f.read().snapshot,null);
  assert.throws(()=>f.submit(f.imac,'takeover',{...details,job:'sw-fail-456'}));
  for (const snapshotAt of [f.start+1, f.time()+60000, String(f.start), 0, null])
    assert.throws(()=>f.submit(f.imac,'takeover',{...details,snapshotAt}));
  // 同一任务不能从故障接管变为计划交接。
  const receipt=authority.transact({...f.nas,epoch:1,job:details.job,digest},'release').receipt;
  assert.throws(()=>f.submit(f.imac,'handoff',{receipt}));
  assert.equal(f.read().until,f.time()-1000+w.TTL);
  assert.throws(()=>f.submit(f.nas,'renew'));
  const retry=f.submit(f.imac,'takeover',details);
  assert.equal(f.read().epoch,2);
  const moved={...f.imac.state(),holder:'imac',epoch:2,job:details.job,digest};
  assert.equal(w.lease(retry,f.policy,moved,f.time()).epoch,2);
  assert.throws(()=>f.fence());
});


test('还原陈旧仲裁库而保留现场独立进度，重启必须拒绝',t=>{
  const f=pair();
  t.after(f.clear);
  const db=store.openWitness(f.dir);
  const file=path.join(f.dir,'witness.sqlite'), before=fs.readFileSync(file);
  try { db.handle({msg:f.nas.message('renew')}); } finally {db.close();}
  fs.writeFileSync(file,before);
  assert.throws(()=>store.openWitness(f.dir),/回滚/);
});

test('只在既有自动接管前置项、独立隔离、同代匹配和最新快照均满足时提出接管',()=>{
  const now=Date.now();
  const base={now,writer:{required:true,valid:true,owns:false,epoch:8,holder:'nas',witness:{mode:'enforce',auto:true}},
    role:{instance:'imac',role:'standby'},publicHealth:{ok:false},localReady:true,peerLocalHealthy:false,failures:6,
    config:{failover:{enabled:true,mode:'auto',peerLocalUrl:'http://192.168.1.10:8090/api/health',requireFreshData:true}},
    witness:{reachable:true,mode:'enforce',match:true,eligible:true,fenced:true,epoch:8,holder:'nas',at:now,
      snapshotAt:now-360000,digest},snapshot:{name:'gp-20261217T221810Z.sqlite',mtime:now-360000,ageSec:360}};
  assert.equal(decideFailover(base).reason,'witness-fenced');
  assert.equal(decideFailover(base).action,'promote');
  for(const change of [{eligible:false},{fenced:false},{mode:'shadow'},{snapshotAt:now},{epoch:7},{match:false},
    {at:now-70000},{reachable:false},{digest:'bad'}])
    assert.notEqual(decideFailover({...base,witness:{...base.witness,...change}}).action,'promote');
  for(const changes of [{peerLocalHealthy:true},{peerLocalHealthy:null},{publicHealth:{ok:true,instance:'nas'}},
    {snapshot:{...base.snapshot,ageSec:100000}},{localReady:false},{failures:1}])
    assert.notEqual(decideFailover({...base,...changes}).action,'promote');
  assert.notEqual(decideFailover({...base,config:{failover:{...base.config.failover,requireFreshData:false}}}).action,'promote');
  assert.equal(decideFailover({...base,config:{failover:{...base.config.failover,mode:'advise'}}}).action,'observe');
});

test('真实回环服务并发申请、只读挑战、计划交接、旧主重启无抢占，断线不能签新许可',async t=>{
  const url=await loopback(),f=pair({url});
  const server=await serveWitness({dir:f.dir});
  const close=()=>new Promise(r=>server.close(r));
  t.after(async()=>{if(server.listening)await close();f.clear();});
  const status=await Promise.allSettled([host.renew(f.nas),host.renew(f.imac)]);
  assert.deepEqual(status.map(v=>v.status),['fulfilled','rejected']);
  assert.equal(f.nas.status().owns,true);
  assert.equal(f.imac.status().owns,false);
  const old=f.nas.state();
  await w.confirm(f.policy,old);
  const [p1,p2]=await Promise.all([host.probe(f.nas),host.probe(f.imac)]);
  assert.ok(w.same(p1.result,p2.result));
  const job='sw-test123';
  const receipt=authority.transact({...f.nas,epoch:1,job,digest},'release').receipt;
  const opts={...f.imac,job,digest,receipt,verify:()=>true};
  assert.equal(f.nas.status().owns,false);
  assert.throws(()=>authority.transact(opts,'accept'));
  await assert.rejects(host.accept({...opts,verify:()=>false}));
  assert.equal((await host.probe(f.imac)).result.epoch,1);
  const s=await host.accept(opts);
  assert.ok(s.owns);
  assert.equal(authority.assertPair(f.imac.status(),f.nas.status(),'imac'),2);
  await assert.rejects(host.accept(opts));
  await assert.rejects(w.confirm(f.policy,old));
  await assert.rejects(host.renew(f.nas));
  await w.confirm(f.policy,f.imac.state());
  const bad=await fetch(url+'/v1/witness',{method:'POST',headers:{'content-type':'application/json'},body:'{"msg":"bad"}'});
  assert.equal(bad.status,409);
  assert.equal((await fetch(url+'/v1/witness')).status,404);
  await close();
  await assert.rejects(host.renew(f.imac));
  await assert.rejects(w.confirm(f.policy,f.imac.state()));
});

test('接入前通过只读挑战确认整份配置，错误绑定或离线时不得写入强制标记',async t=>{
  const url=await loopback(),f=pair({url});
  const server=await serveWitness({dir:f.dir});
  t.after(async()=>{if(server.listening) await new Promise(r=>server.close(r));f.clear();});
  const marker=w.marker(f.nas.data);
  fs.unlinkSync(marker);
  authority.persist(path.join(f.nas.states,'writer.json'),f.raw.nas);
  const opts={...f.nas,policy:f.policy};
  const v=await host.attach(opts);
  assert.ok(v.ok && v.policyHash===w.pin(f.policy));
  assert.ok(!fs.existsSync(marker));
  for(const policy of [{...f.policy,maxAge:1200000},{...f.policy,fenceKey:''},
    {...f.policy,id:w.random()},{...f.policy,mode:'shadow',fenceKey:''}]) {
    await assert.rejects(host.attach({...opts,policy},true));
    assert.equal(f.nas.raw(),f.raw.nas);
    assert.ok(!fs.existsSync(marker));
  }
  await assert.rejects(host.attach({...opts,stopped:()=>false},true));
  assert.ok(!fs.existsSync(marker));
  assert.equal((await host.attach(opts,true)).owns,false);
  assert.ok((await host.renew(f.nas)).owns);
  await new Promise(r=>server.close(r));
  await assert.rejects(host.attach(opts));
});

test('远端地址默认要求 TLS，明文模式拒绝非回环监听',async t=>{
  const f=pair({url:await loopback()});
  t.after(f.clear);
  await assert.rejects(serveWitness({dir:f.dir,host:'0.0.0.0'}),/HTTPS/);
  const other=pair({url:'https://witness.invalid:21122'});
  t.after(other.clear);
  await assert.rejects(serveWitness({dir:other.dir}),/HTTPS/);
});

test('真实签名的接管与旧主只读重新加入，旧主未停写时禁止重新绑定',async t=>{
  const then=Date.now()-w.TTL-w.GUARD-3000, url=await loopback();
  const f=pair({now:then,url});
  const db=store.openWitness(f.dir,()=>then);
  db.handle({msg:f.nas.message('renew',{snapshot:{at:then,digest}},then)});
  db.close();
  const channel=await serveWitness({dir:f.dir});
  t.after(async()=>{await new Promise(r=>channel.close(r)); f.clear();});
  const msg=fenceRequest(f.policy,f.fencer,f.nas.state(),digest);
  const isolated=await w.exchange(f.policy,{msg});
  assert.ok(w.freshReply(isolated,f.policy,authority.unseal(msg,()=>f.policy.fenceKey)).fenced);
  const check=hash=>host.maintain(f.imac,{role:'standby',snapshot:{file:'candidate',mtime:then},hash});
  assert.ok(!(await check(()=>'d'.repeat(64))).eligible);
  assert.ok((await check(()=>digest)).eligible);
  const options={...f.imac,job:'sw-fail-1-abcd',digest,snapshotAt:then,verify:()=>true};
  await assert.rejects(host.takeover({...options,verify:()=>false}));
  await assert.rejects(host.resumeTakeover(options)); // 此时不能借“续办”发起首次接管
  assert.equal((await host.probe(f.nas)).result.epoch,1);
  await host.call(f.imac,'takeover',{job:options.job,digest,snapshotAt:then}); // 第三方提交成功，宿主机未落盘
  assert.equal(f.imac.state().epoch,1);
  assert.equal(f.imac.status().owns,false);
  await assert.rejects(host.resumeTakeover({...options,stopped:()=>false}));
  await assert.rejects(host.resumeTakeover({...options,job:'sw-fail-1-other'}));
  await assert.rejects(host.resumeTakeover({...options,verify:()=>false}));
  assert.equal((await host.resumeTakeover(options)).owns,true);
  await assert.rejects(host.resumeTakeover(options));
  assert.equal((await host.probe(f.imac)).result.epoch,2);
  await assert.rejects(host.renew(f.nas));
  role(f.nas,'active');
  await assert.rejects(host.rejoin(f.nas));
  role(f.nas,'standby');
  await assert.rejects(host.rejoin({...f.nas,stopped:()=>false}));
  assert.equal((await host.rejoin(f.nas)).owns,false);
  assert.equal(authority.assertPair(f.imac.status(),f.nas.status(),'imac'),2);
});
