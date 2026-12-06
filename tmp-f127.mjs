(async()=>{
 const ids=['1.600519','0.000001','0.300750','1.601318','1.510300','0.159915','1.511880'];
 for(const id of ids){
  try{
   const r=await fetch('https://push2.eastmoney.com/api/qt/stock/get?secid='+id+'&fields=f57,f58,f127,f128&fltt=2',{headers:{'User-Agent':'Mozilla/5.0','Referer':'https://quote.eastmoney.com/'}});
   const j=await r.json();
   console.log(id, j && j.data && j.data.f58, '| industry:', j && j.data && j.data.f127, '| region:', j && j.data && j.data.f128);
  }catch(e){ console.log(id,'ERR',e.message); }
 }
})();
