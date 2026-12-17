'use strict';

// 两节点不能靠互相 ping 取得多数票。授权保存在业务备份和同步目录之外。
// 宿主机保管独立的私钥，应用仅需要只读的 state/。交换时先撤销再签发，允许短暂无人可写。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const instances = ['nas', 'imac'];
function check(value, message = '写入许可无效') {
  if (!value) throw new Error(message);
}
function other(side) {
  check(instances.includes(side), '未知节点');
  return side === 'nas' ? 'imac' : 'nas';
}
// NAS 的 SSH 登录目录和 systemd 主目录可能不同，固定使用数据卷上独立于业务目录的位置。
const root = () => process.env.GP_WRITER_HOME || (process.platform==='linux' && path.resolve(__dirname,'../../..')==='/data'
  ? '/data/.gp-writer' : path.join(os.homedir(), '.gp-writer'));
function stateDir() {
  return process.env.GP_WRITER_DIR || path.join(root(), 'state');
}
function required(data) {
  return process.env.GP_REQUIRE_WRITER === '1' || Boolean(process.env.GP_WRITER_DIR)
    || process.env.GP_REQUIRE_WITNESS==='1' || fs.existsSync(path.join(data,'switch','witness-required'))
    || fs.existsSync(path.join(data, 'switch', 'writer-required'));
}
function persist(file, content) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive:true, mode:0o700 });
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  if (process.platform !== 'win32') {
    const parent = fs.openSync(dir, 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}
function publicPart(key) {
  return crypto.createPublicKey(key).export({type:'spki',format:'der'}).toString('base64url');
}
function parseKey(key) {
  const decoded = Buffer.from(key, 'base64url');
  const result = crypto.createPublicKey({key:decoded, type:'spki', format:'der'});
  check(result.asymmetricKeyType === 'ed25519' && decoded.toString('base64url') === key && decoded.length === 44);
  return result;
}
function cluster(keys) {
  check(keys.nas !== keys.imac, '两台机器不能共用同一把密钥');
  for (const node of instances) parseKey(keys[node]);
  return crypto.createHash('sha256').update('gp-writer-v1/' + keys.nas + '/' + keys.imac).digest('hex');
}
function seal(payload, key) {
  const body = Buffer.from(JSON.stringify(payload));
  return body.toString('base64url') + '.' + crypto.sign(null,body,key).toString('base64url');
}
function unseal(message, keyOf) {
  check(typeof message === 'string' && message.length < 8192 && /^[\w-]+\.[\w-]+$/.test(message));
  const [body, sig] = message.split('.').map(s=>Buffer.from(s,'base64url'));
  const obj = JSON.parse(body.toString());
  check(crypto.verify(null, body, parseKey(keyOf(obj)), sig), '交接签名校验失败');
  return obj;
}
function inspect(dir, instance) {
  const txt = fs.readFileSync(path.join(dir, 'writer.json'), 'utf8');
  const s = unseal(txt, v=>v.keys[instance]);
  check(s.kind === 'gp-state-v1' && s.instance === instance && s.cluster === cluster(s.keys));
  check(instances.includes(s.holder) && Number.isSafeInteger(s.epoch) && s.epoch > 0);
  return s;
}
function status(data, instance, dir=stateDir(), mandatory=required(data)) {
  if (!mandatory) return { required:false, valid:true, owns:true };
  try {
    const s = inspect(dir, instance);
    const pin = fs.readFileSync(path.join(data,'switch','writer-required'),'utf8').trim();
    check(pin === instance + '/' + s.cluster, '节点或集群标识不符');
    const witness=require('./witness').localStatus(s,data,dir);
    return {required:true, valid:true, instance, cluster:s.cluster, holder:s.holder, epoch:s.epoch,
      owns:s.holder===instance && (witness?.mode!=='enforce' || witness.leased), job:s.job, digest:s.digest,
      ...(witness ? {witness} : {})};
  } catch {
    return {required:true,valid:false,owns:false};
  }
}
function assertPair(source, target, from) {
  check(source?.required && source.valid && target?.required && target.valid
    && source.instance === from && target.instance === other(from)
    && source.owns === true && target.owns === false && source.holder === from && target.holder === from
    && source.cluster === target.cluster && /^[a-f0-9]{64}$/.test(source.cluster)
    && Number.isSafeInteger(source.epoch) && source.epoch === target.epoch
    && source.digest === target.digest && source.job === target.job, '两端写入许可、代次或角色不一致，已停止切换');
  if ([source,target].some(node=>node.witness?.mode==='enforce')) {
    check(source.witness?.mode==='enforce' && target.witness?.mode==='enforce' && source.witness.leased
      && source.witness.id===target.witness.id && [source,target].every(n=>n.witness.reachable!==false
        && n.witness.match!==false && !n.witness.fenced), '主备仲裁绑定不同或缺少有效授权');
  }
  return source.epoch;
}
function validateTransfer(t) {
  check(t.kind === 'gp-transfer-v1' && t.target === other(t.source)
    && /^sw-[a-z0-9-]{1,55}$/.test(t.job) && /^[0-9a-f]{64}$/.test(t.digest)
    && Number.isSafeInteger(t.epoch) && t.epoch>1, '交接凭证格式不正确');
}
function transact(options, op) {
  const {dir=root(), instance, data} = options;
  const peer = other(instance);
  const pem = path.join(dir,'host.pem');
  const states = path.join(dir,'state');
  const file = path.join(states, 'writer.json');
  const pin = path.join(data,'switch','writer-required');
  const lock = path.join(dir,'writer.lock');
  fs.mkdirSync(dir, {recursive:true,mode:0o700});
  fs.mkdirSync(lock,{mode:0o700});
  try {
    if (op === 'key' && !fs.existsSync(pem)) {
      check(!fs.existsSync(file) && !fs.existsSync(pin),'已有授权，不得重新生成私钥');
      const {privateKey} = crypto.generateKeyPairSync('ed25519');
      persist(pem,privateKey.export({type:'pkcs8',format:'pem'}));
    }
    const key = crypto.createPrivateKey(fs.readFileSync(pem));
    const pub = publicPart(key);
    if (op === 'key') return {publicKey:pub};
    const write = s=>persist(file,seal(s,key));
    const role = JSON.parse(fs.readFileSync(path.join(data,'switch','role.json'),'utf8'));
    check(role.instance===instance, '节点身份不符');
    if (op === 'enroll') {
      const keys = {[instance]:pub, [peer]:options.peerKey};
      const id = cluster(keys);
      const holder = options.holder;
      check(instances.includes(holder) && role.role === (holder === instance?'active':'standby'), '初始化角色不符');
      if (fs.existsSync(file)) {
        const s = inspect(states,instance);
        check(s.cluster===id && s.epoch===1 && s.holder===holder,'不能覆盖现有授权');
      } else {
        check(!fs.existsSync(pin), '节点已注册，禁止重置');
        write({kind:'gp-state-v1',instance,keys,cluster:id,holder,epoch:1,job:'',digest:''});
      }
      if (fs.existsSync(pin)) check(fs.readFileSync(pin,'utf8').trim()===instance+'/'+id);
      else persist(pin,instance+'/'+id+'\n');
      return status(data,instance,states,true);
    }
    const s = inspect(states,instance);
    check(s.keys[instance]===pub && status(data,instance,states,true).valid, '主机密钥或集群标识不符');
    const witness=require('./witness');
    if (op==='attach') {
      const policy=witness.verifyPolicy(options.policy,s);
      if (options.expected) check(witness.same(options.expected,s),'预检后主机代次已变化，停止接入');
      check(!s.witness || s.witness.mode==='shadow' || witness.pin(s.witness)===witness.pin(policy),
        '不可覆盖已强制执行的仲裁绑定');
      if (policy.mode==='enforce') {
        check(role.role==='standby' && options.stopped?.()===true,'强制接入前须确认应用、隧道均已停止并降为备机');
        persist(witness.marker(data),instance+'/'+witness.pin(policy)+'\n');
      }
      write({...s,witness:policy});
      return status(data,instance,states,true);
    }
    const policy=witness.policyFor(s,data);
    // 仅允许在宿主机解除指定的观察绑定。绝不清除强制标记、改变代次或回放旧 writer.json。
    if (op==='detach-shadow') {
      check(policy?.mode==='shadow' && witness.pin(policy)===options.policyHash
        && role.role===(s.holder===instance?'active':'standby'),'观察绑定或角色已变化，拒绝解除');
      const {witness:previous,...next}=s;
      write(next);
      return status(data,instance,states,true);
    }
    function installLease(next, token, opName) {
      const lease=witness.lease(token,policy,next);
      check(lease.op===opName,'仲裁许可类型不符');
      if (opName==='renew') {
        const prev=witness.localStatus(s,data,states);
        check(!prev.leased || lease.at>=prev.issued,'拒绝旧的续租响应');
      }
      persist(path.join(states,'witness.lease'),token);
    }
    if (op==='renew') {
      check(policy && s.holder===instance,'当前主机不可续租');
      installLease(s,options.token,'renew');
      return status(data,instance,states,true);
    }
    check(role.role==='standby','交接要求两端均处于备机状态');
    if (op==='takeover' || op==='rejoin') {
      check(policy?.mode==='enforce','必须启用独立仲裁');
      const result=witness.freshReply(options.token,policy,options.query);
      const next={...s,...witness.tuple(result)};
      if (op==='rejoin') {
        check(result.node===instance && result.op==='probe' && result.holder===peer && result.epoch>s.epoch
          && options.stopped?.()===true,'重新加入需确认本机停写以及新主代次');
      } else {
        check(policy.fenceKey && s.holder===peer && result.holder===instance && result.epoch===s.epoch+1
          && result.job===options.job && result.digest===options.digest
          && options.verify?.(result.digest)===true, '接管快照、任务或代次不符');
        installLease(next,options.token,'takeover');
      }
      write(next);
      return status(data,instance,states,true);
    }
    if (op === 'release') {
      const t = {kind:'gp-transfer-v1',cluster:s.cluster,source:instance,target:peer,
        epoch:options.epoch+1, job:options.job, digest:options.digest};
      validateTransfer(t);
      const retry = s.epoch===t.epoch && s.holder===peer && s.job===t.job && s.digest===t.digest;
      check(retry || (s.holder===instance && s.epoch===options.epoch),'无权转移写入许可');
      check(options.stopped?.()===true,'源端应用或隧道停机未确认');
      if (!retry) write({...s,holder:peer,epoch:t.epoch,job:t.job,digest:t.digest});
      // 两次检查之间有人重启时，不向目标交付可用签名。停止后可原任务重试。
      check(options.stopped()===true,'撤销旧许可后进程状态发生变化，保留停写状态');
      return {receipt:seal(t,key)};
    }
    check(op==='accept','未知交接命令');
    const t = unseal(options.receipt,()=>s.keys[peer]);
    validateTransfer(t);
    check(t.cluster===s.cluster && t.target===instance && t.source===peer && t.job===options.job
      && t.digest===options.digest && t.epoch===s.epoch+1 && s.holder===peer, '交接凭证不匹配或已使用');
    check(options.verify?.(t.digest)===true, '交接库与冻结快照不符');
    const next={...s,holder:instance,epoch:t.epoch,job:t.job,digest:t.digest};
    if (policy?.mode==='enforce') installLease(next,options.token,'handoff');
    write(next);
    return status(data,instance,states,true);
  } finally { fs.rmdirSync(lock); }
}
module.exports = { required, root, stateDir, status, assertPair, transact, inspect,
  check, other, persist, publicPart, parseKey, cluster, seal, unseal, validateTransfer };
