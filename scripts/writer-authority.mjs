// 只在宿主机本地或通过受信任的 SSH 执行。冷备上的 Web 应用没有签发密钥。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import authority from '../src/lib/writer-authority.js';
import host from '../src/lib/witness-host.js';
import witness from '../src/lib/witness.js';
import { inspect, sha256 } from './recovery-check.mjs';

const [op,instance,a,b,c] = process.argv.slice(2);
const data = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
const database = path.join(data,'gp.sqlite');
function stopped() {
  if (instance === 'nas' && process.platform === 'linux') {
    const p = spawnSync('systemctl',['show','-p','ActiveState','-p','MainPID','-p','LoadState',
      'gp-terminal.service','gp-tunnel.service'],{encoding:'utf8',timeout:8000});
    return p.status===0 && (p.stdout.match(/^LoadState=loaded$/gm)||[]).length===2
      && (p.stdout.match(/^ActiveState=inactive$/gm)||[]).length===2
      && (p.stdout.match(/^MainPID=0$/gm)||[]).length===2;
  }
  if (instance === 'imac' && process.platform === 'darwin') {
    const p = spawnSync('/usr/local/bin/docker',['inspect','-f','{{.State.Status}}','gp-terminal'],{encoding:'utf8',timeout:10000});
    const q = spawnSync('/usr/bin/pgrep',['-x','cloudflared'],{timeout:5000});
    return p.status===0 && p.stdout.trim()==='exited' && q.status===1;
  }
  return false;
}

function checkedDigest() {
  if (!fs.lstatSync(database).isFile() || ['-wal','-journal'].some(s=>fs.existsSync(database+s) && fs.statSync(database+s).size)) {
    throw new Error('交接库不是独立冻结文件');
  }
  const result=inspect(database);
  if (result.version<8 || !result.paper.embedded) throw new Error('缺少随库交易规则');
  return sha256(database);
}
try {
  if (!['nas','imac'].includes(instance)) throw new Error('未知节点');
  let result;
  if (op==='status') {
    result=authority.status(data,instance,authority.stateDir(),true);
    try {
      const cfg=JSON.parse(fs.readFileSync(path.join(data,'switch','config.json'),'utf8')).failover;
      result.peerUrl=String(cfg.peerLocalUrl||'');
      result.fresh=cfg.requireFreshData===true;
      const recent=JSON.parse(fs.readFileSync(path.join(data,'switch','agent-state.json'),'utf8'));
      result.peerHealth=Date.now()-recent.at<180000 ? recent.peerLocalHealthy : null;
    } catch { /* 新注册的节点可能尚未探测 */ }
    if (result.witness) {
      try {
        const {result:remote,state}=await host.probe({data,instance});
        result.witness.reachable=true;
        result.witness.match=witness.same(remote,state);
        result.witness.fenced=remote.fenced;
        result.witness.eligible=remote.eligible;
      } catch { result.witness.reachable=false; }
    }
  } else if (op==='attach' || op==='preflight') {
    const policy=JSON.parse(fs.readFileSync(a,'utf8'));
    if (op==='attach' && policy.mode==='enforce' && b!=='--confirm-stopped') throw new Error('请先停止应用和隧道并确认');
    result=await host.attach({data,instance,policy,stopped},op==='attach');
  } else if (op==='detach-shadow') {
    if (b!=='--confirm-detach-shadow' || !witness.validHash(a)) throw new Error('请核对观察策略指纹并明确确认解除观察绑定');
    result=authority.transact({data,instance,policyHash:a},'detach-shadow');
  } else if (op==='renew') {
    result=await host.renew({data,instance});
  } else if (op==='resume-takeover') {
    if (c!=='--confirm-stopped') throw new Error('续办需指定原始接管任务、快照摘要并确认已停写');
    result=await host.resumeTakeover({data,instance,job:a,digest:b,stopped,verify:hash=>checkedDigest()===hash});
  } else if (op==='rejoin') {
    result=await host.rejoin({data,instance,stopped});
  } else if (op==='digest') {
    result={digest:checkedDigest()};
  } else {
    const opts={data,instance};
    if (op==='enroll') Object.assign(opts,{holder:a,peerKey:b});
    if (op==='release') Object.assign(opts,{job:a,digest:b,epoch:Number(c),stopped});
    if (op==='accept') Object.assign(opts,{job:a,digest:b,receipt:c,verify:hash=>checkedDigest()===hash});
    result=op==='accept' ? await host.accept(opts) : authority.transact(opts,op);
  }
  console.log(JSON.stringify(result));
} catch (e) {
  console.error('写入许可操作失败', e.message);
  process.exitCode=1;
}
