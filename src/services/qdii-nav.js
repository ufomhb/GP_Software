'use strict';

// 与现有基金资料同源。整段读取可以避免分页途中刚好披露新净值造成的错位。
// 未取得合格的日序列才用既有 F10 分页接口。不拼接两条来源。
async function qdiiNav(code, count, getJson, fallback) {
  if (!/^\d{6}$/.test(code) || !Number.isInteger(count) || count < 1 || count > 1200)
    throw new Error('QDII 净值请求参数无效');
  let rows;
  try {
    const url = 'https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList?FCODE=' + code +
      '&pageIndex=1&pageSize=' + count + '&version=6.2.4&plat=Android&appType=ttjj&product=EFund&deviceid=globalpulse';
    const response = await getJson(url);
    rows = response?.Datas;
    if (Number(response?.ErrCode) !== 0 || !Array.isArray(rows) || rows.length < Math.min(20,count)
      || rows.some((r,i) => !/^20\d{2}-\d{2}-\d{2}$/.test(r.FSRQ) || !(Number(r.DWJZ)>0)
        || (i && r.FSRQ >= rows[i-1].FSRQ))) throw new Error('整段净值不完整');
  } catch (err) {
    if (!fallback) throw err;
    rows = await fallback(code, Math.ceil(count/20));
  }
  return rows.slice(0,count).reverse().map(r => ({ d:String(r.FSRQ || ''), c:r.DWJZ, pct:r.JZZZL }));
}
module.exports = { qdiiNav };
