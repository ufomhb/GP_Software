'use strict';

// 仅限管理员主动发起的日线历史回测。公开停复牌表用于收盘后的资料复核，
// 不参与预测、定价、撮合、实盘或模拟盘风控。预计复牌日不能替代复牌成交。
const Q = require('./paper-quant');
const L = require('./paper-ledger');
const M = require('../../lib/quant/stock-model');
const HAIRCUT = 20;
const error = message => { throw new Error('公开停复牌' + message); };
const wholeDay = s => {
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const n = Date.parse(s);
  return Number.isFinite(n) && new Date(n).toISOString().slice(0,10) === s;
};
function validate(ids, from, to) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 600 || !ids.every(id => typeof id === 'string' && Q.isStock(id))
      || new Set(ids).size !== ids.length || !wholeDay(from) || !wholeDay(to) || from > to) error('查询范围无效');
}

async function request(ids, from, to, transport = fetch) {
  validate(ids, from, to);
  if (ids.length > 40) error('单批最多 40 只');
  const codes = ids.map(id => '"' + id.slice(2) + '"').join(',');
  // DATETIME 只是服务端检索的起点，可能返回后续记录。另限起止时间并逐条复核。
  const filter = '(MARKET="全部")(DATETIME=\'' + from + '\')(SUSPEND_START_DATE>=\'' + from
    + '\')(SUSPEND_START_DATE<=\'' + to + '\')(SECURITY_CODE in (' + codes + '))';
  const p = new URLSearchParams({ reportName:'RPT_CUSTOM_SUSPEND_DATA_INTERFACE', columns:'ALL',
    filter, pageSize:'500', sortColumns:'SUSPEND_START_DATE,SECURITY_CODE', sortTypes:'-1,1', source:'WEB', client:'WEB' });
  let body;
  try {
    const r = await transport('https://datacenter-web.eastmoney.com/api/data/v1/get?' + p,
      { signal:AbortSignal.timeout(12000), redirect:'error' });
    if (!r.ok) throw new Error('HTTP');
    body = await r.json();
  } catch { error('查询失败，请稍后重试或取消核对'); }
  if (body?.code === 9201 && body.result === null && body.message === '返回数据为空') return [];
  const v = body?.result;
  if (body?.success !== true || v?.pages !== 1 || !Array.isArray(v.data) || v.count !== v.data.length || v.count > 500) {
    error('记录不完整，未使用部分结果');
  }
  return v.data;
}

function convert(rows, ids, from, to) {
  validate(ids, from, to);
  const selected = new Set(ids), seen = new Set(), records = [];
  for (const row of rows) {
    const code = row?.SECURITY_CODE;
    const sh = typeof code === 'string' && code.startsWith('6');
    const secid = (sh ? '1.' : '0.') + code;
    if (typeof code !== 'string' || !selected.has(secid) || row.SECUCODE !== code + (sh ? '.SH' : '.SZ')) {
      error('证券或交易所不匹配');
    }
    const start = String(row.SUSPEND_START_DATE).slice(0,10);
    if (!wholeDay(start) || start < from || start > to || row.SUSPEND_START_DATE !== start + ' 00:00:00') {
      error('停牌起始日期异常');
    }
    if (!['停牌一天','连续停牌'].includes(row.SUSPEND_EXPIRE) || row.SUSPEND_START_TIME !== start + ' 09:30:00') continue;
    const last = String(row.SUSPEND_END_TIME).slice(0,10);
    const resume = String(row.PREDICT_RESUME_DATE).slice(0,10);
    if (!wholeDay(last) || !wholeDay(resume) || last < start || resume <= last || resume > to
        || row.SUSPEND_END_TIME !== last + ' 15:00:00' || row.PREDICT_RESUME_DATE !== resume + ' 00:00:00'
        || (row.SUSPEND_EXPIRE === '停牌一天' && last !== start)) continue;
    const key = secid + '/' + start;
    if (seen.has(key)) error('全天记录重复');
    seen.add(key);
    records.push({ secid, start, last, resume });
  }
  records.sort((a,b) => a.secid.localeCompare(b.secid) || a.start.localeCompare(b.start));
  for (let i = 1; i < records.length; i++) {
    const a = records[i-1], b = records[i];
    if (a.secid === b.secid && b.start <= a.resume) error('停复牌区间重叠');
  }
  return records;
}

async function supplement({ ids, from, to, check, transport }) {
  validate(ids,from,to);
  const records = [];
  for (let i=0; i<ids.length; i+=40) {
    check();
    const part = ids.slice(i,i+40);
    records.push(...convert(await request(part,from,to,transport),part,from,to));
  }
  check();
  return { source:'eastmoney', from, to, records };
}

const valid = bar => M.validBar(bar) && Number.isFinite(bar.v) && bar.v > 0;

// 每个窗口各自核对。停牌全程必须在窗内、没有任何来源报价，前收与随后首个交易日
// 的真实开收盘和成交量齐全；跨除权、未复牌、缺一段、来源冲突一律保留缺价。
// 只记录当日实际持有的头寸，不能用事后查到的复牌信息避开信号或补做交易。
function ledger(data, start, end) {
  const { dates, suspensions, principal } = data;
  const ranges = new Map(), runs = [], conflicts = new Set(), gaps = new Set();
  let stress = 0, exposure = 0;
  for (const r of suspensions.records) {
    if (r.last < dates[start] || r.start > dates[end-1]) continue;
    if (!ranges.has(r.secid)) ranges.set(r.secid, []);
    ranges.get(r.secid).push(r);
  }
  const pending = new Map();
  function trade(secid,day) {
    if (ranges.get(secid)?.some(r => r.start <= day && day <= r.last)) conflicts.add(secid);
  }
  function mark(i, positions, securities, prices, equity, peak) {
    let value = 0;
    const day = dates[i];
    for (const [secid,p] of Object.entries(positions)) {
      if (!(p.shares > 0)) continue;
      const bar = securities.get(secid)?.samples[i]?.bar;
      if (valid(bar)) {
        if (ranges.get(secid)?.some(r => r.start <= day && day <= r.last)) conflicts.add(secid);
        continue;
      }
      gaps.add(day);
      value += p.shares * (prices.get(secid)?.price || 0);
      let gap = pending.get(secid);
      if (!gap || gap.b !== i-1) {
        gap = { secid, a:i, b:i, shares:p.shares, clean:true };
        pending.set(secid,gap);
        runs.push(gap);
      }
      gap.b = i;
      if (bar || gap.shares !== p.shares || data.reported?.get(secid)?.has(day)) gap.clean = false;
    }
    if (value > 0 && equity > 0 && principal * peak > 0) {
      exposure = Math.max(exposure, 100 * value / equity);
      stress = Math.max(stress, 100 * (1 - (equity - HAIRCUT * value / 100) / (principal * peak)));
    }
  }
  function result(byId, mdd, missingDays) {
    const details = runs.map(({secid,a,b,shares,clean}) => {
      const first = dates[a], last = dates[b], resume = b+1 < end ? dates[b+1] : null;
      const rows = byId.get(secid).samples;
      const pre = a > start ? rows[a-1].bar : null, next = resume ? rows[b+1].bar : null;
      const seen = data.reported?.get(secid);
      const unique = seen?.get(dates[a-1]) === 1 && seen?.get(resume) === 1;
      const proofs = ranges.get(secid)?.filter(r => r.start === first && r.last === last && r.resume === resume);
      const action = data.events.some(e => e.secid === secid && first <= e.exDate && e.exDate <= resume);
      const reason = !resume ? '窗口结束仍缺报价'
        : !clean || conflicts.has(secid) ? '报价或持仓与全天停牌冲突'
        : !valid(pre) || !valid(next) || !unique ? '停牌前或复牌成交缺失、重复或无效'
        : action ? '跨分红送转'
        : proofs?.length !== 1 ? '无完整停复牌记录' : '';
      return { secid, first, last, days:b-a+1, shares, resume, verified:!reason, reason,
        ...(!reason ? { previous:pre.c, open:next.o, jump:L.round4(100 * (next.o / pre.c - 1)) } : {}) };
    });
    const verified = details.filter(r => r.verified).length;
    return { complete:!conflicts.size && gaps.size === missingDays && verified === details.length,
      verified, unverified:details.length-verified, conflicts:[...conflicts], details,
      maxWeight:L.round4(exposure), haircut:HAIRCUT, stressMdd:Math.max(mdd,L.round4(stress)) };
  }
  return { mark, trade, result };
}

function compare(candidate, baseline, days, limit) {
  const issues = [];
  if (days < 10) issues.push('不足 10 个交易日');
  for (const [side,r] of [['策略',candidate],['对照',baseline]]) {
    if (r.sells < 2) issues.push(side+'卖出少于 2 笔');
    if (!r.review?.complete) issues.push(side+'持仓缺报未核实或报价冲突');
  }
  const adequate = !issues.length;
  if (candidate.pct <= baseline.pct) issues.push('收益未超过对照');
  if (candidate.mdd > baseline.mdd) issues.push('回撤高于对照');
  if (candidate.haltedAt) issues.push('策略触发回撤停买');
  const confirmed = !issues.length;
  // 对照缺价不能抬高候选的允许回撤。压力情景不回写账本，不改变成交。
  if (adequate && candidate.mdd <= baseline.mdd && candidate.review.stressMdd > baseline.mdd) issues.push('停牌折价后回撤高于对照');
  if (adequate && candidate.review.stressMdd >= limit) issues.push('停牌折价后回撤触线');
  return { adequate, confirmed, passed:!issues.length, issues };
}

function summary(windows, limit) {
  const result = { completed:0, confirmedWins:0, wins:0, passed:false, all:false, haircut:HAIRCUT };
  if (windows.length !== 3) return result;
  for (const w of windows) {
    w.review = compare(w.candidate,w.baseline,w.days,limit);
    result.completed += Number(w.review.adequate);
    result.confirmedWins += Number(w.review.confirmed);
    result.wins += Number(w.review.passed);
  }
  const enough = result.completed === 3 && L.round4(windows.reduce((s,w) => s+w.excess,0) / 3) > 0
    && !windows.some(w => w.candidate.haltedAt || w.candidate.review?.stressMdd >= limit);
  result.passed = enough && result.wins >= 2;
  result.all = enough && result.wins === 3;
  return result;
}

module.exports = { request, convert, supplement, ledger, compare, summary, HAIRCUT };
