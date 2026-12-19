// 归档到单文件离线报告。只包含解释结果所需的汇总和窗口，无需行情缓存或服务端。
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {verifyArchive,read} from './stock-trend-archive.mjs';
import {digest} from './stock-comparison-data.mjs';

const file=new URL('../../docs/verification/stock-trend-20261219.html',import.meta.url);
const template=new URL('./stock-trend-report.template.html',import.meta.url);
const arms=['control','multi','breadth','trend'];
const fields=(v,names)=>Object.fromEntries(names.map(k=>[k,v[k]]));
const pack=fn=>Object.fromEntries(arms.map(k=>[k,fn(k)]));
const cohorts={
  nine:['原九组','G3–G5，已检视的诊断样本。用于解释前次滚动验证。'],
  fresh:['新股票 · 近期','G15–G17，策略封存后取数的 120 只股票。与原九组同日期，检验换股票后的表现。'],
  prior:['其他近期组','G6–G8、G12–G14，共 18 组。已用于开发或查看过表现。'],
  extension:['新股票 · 2020–2023','G20–G22，2020 年中报所列沪市股票。已查看过同日期开发池，另取 120 只股票。'],
  past:['早期 · 2014–2017','G18–G19，另选的 80 只股票和更早时期。停牌及换股较多，资料不完整时结果含估值。'],
  early:['早期 · 2017–2020','G10–G11，历史开发样本。保留历史退市和持仓缺价。'],
  large:['大盘股','G9，36 只股票。只有三个 250 日区间。'],
  development:['开发池 · 近期','G1–G2，含最初收益为 14.71% 的旧案例。这里统一使用含分红和成本的口径。'],
  gap:['开发池 · 2020–2023','G0，使用后来名单回看早期行情，有存续偏差。'],
};
function compact(x,records){
  const y=fields(x,['pct','mdd','sells','missingDays','haltedAt','excess','passed','issues','audit','averageExposurePct']);
  const v=x.review;
  y.review={...fields(v,['complete','stressMdd','maxWeight','conflicts']),details:v.details.map(e=>({
    ...e,source:records.find(t=>t.secid===e.secid&&t.start===e.first&&t.last===e.last&&t.resume===e.resume)?.source||'eastmoney'
  }))};
  return y;
}
export function reportData(){
  const result=verifyArchive(),scopes={};
  for(const [key,[name,description]]of Object.entries(cohorts)){
    const {groups,summary}=result.cohorts[key],rows=[];
    for(const g of groups){
      const source=result.data[g],m=source.meta;
      const records=[...m.records,...m.sse,...m.sz];
      for(const r of source.rows){
        const windows=r.windows.map(w=>({...fields(w,['days','index','from','to']),...pack(k=>compact(w[k],records))}));
        const annual=pack(k=>compact(r.annual[k],records));
        rows.push({...fields(r,['g','w','from','to','validation','index','count','universe','events']),annual,windows});
      }
    }
    assert.equal(rows.length,groups.length*3);
    scopes[key]={name,description,groups,from:rows[0].from,to:rows.at(-1).to,rows,summary};
  }
  return {scopes,version:result.version,hash:digest(result),minute:result.minute,plan:read('-plan').recordedAt,
    settings:read('-budget-plan').settings};
}
export function renderReport(){
  const json=JSON.stringify(reportData()).replaceAll('<','\\u003c').replaceAll('>','\\u003e').replaceAll('&','\\u0026');
  return readFileSync(template,'utf8').replace(/\r\n/g,'\n').replace('@@REPORT@@',()=>json);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const html=renderReport();
  if(process.argv[2]==='--build')writeFileSync(file,html);
  assert.equal(digest(readFileSync(file,'utf8').replace(/\r\n/g,'\n')),digest(html));
  console.log('离线报告',digest(html));
}
