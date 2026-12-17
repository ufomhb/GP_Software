'use strict';

// Docker 和 systemd 默认发送 SIGTERM。只应答健康检查的冷备也要主动处理信号。
// 先停止接收新连接，在途响应结束后再关闭数据库，长连接超过宽限时间再主动断开。
function onServiceStop(server, { onStop, finish, deadlineMs=3000, proc=process }={}) {
  let stopping=false, finished=false, timeout;
  function detach() {
    proc.off('SIGINT', stop);
    proc.off('SIGTERM', stop);
  }
  function drained() {
    if (finished) return;
    finished=true;
    clearTimeout(timeout);
    detach();
    let code=0;
    try { finish?.(); }
    catch (err) { console.error('服务停机保存失败',err.message); code=1; }
    proc.exit(code);
  }
  function stop() {
    if (stopping) return;
    stopping=true;
    onStop?.();
    timeout=setTimeout(()=>{
      try { server.closeAllConnections(); } finally { drained(); }
    },deadlineMs);
    server.close(drained);
  }
  proc.on('SIGINT',stop);
  proc.on('SIGTERM',stop);
  return detach;
}
module.exports={ onServiceStop };
