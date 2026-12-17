import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import w from '../src/lib/witness.js';
import store from '../src/lib/witness-store.js';
import authority from '../src/lib/writer-authority.js';
import host from '../src/lib/witness-host.js';
import admin from '../src/lib/witness-admin.js';
import {pair,role} from './helpers/witness.mjs';
import {createHttpRoutes} from '../src/http/routes.js';
import {createSwitchover} from '../src/lib/switchover.js';

// 测试用自签公钥证书，私钥未保存。测试不连接任何服务器或真实 Docker。
const cert=new crypto.X509Certificate(`-----BEGIN CERTIFICATE-----
MIIBrjCCAVSgAwIBAgIUBO/GEttv4WF3yzKrGto93axKD18wCgYIKoZIzj0EAwIw
EjEQMA4GA1UEAwwHZ3AtdGVzdDAeFw0yNjEyMTcxOTM4MjlaFw0zNjEyMTQxOTM4
MjlaMBIxEDAOBgNVBAMMB2dwLXRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNC
AAT7NJmbaPmFXku7ZIlUMlM2aKvSyFU2xGlatP7q2JBfAv8l/WZX+Aj4jV0s8VNl
F5E1zdpkkysJ4PDL8B2kokXYo4GHMIGEMB0GA1UdDgQWBBSCp56XVfjOn7M/Qujb
bXAw+sAOeTAfBgNVHSMEGDAWgBSCp56XVfjOn7M/QujbbXAw+sAOeTAPBgNVHREE
CDAGhwQKAAAIMAwGA1UdEwEB/wQCMAAwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQM
MAoGCCsGAQUFBwMBMAoGCCqGSM49BAMCA0gAMEUCIBjm44gRrgTyx0/cwv4uWxcp
yaRmwAaDJbTav5zEhCQXAiEAm9nvzAfEyR5Fz+59kC1O6owRm9hkDFFr6GKFY9y9
Bg8=
-----END CERTIFICATE-----`).toString();
const url='https://10.0.0.8:19443';
function fixture(t) {
  const f=pair({mode:'shadow'});
  const dir=path.join(f.home,'observer');
  const clients={nas:w.random(),imac:w.random(),health:w.random()};
  const policy=store.initialize({dir,...f.raw,url,nasDocker:cert,clients,maxAge:1800000,now:Date.now()-60000});
  for (const side of [f.nas,f.imac]) authority.transact({...side,policy},'attach');
  role(f.nas,'active');
  let db=store.openWitness(dir);
  t.after(()=>{db.close();f.clear();});
  const transport=async (endpoint,options)=>{
    assert.equal(endpoint,url+'/v1/witness');
    const body=JSON.parse(options.body);
    const source=body.msg ? authority.unseal(body.msg,m=>f.nas.state().keys[m.node]).node : 'nas';
    const text=db.handle(body,source);
    return new Response(text,{headers:{'content-length':String(text.length)}});
  };
  const ctl={data:f.nas.data,states:f.nas.states,instance:'nas',host:true,transport,base:dir};
  return {...f,dir,policy,transport,ctl,read:()=>db.read(),handle:(msg,client='nas')=>db.handle(msg,client),
    restart(){db.close();db=store.openWitness(dir);}};
}
function simulated(f) {
  const id=w.random(), image='sha256:'+w.random(), pin=w.pin(f.policy);
  const registration={id,image,pin};
  authority.persist(path.join(f.dir,'control.json'),JSON.stringify(registration));
  const info={Id:id,Name:'/gp-witness',Image:image,RestartCount:0,
    Config:{Labels:{'io.gp.witness.shadow':pin},User:'17431:17431'},
    HostConfig:{Privileged:false,ReadonlyRootfs:true,CapDrop:['ALL'],SecurityOpt:['no-new-privileges'],
      NetworkMode:'bridge',RestartPolicy:{Name:'unless-stopped'}},
    Mounts:['state','tls'].map(s=>({Source:'/data/.gp-witness/'+s,Destination:'/'+s,RW:s==='state',Type:'bind'})),
    State:{Running:true,Status:'running',StartedAt:'2026-12-01T00:00:08Z',Health:{Status:'healthy'}}};
  const calls=[];
  const run=async args=>{
    assert.equal(args[0],'container');
    assert.equal(args.at(-1),id);
    if (args[1]==='inspect') return JSON.stringify([info]);
    calls.push(args);
    info.State.Running=args[1]!=='stop';
    info.State.Status=info.State.Running?'running':'exited';
    info.State[info.State.Running?'StartedAt':'FinishedAt']=new Date(Date.now()+calls.length).toISOString();
    return id;
  };
  return {run,calls,info,registration};
}
function snap(f,at) {
  const folder=path.join(f.nas.data,'switch','snapshots');
  fs.mkdirSync(folder,{recursive:true});
  const file=path.join(folder,'gp-'+new Date(at).toISOString().replace(/[:-]/g,'').replace('.000Z','Z')+'.sqlite');
  fs.writeFileSync(file,Buffer.alloc(1024));
  fs.utimesSync(file,new Date(at),new Date(at));
  return file;
}

test('只允许指定内网地址和证书的 NAS 观察策略，任何同机强制或隔离配置均拒绝',t=>{
  const f=fixture(t),p=f.policy,s=f.nas.state();
  assert.equal(w.verifyPolicy(p,s),p);
  for (const wrong of [{mode:'enforce'},{fenceKey:f.imac.publicKey},{nasDocker:''},
    {url:'http://10.0.0.8:19443'},{url:'https://10.0.0.7:19443'},{url:'https://example.com:19443'},
    {url:'https://10.0.0.8'},{nasDocker:cert+cert}]) {
    assert.throws(()=>w.verifyPolicy({...p,...wrong},s));
  }
  const {nasDocker,...other}=p;
  assert.notEqual(w.pin(other),w.pin(p));
  assert.throws(()=>f.handle({query:{op:'check',node:'check',nonce:w.random()}}));
  assert.ok(f.nas.status().owns && !f.imac.status().owns);
  assert.throws(()=>f.handle({msg:w.request(p,f.imac.state(),f.imac.key,'takeover')},'imac'));
  assert.throws(()=>f.handle({msg:w.request(p,f.imac.state(),f.imac.key,'probe')},'nas'),/TLS/);
  assert.throws(()=>f.handle({msg:w.request(p,f.nas.state(),f.nas.key,'renew')},'health'),/TLS/);
  assert.throws(()=>f.handle({query:{op:'check',node:'check',nonce:w.random(),id:p.id}},null),/TLS/);
  assert.throws(()=>w.verifyPolicy({...p,clients:{...p.clients,imac:p.clients.nas}},s));
  assert.throws(()=>f.handle({msg:w.request(p,f.nas.state(),f.nas.key,'fence')}));
  for (const addr of ['127.0.0.1','192.169.1.1','172.15.0.1','172.32.1.2','10.0.0.999','::1']) assert.ok(!w.privateIPv4(addr));
});

test('仅签名的守卫上报刷新心跳，过期、摘要不一致、跨期与重启恢复分别展示',async t=>{
  const f=fixture(t), opts=side=>({...side,transport:f.transport});
  const report=admin.create({...f.ctl,host:false});
  const at=Math.floor((Date.now()-10000)/1000)*1000;
  const file=snap(f,at), hash=()=>w.sha('test');
  const standby=(mtime,fn=hash)=>host.maintain(opts(f.imac),{role:'standby',snapshot:{file,mtime},hash:fn});
  await host.maintain(opts(f.nas),{role:'active',hash});
  await host.probe(opts(f.imac));
  const before=await report.status();
  assert.equal(before.check.agents.imac.online,false);
  assert.equal(before.check.registered,at);
  await standby(at-1000);
  assert.equal((await report.status()).check.agents.imac.identical,null);
  assert.equal((await standby(at,()=>w.sha('bad'))).eligible,false);
  assert.equal((await report.status()).check.agents.imac.identical,false);
  await standby(at);
  const match=await report.status();
  assert.equal(match.check.agents.imac.identical,true);
  assert.ok(match.check.agents.imac.online && match.check.agents.nas.aligned);
  const saved=f.read();
  f.restart();
  const again=await report.status();
  assert.deepEqual(f.read(),saved);
  assert.equal(again.check.until,before.check.until);
  assert.deepEqual(again.check.agents,match.check.agents);
  assert.equal(again.container,null);
  const signed=await w.observe(f.policy,f.nas.state(),f.transport);
  const late=admin.view(f.policy,f.nas.state(),signed,again.at+1800001);
  assert.ok(!late.fresh && !late.agents.nas.online && !late.agents.imac.online);
  assert.equal(JSON.stringify(again).includes('digest'),false);
  assert.equal(JSON.stringify(again).includes(f.policy.id),false);
  assert.ok(!JSON.stringify(again).includes('CERTIFICATE'));
  assert.equal(f.imac.status().owns,false);
  assert.equal(f.nas.status().owns,true);
});

test('观察失联不能让备机取得写入许可，状态页不伪造新鲜心跳或健康状态',async t=>{
  const f=fixture(t);
  const report=admin.create({...f.ctl,host:false,transport:async()=>{throw Error('offline')}});
  assert.deepEqual((await report.status()).check,{reachable:false});
  assert.ok(f.nas.status().owns);
  assert.ok(!f.imac.status().owns);
});

test('只有登记过的只读容器可管，拒绝同名替换、提权、挂入其他目录和非预期镜像',async t=>{
  const f=fixture(t);
  const {info,registration}=simulated(f);
  for (const corrupt of [
    i=>i.Id=w.random(), i=>i.Name='/other', i=>i.Image='sha256:'+w.random(),
    i=>i.Config.Labels={}, i=>i.Config.User='0', i=>i.HostConfig.ReadonlyRootfs=false, i=>i.HostConfig.Privileged=true,
    i=>i.HostConfig.CapAdd=['ALL'],i=>i.HostConfig.CapDrop=[], i=>i.HostConfig.SecurityOpt=[],
    i=>i.Mounts[0].Source='/var/run/docker.sock',i=>i.Mounts.push({}),i=>i.Mounts[1].RW=true,
    i=>i.HostConfig.NetworkMode='host',i=>i.HostConfig.RestartPolicy.Name='always'
  ]) {
    const bad=structuredClone(info);
    corrupt(bad);
    assert.throws(()=>admin.checkContainer(bad,registration,f.policy));
  }
  assert.throws(()=>admin.checkContainer(info,registration,{...f.policy,mode:'enforce'}));
});

test('面板互斥与状态复核，拒绝重复操作、过时代次、待命端控制和非白名单命令',async t=>{
  const f=fixture(t), d=simulated(f);
  const service=admin.create({...f.ctl,run:d.run});
  const initial=(await service.status()).container;
  assert.deepEqual(initial.actions,['restart','stop']);
  const rev=initial.revision;
  for (const op of ['exec','rm','pause','restart;','start','stop other','__proto__'])
    await assert.rejects(service.execute(op,rev));
  assert.equal(d.calls.length,0);
  const attempts=await Promise.allSettled([service.execute('stop',rev),service.execute('stop',rev)]);
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  const off=(await service.status()).container;
  assert.deepEqual(off.actions,['start']);
  await assert.rejects(service.execute('start',rev),e=>e.status===409);
  await service.execute('start',off.revision);
  const on=(await service.status()).container;
  await service.execute('restart',on.revision);
  assert.deepEqual(d.calls.map(a=>a[1]),['stop','start','restart']);
  const peer=admin.create({...f.ctl,instance:'imac',states:f.imac.states,data:f.imac.data,run:d.run});
  assert.equal((await peer.status()).container,null);
  await assert.rejects(peer.execute('stop',rev));
  role(f.nas,'standby');
  assert.deepEqual((await service.status()).container.actions,[]);
  await assert.rejects(service.execute('stop',on.revision));
  assert.equal(d.calls.length,3);
});

test('容器已 running 时仍等待新签名，错误代次不能充当就绪回执',async t=>{
  const f=fixture(t), d=simulated(f);
  let attempts=0;
  const revision=(await admin.create({...f.ctl,run:d.run}).status()).container.revision;
  const service=admin.create({...f.ctl,run:d.run,transport:async(...args)=>{
    if (!attempts++) throw Error('listening later');
    return f.transport(...args);
  }});
  const result=await service.execute('restart',revision);
  assert.equal(result.ok,true);
  assert.equal(attempts,2);
  const r=await w.observe(f.policy,f.nas.state(),f.transport);
  assert.ok(!admin.view(f.policy,{...f.nas.state(),epoch:2},r,Date.now()).match);
});

test('只给管理员读状态，超级管理员确认后才能启停并保留操作结果',async()=>{
  const token=w.random(), events=[],commands=[];
  const fail=status=>{ throw Object.assign(new Error('denied'),{status}); };
  const {handleAdmin}=createHttpRoutes({
    requireAdmin:req=>['admin','super'].includes(req.role)?{role:req.role}:fail(403),
    requireSuper:req=>req.role==='super'||fail(403),
    ROLE_RANK:{super:3,admin:2,user:1}, roleOf:u=>u.role,isSuperUser:u=>u.role==='super',
    recordLoginEvent:(_,event)=>events.push(event),
    switchover:{
      witnessStatus:async()=>({configured:true,container:{status:'running',revision:token,actions:['stop']}}),
      witnessControl:async(op,revision)=>{ commands.push([op,revision]); if (revision!==token) fail(409); return {ok:true}; }
    }
  });
  const req=(role,body)=>handleAdmin({role,method:body?'POST':'GET',body},null,new URL('http://localhost/api/admin/switch/witness'));
  const ok={action:'stop',revision:token,confirm:true};
  await assert.rejects(req('user'),e=>e.status===403);
  assert.equal((await req('super')).container.revision,token);
  assert.deepEqual((await req('admin')).container,{status:'running'});
  await assert.rejects(req('admin',ok),e=>e.status===403);
  for (const wrong of [{confirm:false},{action:'restart;id'},{action:'constructor'},{revision:'x'},{args:[]},{name:'other'}])
    await assert.rejects(req('super',{...ok,...wrong}),e=>e.status===400);
  assert.equal(commands.length,0);
  assert.ok((await req('super',ok)).ok);
  await assert.rejects(req('super',{...ok,revision:w.random()}),e=>e.status===409);
  assert.deepEqual(events.map(x=>[x.action,x.ok]),[['witness',true],['witness',false]]);
});

test('主备切换停用或部署中时不运行仲裁管理命令',async t=>{
  const f=fixture(t);
  const off=createSwitchover({rootDir:f.home,env:{GP_SWITCH_DISABLE:'1'}});
  await assert.rejects(off.witnessControl('stop',w.random()),e=>e.status===503);
  const busy=createSwitchover({rootDir:f.home,env:{},deployToNas:{snapshot:()=>({job:{status:'running'}})}});
  await assert.rejects(busy.witnessControl('start',w.random()),e=>e.status===409);
});


test('解除观察须核对当前策略指纹，不改变写入代次，不得绕过强制绑定',t=>{
  const f=fixture(t),op='detach-shadow';
  const before=f.nas.state();
  assert.throws(()=>authority.transact({...f.nas,policyHash:w.random()},op));
  const policyHash=w.pin(f.policy);
  const r=authority.transact({...f.nas,policyHash},op);
  assert.ok(r.owns && !r.witness);
  assert.ok(w.same(before,f.nas.state()));
  assert.throws(()=>authority.transact({...f.nas,policyHash},op));
  const strict=pair();
  t.after(()=>strict.clear());
  assert.throws(()=>authority.transact({...strict.imac,policyHash:w.pin(strict.policy)},op));
  assert.equal(strict.imac.status().witness.mode,'enforce');
});
