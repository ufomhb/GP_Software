// 默认固定交易日和行情，不改生产逻辑，也不跳过真实的时间戳、T+1 及账本校验。
// 仅在交易时段复核时显式选择真实报价。此时缺价格、拒单都会导致检查失败。
// 只控制选定的下单用例。SQLite 与 JSON 一律在新建的临时目录运行。
export function orderStore() {
  const mode=process.env.GP_TEST_ORDER_STORE || 'json';
  if (!['json','sqlite'].includes(mode)) throw new Error('委托测试只支持 json 或 sqlite');
  return mode;
}

export function orderQuotes({fixed=false}={}) {
  if (!fixed && process.env.GP_TEST_LIVE_QUOTES==='1') {
    return { GP_PAPER_HOURS_DISABLE:'0', GP_PAPER_CLOCK:'' };
  }
  const clock = Date.parse('2026-12-17T10:00:00+08:00');
  const stub = `global.fetch=async url=>{
    if(!String(url).includes('/api/qt/ulist.np/get'))throw new Error('offline');
    const ids=new URL(url).searchParams.get('secids').split(',');
    const diff=ids.filter(id=>id==='1.600519').map(id=>({
      f13:1,f12:id.slice(2),f14:'样本',f2:100,f18:99,f5:30000,f6:300000000,
      f15:101,f16:98,f17:99,f3:1.01,f4:1,f124:${clock / 1000}
    }));
    return Response.json({data:{diff}});
  };`;
  return {
    GP_PAPER_HOURS_DISABLE:'0', GP_PAPER_CLOCK:String(clock),
    NODE_OPTIONS:'--import=data:text/javascript;base64,'+Buffer.from(stub).toString('base64')
  };
}
