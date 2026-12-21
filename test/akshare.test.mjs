import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { startApp, bootstrapAdmin } from './helpers/app.mjs';
import adapter from '../lib/akshare.js';
import transport from '../lib/akshare-bridge.js';

// Inject only in the isolated copy. No test reads the user's database, needs
// Python or touches a real ETF board, even if environment flags are present.
function offlineBridge() {
  const fs = require('node:fs');
  const calls = line => fs.appendFileSync('calls.txt', line + '\n');
  global.fetch = async input => {
    const url = new URL(input);
    calls('http ' + url.pathname + ' ' + (url.searchParams.get('node') || ''));
    if (url.pathname === '/f10/lsjz') {
      const ready = url.searchParams.get('fundCode') === '000001';
      return Response.json({ Data: { LSJZList: ready ? [{ FSRQ: '2025-12-10', DWJZ: 2.5, JZZZL: 1.2 }] : [] } });
    }
    if (url.pathname.endsWith('/newSinaHy.php')) return new Response('var boards={"new_demo":"new_demo,Test,1"};');
    if (url.searchParams.get('node') === 'new_demo') {
      return Response.json([{ symbol: 'sh600519', code: '600519', trade: 100, name: 'A', changepercent: 1.5 }]);
    }
    throw Object.assign(new Error('offline'), { cause: { code: 'UND_ERR_SOCKET' } });
  };
  async function request(args) {
    calls('ak ' + args.feed + ' ' + (args.symbol || ''));
    if (args.feed === 'fund_open_fund_info_em') {
      return [{ 净值日期: '2025-12-09', 单位净值: 1.8, 日增长率: -1.25 }];
    }
    if (args.feed.includes('_ths')) return [
      { 序号: 1, 行业: '测试一', 行业指数: 123, 阶段涨跌幅: '2.00%', 净额: 2 },
      { 序号: 2, 行业: '测试二', 行业指数: 456, 阶段涨跌幅: '-1.23%', 净额: -1 },
    ];
    if (args.feed === 'stock_news_global_cls') return [
      { 发布日期: '2025-12-10', 发布时间: '09:25:00', 标题: '', 内容: '第一条' },
      { 发布日期: '2025-12-10', 发布时间: '09:30:00', 标题: '第二条', 内容: '第二条内容' },
    ];
    if (args.symbol === 'sh600000') throw new Error('上游连接失败');
    const row = { open: 10, close: 11, high: 12, low: 9, volume: 300, amount: 3200 };
    if (args.period) return ['09:35', '09:40'].map(t => ({ ...row, day: '2025-12-10 ' + t + ':00' }));
    return ['2025-12-09', '2025-12-10'].map(date => ({ ...row, date }));
  }
  return { enabled: true, request, close() {} };
}

async function isolated(t) {
  const app = await startApp({
    env: { GP_ETF_FLOW_ENABLED: '0' },
    beforeStart({ work, dataDir }) {
      writeFileSync(join(work, 'lib', 'akshare-bridge.js'),
        'module.exports.createBridge = ' + offlineBridge.toString() + ';');
      writeFileSync(join(dataDir, 'boards.json'), JSON.stringify({
        industry: [{ name: 'Test', code: 'BK1041' }, { name: 'TestExtra', code: 'BK1036' }], concept: [],
      }));
      writeFileSync(join(dataDir, 'ui-config.json'), JSON.stringify({ fundModules: { flow: true, proxy: true } }));
      writeFileSync(join(work, 'calls.txt'), '');
    },
  });
  t.after(() => app.stop());
  const client = await bootstrapAdmin(app);
  const get = async path => {
    const result = await client.get(path);
    assert.equal(result.status, 200, path + ' ' + result.text.slice(0, 140));
    return result.body;
  };
  const cap = async key => (await get('/api/source/status')).capabilities.find(c => c.key === key);
  return { client, get, cap, calls: () => readFileSync(join(app.work, 'calls.txt'), 'utf8') };
}

test('HTTP 主源断线或返回空表时才接手，基金恢复后回切，严格模式不会复用备用缓存', async t => {
  const { client, get, cap, calls } = await isolated(t);
  const path = '/api/kline?secid=1.600519&limit=30';
  const daily = await get(path);
  assert.equal(daily.source, 'akshare');
  assert.equal(daily.candles[0].v, 3);
  assert.equal(daily.akshareInterface, 'stock_zh_a_hist_tx');
  assert.equal((await cap('kline')).fallback, true);
  const minute = await get(path + '&klt=5');
  assert.equal(minute.candles[0].v, 300);
  assert.equal(minute.akshareInterface, 'stock_zh_a_hist_min_sina');
  assert.equal((await get(path + '&fqt=2')).fqtApplied, true);
  assert.equal((await get('/api/kline?secid=1.510300&limit=30&fqt=1')).fqtApplied, false);
  const lag = await get('/api/funds/detail?code=270042&type=open');
  assert.equal(lag.source, 'akshare');
  assert.equal(lag.latest.navAcc, null);
  assert.equal(lag.latest.date, '2025-12-09');
  assert.equal(lag.latest.pct, -1.25);
  assert.equal((await cap('fund')).active, 'akshare');
  assert.equal((await get('/api/funds/detail?code=000001&type=open')).source, 'eastmoney');
  assert.equal((await cap('fund')).fallback, false);
  assert.doesNotMatch(calls(), /ak fund_open_fund_info_em 000001/);
  const news = await get('/api/news');
  assert.equal(news.source, 'akshare');
  assert.deepEqual(news.items.map(x => x.title), ['第二条', '第一条']);
  const period = await get('/api/sectors/period?period=5d&type=concept');
  assert.equal(period.caliber.kind, 'net');
  assert.equal(period.items[0].main, null);
  assert.equal(period.stats.netInflow, 1);
  assert.deepEqual(period.compare.inflow, []);
  assert.doesNotMatch(calls(), /getBoardFlowHistory|fflow\/daykline/);
  // Same-day minute charts also request yesterday's close. Neither request may
  // add calls after entering strict mode.
  const previous = calls().match(/ak stock_zh_a_hist_tx sh600519/g);
  assert.equal((await client.post('/api/source/config', { strict: true })).status, 200);
  assert.notEqual((await client.get(path)).status, 200);
  assert.equal((await cap('kline')).order.includes('akshare'), false);
  assert.deepEqual(calls().match(/ak stock_zh_a_hist_tx sh600519/g), previous);
  assert.equal((await cap('kline')).fallback, false);
  await client.post('/api/source/config', { strict: false });
  assert.notEqual((await client.get('/api/kline?secid=1.600000&limit=30')).status, 200);
  assert.match((await cap('kline')).backupNote, /冷却/);
  assert.notEqual((await client.get('/api/kline?secid=1.600001&limit=30')).status, 200);
  assert.doesNotMatch(calls(), /ak stock_zh_a_hist_tx sh600001/);
});

test('停用 ETF 全榜时显隐偏好、直接请求、关联视图、手动探测均不触发批量取数', async t => {
  const { get, cap, calls } = await isolated(t);
  assert.equal((await get('/api/ui/config')).etfFlowEnabled, false);
  const etf = await cap('etfFlow');
  assert.equal(etf.disabled, true);
  assert.equal(etf.unavailable, false);
  assert.deepEqual(etf.order, []);
  assert.deepEqual((await get('/api/source/probe?cap=etfFlow')).results, []);
  const flow = await get('/api/funds/flow?type=inflow');
  assert.equal(flow.disabled, true);
  assert.equal(flow.totalNet, null);
  assert.equal((await get('/api/funds/daily-proxy')).disabled, true);
  const sector = await get('/api/funds/sector-flow');
  assert.equal(sector.disabled, true);
  assert.equal(sector.netInflow, null);
  assert.doesNotMatch(calls(), /etf_hq_fund|fflow\/daykline|fund_etf_spot_em/);
  assert.equal((await get('/api/kline?secid=1.510300')).akshareInterface, 'fund_etf_hist_sina');
});

test('板块成分股仅回退到同类同名新浪板块，不将近似名称或成交额当成主力数据', async t => {
  const { get } = await isolated(t);
  const path = '/api/sector/constituents?code=';
  const result = await get(path + 'BK1041');
  assert.equal(result.source, 'sina');
  assert.equal(result.items[0].mainYi, null);
  assert.equal(result.items[0].secid, '1.600519');
  assert.equal((await get(path + 'BK1036')).unavailable, true);
  assert.equal((await get(path + 'new_demo')).source, 'sina');
});

const day = '2026-06-18';
const point = { date: day, open: 10, close: 10.5, high: 11, low: 9, volume: 25050, amount: 263000 };
function reader(rows, time = '15:01:00') {
  return adapter.createAkshare({
    today: () => day, finishCandles: x => x, clock: () => Date.parse(day + 'T' + time + '+08:00'),
    bridge: { enabled: true, request: async () => rows },
  });
}

test('AKShare 精确区分沪深同码、指数、ETF、纳指与纳指 100，拒绝未覆盖的市场', () => {
  const series = (id, klt = 101, fqt = 0) => adapter.seriesFor(id, klt, 240, fqt);
  assert.equal(series('1.000001').feed, 'index_zh_daily_sina');
  assert.equal(series('0.000001').symbol, 'sz000001');
  assert.equal(series('0.399001').symbol, 'sz399001');
  assert.equal(series('100.NDX').symbol, '.IXIC');
  assert.equal(series('100.NDX100').symbol, '.NDX');
  assert.equal(series('1.510300').feed, 'fund_etf_hist_sina');
  assert.equal(series('0.159919', 5).feed, 'stock_zh_a_hist_min_sina');
  assert.equal(series('1.600519', 101, 1).adjust, 'qfq');
  assert.equal(series('1.600519', 101, 2).adjust, 'hfq');
  assert.equal(series('1.600519', 103).feed, 'stock_zh_a_hist_sina');
  for (const wrong of ['1.519001', '0.600519', '90.BK1036', '1.600519&url=x', '0.920001', '101.GC00Y']) {
    assert.equal(series(wrong), null);
  }
  assert.equal(series('1.510300', 101, 1), null);
  assert.equal(series('100.SPX', 5), null);
});

test('AKShare 日线按手、分钟按股，拒绝日期倒序、重复、未来日期、空价和异常高低价', async () => {
  const daily = await reader([point]).kline('1.600519');
  assert.equal(daily.candles[0].v, 250.5);
  assert.equal(daily.candles[0].a, 263000);
  const minutes = ['2026-06-17 15:00:00', day + ' 09:35:00', day + ' 09:40:00'].map(d => ({ ...point, day: d }));
  const ticks = await reader(minutes).kline('1.600519', 5, 600, 0, day);
  assert.deepEqual(ticks.candles.map(b => b.v), [25050, 25050]);
  const live = await reader(minutes, '09:36:10').kline('1.600519', 5, 600);
  assert.equal(live.candles.at(-1).d, day + ' 09:35:00');
  assert.equal((await reader(minutes).kline('1.600519', 1)).candles.length, 2);
  await assert.rejects(reader(minutes).kline('1.600519', 5, 600, 0, '2026-06-16'), { soft: true });
  for (const bad of [[], [point, point], [point, { ...point, date: '2026-06-17' }],
    ...[{ close: '' }, { volume: null }, { high: 10 }, { low: 0 }, { amount: -1 },
      { date: '2026-02-30' }, { date: '2026-06-19' }].map(x => [{ ...point, ...x }])]) {
    await assert.rejects(reader(bad).kline('1.600519'));
  }
});

test('AKShare 净值保留披露日期和缺项，同花顺资金净额与东财主力净额隔离', async () => {
  const rows = await reader([
    { 净值日期: '2026-06-15', 单位净值: 1.2, 日增长率: 0 },
    { 净值日期: '2026-06-16', 单位净值: 1.3, 日增长率: '' },
  ]).nav('270042');
  assert.equal(rows[0].FSRQ, '2026-06-16');
  assert.equal(rows[0].JZZZL, null);
  assert.equal(rows[0].LJJZ, null);
  assert.equal(rows[1].JZZZL, 0);
  const data = await reader([{ 序号: 1, 行业: '样本', 阶段涨跌幅: '1.23%', 净额: -1.5 }]).sectorPeriod('concept', 5);
  assert.equal(data.items[0].netYi, -1.5);
  assert.equal(data.items[0].pct, 1.23);
  assert.equal(data.items[0].main, null);
  assert.equal(data.items[0].amountYi, null);
});

function fakeProcess() {
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  proc.kill = () => { proc.killed = true; proc.stdout.end(); proc.stdin.end(); };
  proc.send = obj => proc.stdout.write(JSON.stringify(obj) + '\n');
  return proc;
}

test('AKShare 桥延迟启动、合并重复请求、限制并发并按请求编号匹配乱序回复', async t => {
  const proc = fakeProcess();
  const sent = [];
  proc.stdin.on('data', b => sent.push(JSON.parse(b)));
  let launches = 0;
  const bridge = transport.createBridge({ python: 'local', launch: (_exe, args, opts) => {
    assert.ok(args.includes('-I'));
    assert.equal(opts.shell, undefined);
    launches++;
    return proc;
  } });
  t.after(bridge.close);
  assert.equal(launches, 0);
  const jobs = [1, 1, 2, 3, 4].map(count => bridge.request({ count }));
  assert.equal(launches, 1);
  assert.equal(sent.length, 0);
  proc.send({ ready: true });
  assert.equal(sent.length, 3);
  for (const i of [2, 1, 3, 0]) proc.send({ id: sent[i].id, rows: [sent[i].count] });
  assert.deepEqual(await Promise.all(jobs), [[1], [1], [2], [3], [4]]);
  assert.equal(sent.length, 4);
  const empty = bridge.request({ count: 4 });
  proc.send({ id: sent.at(-1).id, error: 'empty' });
  await assert.rejects(empty, { soft: true });
  assert.equal(transport.pythonPath({ GP_AKSHARE: '0', GP_AKSHARE_PYTHON: process.execPath }), '');
});

test('虚拟环境启动失败只在握手前重试一次，不重复已发出的取数请求', async () => {
  const first = fakeProcess(), second = fakeProcess();
  const procs = [first, second];
  const writes = [];
  for (const p of procs) p.stdin.on('data', b => writes.push(JSON.parse(b)));
  const bridge = transport.createBridge({ python: 'local', launch: () => procs.shift() });
  const pending = bridge.request({ feed: 'test' });
  first.emit('close', 101);
  await new Promise(resolve => setTimeout(resolve, 290));
  assert.equal(writes.length, 0);
  second.send({ ready: true });
  assert.equal(writes.length, 1);
  second.emit('close', 101);
  await assert.rejects(pending, /本地进程不可用/);
});

test('AKShare 进程超时后回收并冷却，导入错误不泄漏原始异常', async () => {
  for (const reason of ['timeout', 'version', 'import', 'broken']) {
    const proc = fakeProcess();
    let starts = 0;
    const bridge = transport.createBridge({ python: 'local', launch() { starts++; return proc; }, requestMs: 15 });
    const pending = bridge.request({ feed: 'test' });
    if (reason === 'timeout') proc.send({ ready: true });
    else if (reason === 'broken') proc.stdout.write('confidential\n');
    else proc.send({ error: reason, details: 'confidential' });
    await assert.rejects(pending, err => !err.message.includes('confidential') && err.message.includes('AKShare'));
    assert.equal(proc.killed, true);
    await assert.rejects(bridge.request({ feed: 'test' }));
    assert.equal(starts, 1);
  }
});
