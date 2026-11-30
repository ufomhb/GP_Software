/* 模拟盘盈亏日历收益率（v2.16.0）
   ---------------------------------------------------------------
   断言：入金当天 / 含入金的周、月区间，分母 = 期初权益 + 区间增量资金；
   没有入金的历史日 / 历史月保持原口径不变。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const { paperPnlSummary, paperDailyRows } = await import(pathToFileURL(join(ROOT, 'public', 'js', 'views', 'paperpnl.js')).href);
const { fundCalendarBuckets } = await import(pathToFileURL(join(ROOT, 'public', 'js', 'views', 'fundpnl.js')).href);

const near = (a, b, eps = 0.011) => assert.ok(Math.abs(Number(a) - Number(b)) <= eps, `${a} ≉ ${b}`);

const ROWS = [
  { d: '2026-11-20', pnl: 0, pct: 0, mv: 990000, base: 990000, flow: 0 },
  { d: '2026-11-23', pnl: 10000, pct: 0.33, mv: 3000000, base: 990000, flow: 2000000 },
  { d: '2026-11-24', pnl: 5000, pct: 0.17, mv: 3005000, base: 3000000, flow: 0 },
  { d: '2026-11-27', pnl: -2000, pct: -0.07, mv: 3003000, base: 3005000, flow: 0 },
];

test('v2.16.0 周收益率：含 200 万入金的这一周按 100 万 + 200 万 = 300 万本金', () => {
  // 最后一天是 11-27（周五），本周从 11-23（周一）开始，基准日是 11-20
  const paper = { total: 3003000, principal: 3000000, injected: 2000000, profit: 3000, profitPct: 0.1 };
  const summary = paperPnlSummary(ROWS, { todayFlow: 0 }, paper);
  // 11-23..11-27 盈亏 = 10000 + 5000 - 2000 = 13000；基准 990000 + 入金 2000000 = 2990000
  near(summary.weekPnl, 13000);
  near(summary.weekPct, (13000 / 2990000) * 100);
  // 旧口径 13000 / 990000 = 1.31%，会放大 3 倍
  assert.ok(summary.weekPct < 0.5, '不能被旧本金放大');
});

test('v2.16.0 日历：入金日 / 含入金的月份分母摊入金，没有入金的历史月不变', () => {
  const month = fundCalendarBuckets(ROWS, { unit: 'month', year: '2026', metric: 'rate' });
  const nov = month.tiles.find((t) => t.month === '2026-11');
  // 11 月：13000 / (990000 + 2000000) = 0.43%
  near(nov.value, (13000 / 2990000) * 100);
  const day = fundCalendarBuckets(ROWS, { unit: 'day', yearMonth: '2026-11', metric: 'rate' });
  const cell23 = day.weeks.flat().find((c) => c && c.d === '2026-11-23');
  near(cell23.value, (10000 / 2990000) * 100);
  const cell24 = day.weeks.flat().find((c) => c && c.d === '2026-11-24');
  near(cell24.value, (5000 / 3000000) * 100, 0.02);
  // 没有入金的月份（构造 10 月一行）保持 pnl/base
  const oct = fundCalendarBuckets([{ d: '2026-10-09', pnl: 1000, mv: 1001000, base: 1000000, flow: 0 }], { unit: 'month', year: '2026', metric: 'rate' });
  near(oct.tiles.find((t) => t.month === '2026-10').value, 0.1);
  // 自选基金行的行结构没有 flow 字段：仍按 pnl/base，不能被 NaN 污染
  const legacy = fundCalendarBuckets([{ d: '2026-10-09', pnl: 1000, mv: 1001000, base: 1000000 }], { unit: 'month', year: '2026', metric: 'rate' });
  near(legacy.tiles.find((t) => t.month === '2026-10').value, 0.1);
});

test('v2.16.0 今日实时点：入金当天 pct = 盈亏 / (昨日权益 + 今日入金)', () => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const data = { rows: ROWS.filter((r) => r.d !== today), todayFlow: 2000000 };
  const paper = { total: 5008000, injected: 2000000, principal: 3000000 };
  const merged = paperDailyRows(data, paper);
  const last = merged.rows[merged.rows.length - 1];
  if (last.d === today) {
    // 最后一行是 11-27（3003000），今日总资产 5008000 = 3003000 + 入金 200 万 + 盈亏 5000
    near(last.pnl, 5000);
    near(last.pct, (5000 / (3003000 + 2000000)) * 100);
  }
});
