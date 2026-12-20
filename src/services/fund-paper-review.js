'use strict';

// 只用当时成功发送的成对记录检验固定过滤规则。不可用今日重仓回填历史。
const { createHash } = require('node:crypto');
const A = require('./paper-automation');
const { matchedModel } = require('./strategy-quant');
const VERSION = 'fund-stock-1';
const MODES = ['auto', 'shadow', 'off'];
const modeOf = mode => MODES.includes(mode) ? mode : 'auto';
const clock = (day, time) => Date.parse(day + 'T' + time + ':00+08:00');
const onTime = (day, time, at) => {
  const start = clock(day,time);
  return Number.isFinite(at) && start >= clock(day,'13:00') && at >= start && at < start + 240000
    && at < clock(day,'14:57');
};

// 调仓份额可以变化，股票池来自持有的基金代码。组合名单、规则、判定阈值、
// 推送时间或基金量化决策口径不同，不借用旧成绩。
const usesModel = rules => rules.quantWeight > 0 && rules.quantVeto !== 'off';
function contextKey(rows, store, slotTime) {
  const codes = rows.filter(r => r.held).map(r => String(r.code)).sort();
  const { rules, bands, quant } = store;
  const model = usesModel(rules) && matchedModel(quant, rows);
  return createHash('sha256').update(JSON.stringify([VERSION,codes,slotTime,rules,
    bands.addBand,bands.cutBand,model ? [model.version,quant.days] : null])).digest('hex');
}

function metrics(days, filtered) {
  const total = days.reduce((n,d) => n + d.eligible, 0);
  const rows = days.flatMap(d => d.items).filter(r => !filtered || !r.conflict);
  const right = rows.filter(r => r.right).length, decided = rows.length;
  return { right, decided, total, hitRate:decided ? right / decided : null,
    coverageRate:total ? decided / total : null };
}

function compare(days) {
  const base = metrics(days,false), filtered = metrics(days,true);
  const score = x => x.hitRate * Math.sqrt(x.coverageRate);
  return { base, filtered, conflicts:base.decided - filtered.decided,
    improved:filtered.decided > 0 && filtered.hitRate > base.hitRate && score(filtered) > score(base) };
}

function evidence({ store, key, asOf, judge }) {
  const matched = [];
  const mode = modeOf(store.paperMode);
  const seen = new Set();
  for (const record of store.records) {
    const p = record.paperReview;
    if (record.source !== 'push' || record.backfill || record.late || record.excludedFromValidation
        || p?.version !== VERSION || p.key !== key || !p.timely || p.mismatch || !Array.isArray(p.candidates)
        || !onTime(record.date,record.slotTime,record.sentAt) || record.date >= asOf
        || !record.eval || seen.has(record.date) || !Number.isInteger(p.eligible) || p.eligible < 1) continue;
    const labels = new Map((record.eval.forecasts || []).filter(f => f.paper).map(f => [f.code, f]));
    const directions = new Map((p.funds || []).map(f => [f.code,f.side]));
    const items = [];
    for (const candidate of p.candidates) {
      const f = labels.get(candidate.code);
      if (!['add','cut'].includes(candidate.action) || !Number.isFinite(f?.evalPct)
        || f.evalDate !== p.next || !(f.evalDate > record.date && f.evalDate < asOf)
        || !Number.isFinite(f.verifiedAt) || f.verifiedAt < clock(f.evalDate,'15:00')
        || f.verifiedAt >= clock(asOf,'00:00')) continue;
      const { verdict } = judge(candidate.action, f.evalPct, record.bands);
      if (verdict === 'right' || verdict === 'wrong') {
        const side = directions.get(candidate.code);
        items.push({ right:verdict === 'right', covered:Math.abs(side) === 1,
          conflict:candidate.conflict === true && side === (candidate.action === 'add' ? -1 : 1) });
      }
    }
    seen.add(record.date);
    matched.push({ date:record.date, eligible:p.eligible, items });
  }
  const recent = matched.sort((a,b) => a.date.localeCompare(b.date)).slice(-90);
  const { base, filtered, conflicts, improved } = compare(recent);
  const decided = recent.filter(d => d.items.length);
  const days = decided.length;
  const split = Math.floor(days / 2);
  const coveredDays = decided.filter(d => d.items.some(r => r.covered)).length;
  const conflictDays = decided.filter(d => d.items.some(r => r.conflict)).length;
  const reason = days < 20 || base.decided < 30 ? '需至少 20 个可判定实推日、30 条方向结果'
    : coveredDays < 10 ? '至少需要 10 天有可核对的重仓股共识'
    : conflicts < 6 || conflictDays < 5 ? '需至少 5 天、6 条可判定分歧'
    : filtered.decided < .7 * base.decided ? '筛选后可判定建议保留不足七成'
    : !improved || filtered.hitRate - base.hitRate < .03 - 1e-9 ? '命中提升未达 3 个百分点或覆盖调整后无增益'
    : ![decided.slice(0,split),decided.slice(split)].every(part => compare(part).improved)
      ? '前后两段未同时改善' : '';
  return { mode, days, coveredDays, base, filtered, conflicts, passed:!reason, reason:reason || '前后两段均改善' };
}

const engineLabels = { rules:'技术', adaptive:'自适应', multi:'多周期', breadth:'增强', trend:'趋势' };
function explain(signal) {
  if (!signal) return '';
  const details = Object.entries(signal.engines).map(([k,v]) =>
    engineLabels[k] + (v.side > 0 ? '偏强' : v.side < 0 ? '偏弱' : '分化'));
  if (!details.length) return '重仓股有效覆盖不足';
  return (signal.proxy ? '目标 ETF ' : '') + '重仓股' + (signal.side ? '' : '未形成共识，') + details.join('、');
}

function review({ port, classified, data, store, slotTime, judge, now = Date.now(), holidays = [] }) {
  if (store.paperMode === 'off') return classified;
  const { today, rows } = port;
  const held = rows.filter(r => r.held);
  const key = contextKey(rows, store, slotTime);
  const stats = evidence({ store, key, asOf:today, judge });
  const timely = onTime(today,slotTime,now) && A.isTradingDay(today,holidays);
  const fresh = data && Number.isFinite(data.at) && data.at <= now && now - data.at <= 30000
    && onTime(today,slotTime,data.at);
  const qualified = new Set(held.filter(r => !r.pctStale && !r.estimateFrozen && r.pctDate === today
    && r.price > 0 && Number.isFinite(r.decisionPct) && r.decisionPct > -100
    && ['official','estimate','holdings','etf','market'].includes(r.decisionKind)).map(r => r.code));
  const funds = timely && fresh ? data.funds.filter(f => qualified.has(f.code)) : [];
  const signals = new Map(funds.map(f => [f.code, f]));
  const covered = funds.filter(f => f.side).length;
  const model = matchedModel(store.quant, rows);
  const mismatch = usesModel(store.rules) && [...classified.add,...classified.cut].some(i =>
    i.rule !== 'concentration' && (model ? i.quant?.model !== model.version
      || (model.trainedAt && i.quant?.trainedAt !== model.trainedAt) : !!i.quant));
  const enabled = stats.mode === 'auto' && stats.passed && timely && !!covered && !mismatch;
  const reason = !timely ? '不在下午准点推送窗口'
    : mismatch ? '基金量化基线变化或预测缺失'
    : !fresh ? '盘中复核数据暂不可用'
    : !covered ? '有效覆盖或方向共识不足'
    : stats.mode === 'shadow' ? '仅对照' : stats.reason;
  const candidates = [], observe = [...classified.observe];
  const filter = item => {
    if (item.rule === 'concentration') return [item];
    const signal = signals.get(item.code);
    const conflict = signal?.side === (item.action === 'add' ? -1 : 1);
    candidates.push({ code:item.code, action:item.action, conflict });
    const text = explain(signal);
    if (conflict && enabled) {
      observe.push({ ...item, rule:'paper-conflict', targetShares:item.shares, delta:0, ratioPct:0,
        reason:'原' + (item.action === 'add' ? '加仓' : '减仓') + '信号与' + text + '相反，本次观察' });
      return [];
    }
    return text ? [{ ...item, reason:item.reason + '。' + text + (conflict ? '，与原建议相反，仅记录' : '') }] : [item];
  };
  // 原有每日上限、量化否决和风控都已执行。移入观察后不从候补名单递补。
  const add = classified.add.flatMap(filter), cut = classified.cut.flatMap(filter);
  const hold = classified.hold.map(item => {
    const signal = signals.get(item.code);
    return signal?.side ? { ...item, reason:item.reason + '。' + explain(signal) } : item;
  });
  const risk = classified.cut.filter(i => i.rule === 'concentration').length;
  const eligible = Math.max(qualified.size, classified.add.length + classified.cut.length
    + classified.hold.length + classified.observe.length) - risk;
  const paperReview = { version:VERSION, key, timely, mismatch, mode:stats.mode, reason, held:held.length, covered,
    eligible, used:observe.length - classified.observe.length, at:fresh ? data.at : null,
    next:A.nextWorkday(A.dateAddDays(today,1),holidays), candidates, funds, stats };
  return { ...classified, add, cut, hold, observe, paperReview };
}

function reportLine(p) {
  if (!p) return '';
  const { base, filtered, days } = p.stats;
  const comparison = base.decided ? '。同批实推 ' + days + ' 天，原方向命中 ' + base.right + '/' + base.decided
    + '，筛选试算 ' + filtered.right + '/' + filtered.decided : '';
  const status = p.used ? p.used + ' 条转观察' : p.mode === 'auto' && p.stats.passed && p.covered && !p.mismatch ? '无需过滤' : '保留原建议';
  return '模拟盘复核 ' + p.covered + '/' + p.held + ' 只形成共识，' + status + '（' + p.reason + '）' + comparison
    + '。披露重仓股方向仅供参考。';
}

module.exports = { MODES, modeOf, contextKey, evidence, review, reportLine };
