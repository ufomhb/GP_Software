import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM,VirtualConsole} from 'jsdom';
import {renderReport,reportData} from './manual/stock-rolling-report.mjs';
import {verifyPlan} from './manual/stock-rolling-plan.mjs';
import {verifyChallenge} from './manual/stock-rolling-half.mjs';
import {digest,members} from './manual/stock-comparison-data.mjs';

const file=(suffix='',ext='json')=>readFileSync(new URL('../docs/verification/stock-rolling'+suffix+'-20261219.'+ext,import.meta.url),'utf8');
const read=suffix=>JSON.parse(file(suffix));
const plan=verifyPlan(),extra=verifyChallenge();
const report=reportData(),main=read(),other=read('-extra'),checks=read('-checks'),audit=read('-attribution');
const keys=['control','multi','enhanced'];
const engines=['multi','enhanced'];

test('封存方案、未重复股票、全部三段和追加试验结果可由档案独立复核',()=>{
  assert.equal(digest(plan),main.plan);
  assert.equal(digest(extra),other.plan);
  const set1=Object.values(plan.ids).flat(),set2=[12,13,14].flatMap(k=>extra.groups[k]);
  assert.equal(new Set([...set1,...set2]).size,240);
  const seen=new Set([1,2,3,4,5].flatMap(members));
  assert.ok([...set1,...set2].every(id=>!seen.has(id)));
  assert.ok(Date.parse(plan.recordedAt)<Date.parse(extra.recordedAt));
  const {diagnostic:d,fresh:z,early:y}=report.scopes;
  assert.equal(d.before.multi.passed,1);
  assert.equal(d.before.multi.won,16);
  assert.equal(d.before.multi.missing,6);
  assert.equal(d.before.multi.lowerReturn,7);
  assert.equal(d.before.multi.largerDrawdown,2);
  assert.deepEqual(d.rows.filter(r=>r.before.multi.passed).map(r=>[r.g,r.w]),[[5,1]]);
  assert.deepEqual(d.rows.filter(r=>r.before.multi.completed===3&&!r.before.multi.passed).map(r=>[r.g,r.w,r.before.multi.wins]),[[3,2,2],[5,0,2]]);
  assert.deepEqual(d.rows.filter(r=>r.rolling.enhanced.passed).map(r=>[r.g,r.w]),[[3,2],[5,1]]);
  assert.equal(d.roll.enhanced.largerDrawdown,0);
  assert.deepEqual([d.annual.n,d.panel.commonModel.n,d.roll.multi.passed,d.roll.enhanced.passed],[9,57919,1,2]);
  assert.deepEqual([z.annual.n,z.panel.commonModel.n,z.roll.multi.passed,z.roll.enhanced.passed],[18,119916,4,7]);
  assert.deepEqual([y.annual.n,y.annual.enhanced.positive],[6,3]);
  for(const s of Object.values(report.scopes)){
    for(const r of s.rows) for(const v of [r.before,r.rolling].filter(Boolean)) {
      assert.deepEqual(v.windows.map(w=>w.days),[41,41,75]);
      for(const key of engines){
        const x=v[key];
        assert.equal(x.wins,v.windows.filter(w=>w[key].passed).length);
        assert.equal(x.passed,x.completed===3&&x.wins>=2&&x.meanExcess>0&&!v.windows.some(w=>w[key].issues.some(t=>t.includes('停买'))));
        for(const w of v.windows){
          const side=w[key];
          if(side.passed){
            assert.ok(side.data[0]>w.control[0]);
            assert.ok(side.data[1]<=w.control[1]);
            assert.ok(side.data[2]>=2&&w.control[2]>=2);
            assert.equal(side.data[3]+w.control[3],0);
          }
        }
      }
    }
    assert.equal(s.annual.n,s.rows.length);
    for(const key of keys){
      const avg=field=>s.rows.reduce((n,r)=>n+r.annual[key][field],0)/s.rows.length;
      assert.ok(Math.abs(avg(0)-s.annual[key].mean)<1e-6);
      assert.ok(Math.abs(avg(1)-s.annual[key].drawdown)<1e-6);
    }
    assert.equal(s.panel.commonModel.n,s.panel.commonPrevious.n);
    assert.equal(s.panel.commonModel.n,s.panel.commonScore.n);
    assert.equal(s.stability.n,s.rows.length*10);
    assert.ok(s.intervals.previous.low<=0 && s.intervals.previous.high>=0);
  }
  for(const s of [other.early,other.second]){
    const r=s.summary.annual.enhanced,t=s.trial;
    assert.ok(t.mean<=r.mean||t.worstDrawdown>r.worstDrawdown);
    assert.equal(t.accepted,false);
  }
  assert.equal(other.replace,false);
  assert.equal(checks.minutes.interval.available,18310);
  for(const row of audit.early.rows)for(const k of keys)assert.equal(row[k].terminal.shares,0);
  for(const row of [...audit.diagnostic.rows,...audit.fresh.rows].filter(r=>r.w!==3)){
    const current=(row.g>=6?z:d).rows.find(v=>v.g===row.g&&v.w===row.w);
    for(const k of keys)assert.equal(row[k].episode.total,current.annual[k][0]);
  }
});

test('本金与现金分红压力情景的均值、限量、费税和通过组数逐项来自各账户',()=>{
  const {scenarios,rows,summary}=read('-capital');
  assert.deepEqual(scenarios,{small:[100000,1],standard:[1000000,1],large:[10000000,1],discount:[1000000,.8]});
  assert.equal(rows.length,33);
  assert.equal(new Set(rows.map(r=>r.g+'-'+r.w)).size,33);
  for(const [scope,s] of Object.entries(summary)){
    const selected=report.scopes[scope].rows.map(x=>rows.find(r=>r.g===x.g&&r.w===x.w));
    assert.ok(selected.every(Boolean));
    for(const [id,[principal]] of Object.entries(scenarios)){
      const {results,roll}=s[id],a=selected.map(r=>r[id]);
      assert.equal(results.n,a.length);
      for(const k of keys){
        const sum=f=>a.reduce((n,r)=>n+f(r[k]),0);
        const x=results[k];
        assert.ok(Math.abs(sum(r=>r.pct)/a.length-x.mean)<1e-6);
        assert.ok(Math.abs(sum(r=>r.mdd)/a.length-x.drawdown)<1e-6);
        assert.equal(x.limits,sum(r=>r.limits));
        assert.equal(x.lot,sum(r=>r.lot));
        assert.ok(Math.abs(sum(r=>r.fees)*10000/principal/a.length-x.feeBps)<1e-4);
        assert.ok(Math.abs(sum(r=>r.costs.impact)*10000/principal/a.length-x.impactBps)<1e-4);
        if(k!=='control'){
          assert.equal(roll[k].passed,a.filter(r=>r.validation[k].passed).length);
          assert.equal(roll[k].won,a.reduce((n,r)=>n+r.validation[k].wins,0));
        }
      }
    }
  }
  const {small,standard,large}=summary.diagnostic;
  assert.equal(standard.results.enhanced.mean.toFixed(2),'9.52');
  assert.equal(summary.fresh.standard.roll.enhanced.passed,6);
  assert.ok(small.results.enhanced.lot>standard.results.enhanced.lot);
  assert.ok(large.results.enhanced.impactBps>standard.results.enhanced.impactBps);
});

test('交互报告本地加载，所有样本、成本口径、组合与 CSV 均可操作',()=>{
  const html=file('','html').replace(/\r\n/g,'\n');
  assert.equal(html,renderReport());
  const log=new VirtualConsole(),errors=[];
  log.on('jsdomError',err=>errors.push(err.message));
  const {window:w}=new JSDOM(html,{runScripts:'dangerously',virtualConsole:log});
  try{
    const doc=w.document;
    const q=s=>doc.querySelector(s);
    const all=s=>[...doc.querySelectorAll(s)];
    assert.equal(q('[src],link[href]'),null);
    assert.equal(q('main').querySelectorAll('button[data-scope]').length,7);
    assert.match(q('#stats').textContent,/9\.96%.*4\.07%/);
    assert.match(q('#accuracy').textContent,/54\.96%.*24\.59%/);
    assert.match(q('#capitalTable').textContent,/10 万.*100 万.*1,000 万.*现金分红八折/);
    assert.equal(q('#rollSummary tbody tr:first-child strong').textContent,'1 / 9');
    assert.match(q('#rollSummary thead').textContent,/整组通过三段全胜胜出段数/);
    assert.equal(q('#rollSummary tr.enhanced td:nth-child(3)').textContent,'0 / 9');
    q('[data-mode="before"]').click();
    assert.equal(q('#rollSummary tr.enhanced td:nth-child(3)').textContent,'1 / 9');
    assert.match(q('#focus').textContent,/600396.*2024-06-04/);
    assert.match(q('#rollSummary').textContent,/16 \/ 27/);
    assert.equal(w.csvContent().trim().split('\r\n').length,28);
    q('#overview [data-index="7"]').click();
    assert.match(q('#focus').textContent,/G5 · 2025.*\+3\.87/);
    assert.equal(q('#which').value,'7');
    q('#next').click();
    assert.equal(q('#next').disabled,true);
    q('#prev').click();
    assert.equal(q('#which').value,'7');
    assert.match(q('#minuteNote').textContent,/18,310.*160.*8 个核对日/);
    for(const [name,s]of Object.entries(report.scopes)){
      q('[data-scope="'+name+'"]').click();
      assert.equal(q('#costMode').hidden,name!=='diagnostic');
      assert.equal(q('#which').options.length,s.rows.length);
      assert.equal(q('#capitalPanel').hidden,!s.sizing);
      assert.equal(all('#capitalTable tbody tr').length,s.sizing?4:0);
      for(const span of ['continuous','stability','annual']){
        q('[data-span="'+span+'"]').click();
        assert.ok(q('#stats').textContent.includes(s[span].enhanced.mean.toFixed(2)+'%'));
      }
      const csv=w.csvContent();
      assert.equal(csv.charCodeAt(0),0xfeff);
      const lines=csv.trim().split('\r\n');
      assert.equal(lines.length,1+s.rows.length*3);
      assert.ok(lines.every(r=>r.split('","').length===38));
      const i=s.rows.length-1;
      q('#which').value=String(i);
      q('#which').dispatchEvent(new w.Event('change'));
      assert.ok(q('#focus').textContent.includes(s.rows[i].from));
      assert.equal(all('#focus tbody tr').length,3);
      assert.equal(all('#overview tbody tr').length,s.rows.length);
      assert.doesNotMatch(q('main').textContent,/NaN|undefined|Infinity|\bnull\b/);
    }
    assert.deepEqual(errors,[]);
  }finally{w.close();}
});
