'use strict';
/**
 * 量化因子库（v2.23.0，2026-12-05）
 *
 * 目标：把「持仓策略」从手工规则分升级为**可验证的概率模型**时，需要一个
 * 统一、可历史重建、绝不偷看未来的因子集。
 *
 * 约束（与项目既有口径保持一致）：
 * 1) 零依赖：只用 node 内置 + lib/indicators.js；
 * 2) 纯函数：输入 bar 序列（升序，最后一根 = 决策日，含当日 15:00 估值重建的那根），
 *    输出 { values, ready }，不读写任何外部状态，便于单测；
 * 3) 无未来函数：所有窗口右端都是决策日，绝不使用 date 之后的数据；
 * 4) 缺失一律返回 null（不返回 0）——「没有成交量」和「量比 0」是两件事，
 *    由模型侧统一做缺失填充，避免把场外基金当成「缩量」。
 *
 * bar 结构：{ d, o, h, l, c, v, pct }；场外基金由净值重建（o=h=l=c=nav, v=0），
 * 场内 ETF 用真实日线。
 */

const { sma, rsi, macd, atr } = require('../indicators');

/** 因子定义（顺序即特征向量顺序，改动必须同步 QUANT_MODEL_VERSION） */
const FACTOR_DEFS = [
  { key: 'ma20Dist', label: '距 MA20', group: 'trend', desc: '(收盘/MA20-1)×100，正数=站上中期均线' },
  { key: 'trendAligned', label: '均线排列', group: 'trend', desc: 'MA5>MA10>MA20 记 +1，反向记 -1，其余 0' },
  { key: 'ma20Slope', label: 'MA20 斜率', group: 'trend', desc: 'MA20 相对 5 个交易日前的变化率（%）' },
  { key: 'rsi14', label: 'RSI14', group: 'momentum', desc: '14 日相对强弱，50 为多空分界' },
  { key: 'macdHistPct', label: 'MACD 柱', group: 'momentum', desc: 'MACD 柱 / 收盘价 ×100，红柱为正' },
  { key: 'ret1Atr', label: '当日涨跌(ATR)', group: 'reversion', desc: '当日涨跌 ÷ ATR%，衡量波动倍数下的超跌/超涨' },
  { key: 'ret5', label: '5 日动量', group: 'momentum', desc: '近 5 个交易日累计涨跌（%）' },
  { key: 'ret20', label: '20 日动量', group: 'momentum', desc: '近 20 个交易日累计涨跌（%）' },
  { key: 'dd20', label: '距 20 日高', group: 'reversion', desc: '(收盘/20 日最高-1)×100，越负越接近回撤' },
  { key: 'consec', label: '连涨连跌', group: 'reversion', desc: '连续同向天数，涨为正、跌为负（上限 ±10）' },
  { key: 'volRatio', label: '量比', group: 'volume', desc: '当日量 ÷ 前 5 日均量；场外基金无量，返回 null' },
  { key: 'atrPct', label: '波动率 ATR%', group: 'risk', desc: 'ATR14 / 收盘 ×100，衡量自身波动' },
  { key: 'rel20', label: '相对大盘 20 日', group: 'cross', desc: '20 日动量 − 上证 20 日动量（%）' },
  { key: 'mktMa20Dist', label: '大盘距 MA20', group: 'cross', desc: '上证收盘距 MA20（%），刻画市场位置' },
  { key: 'mktRet1', label: '大盘当日', group: 'cross', desc: '上证当日涨跌（%）' },
  { key: 'volShift', label: '短期波动变化', group: 'risk', desc: '近 5 日涨跌均方根与 20 日之比' },
  { key: 'downShare', label: '下行波动占比', group: 'risk', desc: '20 日负收益平方和占全部涨跌平方和的比例' },
  { key: 'eff10', label: '10 日趋势效率', group: 'trend', desc: '10 日净变动除以每日绝对变动之和，保留方向' },
  { key: 'rel5', label: '5 日相对强弱', group: 'cross', desc: '基金 5 日涨跌减同日上证 5 日涨跌（百分点）' },
  { key: 'shock', label: '相对前期波动', group: 'reversion', desc: '当日涨跌除以前 20 日涨跌均方根，截在 ±5 倍' },
];

const FACTOR_KEYS = FACTOR_DEFS.map((f) => f.key);
/** 模型版本：因子集或口径变化时递增，旧模型自动失效（避免用错口径的系数打分） */
const QUANT_MODEL_VERSION = 'q3';

function round4(v) {
  const x = Number(v);
  if (!Number.isFinite(x)) return null;
  return Math.round(x * 10000) / 10000;
}

/** 规范化 bar：只保留 日期合法 + 收盘价 > 0 的行，按日期升序 */
function normalizeBars(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const b of raw) {
    if (!b) continue;
    const c = Number(b.c);
    if (!Number.isFinite(c) || !(c > 0)) continue;
    const d = String(b.d || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const v = Number(b.v);
    const price = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : c;
    const o = price(b.o);
    out.push({
      d, o,
      h: Math.max(o, c, price(b.h)),
      l: Math.min(o, c, price(b.l)),
      c,
      v: Number.isFinite(v) && v > 0 ? v : 0,
      pct: b.pct == null || !String(b.pct).trim() ? null : round4(b.pct),
    });
  }
  out.sort((a, b) => a.d.localeCompare(b.d));
  // 同一天重复 bar 保留最后一根（调用方偶尔会追加当日估值）
  const dedup = [];
  for (const b of out) {
    const last = dedup[dedup.length - 1];
    if (last && last.d === b.d) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  return dedup;
}

/** 把 pct 缺失的 bar 用相邻收盘价补齐（只补历史，最后一根保留调用方给的当日估值） */
function fillPct(bars) {
  for (let i = 0; i < bars.length; i += 1) {
    if (bars[i].pct !== null) continue;
    const prev = bars[i - 1];
    bars[i].pct = prev && prev.c > 0 ? round4(((bars[i].c - prev.c) / prev.c) * 100) : null;
  }
  return bars;
}

/**
 * 计算一组因子。
 * @param {object} input
 * @param {Array} input.bars        决策日及之前的 bar（升序，可含当日估值）
 * @param {Array} [input.marketBars] 上证指数日线（升序），用于跨市场因子
 * @returns {{ ready: boolean, values: object, bars: number }}
 */
function buildFactors({ bars, marketBars } = {}) {
  const list = fillPct(normalizeBars(bars));
  const values = {};
  for (const key of FACTOR_KEYS) values[key] = null;
  if (list.length === 0) return { ready: false, values, bars: 0 };

  const closes = list.map((b) => b.c);
  const last = list[list.length - 1];
  const n = list.length;

  const ma5 = n >= 5 ? sma(closes, 5)[n - 1] : null;
  const ma10 = n >= 10 ? sma(closes, 10)[n - 1] : null;
  const ma20Series = sma(closes, 20);
  const ma20 = n >= 20 ? ma20Series[n - 1] : null;
  const ma20Prev5 = n >= 25 ? ma20Series[n - 6] : null;

  values.ma20Dist = Number.isFinite(ma20) && ma20 > 0 ? round4(((last.c / ma20) - 1) * 100) : null;

  if ([ma5, ma10, ma20].every((v) => Number.isFinite(v))) {
    values.trendAligned = ma5 > ma10 && ma10 > ma20 ? 1 : (ma5 < ma10 && ma10 < ma20 ? -1 : 0);
  }

  values.ma20Slope = Number.isFinite(ma20) && Number.isFinite(ma20Prev5) && ma20Prev5 > 0
    ? round4(((ma20 / ma20Prev5) - 1) * 100)
    : null;

  const rsiSeries = rsi(closes, 14);
  values.rsi14 = Number.isFinite(rsiSeries[n - 1]) ? round4(rsiSeries[n - 1]) : null;

  const macdSeries = macd(closes);
  const hist = macdSeries && macdSeries.hist ? macdSeries.hist[n - 1] : null;
  values.macdHistPct = Number.isFinite(hist) && last.c > 0 ? round4((hist / last.c) * 100) : null;

  const atrSeries = atr(list, 14);
  const atr14 = Number.isFinite(atrSeries[n - 1]) ? atrSeries[n - 1] : null;
  values.atrPct = Number.isFinite(atr14) && last.c > 0 ? round4((atr14 / last.c) * 100) : null;

  const ret1 = last.pct;
  values.ret1Atr = Number.isFinite(ret1) && Number(values.atrPct) > 0
    ? round4(Number(ret1) / Number(values.atrPct))
    : null;

  if (n > 5 && closes[n - 6] > 0) values.ret5 = round4(((last.c / closes[n - 6]) - 1) * 100);
  if (n > 20 && closes[n - 21] > 0) values.ret20 = round4(((last.c / closes[n - 21]) - 1) * 100);

  const win20 = list.slice(-20);
  const high20 = Math.max(...win20.map((b) => b.h));
  // 不足 20 根时不给「距 20 日高」，避免把 5 日窗口冒充 20 日口径
  values.dd20 = n >= 20 && Number.isFinite(high20) && high20 > 0 ? round4(((last.c / high20) - 1) * 100) : null;

  let consec = 0;
  for (let i = n - 1; i >= 1; i -= 1) {
    const p = list[i].pct;
    if (!Number.isFinite(Number(p)) || Number(p) === 0) break;
    const sign = Number(p) > 0 ? 1 : -1;
    if (consec === 0) consec = sign;
    else if (Math.sign(consec) !== sign) break;
    else consec += sign;
    if (Math.abs(consec) >= 10) break;
  }
  values.consec = consec;

  // 量比：只有真实成交量才有意义（场外基金净值序列 v=0 → null）
  const prevVols = list.slice(-6, -1).map((b) => b.v);
  const volSum = prevVols.reduce((s, v) => s + v, 0);
  values.volRatio = last.v > 0 && prevVols.length >= 5 && volSum > 0
    ? round4((last.v / (volSum / prevVols.length)))
    : null;

  if (n>=21) {
    const returns = list.slice(-20).map(b=>b.pct);
    const energy = a=>a.reduce((s,r)=>s+r*r,0);
    const total = energy(returns);
    if (total>0 && returns.every(Number.isFinite)) {
      values.volShift=round4(Math.sqrt(4*energy(returns.slice(-5))/total));
      values.downShare=round4(energy(returns.filter(v=>v<0))/total);
    }
    const path=closes.slice(-10).reduce((s,c,i)=>s+Math.abs(c-closes[n-11+i]),0);
    if (path>0) values.eff10=round4((last.c-closes[n-11])/path);
    const prev=list.slice(-21,-1).map(b=>b.pct);
    const rms=Math.sqrt(energy(prev)/20);
    if (rms>0 && prev.every(Number.isFinite) && Number.isFinite(ret1)) {
      values.shock=round4(Math.max(-5,Math.min(5,ret1/rms)));
    }
  }
  // 跨市场因子
  // 训练时传入整段指数，严格按标的决策日截断，不能让后面的指数收盘价进入历史因子。
  const mkt = fillPct(normalizeBars(marketBars).filter((b) => b.d <= last.d));
  if (mkt.length >= 21 && mkt.at(-1).d === last.d) {
    const mCloses = mkt.map((b) => b.c);
    const mLast = mkt[mkt.length - 1];
    const mMa20Series = sma(mCloses, 20);
    const mMa20 = mMa20Series[mkt.length - 1];
    values.mktMa20Dist = Number.isFinite(mMa20) && mMa20 > 0 ? round4(((mLast.c / mMa20) - 1) * 100) : null;
    values.mktRet1 = Number.isFinite(Number(mLast.pct)) ? round4(mLast.pct) : null;
    if (values.ret5 != null && mkt.at(-6).d === list.at(-6)?.d) {
      values.rel5=round4(values.ret5-100*(mLast.c/mCloses.at(-6)-1));
    }
    const mPrev20 = mCloses[mkt.length - 21];
    if (mPrev20 > 0 && values.ret20 !== null && mkt.at(-21).d === list.at(-21)?.d) {
      const mktRet20 = ((mLast.c / mPrev20) - 1) * 100;
      values.rel20 = round4(values.ret20 - mktRet20);
    }
  }

  // ready：至少要能算出 MA20 与 RSI（约 21 根 bar）
  const ready = n >= 21 && values.ma20Dist !== null;
  return { ready, values, bars: n };
}

module.exports = {
  FACTOR_DEFS,
  FACTOR_KEYS,
  QUANT_MODEL_VERSION,
  buildFactors,
  normalizeBars,
  fillPct,
};
