'use strict';
// 只在 NAS 宿主机管理这一份观察容器。业务代码不接收 Docker 地址、容器名、命令行或密钥。
// iMac 通过绑定过的策略只读核对。Windows 沿用已有的部署 SSH 到 NAS 执行同一模块。
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {setTimeout:wait}=require('node:timers/promises');
const a=require('./writer-authority');
const w=require('./witness');
const home='/data/.gp-witness';
const name='gp-witness';
const actions=['start','stop','restart'];
const docker=async args=>(await promisify(execFile)('/data/docker/docker',args,
  {encoding:'utf8',timeout:20000,maxBuffer:262144,windowsHide:true,env:{PATH:'/data/docker:/usr/bin:/bin',HOME:'/nonexistent'}})).stdout;
const fail=(message,status=409)=>Object.assign(new Error(message),{status});
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const timestamp=t=>Number.isSafeInteger(t) && t>0 ? t : 0;
const phase=v=>['created','running','exited','restarting','paused','dead'].includes(v) ? v : 'unknown';
function checkContainer(info,registration,p,rehearse=false) {
  const suffix=rehearse?'-rehearsal':'';
  const {Config:c,HostConfig:h,State:state}=info;
  const pin=w.pin(p);
  a.check(p.nasDocker && p.mode==='shadow' && !p.fenceKey && registration.pin===pin
    && w.validHash(registration.id) && info.Id===registration.id && info.Name==='/'+name+suffix
    && /^sha256:[a-f0-9]{64}$/.test(registration.image) && info.Image===registration.image
    && c.Labels?.['io.gp.witness.shadow']===pin && c.User==='17431:17431'
    && !h.Privileged && h.ReadonlyRootfs && h.CapDrop?.includes('ALL') && !h.CapAdd?.length
    && h.SecurityOpt?.some(x=>/^no-new-privileges(?:=true)?$/.test(x))
    && h.NetworkMode==='bridge' && h.RestartPolicy?.Name===(rehearse?'no':'unless-stopped')
    && info.Mounts.length===2 && ['state','tls'].every(f=>info.Mounts.some(m=>
      m.Source===home+suffix+'/'+f && m.Destination==='/'+f && m.Type==='bind' && m.RW===(f==='state'))),
    '容器登记、权限或策略不一致');
  const status=phase(state.Status);
  const usable=!state.Paused && !state.Restarting && !state.Dead;
  const ops=usable && status==='running' && state.Running ? ['restart','stop']
    : usable && ['created','exited'].includes(status) && !state.Running ? ['start'] : [];
  const health=state.Health?.Status;
  return {status,health:['healthy','starting','unhealthy'].includes(health)?health:'',
    started:timestamp(Date.parse(state.StartedAt)),restarts:Math.max(0,Number(info.RestartCount)||0),
    revision:w.sha(JSON.stringify([pin,info.Id,status,state.StartedAt,state.FinishedAt,info.RestartCount])),
    actions:ops};
}
function view(p,s,r,now) {
  const summary={reachable:true,match:w.same(s,r),epoch:r.epoch,holder:r.holder,
    until:timestamp(r.until),fenced:Boolean(r.fenced),observedAt:timestamp(r.at)};
  if (!p.nasDocker) return summary;
  const stamp=timestamp(r.telemetry?.registered), agents={};
  for (const node of ['nas','imac']) {
    const entry=r.telemetry?.agents?.[node];
    const at=timestamp(entry?.at);
    if (!at) { agents[node]={at:0,online:false}; continue; }
    const role=['active','standby'].includes(entry.role)?entry.role:'unknown';
    agents[node]={at,online:now-at<w.TTL && at<=now+w.SKEW,role,
      aligned:entry.match===true && entry.epoch===s.epoch && role===(s.holder===node?'active':'standby'),
      offset:Number.isSafeInteger(entry.offset)?entry.offset:null,
      epoch:timestamp(entry.epoch),copyAt:timestamp(entry.copyAt),
      identical:typeof entry.identical==='boolean'?entry.identical:null};
  }
  return {...summary,agents,registered:stamp,fresh:Boolean(stamp && stamp<=now+w.SKEW && now-stamp<=p.maxAge)};
}
function create({data,states=a.stateDir(),instance=process.env.GP_INSTANCE,run=docker,
  base=home,transport,host=process.platform==='linux' && path.resolve(__dirname,'../../..')==='/data'}={}) {
  function binding() {
    if (!['nas','imac'].includes(instance) || !a.required(data)) return null;
    const local=a.status(data,instance,states,true);
    if (!local.valid) throw fail('未通过本机写入许可核验');
    const s=a.inspect(states,instance);
    const p=w.policyFor(s,data);
    if (!p) return null;
    const role=read(path.join(data,'switch','role.json'));
    return {p,s,canInspect:!!(p.nasDocker && host && instance==='nas'),
      stable:role.instance===instance && role.role===(s.holder===instance?'active':'standby')};
  }
  async function inspect(p,s) {
    const file=path.join(base,'control.json');
    const st=fs.lstatSync(file);
    a.check(st.isFile() && st.size<4096 && (!host || process.platform!=='linux' || (st.uid===process.getuid() && !(st.mode&0o022))));
    const record=read(file);
    a.check(w.validHash(record.id) && record.pin===w.pin(p));
    const output=await run(['container','inspect',record.id]);
    const container=checkContainer(JSON.parse(output)[0],record,p,base===home+'-rehearsal');
    container.revision=w.sha(JSON.stringify([container.revision,w.tuple(s)]));
    return {container,id:record.id};
  }
  async function status() {
    const config=binding();
    if (!config) return {configured:false,at:Date.now()};
    const {p,s,canInspect,stable}=config;
    const [info,result]=await Promise.all([
      canInspect ? inspect(p,s).catch(()=>null):null,w.observe(p,s,transport).catch(()=>null)
    ]);
    const now=Date.now();
    const container=info?.container || null;
    if (container && !stable) container.actions=[];
    return {configured:true,at:now,mode:p.mode,placement:p.nasDocker?'nas-docker':'external',
      instance:s.instance,holder:s.holder,epoch:s.epoch,stable,maxAge:p.maxAge,
      autoCapable:p.mode==='enforce' && !!p.fenceKey,
      certUntil:p.nasDocker ? timestamp(Date.parse(new crypto.X509Certificate(p.nasDocker).validTo)):0,
      check:result ? view(p,s,result,now) : {reachable:false},canInspect,container};
  }
  async function execute(op,revision) {
    if (!actions.includes(op) || !w.validHash(revision)) throw fail('无效的仲裁操作或状态标记',400);
    const lock=path.join(base,'control.lock');
    if (!binding()?.canInspect) throw fail('只能管理已绑定的 NAS 观察容器');
    try { fs.mkdirSync(lock,{mode:0o700}); } catch { throw fail('控制锁不可用，请核对是否存在未完成操作'); }
    try {
      const {p,s,canInspect,stable}=binding() || {};
      if (!stable || !canInspect) throw fail('主备角色或绑定已变化，请重新核对');
      const current=await inspect(p,s);
      if (revision!==current.container.revision || !current.container.actions.includes(op))
        throw fail('容器状态已变化，请刷新后操作');
      const args=op==='start' ? [op] : [op,'--time','12'];
      await run(['container',...args,current.id]);
      if (op!=='stop') {
        // Docker 的 running 早于 Node 的 listen。确认新鲜签名后再对外报告成功。
        const started=performance.now();
        let ready=false;
        for (const pause of [120,220,400,600,900,1200,1600,1800]) {
          await wait(pause);
          const result=await w.observe(p,s,transport).catch(()=>null);
          if (result && !result.fenced && w.same(result,s)) { ready=true; break; }
          if (performance.now()-started>7000) break;
        }
        if (!ready) throw fail('容器启动后未通过签名或代次核验，请检查状态',503);
      }
      const after=await inspect(p,s);
      if (after.container.status!==(op==='stop'?'exited':'running') || after.container.revision===revision)
        throw fail('容器状态未确认，请刷新核对',503);
      return {ok:true,action:op,status:after.container.status};
    } catch (e) {
      if (e.status) throw e;
      throw fail('未确认容器或操作结果，请核验 NAS 上的登记和日志',503);
    } finally { fs.rmdirSync(lock); }
  }
  return {status,execute};
}
module.exports={create,actions,checkContainer,view};
