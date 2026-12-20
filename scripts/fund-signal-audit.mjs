#!/usr/bin/env node
// 仅读取策略日志 JSON，不启动服务或载入可能自动迁移数据的存储层。
import { readFileSync } from 'node:fs';
import { createStrategyLog } from '../src/services/strategy-log.js';

const usage = '用法  node scripts/fund-signal-audit.mjs [策略日志.json]，默认读取 data/strategy-log.json';
const percent = value => Number.isFinite(value) ? (value * 100).toFixed(2) + '%' : '暂无样本';

function report(file) {
  const { records } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(records)) throw new Error();
  const dates = new Set();
  const push = [], other = [], backfill = [];
  for (const r of records) {
    // 日志按日期唯一。重复日期不能当作独立的两次实推。
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r?.date) || dates.has(r.date)) throw new Error();
    dates.add(r.date);
    if (r.backfill || r.source === 'backfill') backfill.push(r);
    else if (r.source === 'push') push.push(r);
    else other.push(r);
  }

  const { buildStats } = createStrategyLog({});
  const summary = (label, rows) => {
    const { days, predictive: p } = buildStats({ records: rows });
    return [
      label, `记录 ${rows.length} 天`, `已评 ${days} 天`, `可判方向 ${p.decidedDays} 天`,
      `对 ${p.right} 条，错 ${p.wrong} 条`, `命中率 ${percent(p.hitRate)}`,
      `覆盖率 ${percent(p.coverageRate)}${p.total ? `（${p.decided}/${p.total}）` : ''}`,
    ].join('  ');
  };
  return [
    summary('实际推送', push),
    summary('自动或手动记录（未标记为推送）', other),
    summary('历史回填', backfill),
    `实际推送中留有模拟盘复核记录（paperReview）的共 ${push.filter(r => r.paperReview != null).length} 天。`,
    '命中率和覆盖率仅统计已评价记录，剔除集中度减仓。方向命中率只看可判对错的加减仓，覆盖率分母含不变和观察。',
  ].join('\n');
}

const args = process.argv.slice(2);
if (args[0] === '--help' || args[0] === '-h') {
  console.log(usage);
} else if (args.length > 1) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    console.log(report(args[0] ?? new URL('../data/strategy-log.json', import.meta.url)));
  } catch {
    // 解析错误可能包含原文及本机用户名，不直接打印异常。
    console.error('读取失败，请检查文件是否可读、是否为策略日志 JSON，以及 records 中的日期是否完整且唯一。');
    process.exitCode = 1;
  }
}
