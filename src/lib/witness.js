'use strict';

// 协议和本机只读校验。数据库、仲裁私钥和独立断电证明私钥不在应用进程中。
// 每个授权绑定集群、仲裁器、工作模式、持有方、代次、交接任务和数据库摘要。
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { check, parseKey, publicPart, seal, unseal, cluster } = require('./writer-authority');

const TTL = 180000, SKEW = 5000, GUARD = 20000, TIMEOUT = 5000;
const MAX_AGE = 3600000;
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const validHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const random = () => crypto.randomBytes(32).toString('hex');
const tuple = s => ({holder:s.holder,epoch:s.epoch,job:s.job,digest:s.digest});
function same(a,b) {
  return a.epoch===b.epoch && a.holder===b.holder && a.job===b.job && a.digest===b.digest;
}
function checkTuple(s) {
  check(['nas','imac'].includes(s.holder) && Number.isSafeInteger(s.epoch) && s.epoch>=1
    && (s.epoch===1 ? s.digest==='' && s.job==='' : validHash(s.digest) && /^sw-[a-z0-9-]{1,55}$/.test(s.job)),
  '仲裁代次或摘要不正确');
}
function origin(value) {
  const url = new URL(value);
  const local = ['127.0.0.1','[::1]'].includes(url.hostname);
  check((url.protocol==='https:' || local && url.protocol==='http:') && !url.username && !url.password
    && url.pathname==='/' && !url.search && !url.hash && !url.origin.includes('%'), '仲裁地址必须是 HTTPS 或回环 HTTP 根地址');
  return url.origin;
}
// 同机容器只做观察。证书随两台主机各自签名的策略分发，只在本次 HTTPS 连接中信任。
// 不写系统信任库，不关闭 TLS 校验，也不把 NAS 的失联当作单独第三票。
function privateIPv4(ip) {
  return require('node:net').isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip);
}
function verifyClient(cert,node) {
  const x=new crypto.X509Certificate(cert);
  check(x.subject==='CN=gp-observer-'+node && x.verify(x.publicKey) && !x.ca
    && x.keyUsage?.includes('1.3.6.1.5.5.7.3.2'),'客户端证书用途错误');
  return sha(x.raw);
}
function dockerPolicy(p) {
  if (!Object.hasOwn(p,'nasDocker')) {
    check(!Object.hasOwn(p,'clients'),'缺少 NAS 证书绑定');
    return;
  }
  const u=new URL(p.url);
  const cert=p.nasDocker;
  check(p.mode==='shadow' && p.fenceKey==='' && u.protocol==='https:' && privateIPv4(u.hostname)
    && Number(u.port)>=1024 && typeof cert==='string' && cert.length<2048,
  'NAS 同机容器仅支持内网 HTTPS 观察，不能启用强制仲裁或隔离授权');
  const clients=['nas','imac','health'].map(node=>p.clients?.[node]);
  check(clients.every(validHash) && new Set(clients).size===3,'缺少独立的主备与本地检查证书');
  const x=new crypto.X509Certificate(cert);
  check(cert===x.toString() && x.checkIP(u.hostname)===u.hostname && x.verify(x.publicKey),
    'NAS 仲裁证书与内网地址不符');
}
function postPinned(p,body,loopback=false) {
  dockerPolicy(p);
  return new Promise((resolve,reject)=>{
    const home=loopback ? '/tls/health' : path.join(require('./writer-authority').stateDir(),'observer-tls');
    const cert=fs.readFileSync(path.join(home,'client.crt'));
    const key=fs.readFileSync(path.join(home,'client.key'));
    const fingerprint=sha(new crypto.X509Certificate(cert).raw);
    check((loopback ? [p.clients.health] : [p.clients.nas,p.clients.imac]).includes(fingerprint),
      '本机客户端证书不属于此策略');
    const endpoint=new URL(origin(p.url)+'/v1/witness');
    const ip=endpoint.hostname;
    if (loopback) endpoint.hostname='127.0.0.1';
    const req=require('node:https').request(endpoint,{
      ...(loopback ? {checkServerIdentity:(_,certificate)=>require('node:tls').checkServerIdentity(ip,certificate)} : {}),
      method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)},
      ca:p.nasDocker, cert, key, rejectUnauthorized:true, minVersion:'TLSv1.2', agent:false, signal:AbortSignal.timeout(TIMEOUT)
    },res=>{
      const n=Number(res.headers['content-length']);
      res.on('error',reject);
      if (res.statusCode!==200 || !Number.isInteger(n) || n<=0 || n>8192
        || res.socket.getPeerCertificate(true).fingerprint256!==new crypto.X509Certificate(p.nasDocker).fingerprint256) {
        res.destroy();
        return reject(new Error('NAS 仲裁连接未通过核验'));
      }
      const chunks=[];
      res.on('data',part=>chunks.push(part));
      res.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error',reject);
    req.end(body);
  });
}

function verifyPolicy(p, state) {
  check(p?.kind==='gp-witness-policy-v1' && p.cluster===cluster(state.keys) && validHash(p.id)
    && ['enforce','shadow'].includes(p.mode) && p.url===origin(p.url)
    && !Object.values(state.keys).includes(p.key), '仲裁配置或主机身份不符');
  dockerPolicy(p);
  parseKey(p.key);
  if (p.fenceKey) {
    parseKey(p.fenceKey);
    check(![p.key,...Object.values(state.keys)].includes(p.fenceKey), '隔离设备须独立持钥');
  }
  check(Number.isInteger(p.maxAge) && p.maxAge>0 && p.maxAge<=MAX_AGE,'仲裁快照期限无效');
  return p;
}
function channel(p) {
  return { cluster:p.cluster, witness:p.id, mode:p.mode, pin:pin(p) };
}
function sameChannel(message,p) {
  check(message.cluster===p.cluster && message.witness===p.id && message.mode===p.mode && message.pin===pin(p),
    '仲裁签名不属于当前集群、模式或策略');
}
function pin(p) {
  const fields=[p.id,p.cluster,p.key,p.mode,p.url,p.fenceKey,p.maxAge];
  if (Object.hasOwn(p,'nasDocker')) fields.push('nas-docker',p.nasDocker,p.clients?.nas,p.clients?.imac,p.clients?.health);
  return sha(JSON.stringify(fields));
}
function marker(data) {
  return path.join(data,'switch','witness-required');
}
function policyFor(s, data) {
  const file=marker(data);
  const required = fs.existsSync(file) || process.env.GP_REQUIRE_WITNESS==='1';
  const p=s.witness;
  if (p) verifyPolicy(p,s);
  if (required || p?.mode==='enforce') {
    check(p?.mode==='enforce' && fs.readFileSync(file,'utf8').trim()===s.instance+'/'+pin(p),
      '强制仲裁配置或本地绑定丢失，禁止回退');
  }
  return p;
}
function request(p, s, key, op, details={}, at=Date.now(), nonce=random()) {
  check(publicPart(key)===s.keys[s.instance], '宿主机签名密钥不符');
  return seal({kind:'gp-witness-request-v1', ...channel(p), node:s.instance, ...tuple(s), at, nonce, op, details},key);
}
function checkReply(token, p, now) {
  const r=unseal(token,()=>p.key);
  sameChannel(r,p);
  checkTuple(r);
  check(r.kind==='gp-witness-result-v1' && validHash(r.nonce) && ['nas','imac','check','fencer'].includes(r.node)
    && Number.isSafeInteger(r.at) && Number.isSafeInteger(r.until) && r.until<=r.at+TTL
    && Number.isSafeInteger(now) && r.at<=now+SKEW, '仲裁时间或响应无效');
  return r;
}
function freshReply(token,p,requestBody,now=Date.now()) {
  const r=checkReply(token,p,now);
  check(r.nonce===requestBody.nonce && r.node===requestBody.node && r.op===requestBody.op
    && now-r.at<=TIMEOUT+SKEW,'仲裁响应过期或请求不符');
  return r;
}
function lease(token,p,s,now=Date.now()) {
  const r=checkReply(token,p,now);
  check(r.granted===true && !r.fenced && r.node===s.instance && s.holder===s.instance && same(r,s)
    && ['renew','handoff','takeover'].includes(r.op) && r.until===r.at+TTL
    && now < r.until-GUARD,'仲裁许可已过期、被撤销或不属于本机');
  return r;
}
function localStatus(s,data,states,now=Date.now()) {
  const p=policyFor(s,data);
  if (!p) return null;
  const meta={mode:p.mode,id:p.id,...(p.nasDocker?{placement:'nas-docker'}:{}),auto:Boolean(p.fenceKey && p.mode==='enforce'),leased:false};
  try {
    const token=fs.readFileSync(path.join(states,'witness.lease'),'utf8');
    const r=lease(token,p,s,now);
    return {...meta,leased:true,issued:r.at,deadline:r.until-GUARD};
  } catch { return meta; }
}

async function exchange(p,body,transport) {
  const before=Date.now(), start=performance.now();
  let token;
  if (p.nasDocker && !transport) token=await postPinned(p,JSON.stringify(body));
  else {
    const res=await (transport || fetch)(origin(p.url)+'/v1/witness',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(TIMEOUT)});
    check(res.status===200 && Number(res.headers.get('content-length'))>0
      && Number(res.headers.get('content-length'))<=8192, '独立仲裁服务未确认请求');
    token=await res.text();
  }
  const now=Date.now(), elapsed=performance.now()-start;
  check(elapsed<=TIMEOUT && Math.abs(now-before-elapsed)<SKEW,'仲裁响应过慢或时钟跳变');
  return token;
}

// 应用只读查询。每次启动用新随机数核对仲裁器当前代次；此查询不会续租或签发写许可。
async function observe(p,s,transport) {
  verifyPolicy(p,s);
  const query={node:'check',op:'check',nonce:random(),...(p.nasDocker ? {id:p.id} : {})};
  const token=await exchange(p,{query},transport);
  const r=freshReply(token,p,query);
  check(r.granted===false,'只读请求收到异常许可');
  return r;
}
async function preflight(p,s,transport) {
  const r=await observe(p,s,transport);
  check(r.granted===false && same(r,s) && !r.fenced,'仲裁器当前代次与本机不符或持有方已隔离');
  return r;
}
async function confirm(p,s,transport) {
  const r=await preflight(p,s,transport);
  check(r.until>Date.now()+GUARD,'仲裁租约失效或即将到期');
  return r;
}
async function send(p,s,key,op,details,transport) {
  const nonce=random();
  const msg=request(p,s,key,op,details,Date.now(),nonce);
  const token=await exchange(p,{msg},transport);
  const result=freshReply(token,p,{nonce,node:s.instance,op});
  return {token,result};
}
module.exports={ TTL,SKEW,GUARD,TIMEOUT,MAX_AGE,sha,validHash,random,tuple,same,checkTuple,origin,
  verifyPolicy,channel,sameChannel,pin,marker,policyFor,request,freshReply,lease,localStatus,preflight,confirm,send,exchange,observe,privateIPv4,dockerPolicy,postPinned,verifyClient };
