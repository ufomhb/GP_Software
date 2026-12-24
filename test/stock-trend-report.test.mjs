import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM,VirtualConsole} from 'jsdom';
import {verifyArchive,read} from './manual/stock-trend-archive.mjs';
import {renderReport} from './manual/stock-trend-report.mjs';
import {verifyWindowsCosts} from './manual/stock-trend-window-costs.mjs';
import {digest} from './manual/stock-comparison-data.mjs';
import {blocks} from './manual/stock-trend-paired.mjs';

const archived=verifyArchive(),{data,cohorts}=archived;
const nine=cohorts.nine.summary,rows=cohorts.nine.groups.flatMap(g=>data[g].rows);
const prior=JSON.parse(readFileSync(new URL('../docs/verification/stock-rolling-20261219.json',import.meta.url))).diagnostic;
const source=readFileSync(new URL('../docs/verification/stock-trend-20261219.html',import.meta.url),'utf8').replace(/\r\n/g,'\n');

test('证券代码、最低仓位和盘后入金变更不影响已封存的名单、原始实现和回放参数',async()=>{
  const {verifyPlan}=await import('./manual/stock-rolling-plan.mjs');
  const {verify}=await import('./manual/stock-trend-plan.mjs');
  const {studySource}=await import('./manual/stock-archive-inputs.mjs');
  const rolling=verifyPlan(),trend=verify();
  const ids=[...Object.values(rolling.ids).flat(),...Object.values(trend.groups).flatMap(x=>x.ids)];
  assert.equal(ids.length,320);
  assert.ok(!ids.includes('0.302132'));
  const {plan,sealedPlan}=await import('./manual/stock-trend-input.mjs');
  assert.deepEqual(sealedPlan,trend);
  assert.deepEqual(plan.arms.trend,{...trend.arms.trend,minExposurePct:0});
  for(const f of ['src/services/paper-quant.js','src/services/paper-ledger.js','src/services/paper-automation.js','src/services/paper-backtest.js',
    'src/services/paper-quant-execution.js','src/services/stock-strategy.js']){
    const sealed=studySource(f);
    assert.equal(digest(sealed),trend.fingerprints[f]);
    // 增强版发布时的回测和策略入口另按 v2.46 原文核验。
    if(rolling.files[f]&&!['src/services/paper-backtest.js','src/services/stock-strategy.js'].includes(f))
      assert.equal(digest(sealed),rolling.files[f]);
    assert.notEqual(readFileSync(new URL('../'+f,import.meta.url),'utf8').replace(/\r\n/g,'\n'),sealed);
  }
});

test('原九组对照与前版归档逐窗一致。停牌复核不改变严格标准，复核前后差异可以重建',()=>{
  assert.equal(rows.length,9);
  for(const r of rows){
    const old=prior.rows.find(x=>x.g===r.g&&x.w===r.w);
    for(const [i,w]of r.windows.entries()){
      const v=old.validation.enhanced.windows[i];
      for(const [a,b]of [[w.breadth,v.candidate],[w.control,v.baseline]]){
        for(const name of ['pct','mdd','sells','missingDays','haltedAt'])assert.equal(a[name],b[name]);
      }
      assert.equal(w.breadth.passed,v.passed);
    }
  }
  const v=nine.validation.breadth;
  assert.deepEqual([v.strict.wins,v.strict.passed,v.strict.all,v.review.wins,v.review.passed,v.review.all],[15,2,0,19,4,2]);
  assert.deepEqual([v.factors.lost,v.factors.missing,v.factors.overlap,v.factors.recovered,v.factors.mdd],[8,6,2,4,0]);
  const pick=fn=>rows.filter(fn).map(x=>[x.g,x.w]);
  assert.deepEqual(pick(r=>r.validation.breadth.passed),[[3,2],[5,1]]);
  assert.deepEqual(pick(r=>r.validation.breadth.review.all),[[4,2],[5,2]]);
  assert.deepEqual(pick(r=>r.validation.trend.review.passed&&!r.validation.breadth.review.passed),[[4,1]]);
  const events=rows.flatMap(r=>r.windows.flatMap(w=>w.control.review.details));
  assert.equal(events.length,7);
  assert.ok(events.every(x=>x.verified));
  assert.equal(events.find(x=>x.secid==='0.300246').jump,-19.9896);
  assert.equal(data[5].rows[1].windows[1].breadth.excess,-.1476);
  assert.equal(data[4].rows[1].validation.trend.meanExcess,.3321);
});

test('另取名单不替换退市股，补核前后单列。费用、压力、持仓与区块统计不丢失',()=>{
  const codes=ids=>ids.flatMap(g=>data[g].meta.ids);
  const recent=codes([15,16,17]),old=new Set(codes(Array.from({length:15},(_,i)=>i)));
  assert.equal(new Set(recent).size,120);
  assert.ok(recent.every(x=>!old.has(x)));
  const earlier=codes([20,21,22]);
  assert.equal(new Set(earlier).size,120);
  assert.ok(earlier.every(x=>!data[0].meta.ids.includes(x)));
  assert.ok(earlier.includes('1.600260')&&earlier.includes('1.600466'));
  assert.ok(archived.volume.annual&&archived.volume.rolling&&archived.volume.sameSignals);
  assert.equal(archived.volume.comparisons.eastmoney.price,0);
  assert.equal(archived.volume.comparisons.tencent.price,0);
  assert.equal(read('-exchange').groups.flat().filter(x=>x.verified).length,132);
  assert.equal(read('-calendar').groups.flatMap(x=>x.records).length,42);
  assert.ok(cohorts.past.summary.validation.trend.review.completed<18);
  assert.equal(nine.signals.common.rising.trend.n,21523);
  assert.equal(nine.paired.breadth.pct.n,2000);
  assert.ok(nine.paired.breadth.pct.lo<0&&nine.paired.breadth.pct.hi>0);
  assert.equal(nine.stability.all.trend.positive,50);
  assert.equal(nine.stability.all.breadth.positive,53);
  assert.equal(nine.costs.trend.buysTotal,1580);
  for(const k of Object.values(nine.costs))assert.ok(k.fees>0&&k.costsPerRun.cashDividend>0&&k.costsPerRun.impact>0&&k.costsPerRun.slippage>0);
  assert.equal(nine.budget.capped.validation.fixed.review,5);
  assert.equal(nine.budget.capped.validation.trend.review,6);
  assert.equal(archived.minute.days,10);
  assert.ok(archived.minute.interval.available<archived.minute.interval.expected);
  const sample=()=>{const rows=[];blocks(11,4,6,ix=>rows.push([...ix]));return rows;};
  assert.deepEqual(sample(),sample());
  for(const row of sample())row.forEach((v,i)=>{if(i%4)assert.equal(v,(row[i-1]+1)%11);});
});

test('滚动复算能由各窗独立核验。G5 第二窗按股拆解净利润，费用和分红只计一次',()=>{
  const stress=verifyWindowsCosts(archived),{g5}=stress;
  assert.equal(g5.control.totals.net,94003.08);
  assert.equal(g5.breadth.totals.net,92526.93);
  assert.deepEqual(g5.breadth,g5.trend);
  for(const {trend,breadth}of Object.values(stress.nine.summary)){
    for(const v of [trend,breadth])assert.deepEqual([v.strict.passed,v.strict.all],[2,0]);
  }
  const s=stress.nine.rows.find(r=>r.g===5&&r.w===1);
  for(const r of Object.values(s.runs))assert.ok(r.windows[1].breadth.excess<0);
  s.runs.ten.windows[1].breadth.excess=1;
  assert.throws(()=>verifyWindowsCosts(archived,stress),{name:'AssertionError'});
});

test('离线报告无外部脚本和请求，逐一验证九类样本、同日信号、预算、成本和全部组别',()=>{
  assert.equal(digest(source),digest(renderReport()));
  const console=new VirtualConsole(),issues=[];
  console.on('jsdomError',e=>issues.push(e.message));
  const dom=new JSDOM(source,{runScripts:'dangerously',virtualConsole:console,url:'https://localhost/summary',
    beforeParse(win){win.fetch=()=>{throw Error('离线报告不得请求网络');};}});
  try{
    const d=dom.window.document,el=s=>d.querySelector(s),click=s=>el(s).click();
    const change=(s,v)=>{el(s).value=v;el(s).dispatchEvent(new dom.window.Event('change',{bubbles:true}));};
    const page=key=>click('[data-page="'+key+'"]');
    const check=()=>{assert.ok(el('#screen table'));assert.doesNotMatch(el('#screen').textContent,/NaN|undefined|Infinity|\[object Object\]/);};
    assert.equal(d.querySelectorAll('link,script[src],iframe,img[src],form').length,0);
    assert.equal(el('#fingerprint').textContent,digest(archived));
    assert.match(el('#screen').textContent,/10\.69%/);
    assert.match(el('table.returns').textContent,/9\.96%/);
    for(const metric of ['rise','short','long','win','all']){click('[data-val="'+metric+'"]');check();}
    for(const phase of ['other','all','rising']){click('[data-val="'+phase+'"]');check();}
    for(const sample of ['models','common']){click('[data-val="'+sample+'"]');check();}
    page('costs');
    assert.match(el('#screen').textContent,/滚动验证对交易成本的敏感性.*1,476\.15 元/);
    page('rolling');click('[data-group="7"]');
    assert.match(el('#screen').textContent,/G5 · 2025 · 改变成本后还能胜出吗.*组合压力/);
    click('[data-group="5"]');
    assert.match(el('#inspection').textContent,/300246.*-19\.99%/);
    for(const [key,c]of Object.entries(cohorts)){
      change('#scope',key);
      for(const k of ['overview','budget','costs','method','rolling']){page(k);check();}
      assert.equal(el('#pick').options.length,c.groups.length*3);
      for(const engine of ['multi','breadth','trend']){click('[data-val="'+engine+'"]');check();}
      for(let i=0;i<c.groups.length*3;i++){
        change('#pick',String(i));
        const row=data[c.groups[Math.floor(i/3)]].rows[i%3];
        assert.ok(el('#inspection').textContent.includes(row.from+' 至 '+row.to));
      }
    }
    assert.deepEqual(issues,[]);
  }finally{dom.window.close();}
});
