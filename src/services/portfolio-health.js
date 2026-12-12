'use strict';
/**
 * 组合体检（v2.24.0，2026-12-06）
 *
 * 目标：把"持仓"从一张收益率表格，变成能回答三个问题的体检报告——
 *   1) 集中度：是不是押在一两只上（HHI / 有效只数 / 前三占比）；
 *   2) 相关性：这些基金是不是其实在赌同一个方向（两两相关系数）；
 *   3) 回撤归因：上一次最大回撤期间，是谁贡献的跌幅。
 *
 * 设计约束：
 * - 纯计算，不联网：净值序列由 server.js 用现成的 getFundPnlSeries 取好后传进来；
 * - 口径说清楚：相关系数用**日收益**的 Pearson（不是净值曲线），样本是各标的都有的共同日期；
 * - 权重用当前市值占比（不假装知道历史每日权重），回撤归因因此是"按当前权重的近似归因"；
 * - 样本不足（共同日期 < 20）时明确返回 notEnough，不硬算。
 */

const MIN_COMMON_DAYS = 20;
const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);

function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function std(arr) {
  if (arr.length < 2) return null;
  const m = mean(arr);
  const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(Math.max(0, v));
}

/** 日收益序列：points = [{d, c}] → [{d, pct}]（pct 为当日涨跌 %） */
function returnsOf(points) {
  const list = (points || [])
    .map((p) => ({ d: String(p.d || '').slice(0, 10), c: Number(p.c) }))
    .filter((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.d) && p.c > 0)
    .sort((a, b) => a.d.localeCompare(b.d));
  const out = [];
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1].c;
    if (!(prev > 0)) continue;
    out.push({ d: list[i].d, pct: ((list[i].c - prev) / prev) * 100, c: list[i].c });
  }
  return out;
}

/** Pearson（x/y 已按同一顺序对齐；长度不等或样本 < 3 返回 null） */
function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const mx = mean(xs.slice(0, n));
  const my = mean(ys.slice(0, n));
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (vx <= 0 || vy <= 0) return null;
  return round4(cov / Math.sqrt(vx * vy));
}

/** 基金类别粗分（按名称关键词；只用于体检展示，不参与任何计算） */
function categoryOf(name = '') {
  const n = String(name);
  if (/债|货币|理财|短融|存单/.test(n)) return '债/货币';
  if (/黄金|白银|商品|原油|有色|豆粕|能源化工/.test(n)) return '商品';
  if (/纳斯达克|标普|美国|全球|海外|日经|恒生|港股|德国|法国|亚太|QDII|越南|印度|日本/i.test(n)) return '海外';
  if (/半导体|芯片|医药|医疗|消费|白酒|新能源|光伏|军工|证券|银行|地产|科技|互联网|人工智能|机器人|汽车|农业|食品|化工|煤炭|钢铁/.test(n)) return '行业';
  if (/沪深300|中证500|中证1000|创业板|科创|上证|深证|宽基|A50|MSCI/.test(n)) return '宽基';
  if (/沪深300|中证|1000|500|50/.test(n)) return '宽基';
  return '混合';
}

/**
 * 组合体检主计算。
 * @param {object} input
 * @param {Array} input.holdings [{ code, name, shares, cost, price, marketValue, weight }]
 * @param {Map} input.seriesByCode Map(code → [{d, c}])
 * @param {number} [input.days] 回看交易日（按共同日期截取）
 */
function computeHealth({ holdings = [], seriesByCode = new Map(), days = 60, fullWeights = null } = {}) {
  const windowDays = Math.max(20, Math.min(250, Math.trunc(Number(days) || 60)));
  const held = (holdings || [])
    .map((h) => ({
      code: String(h.code || ''),
      name: String(h.name || h.code || ''),
      shares: Number(h.shares) || 0,
      cost: Number(h.cost) || 0,
      price: Number(h.price) || 0,
      marketValue: Number(h.marketValue) || 0,
      weight: Number(h.weight) || 0,
    }))
    .filter((h) => h.code && h.shares > 0);
  if (!held.length) return { ok: true, empty: true, reason: '还没有录入持仓份额', holdings: [] };

  // 日收益序列
  const retByCode = new Map();
  for (const h of held) {
    const rows = returnsOf(seriesByCode.get(h.code) || []);
    if (rows.length >= MIN_COMMON_DAYS) retByCode.set(h.code, rows);
  }
  const usable = held.filter((h) => retByCode.has(h.code));
  if (usable.length < 1) {
    return { ok: true, empty: false, notEnough: true, reason: `净值历史不足（至少需要 ${MIN_COMMON_DAYS} 个交易日）`, holdings: [] };
  }

  // 共同日期（用于相关性 & 组合曲线）
  const dateSets = usable.map((h) => new Set(retByCode.get(h.code).map((r) => r.d)));
  const commonDates = [...dateSets[0]].filter((d) => dateSets.every((s) => s.has(d))).sort();
  const dates = commonDates.length >= MIN_COMMON_DAYS
    ? commonDates.slice(-windowDays)
    : null;
  const pctMap = new Map();
  for (const h of usable) {
    const m = new Map(retByCode.get(h.code).map((r) => [r.d, r.pct]));
    pctMap.set(h.code, m);
  }

  // 权重（v2.33.0）：
  // - 展示 / 集中度用「全组合权重」——调用方传 fullWeights（含没有净值序列的标的）；
  //   以前只在「有净值的前 12 只」里重归一，持仓一多就会把 HHI 与前三占比算小。
  // - 组合曲线另用 retWeights（在可用子集内归一），两者口径不同，不能混用。
  const coveredMv = usable.reduce((s, h) => s + (h.marketValue || 0), 0);
  const weights = new Map();
  for (const h of usable) {
    const raw = fullWeights && Number.isFinite(Number(fullWeights[h.code])) ? Number(fullWeights[h.code]) : null;
    weights.set(h.code, raw !== null ? raw : (coveredMv > 0 ? ((h.marketValue || 0) / coveredMv) * 100 : 100 / usable.length));
  }
  const weightSum = [...weights.values()].reduce((a, b) => a + b, 0);
  const retWeights = new Map();
  for (const h of usable) {
    retWeights.set(h.code, weightSum > 0 ? (weights.get(h.code) / weightSum) * 100 : 100 / usable.length);
  }

  // 组合日收益序列（有共同日期就用共同日期，否则用各自日期并集按当日可用权重重算）
  let portfolioReturns = [];
  if (dates) {
    portfolioReturns = dates.map((d) => {
      let r = 0;
      for (const h of usable) r += (retWeights.get(h.code) / 100) * (pctMap.get(h.code).get(d) || 0);
      return { d, pct: round4(r) };
    });
  } else {
    const allDates = [...new Set(usable.flatMap((h) => retByCode.get(h.code).map((r) => r.d)))].sort();
    portfolioReturns = allDates.slice(-windowDays).map((d) => {
      let r = 0;
      let w = 0;
      for (const h of usable) {
        const p = pctMap.get(h.code).get(d);
        if (p === undefined) continue;
        r += retWeights.get(h.code) * p;
        w += retWeights.get(h.code);
      }
      return { d, pct: w > 0 ? round4(r / w) : 0 };
    });
  }

  // 最大回撤（在"净值浮点"上算，避免利息/复利口径误差）
  let nav = 1;
  let peak = 1;
  let peakDate = portfolioReturns[0] ? portfolioReturns[0].d : '';
  let mdd = 0;
  let mddFrom = '';
  let mddTo = '';
  let mddPeakNav = 1;
  for (const r of portfolioReturns) {
    nav *= 1 + r.pct / 100;
    if (nav > peak) { peak = nav; peakDate = r.d; }
    const dd = ((nav - peak) / peak) * 100;
    if (dd < mdd) { mdd = dd; mddFrom = peakDate; mddTo = r.d; mddPeakNav = peak; }
  }

  // 回撤归因：回撤区间内每只的加权跌幅贡献
  const attribution = usable.map((h) => {
    let contrib = 0;
    if (mddFrom && mddTo) {
      for (const r of portfolioReturns) {
        if (r.d > mddFrom && r.d <= mddTo) {
          const p = pctMap.get(h.code).get(r.d);
          if (p === undefined) continue;
          contrib += (retWeights.get(h.code) / 100) * p;
        }
      }
    }
    return { code: h.code, contribPct: round4(contrib) };
  });
  const totalDrop = Math.abs(mdd);
  // 归因份额：按「回撤区间内所有负贡献之和」归一（复利回撤不等于线性贡献之和，
  // 直接除以 mdd 会大于 1，看起来像算错；这里只表达"谁占的跌幅多"）
  const lossSum = attribution.reduce((s, a) => s + Math.max(0, -(a.contribPct || 0)), 0);
  for (const a of attribution) {
    const loss = Math.max(0, -(a.contribPct || 0));
    a.share = lossSum > 0 ? round4(loss / lossSum) : (totalDrop > 0 ? null : 0);
  }

  // 相关性矩阵（用共同日期；不足则用两两交集）
  const pairs = [];
  for (let i = 0; i < usable.length; i += 1) {
    for (let j = i + 1; j < usable.length; j += 1) {
      const a = usable[i];
      const b = usable[j];
      let xs = [];
      let ys = [];
      if (dates) {
        for (const d of dates) {
          const pa = pctMap.get(a.code).get(d);
          const pb = pctMap.get(b.code).get(d);
          if (pa === undefined || pb === undefined) continue;
          xs.push(pa);
          ys.push(pb);
        }
      } else {
        for (const r of retByCode.get(a.code)) {
          const pb = pctMap.get(b.code).get(r.d);
          if (pb === undefined) continue;
          xs.push(r.pct);
          ys.push(pb);
        }
      }
      const corr = pearson(xs, ys);
      if (corr === null) continue;
      pairs.push({ a: a.code, b: b.code, corr, n: xs.length });
    }
  }
  pairs.sort((x, y) => y.corr - x.corr);

  // 单只波动（年化）
  const volOf = (code) => {
    const list = dates
      ? dates.map((d) => pctMap.get(code).get(d)).filter((v) => v !== undefined)
      : retByCode.get(code).map((r) => r.pct);
    const s = std(list);
    return s === null ? null : round4(s * Math.sqrt(244));
  };

  // 集中度（v2.33.0）：有全组合权重就用全组合（含没取到净值的标的），否则退回可用子集。
  // 以前一律按可用子集算，持仓 20 只只有 12 只有净值时，HHI 会被系统性低估。
  const wArr = fullWeights
    ? Object.keys(fullWeights).map((k) => Number(fullWeights[k]) / 100).filter((w) => Number.isFinite(w) && w > 0)
    : usable.map((h) => weights.get(h.code) / 100);
  const hhi = wArr.reduce((s, w) => s + w * w, 0);
  const sortedW = [...wArr].sort((a, b) => b - a);
  const portfolioStd = std(portfolioReturns.map((r) => r.pct));
  const avgCorr = pairs.length ? round4(mean(pairs.map((p) => p.corr))) : null;

  const holdingRows = usable.map((h) => {
    const at = attribution.find((x) => x.code === h.code) || {};
    return {
      code: h.code,
      name: h.name,
      shares: h.shares,
      price: h.price || null,
      marketValue: h.marketValue || null,
      weight: round4(weights.get(h.code)),
      category: categoryOf(h.name),
      vol: volOf(h.code),
      contribPct: at.contribPct === undefined ? null : at.contribPct,
      mddShare: at.share === undefined ? null : at.share,
    };
  }).sort((a, b) => (b.weight || 0) - (a.weight || 0));

  // 风险提示（只给事实和口径，不给买卖建议）
  const warnings = [];
  const top1 = sortedW[0] || 0;
  const top3 = sortedW.slice(0, 3).reduce((s, w) => s + w, 0);
  if (top1 > 0.4) warnings.push({ level: 'warn', text: `单一持仓占比 ${(top1 * 100).toFixed(1)}%，超过 40%：组合波动基本由这一只决定` });
  if (top3 > 0.75 && usable.length > 3) warnings.push({ level: 'warn', text: `前三大合计 ${(top3 * 100).toFixed(1)}%，分散度偏低` });
  if (pairs.length && pairs[0].corr >= 0.85) {
    const an = usable.find((h) => h.code === pairs[0].a);
    const bn = usable.find((h) => h.code === pairs[0].b);
    warnings.push({ level: 'info', text: `${an ? an.name : pairs[0].a} 与 ${bn ? bn.name : pairs[0].b} 相关 ${pairs[0].corr.toFixed(2)}：同涨同跌，等于加杠杆押同一方向` });
  }
  if (portfolioStd !== null && portfolioStd * Math.sqrt(244) > 25) {
    warnings.push({ level: 'info', text: `年化波动约 ${(portfolioStd * Math.sqrt(244)).toFixed(1)}%，属于高波动组合` });
  }
  if (mdd <= -15) warnings.push({ level: 'warn', text: `区间最大回撤 ${mdd.toFixed(2)}%（${mddFrom} → ${mddTo}），注意持仓体验与止损纪律` });
  if (attribution.length && totalDrop > 0) {
    const worst = [...attribution].sort((a, b) => (a.contribPct || 0) - (b.contribPct || 0))[0];
    const wh = usable.find((h) => h.code === worst.code);
    if (wh) warnings.push({ level: 'info', text: `回撤期间跌幅贡献最大的是 ${wh.name}（${(worst.contribPct || 0).toFixed(2)} 个百分点）` });
  }

  return {
    ok: true,
    empty: false,
    notEnough: false,
    days: windowDays,
    from: portfolioReturns[0] ? portfolioReturns[0].d : '',
    to: portfolioReturns[portfolioReturns.length - 1] ? portfolioReturns[portfolioReturns.length - 1].d : '',
    sampleDays: portfolioReturns.length,
    commonDays: dates ? dates.length : null,
    totals: {
      count: usable.length,
      missing: held.length - usable.length,
      marketValue: round4(coveredMv),
      top1Weight: round4(top1 * 100),
      top3Weight: round4(top3 * 100),
      hhi: round4(hhi),
      effectiveN: hhi > 0 ? round4(1 / hhi) : null,
    },
    portfolio: {
      mdd: round4(mdd),
      mddFrom,
      mddTo,
      vol: portfolioStd === null ? null : round4(portfolioStd * Math.sqrt(244)),
      dailyStd: round4(portfolioStd),
      avgCorr,
      maxCorr: pairs.length ? pairs[0].corr : null,
    },
    holdings: holdingRows,
    pairs: pairs.slice(0, 12),
    warnings,
    notes: [
      '权重按当前市值占比近似；回撤归因是"按当前权重"的近似，不是逐日真实权重',
      dates ? `相关性用 ${dates.length} 个共同交易日的日收益计算` : '部分标的净值日期不齐，相关性用两两交集计算',
      '类别按基金名称关键词粗分，仅用于展示',
    ],
  };
}

module.exports = { computeHealth, returnsOf, pearson, categoryOf, MIN_COMMON_DAYS };
