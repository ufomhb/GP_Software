// 可重复的周期间隔、量价和报价。仅用于检验流程，不能用来说明预测优势。
import A from '../../src/services/paper-automation.js';
import L from '../../src/services/paper-ledger.js';
import Q from '../../src/services/paper-quant.js';
import M from '../../lib/quant/stock-model.js';
import Minute from '../../src/services/paper-intraday.js';

export const id = '1.600001';
export const security = { secid: id, name: '周期样本', ratio: 0.1 };
export const rules = { ...Q.DEFAULTS, engine: 'adaptive', edgeBps: 10, riskBps: 10 };
export const cfg = { fees: L.normalizeFees({ slippageBps: 5 }), trading: {} };
export const at = (day, time = '14:40') => Date.parse(day + 'T' + time + ':00+08:00');
export function sample(n = 510) {
  let day = '2026-12-18';
  const bars = [], index = [];
  for (let i = n; i > 0; i--) {
    const c = L.round2(12 + 1.15 * Math.sin(i / 4) + 0.15 * Math.sin(i / 7));
    const v = Math.round(42000 + 7000 * Math.cos(i / 5));
    const o = L.round2(c - .02);
    bars.unshift({ d: day, c, o, h: L.round2(c + .1), l: L.round2(c - .08), v, a: c * v * 100 });
    const m = L.round2(3900 + 36 * Math.cos(i / 6) + i / 10);
    index.unshift({ d: day, o: m - 2, c: m, h: m + 10, l: m - 9, v: 1000000, a: 2e9 });
    day = A.prevTradingDay(day);
  }
  return { days: 120, end: bars.at(-1).d, principal: 1000000, index, cfg: structuredClone(cfg), rules: { ...rules },
    stocks: [{ ...security, bars, source: 'eastmoney' }], optimize: false };
}

export function minuteBars(rows) {
  return rows.slice(-10).flatMap(b => [...Minute.times, '15:00'].map((time, i) => {
    const p = i === 0 ? b.o : b.c;
    return { d: b.d + ' ' + time + ':00', o: p, c: p, h: b.h, l: b.l, v: b.v * 100 / 48, a: b.a / 48 };
  }));
}

export function quote(data, secid, day, time = '14:40') {
  const bars = secid === M.INDEX ? data.index : data.stocks[0].bars;
  const i = bars.findIndex(b => b.d === day);
  const b = bars[i], prevClose = bars[i - 1].c;
  return { secid, code: secid.slice(2), name: secid === M.INDEX ? '沪深 300' : security.name,
    quoteAt: at(day, time), quoteDate: day, price: b.c, prevClose, priceMode: 'live', open: b.o,
    low: b.l, high: b.h, volume: b.v * 11 / 12, amount: b.a * 11 / 12,
    pct: (b.c / prevClose - 1) * 100, quoteSource: 'fixture' };
}

export function market(data, day) {
  const histories = new Map(), quotes = new Map();
  for (const secid of [id, M.INDEX]) {
    const bars = secid === id ? data.stocks[0].bars : data.index;
    histories.set(secid, { candles: bars.filter(b => b.d <= day).slice(-M.HISTORY), source: 'eastmoney' });
    quotes.set(secid, quote(data, secid, day));
  }
  return { histories, quotes };
}
