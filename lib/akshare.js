'use strict';

const { createBridge } = require('./akshare-bridge');

const overseas = new Map([
  ['100.SPX', '.INX'], ['100.NDX', '.IXIC'], ['100.NDX100', '.NDX'], ['100.DJIA', '.DJI'],
  ['100.HSI', 'HSI'], ['124.HSTECH', 'HSTECH'],
]);
const minutes = [1, 5, 15, 30, 60];

function seriesFor(secid, klt, limit, fqt) {
  if (!Number.isInteger(limit) || limit < 1 || ![0, 1, 2].includes(fqt)) return null;
  const minute = minutes.includes(klt);
  if (!minute && ![101, 102, 103].includes(klt)) return null;
  const count = Math.min(10000, (limit + 1) * (klt === 102 ? 5 : klt === 103 ? 23 : 1));
  if (overseas.has(secid)) {
    const symbol = overseas.get(secid);
    return klt === 101 ? { feed: symbol.startsWith('.') ? 'index_us_daily_sina' : 'index_hk_daily_sina',
      symbol, count } : null;
  }
  const index = /^(1\.000|0\.399)\d{3}$/.test(secid);
  const stock = /^(1\.(60|68)|0\.(00|30))\d{4}$/.test(secid);
  const etf = /^(1\.(51[0-8]|5[68]\d)|0\.15\d)\d{3}$/.test(secid);
  if (!index && !stock && !etf) return null;
  const symbol = (secid.startsWith('1.') ? 'sh' : 'sz') + secid.slice(2);
  if (minute) return { feed: 'stock_zh_a_hist_min_sina', symbol, period: klt, count: Math.min(1970, count) };
  if (index) return { feed: 'index_zh_daily_sina', symbol, count };
  if (etf) return fqt ? null : { feed: 'fund_etf_hist_sina', symbol, count };
  // Tencent paginates by year. Use a single full-history feed for lengthy raw backtests.
  if (count > 700 && !fqt) return { feed: 'stock_zh_a_hist_sina', symbol, count };
  return { feed: 'stock_zh_a_hist_tx', symbol, count, adjust: ['', 'qfq', 'hfq'][fqt] };
}

function number(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function dateOk(day, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > today) return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function noData() {
  throw Object.assign(new Error('AKShare 暂无该标的或时段数据'), { soft: true });
}

function bars(rows, spec, today) {
  const minute = Boolean(spec.period);
  const hk = spec.feed === 'index_hk_daily_sina';
  const us = spec.feed === 'index_us_daily_sina';
  let previous = '';
  if (!rows.length) noData();
  return rows.map(row => {
    const d = String(minute ? row.day : row.date);
    const [o, c, h, l] = [row.open, row.close, row.high, row.low].map(number)
      // 港股指数的收盘值多保留三位，最高/最低只到两位。
      .map(n => hk && n != null ? Number(n.toFixed(2)) : n);
    const volume = number(row.volume);
    const amount = number(row.amount);
    if (!dateOk(d.slice(0, 10), today) || d <= previous ||
        (minute ? !/^.{10} (?:[01]\d|2[0-3]):[0-5]\d:00$/.test(d) : d.length !== 10) ||
        !(l > 0 && l <= Math.min(o, c) && Math.max(o, c) <= h) ||
        volume == null || volume < 0 || amount < 0) {
      throw new Error('AKShare K 线日期或量价异常');
    }
    previous = d;
    // 本系统日线量为手，新浪分钟线量为股。成交额单位为元，缺报不补零。
    return { d, o, c, h, l, v: minute || hk || us ? volume : volume / 100,
      a: us && amount === 0 ? null : amount };
  });
}

function createAkshare({ bridge = createBridge(), today, finishCandles, aggregateCandles, clock = Date.now }) {
  async function kline(secid, klt = 101, limit = 160, fqt = 0, date = '') {
    if (date && (!dateOk(date, today()) || Date.parse(today()) - Date.parse(date) > 430 * 86400000)) noData();
    const spec = seriesFor(secid, klt, limit, fqt);
    if (!spec) noData();
    // Record request time, so a fetch crossing the close cannot "confirm" an unfinished day.
    const collectedAt = clock();
    const rows = await bridge.request(spec);
    let candles = finishCandles(bars(rows, spec, today()));
    if (spec.period) {
      // 盘中可能返回正在形成的下一根线，回放只能看见采集时已经结束的周期。
      candles = candles.filter(x => Date.parse(x.d.replace(' ', 'T') + '+08:00') <= collectedAt);
      if (!candles.length) noData();
    }
    if (spec.period && (date || klt === 1)) {
      const day = date || candles.at(-1).d.slice(0, 10);
      candles = candles.filter(x => x.d.slice(0, 10) === day);
      if (!candles.length || (date && candles.length < 2)) noData();
    }
    if (klt === 102 || klt === 103) candles = aggregateCandles(candles, klt === 102 ? 'week' : 'month');
    return { candles: candles.slice(-limit), collectedAt, source: 'akshare', akshareInterface: spec.feed,
      fqtApplied: !spec.period || fqt === 0 };
  }

  async function nav(code, pages = 1) {
    if (!/^\d{6}$/.test(code)) noData();
    const feed = 'fund_open_fund_info_em';
    const rows = await bridge.request({ feed, symbol: code, count: Math.min(10000, pages * 20) });
    let previous = '';
    const day = today();
    if (!rows.length) noData();
    return rows.map(row => {
      const d = row['净值日期'];
      const value = number(row['单位净值']);
      if (!dateOk(d, day) || d <= previous || !(value > 0)) throw new Error('AKShare 净值日期或数值异常');
      previous = d;
      return { FSRQ: d, DWJZ: value, JZZZL: number(row['日增长率']), LJJZ: null,
        source: 'akshare', akshareInterface: feed };
    }).reverse();
  }

  async function news(limit = 40) {
    const feed = 'stock_news_global_cls';
    const rows = await bridge.request({ feed, count: 20 });
    const day = today();
    const items = rows.filter(row => dateOk(row['发布日期'], day) &&
      /^\d{2}:\d{2}:\d{2}$/.test(row['发布时间']) && (row['标题'] || row['内容'])).map((row, i) => {
      const time = row['发布日期'] + ' ' + row['发布时间'];
      const summary = String(row['内容'] || '');
      return { id: 'cls-' + time + '-' + i, title: row['标题'] || summary.slice(0, 52),
        summary, time, stocks: [], url: 'https://www.cls.cn/telegraph' };
    }).sort((a, b) => b.time.localeCompare(a.time)).slice(0, limit);
    return { items, source: 'akshare', akshareInterface: feed };
  }

  // Only for the separate display ranking. Never substitute THS net flows for
  // Eastmoney's large-order signal in the strategy, watchlist or board history.
  async function sectorPeriod(type, days) {
    const feed = type === 'concept' ? 'stock_fund_flow_concept_ths' : 'stock_fund_flow_industry_ths';
    const rows = await bridge.request({ feed, period: days, count: 1000 });
    const items = rows.map(row => ({
      code: 'ths-' + type + '-' + row['序号'], name: String(row['行业'] || '').trim(),
      price: number(row['行业指数']), pct: number(String(row['阶段涨跌幅'] ?? row['行业-涨跌幅']).replace(/%$/, '')),
      netYi: number(row['净额']), main: null, mainPct: null, amountYi: null, up: null, down: null,
    })).filter(x => x.name && x.netYi != null && x.pct != null);
    return { items, source: 'akshare', akshareInterface: feed };
  }

  return { enabled: bridge.enabled, seriesFor, kline, nav, news, sectorPeriod, close: bridge.close };
}

module.exports = { createAkshare, seriesFor };
