const urls={
 emweb:'https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/PageAjax?code=SZ000001',
 dcweb:'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_F10_ORG_BASICINFO&columns=SECUCODE,SECURITY_NAME_ABBR,EM2016&filter=(SECUCODE%3D%22000001.SZ%22)&pageNumber=1&pageSize=1',
 push2alt:'https://push2.eastmoney.com/api/qt/stock/get?secid=0.000001&fields=f57,f58,f127,f128&fltt=2',
 sinaHy:'https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php',
 sinaNode:'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=5&sort=symbol&asc=1&node=new_jrhy&symbol=&_s_r_a=page',
};
(async()=>{for(const [k,u] of Object.entries(urls)){ try{const t0=Date.now();const r=await fetch(u,{headers:{'User-Agent':'Mozilla/5.0','Referer':'https://quote.eastmoney.com/'}});const txt=await r.text();console.log('==',k,r.status,Date.now()-t0+'ms',txt.slice(0,300).replace(/\s+/g,' '));}catch(e){console.log('==',k,'ERR',e.message,e.cause&&e.cause.code);}}})();
