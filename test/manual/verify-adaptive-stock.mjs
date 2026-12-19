// 联网手动复验。只向临时应用提交公开样本和回测请求，不开启扫描或交易。
// node test/manual/verify-adaptive-stock.mjs  需要可用的日线、沪深 300 和新浪 5 分钟行情。
import assert from 'node:assert/strict';
import { existsSync, realpathSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { startApp, bootstrapAdmin } from '../helpers/app.mjs';
import Q from '../../src/services/paper-quant.js';
import L from '../../src/services/paper-ledger.js';
import M from '../../lib/quant/stock-model.js';
import { compute } from '../../src/services/paper-research.js';

// --universe 单独检验仓库公开样本前 40 只，取数失败不补位，不根据回测表现改名单。
assert.ok(process.argv.length === 2 || (process.argv.length === 3 && ['--universe', '--periods'].includes(process.argv[2])));
const periods = process.argv[2] === '--periods';
const extended = periods || process.argv[2] === '--universe';
const groups = [
  [['0.000001', '平安银行'], ['1.600000', '浦发银行'], ['1.600519', '贵州茅台'], ['0.000333', '美的集团']],
  [['1.600036', '招商银行'], ['1.601318', '中国平安'], ['1.600276', '恒瑞医药'], ['0.300750', '宁德时代'],
    ['0.000858', '五粮液'], ['0.002594', '比亚迪'], ['1.601088', '中国神华'], ['1.600900', '长江电力'],
    ['1.601398', '工商银行'], ['0.000651', '格力电器']],
];
const app = await startApp({ mode: 'sqlite', env: {
  GP_IMAC_DISABLE: '1', GP_NAS_DISABLE: '1', GP_SWITCH_DISABLE: '1', GP_LOGS_LOCAL: '1',
  GP_WRITER_DIR: '', GP_WRITER_HOME: '', GP_REQUIRE_WRITER: '', GP_REQUIRE_WITNESS: '',
  GP_ROLE_FILE: '', GP_DATA_DIR: '', GP_INSTANCE: '', GP_PAPER_CLOCK: '', GP_PAPER_HOURS_DISABLE: '0',
} });
const route = '/api/admin/paper/quant', research = route + '/backtest';
const rules = Q.settings({ ...Q.DEFAULTS, engine: 'adaptive' });
const reports = [], missingQuotes = [];

function record(r, count, days) {
  assert.deepEqual(r.rules, rules);
  assert.ok(r.included && r.model.all.n && r.control && r.days === days);
  const { preview, ...model } = r.model;
  const { completed, passed, wins, reason } = r.validation;
  const { principal, fees, strategy, control, equal, index, interval, excessControl, stress,
    omitted, gaps, staleEnd, sources } = r;
  reports.push({ requested: count, principal, fees, strategy, control, equal, index, interval,
    excessControl, stress, omitted, gaps, staleEnd, sources, model, validation: { completed, wins, passed, reason } });
  console.error(count + '只 × ' + days + '日，截至 ' + strategy.to + '，' + model.all.n + ' 条已核对预测');
}

// 通过临时系统的未复权日线接口取一次长历史。每段重新以相同本金和默认费用从空仓运行，
// 严格截断至当时的交易日，包括训练、验证和用于核对的未来开盘价。
async function reviewPeriods(admin, watchlist, principal) {
  const days = 250;
  const now = Date.now(), today = L.shanghaiDateKey(now);
  const includeToday = now >= Date.parse(today + 'T15:30:00+08:00');
  const ids = [M.INDEX, ...watchlist.map(s => s.secid)];
  const feed = new Map();
  async function load() {
    while (ids.length) {
      const id = ids.shift();
      const { status, body } = await admin.get('/api/kline?secid=' + id + '&limit=1000&klt=101&fqt=0');
      if (status !== 200 || body?.stale || body?.fqt !== 0 || !Array.isArray(body?.candles)) continue;
      const bars = body.candles.filter(b => b.d < today || (includeToday && b.d === today));
      feed.set(id, { bars, source: body.source });
    }
  }
  await Promise.all(Array.from({ length: 4 }, load));
  const market = feed.get(M.INDEX)?.bars;
  assert.ok(market?.length >= 3 * days + M.HISTORY, '沪深 300 的完整日线不足 990 根');
  assert.ok(market.every((bar, i) => M.validBar(bar) && (!i || bar.d > market[i - 1].d)));
  const cfg = { trading: { volumeCap: false, slippageScale: false }, fees: L.normalizeFees({}) };
  for (const offset of [days * 2, days, 0]) {
    const end = market.at(-1 - offset).d;
    const history = id => (feed.get(id)?.bars || []).filter(b => b.d <= end).slice(-days - M.HISTORY);
    const stocks = watchlist.map(s => ({ ...s, bars: history(s.secid), source: feed.get(s.secid)?.source,
      ratio: /^(30|68)/.test(s.code) ? .2 : .1 }));
    const report = await compute({ rules, principal, cfg, days, end, stocks, index: history(M.INDEX), optimize: false });
    assert.equal(report.strategy.from, market.at(-days - offset).d);
    assert.equal(report.strategy.to, end);
    assert.equal(report.staleEnd, false);
    record(report, watchlist.length, days);
  }
}

try {
  assert.match(app.base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(realpathSync(dirname(app.work)), realpathSync(tmpdir()));
  const admin = await bootstrapAdmin(app, 'quantreview', randomBytes(20).toString('hex'));
  const paper = async () => {
    const state = await admin.get('/api/paper');
    assert.equal(state.status, 200);
    const { cash, availableCash, orders, trades, positions } = state.body;
    assert.equal((await admin.get(route)).body.enabled, false);
    return { cash, availableCash, orders, trades, positions };
  };
  const before = await paper();
  if (extended) {
    const source = JSON.parse(readFileSync(new URL('../../scripts/fixtures/session-universe.json', import.meta.url)));
    const ids = source.slice(0, 40);
    assert.equal(new Set(ids).size, 40);
    const quotes = await admin.get('/api/quotes?secids=' + ids.join(','));
    assert.equal(quotes.status, 200);
    const names = new Map(quotes.body.items.map(x => [x.secid, x.name]));
    missingQuotes.push(...ids.filter(id => !names.get(id)));
    groups.splice(0, groups.length, ids.filter(id => names.get(id)).map(id => [id, names.get(id)]));
  }
  for (const group of groups) {
    const watchlist = group.map(([secid, name]) => ({ secid, name, code: secid.slice(2) }));
    if (periods) {
      await reviewPeriods(admin, watchlist, before.cash);
      assert.deepEqual(await paper(), before);
      continue;
    }
    const saved = await admin.post('/api/portfolio', { watchlist });
    assert.ok(saved.status === 200 && !saved.body.conflict);
    for (const query of [{ days: 250 }, { days: 10, interval: '5m' }]) {
      const job = await admin.post(research, { ...query, rules, mode: 'current', optimize: false });
      assert.equal(job.status, 200, job.text);
      const deadline = Date.now() + 240000;
      let status;
      do {
        assert.ok(Date.now() < deadline, '回测超时');
        await pause(400);
        status = (await admin.get(research)).body;
      } while (['queued', 'loading', 'computing'].includes(status.phase));
      assert.equal(status.phase, 'done', status.error);
      assert.equal(status.applied, false);
      const r = status.report;
      assert.deepEqual((await admin.get(research + '?run=' + status.runId)).body.report, r);
      record(r, watchlist.length, query.days);
      assert.deepEqual(await paper(), before);
    }
  }
} finally { await app.stop(); }
assert.ok(!existsSync(app.work));
console.log(JSON.stringify({ reports, rules, missingQuotes, accountUnchanged: true, temporaryAppRemoved: true }, null, 2));
