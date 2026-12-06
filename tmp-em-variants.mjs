const base='https://push2.eastmoney.com/api/qt/';
const tests={
 'ulist-no-ut': base+'ulist.np/get?fltt=2&fields=f2,f12,f13,f14,f100&secids=0.000001',
 'ulist-ut': base+'ulist.np/get?ut=fa5fd1943c7b386f172d6893dbfba10b&fltt=2&fields=f2,f12,f13,f14,f100&secids=0.000001',
 'clist': 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=5&po=1&np=1&fltt=2&invt=2&fid=f3&fs=m:0+t:6&fields=f12,f14,f100',
 'stockget': base+'stock/get?secid=0.000001&fields=f57,f58,f127,f128&fltt=2',
};
(async()=>{for(const [k,u] of Object.entries(tests)){ try{const t0=Date.now();const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0','Referer':'https://quote.eastmoney.com/'}});const txt=await r.text();console.log('==',k,r.status,Date.now()-t0+'ms',txt.slice(0,260).replace(/\s+/g,' '));}catch(e){console.log('==',k,'ERR',e.message,e.cause&&e.cause.code);}}})();
