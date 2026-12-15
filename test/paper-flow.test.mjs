/**
 * 模拟盘资金流水 / 交割单 / 持仓分析纯逻辑测试（v2.27.0）
 * ---------------------------------------------------------------
 * 覆盖：
 * - 逐笔流水：买入流出 = 成交额 + 费用，卖出流入 = 成交额 − 费用；
 * - 分红入账、增量资金都记流入；
 * - 逐笔余额从初始资金累加，最后一位必须等于账户现金（对账口径）；
 * - 日期区间过滤只影响返回行，不影响余额；
 * - 交割单按交易日分组，期初 / 期末现金首尾相接；
 * - 持仓分析：仓位占比、行业分布、集中度（单只 > 40% 报警）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const F = require('../src/services/paper-flow.js');

const T1 = Date.parse('2026-11-24T10:00:00+08:00');
const T2 = Date.parse('2026-11-25T14:00:00+08:00');

function acc(extra = {}) {
  return {
    initial: 100000,
    cash: 100000,
    trades: [],
    corporate: {},
    capital: { injected: 0, events: [] },
    ...extra,
  };
}

test('v2.27.0 流水：买入流出含费用、卖出流入扣费用，余额末位等于账户现金', () => {
  const account = acc({
    cash: 100000 - 5005 + 6070,
    trades: [
      { ts: T1, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'buy', price: 10, shares: 500, amount: 5000, fee: 5, commission: 5, tax: 0 },
      { ts: T2, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'sell', source: 'batch', price: 12.2, shares: 500, amount: 6100, fee: 30, commission: 5, tax: 25 },
    ],
  });
  const res = F.cashFlowRows(account);
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].sourceLabel, '来源未记录');
  assert.equal(res.rows[1].sourceLabel, '批量操作');
  assert.equal(res.rows[0].cash, -5005, '买入：-(5000 + 5)');
  assert.equal(res.rows[0].balance, 94995);
  assert.equal(res.rows[1].cash, 6070, '卖出：6100 − 30');
  assert.equal(res.rows[1].balance, 101065);
  assert.equal(res.computedCash, account.cash, '逐笔累加 = 账户现金');
  assert.equal(res.mismatch, 0);
  assert.equal(res.summary.inflow, 6070);
  assert.equal(res.summary.outflow, 5005);
  assert.equal(res.summary.fees, 35);
});

test('v2.27.0 流水：分红与增量资金记流入，日期区间过滤不影响余额', () => {
  const account = acc({
    cash: 100000 + 2000 + 300,
    capital: { injected: 2000, events: [{ at: T1, amount: 2000, note: '加仓资金' }] },
    corporate: {
      'ev1:1.600519': { at: T2, eventId: 'ev1', secid: '1.600519', exDate: '2026-11-25', recordDate: '2026-11-24', entitled: 500, cash: 300, sharesBefore: 500, sharesAfter: 500 },
    },
  });
  const all = F.cashFlowRows(account);
  assert.equal(all.rows.length, 2);
  assert.equal(all.rows[0].kind, 'capital');
  assert.equal(all.rows[0].cash, 2000);
  assert.equal(all.rows[1].kind, 'dividend');
  assert.equal(all.rows[1].cash, 300);
  assert.equal(all.computedCash, account.cash);

  // 只取 11-25 那一天：行被过滤，但余额仍是全量余额
  const one = F.cashFlowRows(account, { from: '2026-11-25', to: '2026-11-25' });
  assert.equal(one.rows.length, 1);
  assert.equal(one.rows[0].balance, 102300, '余额是按全量流水算的，不是区间内累加');
  assert.equal(one.summary.count, 1);
});

test('v2.27.0 流水：历史费用口径变化导致的对账差额会显式给出', () => {
  const account = acc({
    cash: 90000,
    trades: [
      { ts: T1, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'buy', price: 10, shares: 500, amount: 5000, fee: 5 },
    ],
  });
  const res = F.cashFlowRows(account);
  // 初始 10 万 − 5005 = 94995，但账户现金只有 9 万 → 差 4995（模拟历史数据漂移）
  assert.equal(res.computedCash, 94995);
  assert.equal(res.mismatch, 4995);
});

test('v2.27.0 交割单：按交易日分组，期初 / 期末现金首尾相接', () => {
  const account = acc({
    cash: 100000 - 5005 + 1095 + 4775,
    trades: [
      { ts: T1, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'buy', price: 10, shares: 500, amount: 5000, fee: 5 },
      { ts: T1 + 3600000, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'sell', price: 11, shares: 100, amount: 1100, fee: 5 },
      { ts: T2, secid: '1.600519', code: '600519', name: '贵州茅台', side: 'sell', price: 12, shares: 400, amount: 4800, fee: 25 },
    ],
  });
  const days = F.statementDays(account);
  assert.equal(days.length, 2, '两天两页');
  assert.equal(days[0].date, '2026-11-25', '最新的一天排在最前');
  // 后一页（11-24）的期末 = 前一页（11-25）的期初
  assert.equal(days[1].closeCash, days[0].openCash, '跨日现金连续');
  assert.equal(days[1].openCash, 100000, '第一天期初 = 初始资金');
  assert.equal(days[0].closeCash, account.cash, '最后一天期末 = 账户现金');
  assert.equal(days[1].count, 2);
  assert.equal(days[0].count, 1);
  assert.equal(days[0].fee, 25);
});

test('v2.27.0 持仓分析：仓位占比按总资产算，行业汇总与集中度', () => {
  const positions = [
    { secid: '1.600519', code: '600519', name: '贵州茅台', industry: '白酒', shares: 100, marketValue: 50000, cost: 450, profit: 5000, profitPct: 11.1 },
    { secid: '0.300750', code: '300750', name: '宁德时代', industry: '电池', shares: 200, marketValue: 30000, cost: 140, profit: 2000, profitPct: 7.1 },
    { secid: '1.600036', code: '600036', name: '招商银行', industry: '银行', shares: 1000, marketValue: 20000, cost: 18, profit: 2000, profitPct: 11.1 },
  ];
  const mix = F.positionMix(positions, 100000);
  assert.equal(mix.total, 100000);
  assert.equal(mix.positions[0].weight, 50, '第一大重仓 50%');
  assert.equal(mix.positions[2].weight, 20);
  assert.equal(mix.industries.length, 3);
  assert.equal(mix.industries[0].name, '白酒');
  assert.equal(mix.industries[0].weight, 50);
  assert.equal(mix.concentration.top1, 50);
  assert.equal(mix.concentration.top3, 100);
  assert.equal(mix.concentration.count, 3);
  assert.equal(mix.concentration.overWeight.length, 1, '单只 > 40% 要报警');
  assert.equal(mix.concentration.overWeight[0].code, '600519');
});

test('v2.27.0 持仓分析：没有行业字段归「未分类」，0 股不参与统计', () => {
  const mix = F.positionMix([
    { secid: '1.600519', code: '600519', name: '贵州茅台', shares: 100, marketValue: 50000 },
    { secid: '0.000001', code: '000001', name: '平安银行', shares: 0, marketValue: 0 },
  ], 50000);
  assert.equal(mix.positions.length, 1, '0 股持仓不参与');
  assert.equal(mix.industries[0].name, '未分类');
  assert.equal(mix.industries[0].weight, 100);
});
