import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { renderStrategyPerformance } from '../public/js/views/fundwatch.js';

const review = {
  mode: 'auto', passed: true, days: 21, conflicts: 6, reason: '<img src=x>内部原因',
  base: { right: 18, decided: 36, hitRate: 0.5, coverageRate: 0.36 },
  filtered: { right: 18, decided: 30, hitRate: 0.6, coverageRate: 0.3 },
};

const add = {
  passed: false, days: 8, conflicts: 3, avoided: 2, missed: 1, reason: '<img src=x>加仓样本不足',
  base: { right: 5, decided: 10, hitRate: 0.5, coverageRate: 0.1 },
  filtered: { right: 4, decided: 7, hitRate: 4 / 7, coverageRate: 0.07 },
};
const history = {
  all: { right: 1, decided: 6, days: 3, hitRate: 1 / 6 },
  afternoon: { right: 0, decided: 5, days: 2, hitRate: 0 },
  repeat: { right: 0, decided: 1, days: 1, hitRate: 0 },
};

async function reviewAdmin(t) {
  const read = path => readFileSync(new URL('../public/' + path, import.meta.url), 'utf8');
  const { window } = new JSDOM(read('admin.html'), { url: 'http://localhost/admin.html', runScripts: 'outside-only' });
  t.after(() => window.close());
  const $ = selector => window.document.querySelector(selector);
  const sent = [];
  const record = { date: '2026-12-18', source: 'push', slotTime: '14:30', items: [],
    paperReview: { covered: 4, held: 6, used: 1, reason: '<img src=x>' } };
  const data = { today: record.date, todayRecord: record, records: [record], paperReview: review };
  window.fetch = async (url, opts) => {
    if (url.startsWith('/api/admin/strategy?')) return { ok: true, json: async () => data };
    if (url === '/api/admin/strategy/config' && opts.method === 'POST') {
      sent.push(JSON.parse(opts.body));
      data.paperReview = { ...review, mode: sent.at(-1).paperMode };
      return { ok: true, json: async () => ({ ok: true, paperReview: data.paperReview }) };
    }
    return new Promise(() => {});
  };
  for (const script of ['admin-research', 'admin-witness', 'admin-quant-live', 'admin']) {
    window.eval(read('js/' + script + '.js'));
  }
  $('#adminNav [data-sec="strategy"]').click();
  await settle();
  return { $, data, sent, refresh: async () => { $('#stRefresh').click(); await settle(); } };
}

test('持仓策略复核展示同批推送对照，切换模式只保存复核设置', async t => {
  const { $, data, sent } = await reviewAdmin(t);
  assert.equal($('#stPaperReviewCard').hidden, false);
  assert.equal($('#stPaperMode').value, 'auto');
  assert.match($('#stPaperReviewMeta').textContent, /21 天.*冲突 6 条/);
  assert.match($('#stPaperReviewSummary').textContent, /已达标.*内部原因.*18 \/ 36.*50\.0%.*36\.0%.*试算.*60\.0%.*30\.0%/s);
  assert.match($('#stToday').textContent, /覆盖 4 \/ 6 只基金 · 转观察 1 条/);
  assert.match($('#stHistory').textContent, /转观察 1 条/);
  assert.equal($('#stToday img, #stHistory img, #stPaperReviewSummary img'), null);
  $('#stQuantDays').value = '90';
  for (const [mode, status] of [['shadow', /仅作对照/], ['off', /复核已关闭/]]) {
    $('#stPaperMode').value = mode;
    $('#stPaperSave').click();
    await settle();
    assert.match($('#stPaperReviewSummary').textContent, status);
    assert.equal($('#stQuantDays').value, '90');
  }
  assert.deepEqual(sent, [{ paperMode: 'shadow' }, { paperMode: 'off' }]);
  data.paperReview = { ...review, passed: false, filtered: { decided: 0, right: 0, hitRate: null, coverageRate: 0 } };
  $('#stRefresh').click();
  await settle();
  assert.match($('#stPaperReviewSummary').textContent, /尚未达标.*试算.*--.*0\.0%/s);
  delete data.paperReview;
  $('#stRefresh').click();
  await settle();
  assert.equal($('#stPaperReviewCard').hidden, true);
});

test('加仓与总体对照分别展示，历史仅作参考且两项达标后才能过滤加仓', async t => {
  const { $, data, refresh } = await reviewAdmin(t);
  const summary = $('#stPaperReviewSummary');
  assert.doesNotMatch(summary.textContent, /加仓独立对照|回调加仓历史/);
  data.paperReview = { ...review, add, history };
  await refresh();
  assert.match(summary.textContent, /总体对照已达标.*加仓独立对照 · 尚未达标，保留原建议/s);
  assert.match(summary.textContent, /可判定 8 天.*冲突 3 条.*拦下错误加仓 2 条.*误拦正确加仓 1 条.*加仓样本不足/s);
  assert.match(summary.querySelector('[aria-label="同批定时推送的次日加仓对照"]').textContent, /5 \/ 10.*4 \/ 7.*57\.1%.*7\.0%/s);
  const records = summary.querySelector('[aria-label="当前持仓基金的回调加仓实盘记录"]');
  assert.match(records.textContent, /全部时段.*3 天.*1 \/ 6.*16\.7%.*午后记录.*2 天.*0 \/ 5.*0\.0%.*连续两天加仓.*0 \/ 1.*样本不足/s);
  assert.equal(summary.querySelector('img'), null);
  for (const [mode, passed, canFilter] of [['auto', false, false], ['shadow', true, false], ['off', true, false], ['auto', true, true]]) {
    data.paperReview = { ...review, mode, passed, add: { ...add, passed: true, reason: '已达标' } };
    await refresh();
    assert.equal(summary.textContent.includes('加仓建议可转为观察'), canFilter);
    assert.doesNotMatch(summary.textContent, /回调加仓历史/);
  }
  data.paperReview = { ...review, add: { ...add, days: 0, reason: '' } };
  await refresh();
  assert.match(summary.textContent, /加仓独立对照 · 样本不足/);
  assert.equal(summary.querySelector('[aria-label="同批定时推送的次日加仓对照"]'), null);
});

test('五策略强度对照显示真实覆盖、触发代价及校准，区分历史模型与可生效的实推模型',async t=>{
  const { $, data, refresh }=await reviewAdmin(t);
  const trial={source:'research',reason:'历史模型<img src=x>只能对照',passed:true,
    model:{days:75,rows:273,through:'2026-11-09<img src=x>',W:[[42]]},
    training:{days:1,rows:2,counts:{up:1,flat:0,down:1}},engines:[]};
  data.paperReview={...review,passed:true,mode:'auto',add:{...add,passed:true},trial};
  await refresh();
  const summary=()=>$('#stPaperReviewSummary').textContent;
  assert.match(summary(),/历史分时模型仅作对照.*尚无可判定.*历史重建.*75 天、273 条.*当日回调 1 天、2 条.*暂无同批/s);
  assert.doesNotMatch(summary(),/已通过增量验证|\[42\]/);
  assert.equal($('#stPaperReviewSummary img'),null);
  $('#stAddTrial').open=true;
  const hit=(right,decided)=>({right,decided});
  Object.assign(trial,{source:'live',predicted:12,maxDown:.547249,reason:'对照完成',
    calibration:{days:48,rows:144,brier:.54,base:.59,prior:.61,improved:3},
    risk:{base:hit(8,20),filtered:hit(8,20),conflicts:0,avoided:0,missed:0},
    baseline:{filtered:hit(6,15)},selective:{filtered:hit(8,17)},
    engines:['rules','adaptive','multi','breadth','trend'].map(name=>({name,total:20,covered:13,directed:10,
      negative:4,avoided:3,missed:1}))});
  await refresh();
  assert.equal($('#stAddTrial').open,true);
  const table=$('#stAddTrial table');
  assert.equal(table.querySelectorAll('tbody tr').length,5);
  assert.match(table.textContent,/技术评分.*13 \/ 20.*10.*4.*3.*1.*自适应.*多周期.*增强.*趋势/s);
  assert.match(summary(),/已通过增量验证.*0\.5400.*0\.5900.*3 \/ 4.*获得预测 12 条.*54\.72%.*55% 的有 0 条.*6\/15.*8\/17/s);
  data.paperReview.mode='shadow';
  await refresh();
  assert.doesNotMatch(summary(),/已通过增量验证/);
});

test('量化样本分清训练和全组合动作对照，兼容旧训练记录', async t => {
  const { $, data, refresh } = await reviewAdmin(t);
  const quality = { totalDays: 120, usableDays: 12, actionDays: 1, separateQdii: 1,
    boundedNavDate: 59, openFunds: 7, excludedDays: 108 };
  const coverage = { funds: [{ code: '<img src=x>', observed: 21, paired: 20 }] };
  data.quant = { trainedAt: Date.now(), sample: { rows: 80, quality, coverage } };
  await refresh();
  const body = $('#stQuantBody');
  assert.match(body.textContent, /训练候选 12 \/ 120 天.*单列 1 只 QDII.*全组合加减仓对照最多可用 1 天.*59 条旧估值.*训练样本 80 条/s);
  assert.doesNotMatch(body.textContent, /全组合可验证/);
  assert.equal(body.querySelector('img'), null);
  data.quant.sample.quality = { totalDays: 120, usableDays: 1, excludedDays: 119 };
  await refresh();
  assert.match(body.textContent, /全组合可验证 1 \/ 120 天.*留存最少的场外基金/s);
  assert.doesNotMatch(body.textContent, /单列|按实盘留存/);
  assert.equal(body.querySelector('img'), null);
  data.quant.sample = { quality: { ...quality, actionDays: 0 } };
  await refresh();
  assert.match(body.textContent, /全组合加减仓对照最多可用 0 天/);
  assert.equal($('#stEstimateCoverage'), null);
});

test('系统策略表现只显示重仓股复核汇总，兼容没有复核字段的记录', t => {
  const { window } = new JSDOM('<div id="fundStrategyBody"></div>');
  const previous = globalThis.document;
  globalThis.document = window.document;
  t.after(() => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
    window.close();
  });
  const data = { all: { items: 36 }, paperReview: { ...review, funds: [{ name: '私有持仓' }] } };
  renderStrategyPerformance(data);
  const body = window.document.body;
  assert.match(body.textContent, /系统重仓股复核.*21 个推送日.*50\.0%.*试算 60\.0%/);
  assert.doesNotMatch(body.textContent, /内部原因|私有持仓/);
  data.paperReview.add = { ...add, funds: [{ name: '私有基金' }] };
  data.paperReview.history = { ...history, label: '内部历史' };
  renderStrategyPerformance(data);
  assert.match(body.textContent, /仅减仓可过滤.*加仓对照.*8 个可判定日.*57\.1%.*拦错 2 条、误拦 1 条/);
  assert.doesNotMatch(body.textContent, /内部|私有|加仓样本不足|回调加仓历史/);
  assert.equal(body.querySelector('img'), null);
  data.paperReview.add.days = 0;
  renderStrategyPerformance(data);
  assert.match(body.textContent, /加仓对照 · 样本不足/);
  renderStrategyPerformance({ all: data.all });
  assert.doesNotMatch(body.textContent, /重仓股复核/);
});
