(async()=>{
 const url='https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f12,f13,f14,f100,f104,f105,f106&secids=0.000001,1.600519';
 try{
  const r=await fetch(url,{headers:{Referer:'https://quote.eastmoney.com/','User-Agent':'Mozilla/5.0'}});
  console.log('status',r.status);
  const t=await r.text(); console.log(t.slice(0,800));
 }catch(e){ console.log('ERR', e.message, e.cause && e.cause.message); }
})();
