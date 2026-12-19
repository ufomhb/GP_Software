// 日线回放的收益差分解。仅适用于本次无出入金、未登记公司行动的空仓起步回放。
// 以昨日收盘持仓匹配指数隔夜涨跌，以今日成交后开盘持仓匹配指数日内涨跌。
import assert from 'node:assert/strict';
import L from '../../src/services/paper-ledger.js';

export function attribution(data, report) {
  assert.ok(!data.events.length && !data.interval && data.useIndex);
  assert.equal(report.curve.length, data.dates.length);
  const positions = new Map(), fills = new Map(), marks = new Map(), trades = [];
  for (const row of report.fills) {
    if (!fills.has(row.day)) fills.set(row.day, []);
    fills.get(row.day).push(row);
  }
  const n = data.dates.length;
  let overnight = 0, intraday = 0, overnightReturn = 0, intradayReturn = 0, market = 0;
  let previous = null, cash = data.principal;
  const exposure = () => [...positions].reduce((s,[id,p]) => s + p.shares * marks.get(id), 0);
  for (const [i, day] of data.dates.entries()) {
    const index = data.indexMap.get(day);
    const before = exposure();
    for (const stock of data.series) {
      const bar = stock.samples[i].bar;
      if (bar) marks.set(stock.secid, bar.o);
    }
    for (const f of fills.get(day) || []) {
      const value = f.shares * f.price;
      if (f.side === 'buy') {
        assert.ok(!positions.has(f.secid));
        const next = L.round2(cash - L.buyCostOf(value, data.cfg.fees, f.secid));
        positions.set(f.secid, { shares:f.shares, start:i, debit:cash - next });
        cash = next;
      } else {
        const p = positions.get(f.secid);
        assert.equal(p.shares, f.shares);
        const next = L.round2(cash + L.sellProceedsOf(value, data.cfg.fees, f.secid));
        trades.push({ days:i - p.start, pnl:next - cash - p.debit });
        positions.delete(f.secid);
        cash = next;
      }
    }
    const after = exposure();
    const gap = previous ? index.o / previous - 1 : 0;
    const dayReturn = index.c / index.o - 1;
    overnight += before;
    intraday += after;
    overnightReturn += gap;
    intradayReturn += dayReturn;
    market += before * gap + after * dayReturn;
    for (const stock of data.series) {
      const bar = stock.samples[i].bar;
      if (bar) marks.set(stock.secid, bar.c);
    }
    assert.ok(Math.abs(cash + exposure() - report.curve[i].equity) < .05, '逐日资金核对失败 ' + day);
    previous = index.c;
  }
  const pct = amount => L.round4(amount / data.principal * 100);
  const scale = overnight / n * overnightReturn + intraday / n * intradayReturn;
  const wins = trades.filter(t => t.pnl > 0), losses = trades.filter(t => t.pnl <= 0);
  const avg = (list, key) => list.length ? L.round2(list.reduce((s,p) => s + p[key], 0) / list.length) : null;
  return {
    avgExposurePct:report.averageExposurePct, investedDays:report.investedDays,
    exposure:pct(scale), timing:pct(market - scale), stockAndExecution:pct(report.profit + report.fees - market),
    fees:pct(-report.fees), net:report.pct, avgHoldingDays:avg(trades,'days'), completed:trades.length,
    wins:wins.length, averageWin:avg(wins,'pnl'), averageLoss:avg(losses,'pnl'), open:positions.size,
    openProfit:L.round2(exposure() - [...positions.values()].reduce((s,p) => s + p.debit, 0)),
  };
}

export function entryFunnel(data, rules) {
  const r = { ready:0, validated:0, calm:0, up:0, edge:0, days:0 };
  const dates = new Set();
  for (const stock of data.series) for (const s of stock.samples) {
    const p = s.prediction;
    if (!p?.ready) continue;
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
  r.days = dates.size;
  return r;
}
