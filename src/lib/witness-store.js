'use strict';

// 独立节点独占自己的 SQLite，不挂载 NAS/iMac 数据目录。一次事务只产生一个
// 确定的结果，先持久化再发返回值。无自动建库、无多数派降级、无“先抢先得”。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { check, other, cluster, persist, publicPart, seal, unseal, validateTransfer } = require('./writer-authority');
const w = require('./witness');
const { TTL, SKEW, GUARD } = w;

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}
function verifyPair(nas,imac) {
  function unpack(token,instance) {
    const s=unseal(token,v=>v.keys[instance]);
    check(s.kind==='gp-state-v1' && s.instance===instance && s.cluster===cluster(s.keys),'主机注册材料不合法');
    w.checkTuple(s);
    return s;
  }
  const a=unpack(nas,'nas'),b=unpack(imac,'imac');
  check(a.cluster===b.cluster && w.same(a,b),'两台机器的持有方、集群或代次不一致');
  for (const s of [a,b]) check(s.witness?.mode!=='enforce','集群已有强制仲裁绑定，不得重复初始化');
  return a;
}

function initialize({dir,nas,imac,url,mode='shadow',fenceKey='',maxAge=w.MAX_AGE,nasDocker,clients,now=Date.now()}) {
  const writer=verifyPair(nas,imac);
  const {privateKey}=crypto.generateKeyPairSync('ed25519');
  const policy=w.verifyPolicy({kind:'gp-witness-policy-v1',mode,id:w.random(),key:publicPart(privateKey),
    cluster:writer.cluster,url:w.origin(url),fenceKey,maxAge,...(nasDocker===undefined?{}:{nasDocker,clients})},writer);
  check(mode==='enforce' || !fenceKey,'观察模式不接收隔离凭据');
  fs.mkdirSync(dir,{recursive:false,mode:0o700});
  const file=path.join(dir,'witness.sqlite');
  const db=new DatabaseSync(file);
  try {
    fs.chmodSync(file,0o600);
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE witness (id INTEGER PRIMARY KEY CHECK (id=1), body TEXT NOT NULL);
      CREATE TABLE accepted (nonce TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE audit (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, op TEXT NOT NULL, node TEXT NOT NULL,
        epoch INTEGER NOT NULL, holder TEXT NOT NULL, outcome TEXT NOT NULL, evidence TEXT NOT NULL);`);
    const state={kind:'gp-witness-state-v1',policy,keys:writer.keys,...w.tuple(writer),
      at:now,since:now,until:0,fenced:false,evidence:'',snapshot:null};
    const body=seal(state,privateKey);
    db.prepare('INSERT INTO witness VALUES(1,?)').run(body);
    persist(path.join(dir,'head.sha256'),w.sha(body));
    persist(path.join(dir,'witness.pem'),privateKey.export({type:'pkcs8',format:'pem'}));
    persist(path.join(dir,'policy.json'),JSON.stringify(policy,null,2)+'\n');
  } finally { db.close(); }
  return policy;
}
function validSnapshot(s,snap,now) {
  return snap && w.validHash(snap.digest) && Number.isSafeInteger(snap.at)
    && snap.at>=s.since && snap.at<=now && now-snap.at<=s.policy.maxAge;
}
function eligible(s,now) {
  return s.policy.mode==='enforce' && Boolean(s.policy.fenceKey) && s.fenced===true
    && s.until>0 && now>=s.until+GUARD && Boolean(validSnapshot(s,s.snapshot,now));
}
// 只做同一个请求的幂等续办。请求时间、随机数可更新，但来源代次、交接方式、
// 原始签名或登记时刻不能变化。防止新请求借用已经提交的任务号续租。
function transactionId(m) {
  const d=m.details;
  const reference=m.op==='handoff' ? w.sha(d.receipt) : [d.job,d.digest,d.snapshotAt];
  return w.sha(JSON.stringify([w.tuple(m),m.op,m.node,reference]));
}
function advance(s,m,job,digest,now) {
  Object.assign(s,{epoch:s.epoch+1,holder:m.node,job,digest,since:now,until:now+TTL,
    transition:transactionId(m),acceptedSnapshotAt:m.op==='takeover' ? m.details.snapshotAt : 0,
    fenced:false,evidence:'',snapshot:null});
  delete s.agents;
  w.checkTuple(s);
}
// 只记录守卫签名的观察数据。只读查询和 CLI 探测不能让停摆的守卫显示为在线。
// 待命端回报自己的副本，绝不以该回报替代持有方登记的快照或隔离设备凭据。
function agentReport(s,m,now) {
  if (!s.policy.nasDocker || m.op!=='probe' || !m.details.agent) return;
  const {role,copy}=m.details.agent;
  check(['active','standby'].includes(role),'守卫角色无效');
  const entry={at:now,offset:now-m.at,role,epoch:m.epoch,match:w.same(m,s)};
  if (copy) {
    check(role==='standby' && w.validHash(copy.digest) && Number.isSafeInteger(copy.at)
      && copy.at>0 && copy.at<=now+SKEW,'备机副本信息无效');
    entry.copy={at:copy.at,digest:copy.digest};
  }
  if (!s.agents) s.agents={};
  s.agents[m.node]=entry;
}
function telemetry(s) {
  const agents={};
  for (const node of ['nas','imac']) {
    const info=s.agents?.[node];
    if (!info) continue;
    const {at,role,epoch,match,copy}=info;
    agents[node]={at,role,epoch,offset:info.offset,match:match && epoch===s.epoch};
    if (copy) {
      agents[node].copyAt=copy.at;
      agents[node].identical=s.snapshot?.at===copy.at ? copy.digest===s.snapshot.digest : null;
    }
  }
  return {agents,registered:s.snapshot?.at || 0};
}

function apply(s,m,now) {
  const p=s.policy;
  const {op,node,details}=m;
  if (op==='probe') { agentReport(s,m,now); return 'observed'; }
  check(p.mode==='enforce' || op==='renew' || op==='handoff','观察模式禁止隔离或接管');
  if (op==='renew') {
    check(w.same(s,m) && s.holder===node && !s.fenced,'拒绝续租，持有方或代次已变化');
    // 只接受当前持有方在本代次生成的快照，不能用从其他设备拉回的文件登记。
    const snap=details.snapshot;
    if (snap) {
      check(validSnapshot(s,snap,now),'快照过期或不属于本代次');
      check(!s.snapshot || snap.at>s.snapshot.at ||
        (snap.at===s.snapshot.at && snap.digest===s.snapshot.digest),'拒绝快照倒退或同一时间换库');
      s.snapshot={at:snap.at,digest:snap.digest};
    }
    s.until=now+TTL;
    return 'leased';
  }
  if (op==='fence') {
    check(p.fenceKey && s.holder===details.source && w.same(s,m) && w.validHash(details.evidence)
      && details.powerOff===true && s.until>0 && now>=s.until+GUARD,'旧主租约未结束或独立隔离凭据不符');
    check(!s.fenced || s.evidence===details.evidence,'不得替换本代次已确认的隔离回执');
    s.fenced=true;
    s.evidence=details.evidence;
    return 'isolated';
  }
  if (op==='handoff') {
    check(!s.fenced,'该代次已强制隔离，禁止混用计划交接');
    const t=unseal(details.receipt,()=>s.keys[other(node)]);
    validateTransfer(t);
    check(t.cluster===s.policy.cluster && t.target===node && t.source===other(node)
      && t.epoch===m.epoch+1 && m.holder===other(node),'源机签名或交接代次不符');
    if (w.same(s,m)) advance(s,m,t.job,t.digest,now);
    else {
      check(s.transition===transactionId(m) && s.holder===node && s.job===t.job && s.digest===t.digest && s.epoch===t.epoch,'过期或重复交接');
      s.until=now+TTL; // 已提交但响应丢失，只允许同任务同摘要重试。
    }
    return 'leased';
  }
  check(op==='takeover' && p.fenceKey && m.holder===other(node)
    && Number.isSafeInteger(details.snapshotAt) && details.snapshotAt>0 && details.snapshotAt<=now
    && /^sw-fail-[a-z0-9-]{1,40}$/.test(details.job) && w.validHash(details.digest),'未知接管请求');
  if (w.same(m,s)) {
    check(eligible(s,now) && details.digest===s.snapshot.digest && details.snapshotAt===s.snapshot.at,
      '未确认隔离、旧授权未到期或快照与登记不符');
    advance(s,m,details.job,details.digest,now);
  } else {
    check(!s.fenced && s.transition===transactionId(m) && s.epoch===m.epoch+1 && s.holder===node &&
      s.job===details.job && s.digest===details.digest && s.acceptedSnapshotAt===details.snapshotAt &&
      now-details.snapshotAt<=p.maxAge,'拒绝旧代次接管');
    s.until=now+TTL;
  }
  return 'leased';
}

function openWitness(dir,clock=Date.now) {
  const file=path.join(dir,'witness.sqlite');
  check(fs.lstatSync(file).isFile(),'找不到仲裁库，禁止隐式重建');
  const key=crypto.createPrivateKey(fs.readFileSync(path.join(dir,'witness.pem')));
  const pub=publicPart(key);
  const policy=JSON.parse(fs.readFileSync(path.join(dir,'policy.json'),'utf8'));
  const db=new DatabaseSync(file);
  function read() {
    const row=db.prepare('SELECT body FROM witness WHERE id=1').get();
    check(fs.readFileSync(path.join(dir,'head.sha256'),'utf8')===w.sha(row.body),
      '仲裁库与独立进度标记不符，可能发生回滚或未完成提交');
    const s=unseal(row.body,()=>pub);
    check(s.kind==='gp-witness-state-v1' && pub===s.policy.key && w.pin(policy)===w.pin(s.policy),'仲裁库、策略和密钥不匹配');
    w.verifyPolicy(s.policy,s);
    w.checkTuple(s);
    return s;
  }
  try {
    db.exec('PRAGMA busy_timeout=3500; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    check(db.prepare('PRAGMA integrity_check').get()?.integrity_check==='ok','仲裁库完整性校验失败');
    read();
  } catch (e) { db.close(); throw e; }
  function reply(s,m,now,outcome) {
    const signed={kind:'gp-witness-result-v1',...w.channel(policy),...w.tuple(s),
      at:now,until:s.until,node:m.node,op:m.op,nonce:m.nonce,granted:outcome==='leased',
      fenced:s.fenced,eligible:eligible(s,now)};
    if (m.op==='check' && policy.nasDocker) signed.telemetry=telemetry(s);
    if (m.op==='probe') {
      signed.snapshot=s.snapshot;
      signed.since=s.since;
      // 仅给已确认的新持有方返回上次接管的快照登记时刻，用于丢失应答后核对同一任务。
      if (m.node===s.holder && s.acceptedSnapshotAt) signed.acceptedSnapshotAt=s.acceptedSnapshotAt;
    }
    return seal(signed,key);
  }
  function handle({msg,query},client) {
    if (policy.nasDocker) check(['nas','imac','health'].includes(client),'未核验 TLS 客户端身份');
    if (!msg) {
      check(query?.node==='check' && query.op==='check' && w.validHash(query.nonce),'非法查询');
      check(!policy.nasDocker || query.id===policy.id,'查询未绑定到同机观察服务');
      const s=read(),now=clock();
      check(now>=s.at,'仲裁时钟回拨');
      return reply(s,query,now,'checked');
    }
    return transaction(db,()=>{
      const s=read(),now=clock();
      check(now>=s.at,'仲裁时钟回拨，停止签发');
      const m=unseal(msg,v=>{
        if (v.op==='fence') {
          check(v.node==='fencer' && policy.fenceKey,'没有独立隔离控制器');
          return policy.fenceKey;
        }
        check(['nas','imac'].includes(v.node),'未知的申请方');
        return s.keys[v.node];
      });
      if (policy.nasDocker) check(m.node===client,'TLS 身份与签名主机不符');
      w.sameChannel(m,policy);
      w.checkTuple(m);
      check(m.kind==='gp-witness-request-v1' && Number.isSafeInteger(m.at) && Math.abs(m.at-now)<=SKEW
        && w.validHash(m.nonce) && m.details && typeof m.details==='object','仲裁请求过期或格式不符');
      db.prepare('DELETE FROM accepted WHERE at < ?').run(now-3*SKEW);
      check(!db.prepare('SELECT 1 FROM accepted WHERE nonce=?').get(m.nonce),'重复仲裁请求');
      const previous=s.epoch;
      const outcome=apply(s,m,now);
      s.at=now;
      db.prepare('INSERT INTO accepted VALUES(?,?)').run(m.nonce,now);
      const body=seal(s,key);
      db.prepare('UPDATE witness SET body=? WHERE id=1').run(body);
      if (s.epoch!==previous || m.op==='fence') {
        db.prepare('INSERT INTO audit(at,op,node,epoch,holder,outcome,evidence) VALUES(?,?,?,?,?,?,?)')
          .run(now,m.op,m.node,s.epoch,s.holder,outcome,s.evidence||s.digest);
      }
      // 先写独立进度再提交。两者之间崩溃时保留现场，宁可暂停也不重发旧代次。
      persist(path.join(dir,'head.sha256'),w.sha(body));
      return reply(s,m,now,outcome);
    });
  }
  return {handle,policy,read,close:()=>db.close()};
}
module.exports={initialize,openWitness,verifyPair};
