#!/usr/bin/env node
// 独立进程 HTTPS 冒烟验证。使用本次创建的测试 CA，不改变系统证书库。
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pair,loopback } from '../helpers/witness.mjs';
import { serveWitness } from '../../scripts/witness.mjs';
import host from '../../src/lib/witness-host.js';
import protocol from '../../src/lib/witness.js';
import authority from '../../src/lib/writer-authority.js';

const run=promisify(execFile);
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0') throw new Error('禁止关闭 TLS 验证');
if (process.argv[2]==='--client') {
  const dir=path.resolve(process.argv[3]);
  const policy=JSON.parse(fs.readFileSync(path.join(dir,'third','policy.json'),'utf8'));
  const node=instance=>({instance,dir:path.join(dir,instance),data:path.join(dir,instance,'gp','data'),policy});
  const pre=await host.attach(node('nas'));
  assert.equal(pre.policyHash,protocol.pin(policy));
  assert.equal(pre.epoch,1);
  assert.equal((await host.renew(node('nas'))).owns,true);
  const current=authority.inspect(path.join(dir,'nas','state'),'nas');
  await protocol.confirm(policy,current);
  const other=await host.probe(node('imac'));
  assert.equal(other.result.holder,'nas');
  assert.equal(other.result.granted,false);
  await assert.rejects(host.attach({...node('imac'),policy:{...policy,fenceKey:''}}));
  await assert.rejects(host.renew(node('imac')));
  console.log('checked');
} else {
  const openssl=process.env.OPENSSL || 'openssl';
  const f=pair({url:(await loopback()).replace('http:','https:')});
  let server;
  try {
    const cert=path.join(f.home,'ephemeral.pem'),key=path.join(f.home,'private.pem');
    await run(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','1',
      '-subj','/CN=loopback-witness','-addext','subjectAltName=IP:127.0.0.1',
      '-keyout',key,'-out',cert],{windowsHide:true,timeout:20000});
    server=await serveWitness({dir:f.dir,cert,key});
    await assert.rejects(protocol.preflight(f.policy,f.nas.state()),err=>
      ['DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(err.cause?.code));
    const result=await run(process.execPath,[fileURLToPath(import.meta.url),'--client',f.home],{
      env:{...process.env,NODE_EXTRA_CA_CERTS:cert},windowsHide:true,timeout:30000});
    assert.equal(result.stdout.trim(),'checked');
    console.log(JSON.stringify({ok:true,at:new Date().toISOString(),transport:'loopback HTTPS',
      productionTraffic:false,systemTrustChanged:false,untrustedRejected:true,trustedChallenge:true,
      policyMismatchRejected:true,leaseGrantedToOwner:true,standbyRenewalRejected:true},null,2));
  } finally {
    if (server?.listening) await new Promise(r=>server.close(r));
    f.clear();
  }
}
