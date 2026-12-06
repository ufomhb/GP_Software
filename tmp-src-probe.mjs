const BASE='http://127.0.0.1:8090';
(async()=>{
  const login = await fetch(BASE+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'superadmin',password:'Gp-Mub7FrPKyctw42'})});
  const sid = ((login.headers.getSetCookie()||[]).join('; ').match(/gp_sid=[^;]+/)||[''])[0];
  const r = await fetch(BASE+'/api/source/status',{headers:{Cookie:sid}});
  const d = await r.json();
  console.log('mode',d.mode,'degraded',d.degraded);
  for(const c of d.capabilities||[]){
    if(c.key!=='quotes') continue;
    console.log(c.key,'active=',c.active, 'order=',c.order.join(','));
    for(const p of c.providers) console.log('  ',p.key,p.state,p.error||'',p.latency||'');
  }
  const q = await fetch(BASE+'/api/quote?secid=0.000001',{headers:{Cookie:sid}}).catch(()=>null);
  if(q) console.log('quote', (await q.text()).slice(0,400));
})();
