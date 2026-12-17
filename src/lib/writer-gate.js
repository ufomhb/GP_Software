'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const authority = require('./writer-authority');
const { onServiceStop } = require('./service-stop');

// 重新加载 server.js 时只交接本进程刚拿到的一次随机挑战结果。恢复旧的磁盘
// 授权、回拨时钟或复制数据目录均不能在启动时跳过仲裁器的实时答复。
const witness = require('./witness');
let bootstrap = null;
function grantKey(g) { return JSON.stringify([g.cluster,g.instance,g.epoch,g.digest,g.job,strict(g) ? g.witness.id : null]); }
function strict(g) { return g?.witness?.mode==='enforce'; }

// 必须在加载业务模块之前运行。备机不打开 SQLite、不迁移、不刷新会话、不安排定时任务。
function gate({data, version, host, port, activate, onLoss=()=>process.exit(78)}) {
  if (!authority.required(data)) return {waiting:false, allowed:()=>true};
  const instance=process.env.GP_INSTANCE;
  const roleFile=path.join(data,'switch','role.json');
  const dbFile=path.join(data,'gp.sqlite');
  function check() {
    try {
      const role=JSON.parse(fs.readFileSync(roleFile,'utf8'));
      if (role.instance!==instance || !['active','standby'].includes(role.role)
          || process.env.STORE!=='sqlite' || !fs.statSync(dbFile).size) return null;
      const grant=authority.status(data,instance,authority.stateDir(),true);
      if (!grant.valid || (role.role==='active' && !grant.owns)) return null;
      return {role,grant};
    } catch { return null; }
  }

  const start = check();
  const proof=bootstrap;
  bootstrap=null;
  if (start?.role.role==='active' && (!strict(start.grant) || (proof?.key===grantKey(start.grant)
    && performance.now()-proof.at<5000 && proof.until>Date.now()+witness.GUARD))) {
    let valid=true, checked=performance.now(), deadline=start.grant.witness?.deadline;
    const key=grantKey(start.grant), wall=Date.now(), mono=performance.now();
    const enforced=strict(start.grant);
    function allowed(force=false) {
      if (valid && (force || performance.now()-checked>=100)) {
        const now=check();
        valid=now?.role.role==='active' && grantKey(now.grant)===key && strict(now.grant)===enforced;
        if (valid && enforced) deadline=now.grant.witness.deadline;
        checked=performance.now();
      }
      if (valid && enforced) {
        const t=Date.now();
        // 网络中断最多沿用当前租约。墙钟回退、虚拟机挂起或本机计时器漂移时先停写。
        if (t>=deadline || Math.abs((t-wall)-(performance.now()-mono))>witness.SKEW) valid=false;
      }
      return valid;
    }
    const watchdog=setInterval(()=>{if (!allowed(true)) { clearInterval(watchdog); onLoss(); }},500);
    watchdog.unref();
    return {waiting:false,allowed};
  }
  const server=http.createServer((req,res)=>{
    const status=check();
    const health=status?.role.role==='standby' && req.method==='GET' && req.url.split('?')[0]==='/api/health';
    res.writeHead(health?200:503,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close'});
    res.end(JSON.stringify(health ? {ok:true,version,time:new Date().toISOString(),instance,role:'standby',
      switchAt:Number(status.role.switchAt)||0,priority:Number(status.role.priority)||0}
      : {ok:false,error:'当前节点未取得写入许可'}));
  });
  let busy=false,stopped=false,retryAt=0;
  const poll=setInterval(async()=>{
    if (stopped || busy || performance.now()<retryAt) return;
    const next=check();
    if (next?.role.role!=='active') return;
    busy=true;
    try {
      if (strict(next.grant)) {
        const s=authority.inspect(authority.stateDir(),instance);
        const ack=await witness.confirm(witness.policyFor(s,data),s);
        const current=check();
        if (current?.role.role!=='active' || grantKey(current.grant)!==grantKey(next.grant)) return;
        bootstrap={key:grantKey(next.grant),at:performance.now(),until:ack.until};
      }
      if (stopped) return;
      clearInterval(poll);
      detachStop();
      server.close(activate);
      server.closeAllConnections();
    } catch { retryAt=performance.now()+2500; }
    finally { busy=false; }
  },500);
  const detachStop=onServiceStop(server,{onStop:()=>{stopped=true; clearInterval(poll);}});
  server.listen(port,host,()=>console.log('备机健康检查端口 '+host+':'+port+'，业务已锁定'));
  return {waiting:true,allowed:()=>false};
}
module.exports={gate};
