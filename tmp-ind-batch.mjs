const q1='https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_F10_ORG_BASICINFO&columns=SECUCODE,SECURITY_NAME_ABBR,EM2016&filter='+encodeURIComponent('(SECUCODE in ("000001.SZ","600519.SH","300750.SZ"))')+'&pageNumber=1&pageSize=50';
(async()=>{
 try{const r=await fetch(q1,{headers:{'User-Agent':'Mozilla/5.0','Referer':'https://data.eastmoney.com/'}});const t=await r.text();console.log('batch',r.status,t.slice(0,600));}catch(e){console.log('batch ERR',e.message);}
})();
