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
  const claims=await Promise.all([1,2].map(()=>post('/pair',{token})));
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
  const demo={browser:'iPhone Safari',completed:false,declared:true,ua:'never-store',manual:{watch:'private text'},events:{touch:true}};
  assert.equal((await post('/__qa/report',demo,cookie)).status,200);
  assert.equal(reports[0].realDevice,'尚未确认');
  assert.equal(reports[0].readyForReview,false);
  assert.doesNotMatch(JSON.stringify(reports),/never-store|private text|gp_sid/);
  assert.equal((await post('/__qa/report',{...demo,completed:true},cookie)).status,200);
  assert.equal((await get('/api/portfolio')).status,403);
  assert.equal((await post('/pair',{token})).status,403);
});
