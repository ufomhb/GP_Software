'use strict';

// 5 分钟线按结束时间标记。最后一段包含收盘竞价，只用日线收盘估值，绝不在 15:00 撮合。
const Q = require('./paper-quant');
const Strategy = require('./stock-strategy');
const Model = require('../../lib/quant/stock-model');
const times = Array.from({ length: 47 }, (_, i) => {
  const minutes = i < 24 ? 575 + 5 * i : 785 + 5 * (i - 24);
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
});
const tradable = i => i > 0 && i !== 24; // 不跨午休接收信号
const timestamp = (day, time) => Date.parse(day + 'T' + time + ':00+08:00');

function group(candles) {
  const grouped = new Map();
  for (const b of candles || []) {
    const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(?::00)?$/.exec(b?.d);
    if (!match || !times.includes(match[2])) continue;
    if (!grouped.has(match[1])) grouped.set(match[1], new Map());
    const slice = grouped.get(match[1]);
    // 重复时点无法确认当时可见的是哪根线，视为缺报。
    slice.set(match[2], slice.has(match[2]) ? null : b);
  }
  return grouped;
}

// 新浪分钟量为股，模拟报价和常用日线量为手。逐根累积，不读取当日完整日线的高低、成交量或收盘。
function snapshots({ secid, name, day, grouped, prevClose }) {
  const bars = grouped.get(day);
  if (!bars || !(prevClose > 0)) return [];
  let open = 0, high = 0, low = Infinity, volume = 0, amount = 0;
  const quotes = [];
  for (const time of times) {
    const b = bars.get(time);
    // 缺口之后累计量价不完整，保留缺口前已生成的信号，不用后续数据向前回填。
    if (!Model.validBar(b) || !Number.isFinite(b.v) || !(b.v >= 0) || !Number.isFinite(b.a) || !(b.a >= 0)) break;
    if (!open) open = b.o;
    low = Math.min(low, b.l);
    high = Math.max(high, b.h);
    amount += b.a;
    volume += b.v / 100;
    quotes.push(b.v > 0 && b.a > 0 ? { secid, name, code: secid.slice(2), open, high, low, amount, volume,
      price: b.c, prevClose, pct: 100 * (b.c / prevClose - 1), quoteAt: timestamp(day, time),
      quoteSource: 'sina-5m', quoteDate: day, priceMode: 'live' } : null);
  }
  return quotes;
}

function marketSeries(candles, calendar, indexMap) {
  const grouped = group(candles);
  const market = calendar.slice(1).map((day, i) => snapshots({ secid: Model.INDEX, name: '沪深 300',
    day, grouped, prevClose: indexMap.get(calendar[i]).c }));
  const count = market.reduce((n, rows) => n + rows.filter(Boolean).length, 0);
  if (!count) throw new Error('沪深 300 分钟线缺失，无法回放盘中信号');
  return { market, stats: { period: '5m', marketGaps: market.length * times.length - count, available: 0, expected: 0 } };
}

function prices({ secid, name, day, grouped, prevClose, source, history, context, previousContext, market, stats, eligible }) {
  const quotes = snapshots({ secid, name, day, grouped, prevClose });
  if (eligible) stats.expected += times.length;
  return quotes.map((q, i) => {
    if (!q) return null;
    const point = { price: q.price, amount: q.amount };
    if (eligible) {
      point.score = Q.scoreOf(q, history, day, context?.previous || history.candles.at(-1)?.d);
      if (point.score != null) {
        if (market[i]) stats.available++;
        point.prediction = Strategy.live({ context, quote: q, market: market[i], day,
          previous: history.candles.at(-1).d, source });
        if (context?.breadthCheck) {
          require('./stock-breadth-panel').stage(point, point.prediction, context, context.breadthCheck,
            q, market[i], day, source);
        } else if (previousContext) point.previousPrediction = Strategy.live({ context: previousContext, quote: q,
          market: market[i], day, previous: history.candles.at(-1).d, source });
      }
    }
    return point;
  });
}

module.exports = { group, snapshots, times, tradable, timestamp, marketSeries, prices };
