// 独立的公司行动敏感性检验。只取公开的实施分配与登记信息，绝不写入用户或服务的分红记录。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import Actions from '../../src/services/stock-actions.js';
import { members } from './stock-comparison-data.mjs';

const snapshot = new URL('../../.probe/stock-actions-by-period-20261219.json.gz',import.meta.url);
const start = '2019-06-01', end = '2026-12-18';
const groups = [1,2,3,4,5];

export async function distributions() {
  const rows = [];
  for (const group of groups) rows.push(...await Actions.request(members(group),start,end));
  return rows.sort((a,b) => a.EX_DIVIDEND_DATE.localeCompare(b.EX_DIVIDEND_DATE)
    || a.SECURITY_CODE.localeCompare(b.SECURITY_CODE) || a.REPORT_DATE.localeCompare(b.REPORT_DATE));
}

export function convert(rows) {
  const events = Actions.convert(rows,groups.flatMap(members),start,end);
  const one = events.find(e => e.secid === '1.600720' && e.exDate === '2024-06-13');
  assert.equal(one?.cashPerShare,.3674);
  // 以公司 2025-50 号实施公告抽查：登记日 5 月 29 日，除息日 5 月 30 日，每股 0.28 元。
  const sample = events.find(e => e.secid === '1.600021' && e.exDate === '2025-05-30');
  assert.equal(sample?.cashPerShare,.28);
  assert.equal(sample.recordDate,'2025-05-29');
  return { events, skipped:[] };
}

export const readActions = () => convert(JSON.parse(gunzipSync(readFileSync(snapshot),{ maxOutputLength:2000000 })));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--fetch') {
    const rows = await distributions();
    writeFileSync(snapshot,gzipSync(JSON.stringify(rows)),{ flag:'wx' });
  }
  const { events, skipped } = readActions();
  console.log(events.length,'笔实施分配，',events.filter(e=>e.shareRatio).length,'笔含送转。剔除',skipped.length,'笔。');
}
