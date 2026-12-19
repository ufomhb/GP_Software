// 独立的公司行动敏感性检验。只取公开的实施分配与登记信息，绝不写入用户或服务的分红记录。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import A from '../../src/services/paper-automation.js';
import { members } from './stock-comparison-data.mjs';

const snapshot = new URL('../../.probe/stock-actions-by-period-20261219.json.gz',import.meta.url);
const cols = 'REPORT_DATE,SECURITY_CODE,BONUS_IT_RATIO,BONUS_RATIO,IT_RATIO,PRETAX_BONUS_RMB,EQUITY_RECORD_DATE,EX_DIVIDEND_DATE,ASSIGN_PROGRESS,NOTICE_DATE';

export async function distributions() {
  const rows = [];
  for (const group of [1,2,3,4,5]) {
    const securities = members(group).map(id => '"' + id.slice(2) + '"').join(',');
    const filter = '(SECURITY_CODE in (' + securities + "))(EX_DIVIDEND_DATE>='2019-06-01')(EX_DIVIDEND_DATE<='2026-12-18')";
    const p = new URLSearchParams({ reportName:'RPT_SHAREBONUS_DET',columns:cols,filter,pageSize:'500',
      sortColumns:'EX_DIVIDEND_DATE',sortTypes:'-1',source:'WEB',client:'WEB' });
    const response = await fetch('https://datacenter-web.eastmoney.com/api/data/v1/get?' + p,
      { signal:AbortSignal.timeout(15000) });
    assert.equal(response.status,200);
    const {result,message} = await response.json();
    assert.ok(result?.data?.length && result.pages === 1 && result.data.length === result.count,message);
    rows.push(...result.data);
  }
  return rows.sort((a,b) => a.EX_DIVIDEND_DATE.localeCompare(b.EX_DIVIDEND_DATE)
    || a.SECURITY_CODE.localeCompare(b.SECURITY_CODE) || a.REPORT_DATE.localeCompare(b.REPORT_DATE));
}

export function convert(rows) {
  const lookup = new Map([1,2,3,4,5].flatMap(members).map(id => [id.slice(2),id]));
  const events = [], seen = new Set();
  const skipped = [];
  for (const b of rows) {
    const secid = lookup.get(b.SECURITY_CODE);
    assert.ok(secid);
    const exDate = b.EX_DIVIDEND_DATE.slice(0,10);
    const key = [secid,exDate,b.REPORT_DATE].join('/');
    assert.ok(b.REPORT_DATE && !seen.has(key),'同一报告期除息记录重复');
    seen.add(key);
    const recordDate = b.EQUITY_RECORD_DATE?.slice(0,10);
    const notice = b.NOTICE_DATE?.slice(0,10);
    if (b.ASSIGN_PROGRESS !== '实施分配' || !recordDate || !notice || !(notice <= recordDate && recordDate < exDate)) {
      skipped.push({secid,exDate,reason:'未确认实施或日期异常'});
      continue;
    }
    const cashPerShare = (b.PRETAX_BONUS_RMB ?? 0)/10;
    const shareRatio = b.BONUS_IT_RATIO ?? ((b.BONUS_RATIO || 0) + (b.IT_RATIO || 0));
    assert.ok(Number.isFinite(cashPerShare) && cashPerShare >= 0 && Number.isFinite(shareRatio) && shareRatio >= 0);
    const e = A.sanitizeCorporateEvent({secid,exDate,recordDate,cashPerShare,shareRatio,createdAt:Date.parse(notice)});
    if (!e) { skipped.push({secid,exDate,reason:'无有效分派'}); continue; }
    // 中交设计 2022、2023 两个报告期同日发放，按登记日同一仓位合并现金。
    const prev = events.at(-1);
    if (prev?.id === e.id) {
      assert.equal(e.recordDate,prev.recordDate);
      assert.equal(e.shareRatio + prev.shareRatio,0);
      prev.cashPerShare = Number((e.cashPerShare + prev.cashPerShare).toFixed(4));
    } else events.push(e);
  }
  assert.equal(new Set(events.map(e => e.id)).size,events.length);
  // 以公司 2025-50 号实施公告抽查：登记日 5 月 29 日，除息日 5 月 30 日，每股 0.28 元。
  const sample = events.find(e => e.secid === '1.600021' && e.exDate === '2025-05-30');
  assert.equal(sample?.cashPerShare,.28);
  assert.equal(sample.recordDate,'2025-05-29');
  return { events, skipped };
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
