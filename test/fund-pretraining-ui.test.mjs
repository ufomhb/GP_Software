import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

async function mount(t) {
  const read = path => readFileSync(new URL('../public/' + path, import.meta.url), 'utf8');
  const { window } = new JSDOM(read('admin.html'), { url:'http://localhost/admin.html', runScripts:'outside-only' });
  t.after(() => window.close());
  const $ = selector => window.document.querySelector(selector);
  const q = { enabled:true, autoTrain:true, usable:false, weight:.35, vetoMode:'soft',
    gate:{minSamples:60,minPerClass:10} };
  const data = {today:'2026-12-20',quant:q,records:[]};
  window.fetch = async url => url.startsWith('/api/admin/strategy?')
    ? { ok:true, json:async()=>data } : new Promise(()=>{});
  for (const script of ['admin-research','admin-witness','admin-quant-live','admin']) {
    window.eval(read('js/' + script + '.js'));
  }
  $('#adminNav [data-sec="strategy"]').click();
  await settle();
  return { $, q, data, refresh:async()=>{ $('#stRefresh').click(); await settle(); } };
}

test('每日样本检查独立于上次训练，区分未达标、已触发和暂停状态', async t => {
  const { $, q, refresh } = await mount(t);
  assert.equal($('#stQuantProgress').hidden,true);
  q.readiness = { rows:115, days:19, minDays:32, ready:false, counts:{up:56,flat:5,down:54},
    checkedDay:'2026-12-20',eligibilityKey:'不可见' };
  await refresh();
  const summary = () => $('#stQuantReadiness').textContent;
  assert.equal($('#stQuantProgress').hidden,false);
  assert.match(summary(),/尚缺样本.*最近检查 2026-12-20.*19 \/ 32.*还差 13 天.*5 \/ 10.*还差 5 条.*共 115 条/s);
  assert.doesNotMatch(summary(),/不可见/);
  assert.equal($('#stQuantPretraining'),null);
  q.trainedAt = Date.now();
  q.sample = {rows:20,quality:{totalDays:120,usableDays:5,actionDays:0}};
  q.readiness = { rows:120, days:32, minDays:32, ready:true, counts:{up:56,flat:10,down:54} };
  await refresh();
  assert.match(summary(),/样本已达标，待正式验证.*共 120 条/s);
  assert.match($('#stQuantBody').textContent,/上次训练.*训练样本 20 条/s);
  q.readiness.attempted = true;
  q.autoTrain = false;
  await refresh();
  assert.match(summary(),/已触发正式验证.*自动检查与重训已关闭/s);
  assert.match($('#stQuantSummary').textContent,/当前使用持仓规则/);
  q.enabled = false;
  await refresh();
  assert.match(summary(),/暂停/);
});

test('历史回调与正式样本外加仓分开展示，只有验证通过且装配启用时显示可参与', async t=>{
  const { $, q, data, refresh } = await mount(t);
  q.pretrain = { ready:true, active:false, rows:720, days:110, from:'<img src=x>',to:'2026-10-30',
    reason:'<img src=y>',counts:{up:300,flat:90,down:330},addDip:1.2,
    holdout:{right:76,total:150,days:25,brier:.652,baselineBrier:.659},
    dip:{right:4,decided:10,filteredRight:4,filteredDecided:8,days:5} };
  await refresh();
  const summary = () => $('#stQuantPretraining').textContent;
  assert.match(summary(),/仅作研究.*正式样本外加仓对照.*待验证.*720 条.*76\/150.*0\.6590.*0\.6520.*4\/10.*4\/8.*不计入正式加仓/s);
  assert.equal($('#stQuantReadiness'),null);
  $('#stQuantPretrainResearch').open = true;
  q.pretrain.validation = {passed:false, reason:'<img src=z>未过门槛',
    base:{right:9,decided:20},filtered:{right:8,decided:15},avoided:4,missed:1};
  await refresh();
  assert.equal($('#stQuantPretrainResearch').open,true);
  assert.match(summary(),/未过门槛.*9\/20.*8\/15.*拦下错误加仓 4 条.*误拦正确加仓 1 条/s);
  assert.equal($('#stQuantPretraining img'),null);
  q.trainedAt = Date.now();
  q.pretrain.validation.passed = true;
  for (const override of [{enabled:false},{usable:false},{weight:0},{vetoMode:'off'},{active:false},{}]) {
    const { active=true, ...cfg } = override;
    Object.assign(q,{enabled:true,usable:true,weight:.35,vetoMode:'soft'},cfg);
    q.pretrain.active = active;
    await refresh();
    assert.equal(summary().includes('可参与加仓复核'),!Object.keys(override).length);
  }
  data.todayRecord = { date:data.today, items:[], observe:[{rule:'pretrain-risk'}] };
  q.pretrain.validation.filtered.decided = 0;
  await refresh();
  assert.match(summary(),/暂无可判定结果/);
  assert.match($('#stToday').textContent,/预训练复核转观察 1 条加仓/);
  delete q.pretrain;
  await refresh();
  assert.equal($('#stQuantProgress').hidden,true);
  assert.equal($('#stQuantPretraining'),null);
});

test('明确展示过滤从未触发、触发代价和预测区分不足，旧版不虚构概率',async t=>{
  const { $, q, refresh }=await mount(t);
  const d={right:52,decided:142,filteredRight:52,filteredDecided:142,days:46};
  const text=()=>$('#stQuantPretrainResearch').textContent;
  q.pretrain={ready:true,rows:2177,days:311,dip:d,holdout:{right:170,total:441,triggered:0}};
  await refresh();
  assert.doesNotMatch(text(),/过滤触发|中位数/);
  d.risk={triggered:0,threshold:.55,min:.38587,max:.547249,median:.457,
    meanRight:.4654,meanWrong:.4551,neutral:13,trainDown:211,trainDecided:442,downAuc:.393162};
  await refresh();
  assert.match(text(),/训练期次日下跌 211\/442.*47\.74%.*留出期下跌 90\/142.*63\.38%.*AUC 为 0\.393/s);
  assert.match(text(),/过滤触发 0 \/ 142 条.*55%.*0\.28 个百分点.*全部保留.*38\.59% 至 54\.72%.*13 条.*441 条.*45\.51%.*46\.54%/s);
  Object.assign(d,{avoided:2,missed:1});
  Object.assign(d.risk,{triggered:3,max:.61});
  await refresh();
  assert.match(text(),/触发 3 \/ 142.*拦下错误 2 条.*误拦正确 1 条/s);
  d.decided=0;
  await refresh();
  assert.match(text(),/没有可判定/);
  assert.doesNotMatch(text(),/中位数/);
});
