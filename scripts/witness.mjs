#!/usr/bin/env node
// 运行在第三个独立故障域。只用 Node 内置模块。不会读取业务库，也不提供远程初始化接口。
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

export async function serveWitness({dir,host='127.0.0.1',port,cert,key}) {
  const db=store.openWitness(dir);
  try {
    const url=new URL(db.policy.url);
    const secure=url.protocol==='https:';
    if (!secure && !['127.0.0.1','::1'].includes(host)) throw new Error('远程仲裁必须使用 HTTPS');
    if (secure && (!key || !cert)) throw new Error('缺少 HTTPS 证书或私钥');
    const handle=(req,res)=>{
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
          reply(res,200,db.handle(request));
        } catch { reply(res,409,'request refused'); }
      });
    };
    const server=secure ? https.createServer({key:fs.readFileSync(key),cert:fs.readFileSync(cert),minVersion:'TLSv1.2'},handle)
      : http.createServer(handle);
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
  if (!folder) throw new Error('用法：witness.mjs init|serve|status|fencer-key|isolate <独立目录> [参数]');
  const dir=path.resolve(folder);
  const read=f=>fs.readFileSync(f,'utf8').trim();
  if (op==='fencer-key') {
    // 在独立控制端生成，只将 fencer.pub 交给仲裁器。
    fs.mkdirSync(dir,{mode:0o700,recursive:false});
    const pair=crypto.generateKeyPairSync('ed25519');
    authority.persist(path.join(dir,'fencer.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}));
    authority.persist(path.join(dir,'fencer.pub'),authority.publicPart(pair.privateKey)+'\n');
    console.log('已创建独立隔离签名密钥，仅分发 fencer.pub');
  } else if (op==='init') {
    const [nas,imac,url,mode='shadow',fenceKey,maxAgeSeconds='3600']=opts;
    const policy=store.initialize({dir,nas:read(nas),imac:read(imac),url,mode,
      fenceKey:fenceKey && fenceKey!=='-' ? read(fenceKey) : '',maxAge:1000*Number(maxAgeSeconds)});
    console.log(JSON.stringify(policy));
  } else if (op==='serve') {
    const [host,cert,key]=opts;
    const server=await serveWitness({dir,host,cert,key});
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
