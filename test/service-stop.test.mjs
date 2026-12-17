import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { onServiceStop } from '../src/lib/service-stop.js';

function fixture(deadlineMs=500) {
  const log=[];
  const proc=Object.assign(new EventEmitter(),{exit:n=>log.push('exit '+n)});
  const server={close(cb){log.push('close');this.drained=cb},closeAllConnections(){log.push('disconnect')}};
  const detach=onServiceStop(server,{proc,deadlineMs,onStop:()=>log.push('stop'),finish:()=>log.push('flush')});
  return {proc,log,server,detach};
}

test('SIGTERM 停止接收连接，在途响应结束后保存一次，重复信号不重复退出',()=>{
  const {proc,log,server}=fixture();
  proc.emit('SIGTERM');
  proc.emit('SIGINT');
  assert.deepEqual(log,['stop','close']);
  server.drained();
  server.drained();
  assert.deepEqual(log,['stop','close','flush','exit 0']);
  assert.equal(proc.listenerCount('SIGTERM'),0);
});

test('长连接超时主动关闭，未超时时不提前断开',async()=>{
  const {proc,log,server}=fixture(15);
  proc.emit('SIGINT');
  assert.deepEqual(log,['stop','close']);
  await delay(35);
  server.drained();
  assert.deepEqual(log,['stop','close','disconnect','flush','exit 0']);
});

test('冷备转为主机时，停用原健康检查端口的停机监听器',()=>{
  const {proc,detach,log}=fixture();
  detach();
  proc.emit('SIGINT');
  proc.emit('SIGTERM');
  assert.deepEqual(log,[]);
});
