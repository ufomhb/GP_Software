// 在没有业务数据的只读 Linux 容器里复用原有盘中基准。默认只做断网启动验证。
// /lab 仅挂载按发布清单复制的代码、测试脚手架和本文件。/tmp 是独立 tmpfs。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { ROOT, startApp, bootstrapAdmin } from '../helpers/app.mjs';
import { profile } from '../../scripts/session-profile.mjs';
import paper from '../../src/services/paper-automation.js';

const live = process.argv[2] === '--live';
assert.ok(process.argv.length <= 3 && (!process.argv[2] || live || process.argv[2] === '--smoke'));
assert.ok(process.platform === 'linux' && process.getuid() !== 0 && ROOT === '/lab' &&
  process.cwd() === ROOT && os.tmpdir() === '/tmp' && fs.existsSync('/.dockerenv'));
for (const dir of ['/lab/data', '/state/witness.json', '/tls/service.key',
  '/var/run/docker.sock', '/run/gp-writer', '/data/gp', '/root/.ssh'])
  assert.ok(!fs.existsSync(dir), '测试容器需要与业务目录、密钥和容器管理接口隔离');
assert.ok(['GP_SWITCH_DISABLE','GP_IMAC_DISABLE','GP_NAS_DISABLE'].every(k=>process.env[k]==='1'));
assert.ok(!Object.keys(process.env).some(k=>/^GP_(?:WRITER|ROLE|REQUIRE|DATA|INSTANCE|WITNESS)/.test(k)));
const mounts=fs.readFileSync('/proc/self/mountinfo','utf8').trim().split('\n');
for (const p of ['/',ROOT]) assert.ok(mounts.some(s=>s.split(' ')[4]===p && s.split(' ')[5].split(',').includes('ro')));
assert.ok(mounts.some(s=>s.split(' ')[4]==='/tmp' && s.includes(' - tmpfs ')));
assert.ok(!fs.readdirSync('/tmp').length);
const limit=process.constrainedMemory();
assert.ok(limit>0 && limit<=512*1024*1024 && os.availableParallelism()===1);
const isolated={node:process.version,arch:process.arch,readOnly:true,nonRoot:true,tmpfs:true,
  memoryLimitMiB:limit/1048576,live,startedAt:new Date().toISOString()};

if (live) {
  // 只模拟一个用户。每档新建临时服务，冷缓存和热缓存各跑一次，禁止在休市时误记为盘中。
  assert.ok(paper.tradingSessionInfo(Date.now(),[]).open,'需要连续交易时段');
  const result=await profile([]);
  assert.ok(result.isolated && result.rounds.length===6 && result.rounds.every(r=>r.session));
  assert.ok(paper.tradingSessionInfo(Date.now(),[]).open);
  const report=JSON.stringify({...result,container:isolated});
  assert.ok(!/gp_sid|localhost|https?:|authorization|password|cookie|private.key|token_hash|email|phoneNumber|userId/i.test(report));
  console.log(report);
} else {
  assert.ok(Object.values(os.networkInterfaces()).flat().every(a=>a.internal),'启动检查使用 --network none');
  const app=await startApp({mode:'sqlite'});
  try {
    assert.match(app.base,/^http:\/\/127\.0\.0\.1:\d+$/);
    assert.match(app.work,/^\/tmp\/gp-test-[A-Za-z0-9]{6}$/);
    const client=await bootstrapAdmin(app,'offlinecheck',randomBytes(24).toString('hex'));
    const {status,body}=await client.get('/api/health');
    assert.ok(status===200 && body?.ok);
    console.log(JSON.stringify({...isolated,version:body.version,smoke:true}));
  } finally { await app.stop(); }
}
assert.deepEqual(fs.readdirSync('/tmp'),[]);
