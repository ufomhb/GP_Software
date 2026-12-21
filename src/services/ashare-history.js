'use strict';

// 日线收盘前后的缓存不能共用，读取缓存的时刻也不能充当行情采集时刻。
function dailyPhase(day, at) {
  const open = Date.parse(day + 'T09:30:00+08:00');
  const close = Date.parse(day + 'T15:00:00+08:00');
  return day + (at < open ? '/before' : at < close ? '/open' : '/closed');
}

// 与报价接口分开限流。多人同时查看自选时，同一证券的短周期只发送一次，
// 长历史请求有独立缓存，不会因先访问评分页就得到被截短的回测结果。
function createDailyHistory({ today, cached, codeOf, build, request = fetch, clock = Date.now }) {
  const waiting = [];
  let active = 0;
  let unavailableUntil = 0;
  async function load(url, timeout) {
    if (active < 6) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      const collectedAt = clock();
      if (collectedAt < unavailableUntil) throw new Error('历史行情暂时不可用，请使用备用源');
      const res = await request(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://q.stock.sohu.com/' },
        signal: AbortSignal.timeout(timeout),
      });
      if (!res.ok) {
        // 明确限流或服务不可用时给上游留出恢复时间，避免其余自选重复请求失败。
        if (res.status === 429 || res.status === 503) {
          const retry = Number(res.headers?.get?.('retry-after'));
          unavailableUntil = clock() + 1000 * (Number.isFinite(retry) && retry > 0 ? retry : 60);
        }
        throw new Error('历史行情 HTTP ' + res.status);
      }
      const json = await res.json();
      const rows = Array.isArray(json) ? json[0]?.hq : null;
      if (!Array.isArray(rows) || !rows.length) throw new Error('未获取到 A 股历史日线');
      const candles = build(rows.slice().reverse(), { d: 0, o: 1, c: 2, h: 6, l: 5, v: 7, a: 8 })
        .filter(c => Number.isFinite(c.c) && c.c > 0);
      if (!candles.length) throw new Error('没有有效收盘价');
      return { candles, collectedAt };
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  }
  return async (secid, limit, maxWait = Infinity) => {
    const code = codeOf(secid);
    if (!code) throw new Error('暂无该 A 股历史数据');
    const day = today();
    const phase = dailyPhase(day, clock());
    const end = day.replace(/-/g, '');
    const window = async short => {
      const key = 'sohu:' + code + ':d:' + phase + (short ? ':recent' : ':long');
      const hit = await cached(key, 180000, () => {
        const start = short
          ? new Date(Date.parse(day + 'T00:00:00Z') - 520 * 86400000).toISOString().slice(0, 10).replace(/-/g, '')
          : String(Number(end.slice(0, 4)) - 10) + (end.slice(4) === '0229' ? '0228' : end.slice(4));
        const url = 'https://q.stock.sohu.com/hisHq?code=' + encodeURIComponent(code)
          + '&start=' + start + '&end=' + end + '&stat=1&order=D&period=d&rt=json';
        return load(url, Math.min(maxWait, short ? 7500 : 25000));
      });
      if (hit.stale || !Number.isFinite(hit.collectedAt)) throw new Error('日线已过期');
      return hit;
    };
    // 额外保留前一收盘，确保首根展示蜡烛的涨幅、振幅与长历史一致。停牌等导致不足则取长历史。
    let series = limit <= 250 ? await window(true) : null;
    if (!series || series.candles.length <= limit) series = await window(false);
    return { candles: series.candles.slice(-limit), collectedAt: series.collectedAt };
  };
}
// 新浪日线的成交量以股为单位，归一化快照及其他日线以手为单位。
function intradayBar(q, day, source) {
  return { d:day, o:q.open, c:q.price, h:q.high, l:q.low, a:q.amount,
    v:q.volume * (source === 'sina' ? 100 : 1), pct:(q.price / q.prevClose - 1) * 100 };
}
module.exports = { dailyPhase, createDailyHistory, intradayBar };
