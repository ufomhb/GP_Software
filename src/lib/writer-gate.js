'use strict';
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const authority = require('./writer-authority');
const { onServiceStop } = require('./service-stop');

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
  if (start?.role.role==='active') {
    // 交接前必须停掉源服务。检测到角色被单独修改或外部授权丢失也要终止后台作业。
    let valid=true, checked=performance.now();
    function allowed(force=false) {
      if (valid && (force || performance.now()-checked>=100)) {
        const now=check();
        valid=now?.role.role==='active' && now.grant.cluster===start.grant.cluster && now.grant.epoch===start.grant.epoch;
        checked=performance.now();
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
  const poll=setInterval(()=>{
    if (check()?.role.role!=='active') return;
    clearInterval(poll);
    detachStop();
    server.close(activate);
    server.closeAllConnections();
  },500);
  const detachStop=onServiceStop(server,{onStop:()=>clearInterval(poll)});
  server.listen(port,host,()=>console.log('备机健康检查端口 '+host+':'+port+'，业务已锁定'));
  return {waiting:true,allowed:()=>false};
}
module.exports={gate};
