#!/usr/bin/env node
// 两个新浏览器上下文共用独立应用，交换先后顺序用 --android-first。只写临时演示自选。
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {startApp,bootstrapAdmin} from '../helpers/app.mjs';
import A from '../../src/services/paper-automation.js';

assert.ok(A.tradingSessionInfo(Date.now(),[]).open,'仅在开市时运行');
const sample=JSON.parse(readFileSync(new URL('../../scripts/fixtures/session-universe.json',import.meta.url)));
assert.equal(new Set(sample).size,200);
assert.ok(sample.every(x=>/^[01]\.\d{6}$/.test(x)));
const app=await startApp({mode:'sqlite',env:{GP_SWITCH_DISABLE:'1',GP_IMAC_DISABLE:'1',GP_ROLE_FILE:'',
  GP_PAPER_INDUSTRY_DISABLE:'0',GP_PAPER_HOURS_DISABLE:'0',GP_INSTANCE:'',GP_DATA_DIR:''}});
try {
  assert.match(app.base,/^http:\/\/127\.0\.0\.1:\d+$/);
  const admin=await bootstrapAdmin(app,'mobilebenchmark');
  const watchlist=sample.map(secid=>({secid,code:secid.slice(2),name:'抽测样本'}));
  const saved=await admin.post('/api/portfolio',{watchlist});
  assert.ok(saved.status===200&&!saved.body?.conflict);
  const script=fileURLToPath(new URL('verify-mobile-session.py',import.meta.url));
  await new Promise((resolve,reject)=>{
    const child=spawn(process.env.PYTHON||'python',['-B',script],{
      windowsHide:true,stdio:['pipe','inherit','inherit'],timeout:380000,env:{...process.env,PYTHONUTF8:'1'},
    });
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(new Error('设备模拟验收未通过')));
    child.stdin.once('error',reject);
    child.stdin.end(JSON.stringify({base:app.base,cookie:admin.cookie,firstCode:sample[0].slice(2),
      sampleSha256:createHash('sha256').update(JSON.stringify(sample)).digest('hex'),
      version:JSON.parse(readFileSync(new URL('../../package.json',import.meta.url))).version,
      androidFirst:process.argv.includes('--android-first')}));
  });
} finally {await app.stop();}
