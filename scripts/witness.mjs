#!/usr/bin/env node
// 独立节点可强制仲裁。NAS 同机容器仅允许观察。只用 Node 内置模块。不会读取业务库，也不提供远程初始化接口。
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import authority from '../src/lib/writer-authority.js';
import protocol from '../src/lib/witness.js';
import store from '../src/lib/witness-store.js';

function reply(res,status,text='') {
  res.writeHead(status,{'Content-Type':'text/plain','Content-Length':Buffer.byteLength(text),
    'Cache-Control':'no-store','Connection':'close'});
  res.end(text);
}

function clientCertificates(folder) {
  const certs={nas:'nas.crt',imac:'imac.crt',health:'health/client.crt'};
  const clients={}, ca=[];
  for (const [name,file] of Object.entries(certs)) {
    const cert=fs.readFileSync(path.join(folder,file));
    clients[name]=protocol.verifyClient(cert,name);
    ca.push(cert);
  }
  return {ca,clients};
}

export async function serveWitness({dir,host='127.0.0.1',port,cert,key,allowed=[]}) {
  const db=store.openWitness(dir);
  try {
    const url=new URL(db.policy.url);
    const secure=url.protocol==='https:';
    if (!secure && !['127.0.0.1','::1'].includes(host)) throw new Error('远程仲裁必须使用 HTTPS');
    if (secure && (!key || !cert)) throw new Error('缺少 HTTPS 证书或私钥');
    const local=db.policy.nasDocker;
    let clientTls={};
    if (local) {
      authority.check(allowed.length>=2 && allowed.every(protocol.privateIPv4)
        && allowed.includes(url.hostname),'缺少主备内网来源限制');
      authority.check(new crypto.X509Certificate(fs.readFileSync(cert)).toString()===local,'容器证书与策略不一致');
      const {ca,clients}=clientCertificates(path.dirname(cert));
      authority.check(Object.keys(clients).every(n=>clients[n]===db.policy.clients[n]),'客户端证书与策略不一致');
      clientTls={ca,requestCert:true,rejectUnauthorized:true};
    }
    const handle=(req,res)=>{
      let client;
      if (local) {
        if (!req.socket.authorized) return reply(res,403);
        const hash=protocol.sha(req.socket.getPeerCertificate().raw || '');
        client=['nas','imac','health'].find(n=>hash===db.policy.clients[n]);
        const addr=req.socket.remoteAddress;
        if (!client || (client==='health' ? addr!=='127.0.0.1' : !allowed.includes(addr))) return reply(res,403);
      }
      if (req.method!=='POST' || req.url!=='/v1/witness') return reply(res,404);
      const size=Number(req.headers['content-length']);
      if (req.headers['content-type']!=='application/json' || !Number.isInteger(size) || size<=0 || size>12288)
        return reply(res,400);
      const chunks=[];
      req.on('error',()=>res.destroy());
      req.on('data',chunk=>chunks.push(chunk));
      req.on('end',()=>{
        try {
          const request=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          reply(res,200,db.handle(request,client));
        } catch { reply(res,409,'request refused'); }
      });
    };
    const server=secure ? https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert),minVersion:'TLSv1.2',...clientTls},handle)
      : http.createServer(handle);
    if (local) server.on('connection',socket=>{
      if (!allowed.includes(socket.remoteAddress) && socket.remoteAddress!=='127.0.0.1') socket.destroy();
    });
    server.maxConnections=32;
    server.requestTimeout=8000;
    server.headersTimeout=5000;
    server.setTimeout(8000,socket=>socket.destroy());
    await new Promise((resolve,reject)=>{
      server.once('error',reject);
      server.listen(port ?? Number(url.port || (secure ? 443 : 80)),host,resolve);
    });
    server.once('close',db.close);
    return server;
  } catch (e) { db.close(); throw e; }
}

// 只能在独立电源控制器上调用。输入来自已断电且锁止重启的设施回执。
// 业务机没有该密钥。仲裁端不允许一个普通布尔值代替隔离证明。
export function fenceRequest(policy,signingKey,subject,evidence,now=Date.now()) {
  authority.check(policy.mode==='enforce' && policy.fenceKey===authority.publicPart(signingKey)
    && subject.cluster===policy.cluster && protocol.validHash(evidence),'隔离证明或独立密钥错误');
  protocol.checkTuple(subject);
  return authority.seal({kind:'gp-witness-request-v1',...protocol.channel(policy),node:'fencer',
    ...protocol.tuple(subject),at:now,nonce:protocol.random(),op:'fence',
    details:{source:subject.holder,evidence,powerOff:true}},signingKey);
}

export async function run(args) {
  const [op,folder,...opts]=args;
  if (!folder) throw new Error('用法：witness.mjs init|init-nas|serve|status|health|fencer-key|isolate <独立目录> [参数]');
  const dir=path.resolve(folder);
  const read=f=>fs.readFileSync(f,'utf8').trim();
  if (op==='fencer-key') {
    // 在独立控制端生成，只将 fencer.pub 交给仲裁器。
    fs.mkdirSync(dir,{mode:0o700,recursive:false});
    const pair=crypto.generateKeyPairSync('ed25519');
    authority.persist(path.join(dir,'fencer.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}));
    authority.persist(path.join(dir,'fencer.pub'),authority.publicPart(pair.privateKey)+'\n');
    console.log('已创建独立隔离签名密钥，仅分发 fencer.pub');
  } else if (op==='init-nas') {
    const [nas,imac,url,cert]=opts;
    const nasDocker=new crypto.X509Certificate(read(cert)).toString();
    const {clients}=clientCertificates(path.dirname(cert));
    const policy=store.initialize({dir,nas:read(nas),imac:read(imac),url,mode:'shadow',nasDocker,clients,maxAge:1800000});
    console.log(JSON.stringify({id:policy.id,pin:protocol.pin(policy)}));
  } else if (op==='health') {
    const policy=JSON.parse(read(path.join(dir,'policy.json')));
    protocol.dockerPolicy(policy);
    authority.check(policy.nasDocker,'缺少 NAS 观察策略');
    const query={node:'check',op:'check',nonce:protocol.random(),id:policy.id};
    const token=await protocol.postPinned(policy,JSON.stringify({query}),true);
    const r=protocol.freshReply(token,policy,query);
    authority.check(!r.granted && r.mode==='shadow','容器健康检查失败');
  } else if (op==='init') {
    const [nas,imac,url,mode='shadow',fenceKey,maxAgeSeconds='3600']=opts;
    const policy=store.initialize({dir,nas:read(nas),imac:read(imac),url,mode,
      fenceKey:fenceKey && fenceKey!=='-' ? read(fenceKey) : '',maxAge:1000*Number(maxAgeSeconds)});
    console.log(JSON.stringify(policy));
  } else if (op==='serve') {
    const [host,cert,key,...allowed]=opts;
    const server=await serveWitness({dir,host,cert,key,allowed});
    const stop=()=>{ server.close(); server.closeAllConnections(); };
    process.once('SIGTERM',stop); process.once('SIGINT',stop);
    console.log(JSON.stringify({ready:true,port:server.address().port}));
  } else if (op==='status') {
    const db=store.openWitness(dir);
    try {
      const s=db.read();
      console.log(JSON.stringify({...protocol.tuple(s),cluster:s.policy.cluster,mode:s.policy.mode,at:s.at,
        until:s.until,fenced:s.fenced,snapshot:s.snapshot,auto:Boolean(s.policy.fenceKey)}));
    } finally { db.close(); }
  } else if (op==='isolate') {
    // 仅在电源控制器本地使用独立目录中的 policy.json 和隔离签名密钥。
    const [privatePem,subjectPath,receiptPath,confirm]=opts;
    authority.check(confirm==='--confirmed-power-off-and-locked','须在独立控制器确认旧主已断电并禁用重启');
    const policy=JSON.parse(read(path.join(dir,'policy.json')));
    const subject=JSON.parse(read(subjectPath));
    const receipt=fs.readFileSync(receiptPath);
    authority.check(receipt.length>0 && receipt.length<65536,'缺少设施回执');
    const key=crypto.createPrivateKey(read(privatePem));
    const msg=fenceRequest(policy,key,subject,protocol.sha(receipt));
    const request=authority.unseal(msg,()=>policy.fenceKey);
    const response=await protocol.exchange(policy,{msg});
    const result=protocol.freshReply(response,policy,request);
    authority.check(result.fenced && protocol.same(result,subject),'未确认隔离');
    console.log(JSON.stringify({fenced:true,holder:result.holder,epoch:result.epoch}));
  } else throw new Error('未知仲裁命令');
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  process.umask(0o077);
  run(process.argv.slice(2)).catch(e=>{ console.error('仲裁命令失败',e.message);process.exitCode=1; });
}
