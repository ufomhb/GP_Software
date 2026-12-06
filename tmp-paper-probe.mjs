const BASE='http://127.0.0.1:8090';
(async()=>{
  const login = await fetch(BASE+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'superadmin',password:'Gp-Mub7FrPKyctw42'})});
  console.log('login', login.status);
  const cookie = (login.headers.getSetCookie()||[]).join('; ');
  const sid = (cookie.match(/gp_sid=[^;]+/)||[''])[0];
  console.log('sid', sid.slice(0,20));
  const get=async(p)=>{const r=await fetch(BASE+p,{headers:{Cookie:sid}}); const t=await r.text(); return {status:r.status,body:t};};
  const paper = await get('/api/paper');
  try{ const d=JSON.parse(paper.body); console.log('positions', (d.positions||[]).map(p=>({code:p.code,name:p.name,industry:p.industry}))); console.log('analysis', JSON.stringify(d.analysis,null,1).slice(0,1500)); }catch(e){ console.log('paper body', paper.status, paper.body.slice(0,300)); }
  const rank = await get('/api/paper/ranking');
  try{ const d=JSON.parse(rank.body); console.log('rank items', (d.items||[]).map(x=>({u:x.username,week:x.weekPct,today:x.todayPct,total:x.total,pos:x.positionCount}))); }catch(e){ console.log('rank body', rank.status, rank.body.slice(0,300)); }
})();
