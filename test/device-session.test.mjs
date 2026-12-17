import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deviceSession} from './manual/device-session.mjs';

test('手机临时入口拒绝公网与通配监听',async()=>{
  for(const host of ['0.0.0.0','8.8.8.8','::','localhost']) await assert.rejects(deviceSession({host}),/私有/);
  await assert.rejects(deviceSession({minutes:0}),/有效期/);
  await assert.rejects(deviceSession({minutes:1440}),/有效期/);
});

test('手机配对只可使用一次，不能取得后台凭证、改动账户或提交交易',async t=>{
  const reports=[];
  const s=await deviceSession({onReport:v=>reports.push(v)});
  t.after(s.close);
  const make=(url,opt)=>fetch(s.origin+url,{redirect:'error',...opt});
  const post=(p,data,cookie='',origin=s.origin)=>make(p,{method:'POST',headers:{
    origin,cookie,'Content-Type':'application/json'},body:JSON.stringify(data)});
  const token=new URL(s.links.iphone).hash.slice(1);
  assert.notEqual(token,new URL(s.links.android).hash.slice(1));
  assert.equal((await make('/')).status,403);
  assert.equal((await make('/api/portfolio')).status,403);
  assert.equal((await post('/pair',{token},'','https://other.invalid')).status,403);
  const claims=await Promise.all([1,2].map(()=>post('/pair',{token,automated:false})));
  assert.deepEqual(claims.map(r=>r.status).sort(),[200,403]);
  const ok=claims.find(r=>r.status===200);
  const raw=ok.headers.get('set-cookie'),cookie=raw.split(';')[0];
  assert.match(raw,/HttpOnly.*SameSite=Strict/);
  assert.doesNotMatch(raw,/gp_sid/);
  assert.deepEqual(await ok.json(),{slot:'iphone'});
  const get=p=>make(p,{headers:{cookie}});
  const page=await(await get('/')).text();
  assert.match(page,/device-check\.js/);
  assert.doesNotMatch(page,/serviceWorker.register|gp_sid/);
  const me=await(await get('/api/auth/me')).json();
  assert.equal(me.user.role,'user');
  const portfolio=await(await get('/api/portfolio')).json();
  assert.equal(portfolio.watchlist.length,12);
  for (const p of ['/api/admin/strategy','/admin.html','/api/source/config','/api/quotes?x=https%3A%2F%2Fexample.org','/api/auth/logout'])
    assert.equal((await get(p)).status,403);
  for (const p of ['/api/paper/trade','/api/auth/password','/api/portfolio','/api/admin/strategy/qdii/train'])
    assert.equal((await post(p,{},cookie)).status,403);
  const demo={browser:'iPhone Safari',automated:false,completed:false,declared:true,ua:'never-store',manual:{watch:'private text'},events:{touch:true}};
  assert.equal((await post('/__qa/report',demo,cookie)).status,200);
  assert.equal(reports[0].realDevice,'尚未确认');
  assert.equal(reports[0].readyForReview,false);
  assert.doesNotMatch(JSON.stringify(reports),/never-store|private text|gp_sid/);
  assert.equal((await post('/__qa/report',{...demo,completed:true},cookie)).status,200);
  assert.equal((await get('/api/portfolio')).status,403);
  assert.equal((await post('/pair',{token})).status,403);
});


test('浏览器自动化即使补齐所有人工项也不计入真机，未在配对时声明环境也不计入',async t=>{
  const reports=[];
  const s=await deviceSession({onReport:r=>reports.push(r)});
  t.after(s.close);
  const post=(url,data,cookie='')=>fetch(s.origin+url,{method:'POST',headers:{
    origin:s.origin,cookie,'Content-Type':'application/json'},body:JSON.stringify(data)});
  const checks='dashboard china global us commodities sectors funds strategy data fundwatch stockwatch paper'.split(' ')
    .map(view=>({view,width:390,readyMs:500,ok:true,overflow:0}));
  for(const [slot,automated] of [['iphone',true],['android',undefined]]) {
    const token=new URL(s.links[slot]).hash.slice(1);
    const claim=await post('/pair',{token,automated});
    const cookie=claim.headers.get('set-cookie').split(';')[0];
    const fakePass={automated:false,browser:slot==='iphone'?'iPhone Safari':'Android Chrome',
      completed:true,declared:true,checks,errors:0,
      events:Object.fromEntries('touch keyboard landscape portrait background swipe modal paper'.split(' ').map(k=>[k,true])),
      manual:Object.fromEntries('watch detail fund paper rotate resume'.split(' ').map(k=>[k,'pass']))};
    assert.deepEqual(await(await post('/__qa/report',fakePass,cookie)).json(),{ok:true,ready:false});
    assert.equal(reports.at(-1).automation,true);
    assert.match(reports.at(-1).realDevice,/禁止计入/);
  }
});
