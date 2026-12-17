'use strict';

// 仅宿主机加载此模块。应用和容器不能读取 host.pem，也不能代签租约。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const a = require('./writer-authority');
const w = require('./witness');
const { snapshotTime } = require('./switch-decision');

function context({dir=a.root(),data,instance}) {
  const states=path.join(dir,'state');
  const s=a.inspect(states,instance);
  const p=w.policyFor(s,data);
  a.check(p && a.status(data,instance,states,true).valid,'当前主机未正确接入仲裁');
  const key=crypto.createPrivateKey(fs.readFileSync(path.join(dir,'host.pem')));
  a.check(a.publicPart(key)===s.keys[instance],'宿主机密钥不匹配');
  return {s,p,key};
}

// 写入强制标记前先向第三节点发只读随机挑战，验证根证书、策略指纹和实时代次。
// 预检不是授权。首次签发仍要求持有方单独续租，严禁拿预检回包作写入凭证。
async function attach(options, apply=false) {
  const {instance,policy,dir=a.root(),transport}=options;
  const s=a.inspect(path.join(dir,'state'),instance);
  const remote=await w.preflight(policy,s,transport);
  if (!apply) return {ok:true,mode:policy.mode,holder:remote.holder,epoch:remote.epoch,
    attestedAt:remote.at,policyHash:w.pin(policy),auto:!!policy.fenceKey};
  return a.transact({...options,expected:s},'attach');
}

async function call(options,op,details={},local=context(options)) {
  const {s,p,key}=local;
  const {result,token}=await w.send(p,s,key,op,details,options.transport);
  const query={op,node:s.instance,nonce:result.nonce};
  return {result,token,query,policy:p,state:s};
}
async function probe(options) {
  const {result,state,policy}=await call(options,'probe');
  return { result,state,policy };
}
async function renew(options,snapshot) {
  const {token}=await call(options,'renew',snapshot ? {snapshot} : {});
  return a.transact({...options,token},'renew');
}
async function accept(options) {
  const s=a.inspect(path.join(options.dir || a.root(),'state'),options.instance);
  const policy=w.policyFor(s,options.data);
  if (!policy) return a.transact(options,'accept');
  // 先验证源机的签名、交接参数与目标实际库，才可请求仲裁器推进代次。
  const t=a.unseal(options.receipt,()=>s.keys[a.other(s.instance)]);
  a.validateTransfer(t);
  a.check(t.target===s.instance && t.cluster===s.cluster && t.epoch===s.epoch+1 && t.source===s.holder
    && t.job===options.job && t.digest===options.digest && options.verify?.(t.digest)===true,'目标交接检查不通过');
  if (policy.mode==='shadow') {
    // 现有签名许可仍是唯一依据。观察器离线也允许原有流程继续。
    try { await call(options,'handoff',{receipt:options.receipt}); } catch { /* 状态页将标出代次差异 */ }
    return a.transact(options,'accept');
  }
  const {token}=await call(options,'handoff',{receipt:options.receipt});
  return a.transact({...options,token},'accept');
}
async function takeover(options) {
  const {job,digest,snapshotAt}=options;
  a.check(options.verify?.(digest)===true,'接管前快照校验失败');
  const {token,query}=await call(options,'takeover',{job,digest,snapshotAt});
  return a.transact({...options,token,query},'takeover');
}
// 新任期已在第三方提交、但本机在持久化前断电或失去回应。此操作不能发起新接管、
// 不能替换已安装的库，也不改变 role。须在停写的原备机上核验同一份冻结数据。
async function resumeTakeover(options) {
  const {result:r,state:s,policy:p}=await probe(options);
  const role=JSON.parse(fs.readFileSync(path.join(options.data,'switch','role.json'),'utf8'));
  a.check(role.role==='standby' && role.instance===s.instance && options.stopped?.()===true,
    '续办接管前须确认应用及隧道均已停止，且本机处于待命状态');
  const now=Date.now();
  a.check(p.mode==='enforce' && p.fenceKey && !r.fenced && s.holder!==s.instance &&
    r.holder===s.instance && r.epoch===s.epoch+1 && r.job===options.job && r.digest===options.digest &&
    Number.isSafeInteger(r.acceptedSnapshotAt) && r.acceptedSnapshotAt<=now && now-r.acceptedSnapshotAt<=p.maxAge,
  '未找到本机已获批准且快照仍有效的原接管任务');
  return takeover({...options,snapshotAt:r.acceptedSnapshotAt,
    verify:d=>options.verify?.(d)===true && options.stopped?.()===true});
}
async function rejoin(options) {
  const {token,query}=await call(options,'probe');
  return a.transact({...options,token,query},'rejoin');
}

function localSnapshot(data,instance,now=Date.now()) {
  const dir=instance==='nas' ? path.join(data,'switch','snapshots') : path.resolve(data,'../backup');
  if (!fs.existsSync(dir)) return null;
  const list=[];
  for (const name of fs.readdirSync(dir)) {
    if (!/^gp-(?:\d{8}T\d{6}Z|\d{14})\.sqlite$/.test(name)) continue;
    const file=path.join(dir,name), st=fs.lstatSync(file);
    if (!st.isFile() || st.size<512 || st.mtimeMs>now) continue;
    const at=snapshotTime(name,st.mtimeMs);
    if (at && at<=now) list.push({at,file});
  }
  return list.sort((a,b)=>b.at-a.at)[0] || null;
}

// 每分钟宿主机已有的角色守卫调用。备机探测不会延长主机租期。
// 只有被隔离且报备过相同快照的主机才有资格进入备机后续的恢复检查。
async function maintain(options,{role,snapshot,hash,now=Date.now()}) {
  const {instance,data}=options;
  const local=context(options);
  const {p:policy}=local;
  let details;
  if (policy.nasDocker && ['active','standby'].includes(role)) {
    const agent={role};
    if (role==='standby' && snapshot?.file && Number.isSafeInteger(snapshot.mtime) && snapshot.mtime>0 && snapshot.mtime<=now) {
      try { agent.copy={at:snapshot.mtime,digest:hash(snapshot.file)}; } catch { /* 无法核验时不报告一致 */ }
    }
    details={agent};
  }
  const {result:r,state:s,policy:p}=await call(options,'probe',details,local);
  const base={mode:p.mode,reachable:true,at:r.at,holder:r.holder,epoch:r.epoch,
    until:r.until,fenced:r.fenced,match:w.same(r,s),eligible:false};
  if (!base.match) return {...base,reason:'epoch-mismatch'};
  if (role==='active' && s.holder===instance && !r.fenced) {
    let next;
    try {
      const item=localSnapshot(data,instance,now);
      if (item && now-item.at<=p.maxAge && item.at>=r.since && (!r.snapshot || item.at>r.snapshot.at))
        next={at:item.at,digest:hash(item.file)};
    } catch { /* 正常续租，不能为取不到的快照背书 */ }
    const status=await renew(options,next);
    return {...base,until:status.witness.deadline+w.GUARD,registered:next?.at || r.snapshot?.at || 0};
  }
  if (role!=='standby' || s.holder===instance || !r.eligible || !p.fenceKey || p.mode!=='enforce')
    return base;
  if (!snapshot?.file || !r.snapshot || snapshot.mtime!==r.snapshot.at
    || now-r.snapshot.at>p.maxAge || now<r.snapshot.at || hash(snapshot.file)!==r.snapshot.digest)
    return {...base,reason:'snapshot-mismatch'};
  return {...base,eligible:true,snapshotAt:r.snapshot.at,digest:r.snapshot.digest};
}

module.exports={context,attach,call,probe,renew,accept,takeover,resumeTakeover,rejoin,localSnapshot,maintain};
