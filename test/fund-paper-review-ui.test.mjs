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

test('持仓策略复核展示同批推送对照，切换模式只保存复核设置', async t => {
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
  renderStrategyPerformance({ all: data.all });
  assert.doesNotMatch(body.textContent, /重仓股复核/);
});
