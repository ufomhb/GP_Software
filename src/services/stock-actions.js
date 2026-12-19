'use strict';

// 仅供管理员主动选择的历史回放。请求中只含股票代码、起止日和固定字段。
// 不维护全局分红表，不能修改模拟盘。缺页、重复记录和不一致时停止，避免给出半份结果。
const A = require('./paper-automation');
const Q = require('./paper-quant');
const columns = 'REPORT_DATE,SECURITY_CODE,BONUS_IT_RATIO,BONUS_RATIO,IT_RATIO,PRETAX_BONUS_RMB,EQUITY_RECORD_DATE,EX_DIVIDEND_DATE,ASSIGN_PROGRESS,NOTICE_DATE';
const fail = message => { throw new Error('公开分红送转' + message); };

function date(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d(?: 00:00:00)?$/.test(s)) return '';
  const day = s.slice(0,10), time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === day ? day : '';
}

function validate(ids, from, to) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 600 || !ids.every(Q.isStock)
      || new Set(ids.map(id => id.slice(2))).size !== ids.length
      || !from || date(from) !== from || !to || date(to) !== to || from > to) fail('查询范围无效');
}

async function request(ids, from, to, transport = fetch) {
  validate(ids,from,to);
  if (ids.length > 40) fail('单批最多 40 只');
  const securities = ids.map(id => '"' + id.slice(2) + '"').join(',');
  const filter = '(SECURITY_CODE in (' + securities + "))(EX_DIVIDEND_DATE>='" + from + "')(EX_DIVIDEND_DATE<='" + to + "')";
  const p = new URLSearchParams({reportName:'RPT_SHAREBONUS_DET',columns,filter,pageSize:'500',
    sortColumns:'EX_DIVIDEND_DATE',sortTypes:'-1',source:'WEB',client:'WEB'});
  let body;
  try {
    const r = await transport('https://datacenter-web.eastmoney.com/api/data/v1/get?' + p,
      { signal:AbortSignal.timeout(12000), redirect:'error' });
    if (!r.ok) throw new Error('HTTP');
    body = await r.json();
  } catch { fail('请求失败，请稍后重试或取消补充'); }
  if (body?.code === 9201 && body.result === null && body.message === '返回数据为空') return [];
  const result = body?.result;
  if (body?.success !== true || !Array.isArray(result?.data) || result.pages !== 1 || result.count > 500
      || result.count !== result.data.length) fail('记录不完整，未采用部分数据');
  const symbols = new Set(ids.map(id => id.slice(2)));
  if (result.data.some(row => !symbols.has(row?.SECURITY_CODE))) fail('返回了范围外的股票');
  return result.data;
}

function convert(rows, ids, from, to) {
  validate(ids,from,to);
  const lookup = new Map(ids.map(id => [id.slice(2),id]));
  const unique = new Set(), events = new Map();
  for (const row of rows) {
    const secid = lookup.get(row?.SECURITY_CODE);
    const exDate = date(row?.EX_DIVIDEND_DATE), recordDate = date(row?.EQUITY_RECORD_DATE);
    const notice = date(row?.NOTICE_DATE), report = date(row?.REPORT_DATE);
    if (!secid || !exDate || exDate < from || exDate > to || !report || !notice || !recordDate
        || notice > recordDate || recordDate >= exDate || row.ASSIGN_PROGRESS !== '实施分配') fail('日期或实施状态异常');
    const key = [secid,exDate,report].join('/');
    if (unique.has(key)) fail('同一报告期记录重复');
    unique.add(key);
    const parts = [row.PRETAX_BONUS_RMB,row.BONUS_IT_RATIO,row.BONUS_RATIO,row.IT_RATIO];
    if (parts.some(x => x !== null && !(Number.isFinite(x) && x >= 0))) fail('金额或送转比例异常');
    const cashPerShare = (row.PRETAX_BONUS_RMB ?? 0) / 10;
    const shareRatio = row.BONUS_IT_RATIO ?? ((row.BONUS_RATIO || 0) + (row.IT_RATIO || 0));
    if (row.BONUS_IT_RATIO != null && (row.BONUS_RATIO != null || row.IT_RATIO != null)
        && Math.abs(shareRatio - (row.BONUS_RATIO || 0) - (row.IT_RATIO || 0)) > .0001) fail('送转比例不一致');
    const e = A.sanitizeCorporateEvent({secid,exDate,recordDate,cashPerShare,shareRatio,createdAt:Date.parse(notice)});
    if (!e) fail('没有有效分派金额');
    // 两个报告期在同日派现，必须用同一登记日的原始仓位计息。不同送转情形不推算。
    const prev = events.get(e.id);
    if (prev) {
      if (e.recordDate !== prev.recordDate || e.shareRatio + prev.shareRatio !== 0) fail('同日多笔分派无法合并');
      prev.cashPerShare = Number((prev.cashPerShare + e.cashPerShare).toFixed(4));
    } else events.set(e.id,e);
  }
  return [...events.values()].sort((a,b) => a.exDate.localeCompare(b.exDate) || a.code.localeCompare(b.code));
}

function merge(registered, feed, ids, from, to) {
  const selected = new Set(ids);
  const key = e => e.secid + '/' + e.exDate;
  const events = new Map();
  for (const e of registered) if (selected.has(e.secid) && e.exDate >= from && e.exDate <= to) {
    if (events.has(key(e))) fail('发现同一股票同日有多条登记记录，请先核对');
    events.set(key(e),e);
  }
  const local = events.size;
  let overlap = 0;
  const added = [];
  for (const e of feed) {
    const existing = events.get(key(e));
    if (existing) {
      if ((existing.recordDate && existing.recordDate !== e.recordDate)
          || (existing.cashPerShare ?? 0) !== e.cashPerShare || (existing.shareRatio ?? 0) !== e.shareRatio) {
        fail('与已登记记录冲突，请核对 ' + e.code + ' ' + e.exDate);
      }
      overlap++;
      // 已登记的金额优先，登记日留空时用已核实的日期，不修改原对象。
      if (!existing.recordDate) events.set(key(e),{...existing,recordDate:e.recordDate});
    } else {
      events.set(key(e),e);
      added.push({secid:e.secid,exDate:e.exDate,recordDate:e.recordDate,cashPerShare:e.cashPerShare,shareRatio:e.shareRatio});
    }
  }
  return { events:[...events.values()], detail:{source:'eastmoney',from,to,registered:local,overlap,added} };
}

async function supplement({ids, from, to, registered, check, transport}) {
  validate(ids,from,to);
  const rows = [];
  for (let i=0; i<ids.length; i+=40) {
    check();
    rows.push(...await request(ids.slice(i,i+40),from,to,transport));
  }
  check();
  return merge(registered,convert(rows,ids,from,to),ids,from,to);
}

module.exports = { request, convert, supplement };
