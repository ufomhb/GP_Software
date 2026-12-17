'use strict';

// 自选、个股详情和场内基金共用。日线的最后交易日与抓取时间分别判断，
// 刚拉到的停牌、退市历史不能用于生成今天的评级。模拟盘仍独立检查成交条件。
const { stockAdvice } = require('../../lib/engine');
const A = require('./paper-automation');
const { shanghaiDateKey } = require('./paper-ledger');
const { intradayBar } = require('./ashare-history');

function watchAdvice(q, series, {risk='balanced', now=Date.now(), holidays=[], adjusted=false}={}) {
  let bars = series?.candles;
  const through = String(bars?.at(-1)?.d || '').slice(0,10);
  const meta = {scoreSource:series?.source, historyAt:series?.updatedAt, historyThrough:through};
  const unavailable = reason => ({...meta, advice:null, reason});
  if (!Array.isArray(bars) || !bars.length || series.stale) return unavailable('日线过期或缺失');
  let scoreMode = 'daily';
  // 境外市场有自己的休市日和时区，不套用 A 股日历。
  if (/^[01]\.\d{6}$/.test(q?.secid)) {
    const date = shanghaiDateKey(now);
    const trading = A.isTradingDay(date,holidays);
    const pastOpen = trading && now >= Date.parse(date+'T09:30:00+08:00');
    const final = trading && now >= Date.parse(date+'T15:30:00+08:00');
    const previous = A.prevTradingDay(date,holidays);
    if (through !== (final ? date : previous) && !(pastOpen && through === date)) {
      return unavailable('日线未更新');
    }
    if (q.stale || !(q.price > 0) || q.priceMode !== 'live') return unavailable('暂无成交价');
    if (q.quoteDate !== (pastOpen ? date : previous) || !Number.isFinite(q.quoteAt)
        || q.quoteAt > now || shanghaiDateKey(q.quoteAt) !== q.quoteDate) return unavailable('报价时间异常');
    if (A.tradingSessionInfo(now,holidays).open && now-q.quoteAt>90000) return unavailable('报价已过期');
    if (bars.length<20) return unavailable('日线不足');
    // 盘中以最新快照替换缓存中的当日日线或补入当日，避免遗漏或重复。
    // 复权历史的价格尺度可能不同，不能直接拼接不复权行情。
    if (pastOpen && !final && !adjusted) {
      const prior = through===date ? bars.slice(0,-1) : bars;
      if (String(prior.at(-1)?.d || '').slice(0,10)!==previous) return unavailable('日线不连续');
      if (![q.price,q.open,q.high,q.low,q.prevClose,q.volume].every(x=>Number.isFinite(x)&&x>0)
          || q.price>q.high || q.price<q.low || q.open>q.high || q.open<q.low) return unavailable('报价字段异常');
      bars = [...prior.slice(-119),intradayBar(q,date,series.source)];
      scoreMode = 'intraday';
    }
  }
  return {...meta,advice:stockAdvice(q,bars,{risk}),scoreThrough:String(bars.at(-1).d).slice(0,10),scoreMode};
}

module.exports = {watchAdvice};
