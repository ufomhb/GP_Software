'use strict';

const { dateAddDays, nextWorkday, prevTradingDay, isTradingDay } = require('./paper-automation');
const DIP = 'score-strong-dip';
const stamp = (d,t) => Date.parse(d + 'T' + t + ':00+08:00');
const isDip = i => i.action === 'add' && i.rule === DIP;

// 用存下来的决策判断是否连续两天提出加仓，不读取前一日尚未披露的回评。
// 算“实际建议”只看 items，转观察的候选只进入另一个成对试验。
function afternoon(r) {
  return !r.late && !r.revisedFrom && !r.decisionFrozen
    && r.createdAt >= stamp(r.date,'14:30') && r.createdAt < stamp(r.date,'14:57');
}

function summarize(rows) {
  const right = rows.filter(x => x.right).length;
  return { days:new Set(rows.map(x => x.date)).size, decided:rows.length, right,
    hitRate:rows.length ? right / rows.length : null };
}

function historyOfAdds({ records, codes, asOf, holidays = [], judge }) {
  const before = stamp(asOf,'00:00');
  const byDate = new Map();
  for (const r of records) {
    if (!r || r.backfill || r.excludedFromValidation || !['auto','manual','push'].includes(r.source)
      || !(r.date < asOf) || !isTradingDay(r.date,holidays) || !Number.isFinite(r.createdAt)
      || !(r.createdAt >= stamp(r.date,'00:00') && r.createdAt < stamp(dateAddDays(r.date,1),'00:00'))) continue;
    byDate.set(r.date,r);
  }
  const previous = date => {
    const r = byDate.get(prevTradingDay(date,holidays));
    return new Set((r && afternoon(r) ? r.items || [] : []).filter(isDip).map(i => String(i.code)));
  };
  const past = [...byDate.values()].filter(r => Number.isFinite(r.eval?.evaluatedAt)
    && r.eval.evaluatedAt < before && Array.isArray(r.eval.items))
    .sort((a,b) => a.date.localeCompare(b.date)).slice(-90);
  const rows = [];
  for (const r of past) {
    const next = nextWorkday(dateAddDays(r.date,1),holidays);
    if (!(next < asOf) || r.eval.evaluatedAt < stamp(next,'15:00')) continue;
    const prior = previous(r.date);
    const labels = new Map(r.eval.items.filter(isDip).map(i => [String(i.code),i]));
    for (const item of r.items || []) {
      const code = String(item.code);
      if (!isDip(item) || !codes.has(code)) continue;
      const label = labels.get(code);
      if (label?.evalDate !== next || !Number.isFinite(label.evalPct)) continue;
      labels.delete(code);
      const { verdict } = judge('add',label.evalPct,r.bands);
      if (!['right','wrong'].includes(verdict)) continue;
      const intraday = afternoon(r) && item.estimateFrozen !== true;
      rows.push({ date:r.date, right:verdict === 'right', intraday, repeat:intraday && prior.has(code) });
    }
  }
  return {
    previous:previous(asOf),
    history:{ all:summarize(rows), afternoon:summarize(rows.filter(x => x.intraday)),
      repeat:summarize(rows.filter(x => x.repeat)) },
  };
}

// 同日样本外回放。基金概率可以改变排序、放行和每日名额，因此两侧按实际
// 加仓名单比较；若名单变了，不能用减仓命中掩盖加仓退化或几乎不再加仓。
function compareQuantAdds(original, enhanced) {
  const pick = records => records.flatMap(r => (r.eval?.items || [])
    .filter(i => i.action === 'add' && i.rule !== 'concentration')
    .map(i => ({date:r.date,key:r.date + '/' + i.code,verdict:i.verdict,right:i.verdict === 'right'})));
  const left = pick(original), right = pick(enhanced);
  const keys = rows => rows.map(r => r.key).sort().join(',');
  const changed = keys(left) !== keys(right);
  const count = rows => summarize(rows.filter(r => r.right || r.verdict === 'wrong'));
  const base = count(left), quant = count(right);
  const score = s => s.hitRate * Math.sqrt(s.decided);
  const reason = !changed ? ''
    : Math.min(base.decided,quant.decided) < 10 || Math.min(base.days,quant.days) < 5
      ? '加仓名单改变，两组各需至少 5 天、10 条可判定加仓'
    : quant.decided < .7 * base.decided ? '量化后可判定加仓不足原来的七成'
    : quant.hitRate < base.hitRate || score(quant) < score(base)
      ? '量化后加仓命中率或覆盖调整后的表现下降' : '';
  return {base,quant,changed,passed:!reason,reason};
}

module.exports = { historyOfAdds, isDip, compareQuantAdds };
