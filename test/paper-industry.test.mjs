/**
 * 个股行业查询测试（v2.30.0）
 * ---------------------------------------------------------------
 * 覆盖：
 * - 名称归一：东财二级行业后缀「Ⅱ」、EM2016 三层「门类-行业-子行业」都收敛到行业层；
 * - 场内基金（ETF / LOF）单独记「场内基金」，不塞进「未分类」；
 * - 远程查询：push2 的 f127 优先，查不到的回落到 datacenter 的 EM2016（一次批量）；
 * - 本地持久缓存：第二次查询不再发请求；查不到的结果也会短期缓存，不会每次刷新都重查。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const work = mkdtempSync(join(tmpdir(), 'gp-industry-'));
process.env.GP_INDUSTRY_CACHE = join(work, 'industry-cache.json');
delete process.env.GP_PAPER_INDUSTRY_DISABLE;
process.env.GP_INDUSTRY_TIMEOUT = '1500';

const I = require('../src/lib/industry.js');

test('v2.30.0 行业名归一：去掉「Ⅱ」后缀、EM2016 取行业层', () => {
  assert.equal(I.normalizeIndustry('银行Ⅱ'), '银行');
  assert.equal(I.normalizeIndustry('白酒Ⅲ'), '白酒');
  assert.equal(I.normalizeIndustry('电池'), '电池');
  assert.equal(I.normalizeIndustry('金融-银行-股份制与城商行'), '银行');
  assert.equal(I.normalizeIndustry('食品饮料-饮料-白酒'), '饮料');
  assert.equal(I.normalizeIndustry('电子-半导体-集成电路'), '半导体');
  assert.equal(I.normalizeIndustry(' 汽车 Ⅱ '), '汽车');
  assert.equal(I.normalizeIndustry(''), '');
  assert.equal(I.normalizeIndustry('-'), '');
  assert.equal(I.normalizeIndustry(null), '');
  assert.equal(I.normalizeIndustry(undefined), '');
});

test('v2.30.0 场内基金识别：ETF / LOF 不落「未分类」', () => {
  assert.equal(I.fundIndustryOf('1.510300'), '场内基金');
  assert.equal(I.fundIndustryOf('0.159915'), '场内基金');
  assert.equal(I.fundIndustryOf('1.500001'), '场内基金');
  assert.equal(I.fundIndustryOf('1.600519'), '');
  assert.equal(I.fundIndustryOf('0.000001'), '');
  assert.equal(I.fundIndustryOf(''), '');
});

test('v2.30.0 行业查询：f127 优先、datacenter 兜底、结果落盘缓存且第二次不再请求', async () => {
  I._resetForTest();
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/qt/stock/get')) {
      if (u.includes('1.600519')) return { ok: true, text: async () => JSON.stringify({ data: { f127: '白酒Ⅱ' } }) };
      throw new Error('模拟 push2 不可用');
    }
    if (u.includes('datacenter-web')) {
      // 只返回 000001 的 EM2016，模拟「这一批里有的查得到、有的查不到」
      const body = { result: { data: [{ SECUCODE: '000001.SZ', EM2016: '金融-银行-股份制与城商行' }] } };
      return { ok: true, text: async () => JSON.stringify(body) };
    }
    throw new Error(`未预期的请求：${u}`);
  };

  const got = await I.lookup([
    { secid: '1.600519', code: '600519' },
    { secid: '0.000001', code: '000001' },
    { secid: '1.510300', code: '510300' },
    { secid: '0.399999', code: '399999' },
  ]);
  assert.equal(got['1.600519'], '白酒', 'push2 f127 → 去掉「Ⅱ」');
  assert.equal(got['0.000001'], '银行', 'datacenter EM2016 → 行业层');
  assert.equal(got['1.510300'], '场内基金', 'ETF 不发请求');
  assert.equal(got['0.399999'], undefined, '查不到就不返回（调用方记未分类）');
  assert.ok(!calls.some((u) => u.includes('510300')), 'ETF 不该发请求');
  assert.ok(calls.some((u) => u.includes('datacenter-web')), 'push2 失败要回落到 datacenter');

  // 缓存落盘
  assert.ok(existsSync(process.env.GP_INDUSTRY_CACHE), '行业缓存要写文件');
  const cache = JSON.parse(readFileSync(process.env.GP_INDUSTRY_CACHE, 'utf8'));
  assert.equal(cache['1.600519'].name, '白酒');
  assert.equal(cache['0.399999'].name, '', '查不到也短缓存，避免每次刷新都重查');

  // 第二次：全部命中缓存，一次请求都不发
  I._resetForTest();
  const before = calls.length;
  const again = await I.lookup([{ secid: '1.600519' }, { secid: '0.000001' }, { secid: '1.510300' }]);
  assert.equal(calls.length, before, '命中缓存后不应再发请求');
  assert.equal(again['1.600519'], '白酒');
  assert.equal(again['0.000001'], '银行');
  assert.equal(again['1.510300'], '场内基金');
});

test('v2.30.0 行业查询：开关关闭时只走缓存，不发任何请求', async () => {
  I._resetForTest();
  process.env.GP_PAPER_INDUSTRY_DISABLE = '1';
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); throw new Error('不该发请求'); };
  const got = await I.lookup([{ secid: '1.600519' }, { secid: '1.600036' }]);
  assert.equal(calls.length, 0, 'GP_PAPER_INDUSTRY_DISABLE=1 时不发请求');
  assert.equal(got['1.600519'], '白酒', '已缓存的仍能拿到');
  assert.equal(got['1.600036'], undefined);
  delete process.env.GP_PAPER_INDUSTRY_DISABLE;
});

test.after(() => {
  try { rmSync(work, { recursive: true, force: true }); } catch { /* 忽略 */ }
});
