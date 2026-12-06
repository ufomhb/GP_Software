/* 自选基金加仓 / 减仓流水回溯（v2.16.0）
   ---------------------------------------------------------------
   断言核心口径：加仓 / 减仓只影响操作日之后的逐日盈亏；
   操作日之前（以及操作日当天按操作前份额）的历史收益完全不变。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
// 用「仓库根 + 相对路径」算 URL：CI（Linux）与本机（Windows）都能解析，不写死盘符
const fundpnl = await import(pathToFileURL(join(ROOT, 'public', 'js', 'views', 'fundpnl.js')).href);
const { computeFundDailyPnl } = fundpnl;

const near = (a, b, eps = 0.011) => assert.ok(Math.abs(Number(a) - Number(b)) <= eps, `${a} ≉ ${b}`);
const DAY = (d) => Date.parse(`${d}T12:00:00+08:00`);

const SERIES = [{
  code: '000001',
  points: [
    { d: '2026-11-02', c: 1.0 },
    { d: '2026-11-03', c: 1.1 },
    { d: '2026-11-04', c: 1.2 },
    { d: '2026-11-05', c: 1.3 },
  ],
}];

test('加仓：历史日盈亏按原份额，操作日当天新增份额不赚不亏，之后按新份额', () => {
  const withOps = computeFundDailyPnl(SERIES, {
    '000001': {
      shares: 150, cost: 1.05, addedAt: DAY('2026-11-01'),
      ops: [{ id: 'op1', at: DAY('2026-11-04'), type: 'add', shares: 50, nav: 1.2, beforeShares: 100, afterShares: 150 }],
    },
  });
  const baseline = computeFundDailyPnl(SERIES, {
    '000001': { shares: 100, cost: 1.0, addedAt: DAY('2026-11-01') },
  });
  const byDate = new Map(withOps.rows.map((r) => [r.d, r]));
  const baseByDate = new Map(baseline.rows.map((r) => [r.d, r]));
  // 11-03 加仓前一天：100 份 × (1.1-1.0) = 10，与没加仓完全一致
  near(byDate.get('2026-11-03').pnl, 10);
  near(byDate.get('2026-11-03').pnl, baseByDate.get('2026-11-03').pnl);
  // 11-04 加仓当天：仍按 100 份 × (1.2-1.1) = 10
  near(byDate.get('2026-11-04').pnl, 10);
  near(byDate.get('2026-11-04').pnl, baseByDate.get('2026-11-04').pnl);
  // 11-04 市值体现新增 50 份：150 × 1.2 = 180（投入不是收益）
  near(byDate.get('2026-11-04').mv, 180);
  // 11-05 起按 150 份：150 × (1.3-1.2) = 15
  near(byDate.get('2026-11-05').pnl, 15);
});

test('减仓：操作日之前与当天不变，之后按剩余份额', () => {
  const calc = computeFundDailyPnl(SERIES, {
    '000001': {
      shares: 60, cost: 1.0, addedAt: DAY('2026-11-01'),
      ops: [{ id: 'op2', at: DAY('2026-11-05'), type: 'reduce', shares: 40, nav: 1.3, beforeShares: 100, afterShares: 60 }],
    },
  });
  const byDate = new Map(calc.rows.map((r) => [r.d, r]));
  near(byDate.get('2026-11-04').pnl, 10); // 100 × (1.2-1.1)
  near(byDate.get('2026-11-04').pnl, 10);
  // 减仓当天仍按 100 份计当天涨跌：100 × (1.3-1.2) = 10
  near(byDate.get('2026-11-05').pnl, 10);
  // 当天收盘市值按减仓后的 60 份：60 × 1.3 = 78
  near(byDate.get('2026-11-05').mv, 78);
});

test('没有流水时与旧口径完全一致（当前份额静态加权）', () => {
  const calc = computeFundDailyPnl(SERIES, {
    '000001': { shares: 100, cost: 1.0, addedAt: DAY('2026-11-01') },
  });
  const byDate = new Map(calc.rows.map((r) => [r.d, r]));
  near(byDate.get('2026-11-02').pnl, 0);
  near(byDate.get('2026-11-03').pnl, 10);
  near(byDate.get('2026-11-04').pnl, 10);
  near(byDate.get('2026-11-05').pnl, 10);
  near(byDate.get('2026-11-05').mv, 130);
});

const { intradayVsIndex, rangeVsIndexWithIntraday } = fundpnl;

test('v2.16.0：当日盘中曲线只保留 09:30～15:00（集合竞价 / 盘后点剔除）', () => {
  const calc = intradayVsIndex({
    funds: [{ code: 'A1', points: [
      { t: '09:15', v: 1.0 },
      { t: '09:25', v: 2.0 },
      { t: '09:30', v: 0.2 },
      { t: '10:30', v: 0.8 },
      { t: '15:00', v: 1.5 },
      { t: '15:05', v: 3.0 },
    ] }],
    index: { name: '上证指数', points: [
      { t: '09:15', v: 0.5 },
      { t: '09:30', v: 0.1 },
      { t: '15:00', v: 0.6 },
      { t: '15:30', v: 0.9 },
    ] },
  }, { A1: { shares: 100 } });
  assert.ok(calc);
  assert.deepEqual(calc.points.map((p) => p.t), ['09:30', '10:30', '15:00']);
  assert.deepEqual(calc.indexPoints.map((p) => p.t), ['09:30', '15:00']);
  near(calc.points[0].v, 0.2);
  near(calc.points[2].v, 1.5);
});

test('v2.16.0：本周只有两个日线点时，把今日盘中曲线接在昨天累计收益后面', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const dailyCalc = {
    points: [
      { d: '2026-11-27', me: 0, index: 0, excess: 0 },
      { d: today, me: 2.5, index: 1.0, excess: 1.5 },
    ],
    baseDate: '2026-11-27',
    rangeLabel: '本周',
  };
  const merged = rangeVsIndexWithIntraday(dailyCalc, {
    funds: [{ code: 'A1', points: [{ t: '09:30', v: 0.1 }, { t: '10:30', v: 0.6 }, { t: '15:00', v: 1.2 }] }],
    index: { name: '上证指数', points: [{ t: '09:30', v: 0.05 }, { t: '10:30', v: 0.4 }, { t: '15:00', v: 0.8 }] },
  }, { A1: { shares: 100 } });
  assert.ok(merged);
  assert.equal(merged.intraday, true);
  // 第一个日线点保留，今日原日线点被盘中曲线替代
  assert.equal(merged.points[0].d, '2026-11-27');
  assert.equal(merged.points.filter((p) => p.d === today).length, 0);
  const intraday = merged.points.filter((p) => String(p.d).startsWith(today));
  assert.equal(intraday.length, 3, '今天有 3 个盘中点');
  near(intraday[0].me, 0 + 0.1);
  near(intraday[2].me, 0 + 1.2);
  near(intraday[2].index, 0 + 0.8);
});
