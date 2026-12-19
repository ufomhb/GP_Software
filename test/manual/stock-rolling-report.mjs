// 仅从归档构建，可在没有行情缓存或网络的环境复核。--build 写入离线 HTML。
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const target = new URL('../../docs/verification/stock-rolling-20261219.html',import.meta.url);
const template = new URL('./stock-rolling-report.template.html',import.meta.url);
const read=(tag='')=>JSON.parse(readFileSync(new URL('stock-rolling'+tag+'-20261219.json',target)));
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const keys=['control','multi','enhanced'];
const map=f=>Object.fromEntries(keys.map(k=>[k,f(k)]));
const select=(row,names)=>Object.fromEntries(names.map(k=>[k,row[k]]));
const mean=a=>a.reduce((s,n)=>s+n,0)/a.length;
const rounded=n=>Math.round(n*1e6)/1e6;
const stats=rows=>map(k=>[rounded(mean(rows.map(r=>r[k].pct))),rounded(mean(rows.map(r=>r[k].mdd)))]);
const compact=r=>[r.pct,r.mdd,r.sells,r.missingDays,r.gaps?.map(g=>[g.secid.slice(2),g.first,g.last,g.days])||[]];
function rolling(v) {
  const {multi:a,enhanced:b}=v;
  const header=r=>select(r,['passed','wins','completed','meanExcess','issues']);
  const result=w=>({data:compact(w.candidate),excess:w.excess,passed:w.passed,issues:w.issues});
  const windows=a.windows.map((x,i)=>{
    const y=b.windows[i];
    assert.deepEqual(x.baseline,y.baseline);
    assert.equal(x.from,y.from);
    assert.equal(x.to,y.to);
    for(const w of [x,y]) {
      assert.equal(w.passed,!w.issues.length);
      assert.equal(w.passed,w.adequate && !w.candidate.haltedAt && w.excess>0 && w.candidate.mdd<=w.baseline.mdd);
    }
    return {from:x.from,to:x.to,days:x.days,control:compact(x.baseline),multi:result(x),enhanced:result(y)};
  });
  return {multi:header(a),enhanced:header(b),windows};
}

export function reportData() {
  const main=read(), extra=read('-extra'), audit=read('-attribution'), trials=read('-checks');
  const base=read('-plan'),challenge=read('-challenge'),capital=read('-capital');
  assert.equal(main.plan,hash(base));
  assert.equal(extra.plan,hash(challenge));
  assert.equal(challenge.base,main.plan);
  assert.equal(capital.base,main.plan);
  assert.equal(extra.replace,false);
  const legacy=main.diagnostic.summary.legacy;
  assert.deepEqual([legacy.passed,legacy.won,legacy.controlMissing],[1,16,6]);
  const first=main.additional,second=extra.second;
  const joined={summary:audit.fresh.summary,rows:[...first.rows,...second.rows]};
  const sets={
    diagnostic:[main.diagnostic,'原九组','G3–G5 · 原报告的 119 只股票。这批结果已用于诊断，不能当作独立检验。'],
    fresh:[joined,'新增 18 组','G6–G8 与 G12–G14 · 策略固定后另取 240 只股票。两批共享原九组的市场日期。'],
    first:[first,'新增一批','G6–G8 · 新增的前 120 只。行情急转时，低仓位会错过一部分上涨。'],
    second:[second,'新增二批','G12–G14 · 再取 120 只，未与第一批重复。用于检验提高试仓预算的候选。'],
    early:[extra.early,'早期六组','G10 与 G11 · 2017 年中报中先后披露的 74 只股票，按当时税费核算，保留后来停牌和退市的股票。'],
    large:[main.large,'大盘股','G9 · 36 只历史上证 50 样本，沿用旧档案中的股票和名称，属于已检查过的名单。'],
    development:[main.development,'开发期','G0–G2 · G0 复用 G1 名单的较早区间。开发期与其他样本有重叠，不能据此评估泛化。'],
  };
  const scopes={};
  for(const [name,[set,label,description]] of Object.entries(sets)) {
    const {rows,summary:s}=set;
    const checks=trials[name];
    const interval=checks?.intervals.find(i=>i.block===20);
    const annual=rows.map(r=>r.annual||r);
    const area={
      label,description,annual:s.annual,continuous:s.continuous,stability:s.stability||checks.stability,
      panel:s.panel,days:s.days,intervals:s.intervals,interval,
      roll:{multi:s.multi,enhanced:s.enhanced},extras:checks?.annual,
      amounts:map(k=>({bonus:annual.reduce((n,row)=>n+row[k].costs.bonusShares,0),
        count:annual.reduce((n,row)=>n+row[k].costs.distributions,0)})),
      rows:rows.map((r,i)=>({
        g:r.g,w:r.w,from:r.from,to:r.to,n:r.count??r.included,events:r.events,
        omitted:r.omitted.map(s=>s.slice(2)),annual:map(k=>compact(annual[i][k])),
        rolling:rolling(r.validation),
        ...(name==='diagnostic'?{before:rolling(r.original.validation),raw:map(k=>compact(r.original[k]))}:{}),
      })),scenarios:[],
    };
    const add=(label,data)=>area.scenarios.push([label,stats(data)]);
    if(name==='diagnostic'){
      area.before={multi:s.legacy,enhanced:s.replayed};
      add('复现上次 · 未补充分派，零滑点',rows.map(r=>r.original));
    }
    if(s.variants) {
      add('含分派 · 零滑点',rows.map(r=>r.variants.distributions));
      add('含分派 · 5 基点，无冲击',rows.map(r=>r.variants.slippage));
    }
    add('主检验 · 5 基点＋冲击限量',annual);
    if(s.variants)add('10 基点＋冲击限量',rows.map(r=>r.variants.stress10));
    add('15 基点＋冲击限量',rows.map(r=>r.stress||r.variants.stress15));
    if(['first','second','fresh','diagnostic'].includes(name)) {
      const source=[...extra.historicalNames.rows,...extra.first.rows,...extra.second.rows];
      const lookup=r=>source.find(v=>v.g===r.g&&v.w===r.w);
      if (name!=='diagnostic')add('另计双向过户费 0.001%',rows.map(r=>lookup(r).transfer));
      if (name==='diagnostic') {
        add('修订部分历史风险警示状态',rows.map(lookup));
        add('修订状态＋过户费 0.001%',rows.map(r=>lookup(r).transfer));
      }
      if (name==='second'||name==='fresh')add('修订司尔特风险警示日期',
        rows.map(r=>r.g===12 ? audit.fresh.summary.correction.rows.find(v=>v.w===r.w) : r.annual||r));
    }
    if (name==='early')add('改按近期卖出税率，过户费为零',rows.map(r=>r.fixedCosts));
    const sizing=capital.summary[name];
    if (sizing)area.sizing=Object.entries(sizing).map(([id,{results,roll}])=>({
      name:id==='discount'?'100 万 · 现金分红八折':(capital.scenarios[id][0]/10000).toLocaleString('en-US')+' 万',
      pairs:map(k=>[results[k].mean,results[k].drawdown]),limits:results.enhanced.limits,lot:results.enhanced.lot,
      fee:results.enhanced.feeBps,impact:results.enhanced.impactBps,passed:roll.enhanced.passed,
    }));
    if (name==='second'||name==='early')area.trial=set.trial;
    for(const k of ['enhanced','multi'])assert.equal(s[k].passed,area.rows.filter(r=>r.rolling[k].passed).length);
    scopes[name]=area;
  }
  const episode=audit.fresh.rows.find(r=>r.g===6&&r.w===0);
  return {scopes,episode:map(k=>episode[k].episode),minutes:trials.minutes,plan:main.plan,
    freeze:base.recordedAt,challenge:extra.plan};
}

export function renderReport() {
  const data=JSON.stringify(reportData()).replace(/</g,'\\u003c').replace(/&/g,'\\u0026');
  const source=readFileSync(template,'utf8').replace(/\r\n/g,'\n');
  assert.equal(source.split('@@DATA@@').length,2);
  return source.replace('@@DATA@@',()=>data);
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const html=renderReport();
  if(process.argv[2]==='--build')writeFileSync(target,html);
  assert.equal(hash(readFileSync(target,'utf8').replace(/\r\n/g,'\n')),hash(html),'报告与归档不同，检查数据后用 --build 重新生成');
  console.log('滚动报告已核对',hash(html));
}
