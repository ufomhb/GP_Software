/**
 * node test/manual/verify-akshare-quant.mjs nas|imac YYYY-MM-DD
 * 填最近完整交易日。仅在临时 SQLite 实例模拟常规行情源不可用，Python 仍实际联网。
 * 依赖 test/helpers 下的测试工具。不要给测试挂载线上数据或写入许可。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startApp, bootstrapAdmin } from '../helpers/app.mjs';
import { cfg, rules } from '../helpers/adaptive-stock.mjs';
import bridge from '../../lib/akshare-bridge.js';
import Training from '../../src/services/stock-training.js';
import Backtest from '../../src/services/paper-backtest.js';
import Automation from '../../src/services/paper-automation.js';
import Model from '../../lib/quant/stock-model.js';

const [instance, end] = process.argv.slice(2);
assert.ok(['nas', 'imac'].includes(instance), '请指定模拟节点 nas 或 imac');
assert.match(end || '', /^\d{4}-\d\d-\d\d$/, '请指定最新完整交易日 YYYY-MM-DD');
const python = bridge.pythonPath(process.env);
assert.ok(python, '当前运行环境未启用 AKShare');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ids = ['1.600519', '0.000001', '1.688981', '0.300750'];
const day = new Date(Date.parse(end + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
assert.equal(Automation.prevTradingDay(day), end);
const fault = "globalThis.fetch=async()=>{throw Object.assign(new Error('isolated offline'),{cause:{code:'UND_ERR_SOCKET'}})}";
const app = await startApp({
  mode: 'sqlite',
  env: {
    GP_AKSHARE_PYTHON: python,
    GP_SWITCH_DISABLE: '1',
    GP_ETF_FLOW_ENABLED: '0',
    NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(fault).toString('base64'),
  },
  beforeStart({ dataDir }) {
    mkdirSync(join(dataDir, 'switch'), { recursive: true });
    writeFileSync(join(dataDir, 'switch', 'role.json'), JSON.stringify({ instance, role: 'active' }));
  },
});
try {
  const client = await bootstrapAdmin(app);
  async function get(path) {
    const result = await client.get(path);
    assert.equal(result.status, 200, path + ' HTTP ' + result.status + ' ' + (result.body?.error || ''));
    return result.body;
  }
  const health = await get('/api/health');
  assert.equal(health.instance, instance);
  assert.equal(health.role, 'active');
  const checks = [];
  async function load(name, path) {
    const start = Date.now();
    const data = await get(path);
    assert.equal(data.source, 'akshare', name);
    assert.ok(data.akshareInterface, name);
    const rows = data.candles || data.items || data.history;
    assert.ok(rows?.length, name);
    checks.push({ name, feed: data.akshareInterface, count: rows.length, ms: Date.now() - start });
    console.log('OK', name, data.akshareInterface, rows.length);
    return data;
  }
  async function history(id, period = 101) {
    const limit = period === 101 ? Model.HISTORY : 600;
    const data = await load(id + '/' + period, '/api/kline?secid=' + id + '&limit=' + limit + '&klt=' + period);
    assert.equal(data.candles.length, limit);
    assert.equal(data.candles.at(-1).d.slice(0, 10), end);
    if (period === 5) assert.equal(data.candles.at(-1).d.slice(11, 16), '15:00');
    for (const [i, b] of data.candles.entries()) {
      assert.ok(!i || b.d > data.candles[i - 1].d, id);
      assert.ok([b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) && b.l > 0 && b.v >= 0);
      assert.ok(b.l <= Math.min(b.o, b.c) && b.h >= Math.max(b.o, b.c));
    }
    return data;
  }
  const market = await history(Model.INDEX);
  const stocks = [];
  for (const [i, secid] of ids.entries()) {
    stocks.push({ secid, history: await history(secid), limit: i >= 2 ? 0.2 : 0.1, multi: true, enhanced: true });
  }
  const index5 = await history(Model.INDEX, 5);
  const stock5 = await history(ids[0], 5);
  await load('nav', '/api/funds/detail?code=110011&type=open');
  await load('sector', '/api/sectors/period?type=industry&period=today');
  await load('news', '/api/news');
  const status = await get('/api/source/status');
  for (const key of ['kline', 'minute', 'fund', 'news', 'sectorPeriod']) {
    const cap = status.capabilities.find(c => c.key === key);
    assert.equal(cap.active, 'akshare', key);
    assert.equal(cap.providers.find(p => p.key === 'akshare')?.state, 'ok', key);
  }
  const input = { stocks, market, day, holidays: [], corporate: [] };
  const models = await Training.compute(input);
  assert.equal(models.size, ids.length);
  for (const id of ids) assert.ok(models.get(id)?.multi && models.get(id)?.breadth?.trend);
  assert.deepEqual(models, Training.train(input));
  const sample = {
    days: 60, end, principal: 1000000, index: market.candles, cfg, rules, optimize: false,
    stocks: stocks.map(({ secid, history, limit }) => ({
      secid, name: secid, ratio: limit, bars: history.candles, source: history.source,
    })),
  };
  const daily = Backtest.run(sample);
  const minute = Backtest.run({ ...sample, interval: '5m', days: 10, minutes: index5.candles,
    stocks: [{ ...sample.stocks[0], minutes: stock5.candles }] });
  for (const [report, expected] of [[daily, 60 * ids.length], [minute, 10]]) {
    assert.equal(report.coverage.expected, expected);
    assert.equal(report.coverage.observed, expected);
    assert.equal(report.coverage.missing, 0);
    assert.ok(report.model.all.n > 0);
  }
  assert.deepEqual(minute.interval, { period: '5m', available: 470, expected: 470, marketGaps: 0 });
  const bars = [market, ...stocks.map(s => s.history), index5, stock5]
    .map(x => x.candles.map(({ d, o, h, l, c, v }) => [d, o, h, l, c, v]));
  const summary = {
    instance, version: health.version, end, checks, warmed: models.size,
    daily: daily.coverage, minute: minute.interval, barsHash: hash(bars),
    resultsHash: hash([daily, minute].map(r => [r.curve, r.fills, r.model.all])),
  };
  console.log('AK_QUANT_OK', JSON.stringify(summary));
} finally {
  await app.stop();
}
