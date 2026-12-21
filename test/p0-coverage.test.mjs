import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {startApp, bootstrapAdmin, makeUser} from './helpers/app.mjs';
import A from '../src/services/paper-automation.js';

function stub() {
  const Native = Date, now = Date.parse('2026-12-17T10:00:00+08:00');
  global.Date = class extends Native {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const every = setInterval;
  global.setInterval = (f, ms, ...args) => every(f, ms === 60000 ? 1200 : ms, ...args);
  global.fetch = async url => {
    if (!String(url).includes('/api/qt/ulist.np/get')) throw new Error('offline test');
    const ids = new URL(url).searchParams.get('secids').split(',');
    console.log('fixture-quotes', ...ids);
    return Response.json({data:{diff:ids.map(id => ({
      f13:1, f12:id.slice(2), f14:'样本', f2:10, f3:2.04, f4:.2, f5:30000, f6:30000000,
      f15:10, f16:9.8, f17:9.9, f18:9.8, f124:(id === '1.600000' ? now - 86400000 : now)/1000
    }))}});
  };
}
const env = { NODE_OPTIONS: '--import=data:text/javascript;base64,'+Buffer.from('('+String(stub)+')()').toString('base64') };
const fakeUsers = n => Array.from({length:n},(_,i)=>makeUser({id:'sample'+(100+i),username:'sample'+(100+i)}));

for (const mode of ['sqlite','json']) test(mode + ' 自选修订号只随本户组合提交推进，旧写入被拒绝，模拟加资不干扰', async t => {
  const app=await startApp({mode,env});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const path='/api/portfolio';
  const post=(i,baseRev)=>c.post(path,{watchlist:[{secid:'1.60000'+i,code:'60000'+i,name:'样本'+i}],baseRev});
  const first=(await post(0)).body;
  const second=(await post(1,first.rev)).body;
  assert.ok(second.rev > first.rev);
  assert.equal((await post(2,first.rev)).body.conflict,true);
  const cmd={amount:1000,onlyTraded:false,batchId:'test-single'};
  assert.equal((await c.post('/api/admin/paper/inject',cmd)).body.users,1);
  const saved=(await c.get(path)).body;
  assert.equal(saved.rev,second.rev);
  assert.equal(saved.watchlist[0].secid,'1.600001');
});

test('202 户全部加资，重试不重复，全部与仅有交易记录的范围独立', async t=>{
  const app=await startApp({env});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const users=JSON.parse(app.readData('users.json'));
  users.users.push(...fakeUsers(201));
  writeFileSync(join(app.dataDir,'users.json'),JSON.stringify(users));
  const cmd={amount:1000,onlyTraded:false,batchId:'test-full'};
  const path='/api/admin/paper/inject';
  const r=await c.post(path,cmd);
  assert.equal(r.body.users,202);
  assert.equal(r.body.total,202000);
  assert.equal((await c.post(path,cmd)).body.duplicate,true);
  assert.equal((await c.post(path,{...cmd,onlyTraded:true,batchId:'traded'})).body.users,0);
  for (const u of users.users) {
    const a=JSON.parse(app.readData('userdata/'+u.id+'.extras.json')).paper;
    assert.equal(a.capital.injected,1000);
  }
});

test('云预警覆盖尾户及单户第 61 个标的，过时报价不能成交，有效委托正常撮合', async t=>{
  const users=fakeUsers(64);
  const app=await startApp({seed:{users},env});
  t.after(()=>app.stop());
  const dir=join(app.dataDir,'userdata');
  mkdirSync(dir,{recursive:true});
  const at=Date.parse('2026-12-17T09:59:00+08:00');
  for (let i=0;i<users.length;i++) {
    const ids=i===0 ? Array.from({length:65},(_,j)=>600300+j) : [600100+i];
    const items=ids.map(v=>({id:'a'+v,kind:'price',secid:'1.'+v,value:15,op:'above',active:true}));
    const orders=[600000,600001].map(n=>A.newOrder({secid:'1.'+n,code:String(n),name:'样本',side:'buy',shares:100,limitPrice:10.1,at}));
    const paper={cash:1000000,initial:1000000,positions:{},orders};
    writeFileSync(join(dir,users[i].id+'.extras.json'),JSON.stringify({alerts:{enabled:true,items},...(i===0?{paper}:{})}));
  }
  const read=()=>JSON.parse(readFileSync(join(dir,users[0].id+'.extras.json'),'utf8')).paper;
  for(let i=0;i<60;i++) {
    await new Promise(r=>setTimeout(r,100));
    if(read().trades?.length && app.logs().includes('1.600163') && app.logs().includes('1.600364')) break;
  }
  assert.deepEqual(read().trades.map(t=>t.secid),['1.600001']);
  assert.equal(read().orders.find(o=>o.secid==='1.600000').status,'pending');
  for (const id of ['1.600163','1.600364']) assert.ok(app.logs().includes(id),id);
});

test('预览不改变现金，名单变化拦截，未完批次按个人流水续跑且限制管理员权限', async t=>{
  const app=await startApp({env:{...env, ALLOW_REGISTER:'1'}});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const path='/api/admin/paper/inject';
  // 新注册首户默认为 admin。隔离实例明确设置一名超级管理员测试授权。
  const fixture=JSON.parse(app.readData('users.json'));
  fixture.users[0].role='super';
  writeFileSync(join(app.dataDir,'users.json'),JSON.stringify(fixture));
  const cmd={amount:1000,batchId:'recover-238'};
  const before=(await c.get('/api/paper')).body.cash;
  const preview=(await c.post(path,{...cmd,preview:true})).body;
  assert.equal(preview.users,1);
  assert.equal((await c.get('/api/paper')).body.cash,before);
  const other=app.client();
  const id=(await other.post('/api/auth/register',{username:'cashier',password:'testpass123'})).body.user.id;
  assert.equal((await other.get('/api/admin/tasks')).status,403);
  assert.equal((await c.post(path,{...cmd,signature:preview.signature})).status,409);
  assert.equal((await c.post('/api/admin/users/role',{id,role:'admin'})).status,200);
  assert.equal((await c.post('/api/admin/users/scopes',{id,scopes:['rules']})).status,200);
  assert.equal((await other.post(path,cmd)).status,403);
  assert.equal((await other.post('/api/admin/users/scopes',{id,scopes:['capital']})).status,403);
  assert.equal((await other.get('/api/admin/paper/quant')).status,200);
  const tasks=await other.get('/api/admin/tasks');
  assert.deepEqual(tasks.body.tasks.map(t=>t.key).sort(),
    ['alerts','archive','equity','push','quant','research','strategy','sweep','trendPool']);
  const {createHash}=await import('node:crypto');
  const key=createHash('sha256').update(cmd.batchId).digest('hex');
  const dir=join(app.dataDir,'paper-capital');
  mkdirSync(dir,{recursive:true});
  const targets=(await c.post(path,{...cmd,preview:true})).body.targets;
  const journal={targets,amount:1000,note:'',by:'testadmin',at:Date.now(),batchId:cmd.batchId,onlyTraded:false,done:[]};
  writeFileSync(join(dir,key+'.json'),JSON.stringify(journal));
  const userDir=join(app.dataDir,'userdata');
  mkdirSync(userDir,{recursive:true});
  const first=targets.find(x=>x.id!==id);
  writeFileSync(join(userDir,first.id+'.extras.json'),JSON.stringify({paper:{initial:before,cash:before+1000,
    capital:{injected:1000,events:[{at:journal.at,batchId:cmd.batchId,amount:1000}]}}}));
  writeFileSync(join(app.dataDir,'paper-config.json'),JSON.stringify({capitalBatches:[
    {batchId:cmd.batchId,amount:cmd.amount,at:journal.at,users:0,total:0,pending:true}
  ]}));
  const progress=await c.get('/api/admin/paper/capital-details?batchId='+cmd.batchId);
  assert.deepEqual(progress.body.done,[first.id]);
  const saved=(await c.post(path,cmd)).body;
  assert.equal(saved.users,2);
  assert.equal(JSON.parse(app.readData('paper-config.json')).capitalBatches[0].pending,undefined);
  assert.equal((await c.get('/api/paper')).body.cash,before+1000);
  assert.equal((await other.get('/api/paper')).body.cash,before+1000);
  assert.equal((await c.get('/api/admin/paper/capital-details?batchId='+cmd.batchId)).body.done.length,2);
});

test('交易报价校验覆盖无时间、未来、前日、超时、午休和估值回退',()=>{
  const now=Date.parse('2026-12-17T13:00:10+08:00');
  const q={price:10,priceMode:'live',quoteDate:'2026-12-17',quoteAt:now};
  assert.ok(A.executableQuote(q,now,[]));
  for (const overrides of [{quoteAt:undefined},{quoteAt:now+1},{quoteAt:now-91000},{quoteAt:now-30000},
    {quoteDate:'2026-12-16'},{stale:true},{priceMode:'prevClose'}]) {
    assert.equal(A.executableQuote({...q,...overrides},now,[]),false);
  }
});

test('自选首批只取报价，超过 60 只仍完整返回，后台可查看报价质量',async t=>{
  const app=await startApp({env});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const ids=Array.from({length:66},(_,i)=>'1.'+(600300+i));
  const r=await c.get('/api/watchlist?phase=quotes&secids='+ids.join(','));
  assert.equal(r.status,200);
  assert.deepEqual(r.body.items.map(x=>x.quote.secid).sort(),ids);
  assert.ok(r.body.items.every(x=>!('advice' in x)));
  const stats=(await c.get('/api/admin/tasks')).body.quality;
  assert.ok(stats.some(x=>x.received>0 && x.requested===x.received && x.undated===0));
});

test('后台监控跳过重入，连续故障和恢复各记一次，超时可见',async t=>{
  const {createMonitor}=await import('../src/services/task-monitor.js');
  let time=1, finish;
  const m=createMonitor({mock:'测试任务'},()=>time);
  const pending=m.run('mock',()=>new Promise(resolve=>{ finish=resolve; }));
  await m.run('mock',()=>assert.fail('不应重入'));
  time+=160000;
  assert.equal(m.status().tasks[0].late,true);
  assert.equal(m.status().tasks[0].skips,1);
  t.mock.method(console,'error',()=>{});
  finish({ok:false});
  await pending;
  await m.run('mock',async()=>({ok:false}));
  assert.equal(m.status().events.length,1);
  assert.equal(m.status().tasks[0].failures,2);
  await m.run('mock',async()=>({ok:true}));
  assert.equal(m.status().tasks[0].failures,0);
  assert.equal(m.status().events[0].message,'已恢复');
});

for (const mode of ['sqlite','json']) test(mode+' 同步不同持仓时，陈旧快照不把另一台设备的新份额回写成旧值', async t=>{
  const app=await startApp({env,mode});
  t.after(()=>app.stop());
  const c=await bootstrapAdmin(app);
  const path='/api/portfolio';
  const holding=(shares,offset)=>({shares,cost:1,updatedAt:offset && Date.parse('2026-12-17T09:59:00+08:00')+offset});
  const first=(await c.post(path,{holdings:{'000001':holding(10,100),'000002':holding(20,100)}})).body;
  const baseRev=first.rev;
  await c.post(path,{baseRev,holdings:{'000001':holding(11,200),'000002':holding(20)}});
  await c.post(path,{baseRev,holdings:{'000001':holding(10),'000002':holding(22,300)}});
  const latest=(await c.get(path)).body;
  assert.equal(latest.holdings['000001'].shares,11);
  assert.equal(latest.holdings['000002'].shares,22);
});
