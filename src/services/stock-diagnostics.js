'use strict';

// 诊断代码不参与排序和交易。按初始本金折算百分点，逐日记录开盘成交后与收盘持仓市值。
// 用昨日收盘持仓对应指数隔夜收益、今日开盘持仓对应指数日内收益。个股及执行为剩余项。
const L = require('./paper-ledger');

function canAttribute(data) {
  if (!data.multi || data.interval || !data.useIndex) return false;
  const ids = new Set(data.series.map(s => s.secid));
  return !data.events.some(e => ids.has(e.secid) && e.exDate >= data.dates[0] && e.exDate <= data.dates.at(-1));
}

function exposureTrace(principal) {
  let n = 0, previousValue = 0, previousClose = null;
  let overnight = 0, intraday = 0, gaps = 0, movements = 0, matched = 0;
  const pct = v => L.round4(100 * v / principal);
  return {
    record(index, opening, close) {
      n++;
      const gap = previousClose ? index.o / previousClose - 1 : 0;
      const move = index.c / index.o - 1;
      overnight += previousValue;
      intraday += opening;
      gaps += gap;
      movements += move;
      matched += previousValue * gap + opening * move;
      previousValue = close;
      previousClose = index.c;
    },
    result(report) {
      if (!n) return null;
      const constant = (overnight * gaps + intraday * movements) / n;
      return { exposure:pct(constant), timing:pct(matched - constant),
        stockAndExecution:pct(report.profit + report.fees - matched), fees:pct(-report.fees), net:report.pct };
    },
  };
}

// 旧模型的漏斗以股日为单位，独立于真实持仓、买入次数与委托限制。末项不代表可成交。
function priorFunnel(data, rules) {
  const r = { ready:0, validated:0, calm:0, up:0, edge:0, days:0 };
  const dates = new Set();
  for (const stock of data.series) for (const s of stock.samples) {
    const p = s.previousPrediction;
    if (!s.active || !p?.ready) continue;
    r.ready++;
    if (!p.quality.passed) continue;
    r.validated++;
    if (p.market.stress) continue;
    r.calm++;
    if (p.up <= .5) continue;
    r.up++;
    if (p.expected <= rules.edgeBps / 100) continue;
    r.edge++;
    dates.add(s.signalDay);
  }
  return { ...r, days:dates.size };
}

module.exports = { canAttribute, exposureTrace, priorFunnel };
