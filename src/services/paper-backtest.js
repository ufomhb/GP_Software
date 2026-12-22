'use strict';

// 日线回放用昨日收盘信号与今日开盘成交。分时回放用上一根 5 分钟线信号与下一根收盘成交。
// 所有候选都在独立空仓账本中运行。预先计算评分，搜索时不重复计算指标。
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Q = require('./paper-quant');
const Strategy = require('./stock-strategy');
const Evidence = require('./stock-evidence');
const Diagnostics = require('./stock-diagnostics');
const Minute = require('./paper-intraday');
const Execution = require('./paper-quant-execution');
const Exposure = require('./trend-exposure');
const Model = require('../../lib/quant/stock-model');
const Multi = require('../../lib/quant/stock-multi');
const Breadth = require('../../lib/quant/stock-breadth');
const Trend = require('../../lib/quant/stock-trend');
const Panel = require('./stock-breadth-panel');
const Suspensions = require('./stock-suspensions');
const { observe } = require('./paper-risk');
const { stockAdvice } = require('../../lib/engine');

function barsOf(rows, end, strict) {
  const byDay = new Map();
  for (const bar of rows || []) {
    const d = String(bar.d).slice(0, 10);
    if (!/^\d{4}-\d\d-\d\d$/.test(d) || d > end || !A.isWorkday(d)) continue;
    if (![bar.o, bar.c, bar.h, bar.l].every(v => Number.isFinite(v) && v > 0)
      || bar.l > Math.min(bar.o, bar.c) || bar.h < Math.max(bar.o, bar.c)) continue;
    // 自适应量化不采用无法区分先后的重复日线，缺口由后续覆盖统计披露。
    byDay.set(d, strict && byDay.has(d) ? null : { ...bar, d });
  }
  return [...byDay.values()].filter(Boolean).sort((a, b) => a.d.localeCompare(b.d));
}

function prepare({ stocks, index, minutes, interval, end, days, cfg, principal, rules, events = [], snapshots = null,
  holidays = [], rawEventPrices = false, suspensions = null }) {
  const off = new Set(holidays);
  const adaptive = Strategy.adaptive(rules);
  const multi = Strategy.multi(rules);
  if (suspensions && (!multi || interval || !Array.isArray(suspensions.records))) {
    throw new Error('停复牌复核仅适用于多周期日线回测');
  }
  const daysOf = rows => barsOf(rows, end, adaptive).filter(bar => A.isTradingDay(bar.d, off));
  const indexBars = daysOf(index);
  const raw = stocks.map(s => ({ ...s, bars: daysOf(s.bars) }));
  const universe = [...new Set(raw.flatMap(s => s.bars.map(b => b.d)))].sort();
  const indexMap = new Map(indexBars.map(b => [b.d, b]));
  const useIndex = indexBars.length >= days + 1 && indexBars.at(-1).d >= (universe.at(-1) || '')
    && universe.every(d => d < indexBars.at(-days - 1).d || indexMap.has(d));
  const calendar = (useIndex ? indexBars.map(b => b.d) : universe).slice(-days - 1);
  if (calendar.length < days + 1) throw new Error('历史交易日不足，请缩短回测周期或稍后重试');
  if (adaptive && !useIndex) throw new Error('量化模型需要覆盖整个回测区间的沪深 300 日线，请重试或缩短区间');
  const requestedFrom = calendar[1];
  let membership = null;
  if (snapshots) {
    membership = require('./watch-history').membership(snapshots, calendar.slice(0,-1));
    const first = membership.findIndex(Boolean);
    if (first < 0) throw new Error('区间内没有可用的历史自选，请等待收盘快照或选择当前自选');
    calendar.splice(0,first);
    membership.splice(0,first);
  }
  const dates = calendar.slice(1);
  const changes = [];
  if (membership) {
    for (let i=0;i<dates.length;i++) {
      const current = membership[i];
      if (current === membership[i-1]) continue;
      const prev = membership[i-1]?.byId || new Map();
      changes.push({ signal:calendar[i], day:dates[i], savedAt:current.at, count:current.byId.size,
        added:[...current.byId.keys()].filter(id=>!prev.has(id)),
        removed:[...prev.keys()].filter(id=>!current.byId.has(id)) });
    }
  }
  const intraday = interval === '5m';
  const feed = intraday ? Minute.marketSeries(minutes, calendar, indexMap) : null;
  const enhanced = Strategy.enhanced(rules);
  const trend = Strategy.trend(rules);
  const studies = enhanced ? Panel.replay({ stocks:raw, index:indexBars, from:calendar[0], events,
    snapshots, intraday, trend, isStock:Q.isStock }) : null;
  const omitted = [], series = [];
  let gaps = 0, expected = 0, observed = 0;
  for (const stock of raw) {
    const { secid, bars } = stock;
    const lookup = new Map(bars.map((b, i) => [b.d, i]));
    const first = membership ? membership.find(m=>m.byId.has(secid))?.byId.get(secid) : stock;
    if (!first) continue;
    const grouped = intraday ? Minute.group(stock.minutes) : null;
    // rawEventPrices 仅供离线复核旧口径，HTTP 参数白名单不接受此项。
    const actions = events.filter(e => e.secid === secid && e.exDate <= end);
    const params = { bars, index: indexBars, from: calendar[0], limit: stock.boardLimit ?? first.ratio, intraday,
      exDates: actions.map(e => e.exDate) };
    const study = enhanced ? studies.get(secid).study : adaptive ? Model.walk(params) : null;
    const current = enhanced ? studies.get(secid).current :
      multi ? Multi.walk({ ...params, events:rawEventPrices ? [] : actions }) : study;
    let valid = 0;
    const samples = dates.map((d, t) => {
      const bar = bars[lookup.get(d)];
      const item = membership ? membership[t].byId.get(secid) : stock;
      // 移出自选后不强平。仍按当日收盘价估值，再次加入后恢复信号。
      const i = lookup.get(calendar[t]);
      const signalReady = !!(item && Q.isStock(secid) && item.ratio && item.name && !/^(N|C)|ST|退/i.test(item.name)
        && i != null && i >= 60 && bars[i].v > 0);
      const eligible = signalReady && (intraday || (bar && bar.v > 0));
      const points = intraday ? Minute.prices({ secid, day: d, name: item?.name, grouped,
        prevClose: bars[i]?.c, history: { candles: eligible ? bars.slice(i - 119 < 0 ? 0 : i - 119, i + 1) : [], source: stock.source },
        source: stock.source, context: current.contexts.get(d), previousContext: multi ? study.contexts.get(d) : null,
        market: feed.market[t], stats: feed.stats, eligible }) : null;
      if (!item) return {bar,score:null,active:false,points};
      expected++;
      if (!eligible) {
        gaps++;
        // 次日停牌只让成交和标签缺失，保留停牌前已经作出的有效预测。
        return { bar, score: null, active: true, points,
          ...(signalReady && multi && !intraday ? { previousPrediction:study.signals.get(calendar[t]) } : {}),
          ...(signalReady && trend && !intraday ? { originalPrediction:studies.get(secid).original.get(calendar[t]) } : {}),
          ...(signalReady && current ? { signalDay: calendar[t], prediction: current.signals.get(calendar[t]) } : {}) };
      }
      const last = bars[i];
      const pct = (last.c / bars[i - 1].c - 1) * 100;
      const score = stockAdvice({ name:item.name, code:secid.slice(2), pct, price:last.c },
        bars.slice(Math.max(0, i - 119), i + 1), { scoreOnly: true }).score;
      const turnover = last.a > 0 ? last.a * (stock.source === 'sohu' ? 10000 : 1)
        : last.c * last.v * (stock.source === 'sina' ? 1 : 100);
      observed++; valid++;
      const sample = {bar,active:true,signalDay:last.d,prev:last.c,turnover,score,name:item.name,ratio:item.ratio};
      if (multi && !rawEventPrices && params.exDates.includes(d)) sample.exDate = true;
      if (intraday) {
        sample.points = points;
        const first = points.find(p => p?.prediction?.ready);
        sample.prediction = first?.prediction;
        if (multi) sample.previousPrediction = first?.previousPrediction;
        sample.referenceUp = Evidence.referenceUp(first?.score, rules);
        sample.outcome = study.outcomes.get(d);
        sample.signalDay = d;
      } else if (study) {
        sample.prediction = current.signals.get(last.d) || Model.unavailable('模型历史不足');
        if (multi) sample.previousPrediction = study.signals.get(last.d);
        if (trend) sample.originalPrediction = studies.get(secid).original.get(last.d);
        sample.referenceUp = Evidence.referenceUp(score, rules);
        // 成熟收益独立存放，只用于事后统计，不传给决策或撮合。
        sample.outcome = study.outcomes.get(last.d);
      }
      return sample;
    });
    if (!valid) {
      omitted.push({secid,name:first.name,reason:stock.error || '有效期内历史不足、停牌或标的不适用'});
      continue;
    }
    const previewDay = !intraday && membership ? calendar.at(-2) : calendar.at(-1);
    const latest = membership ? membership.at(-1).byId.get(secid) : stock;
    const lastPoint = intraday ? samples.at(-1).points.findLastIndex(p => !!p?.prediction) : -1;
    const prediction = intraday ? samples.at(-1).points[lastPoint]?.prediction : current?.signals.get(previewDay);
    const preview = study && latest && latest.name && !/^(N|C)|ST|退/i.test(latest.name)
      ? { secid, name: latest.name, day: previewDay + (lastPoint >= 0 ? ' ' + Minute.times[lastPoint] : ''),
        prediction: prediction || Model.unavailable(intraday ? '当日分时数据不足' : '模型历史不足') } : null;
    series.push({secid,name:first.name,industry:stock.industry,source:stock.source,samples,preview});
  }
  if (!series.length) throw new Error('没有满足历史要求的自选股票，需至少 60 个预热交易日和有效期内的行情');
  const coverage = { mode:snapshots?'history':'current',requested:days,requestedFrom,
    covered:dates.length,missing:days-dates.length,changes,expected,observed,signalFrom:calendar[0],
    emptyDays:membership?.filter(m=>!m.byId.size).length || 0,
    universe:series.length+omitted.length };
  const sizes = membership ? membership.map(m=>m.byId.size) : dates.map(()=>series.length + omitted.length);
  if (intraday && enhanced) Panel.minutes(series, sizes, Minute.times, rules, Evidence.referenceUp);
  if (feed && !feed.stats.available) throw new Error('未取得与沪深 300 同时点的个股 5 分钟线，无法回放');
  // 保留原始日线日期，避免把错误、重复或零成交量的报价认作整天无行情。
  const reported = suspensions && new Map(stocks.map(s => {
    const counts = new Map();
    for (const b of s.bars || []) {
      const day = String(b.d).slice(0,10);
      counts.set(day, (counts.get(day) || 0) + 1);
    }
    return [s.secid,counts];
  }));
  return { dates,series,indexMap,useIndex,omitted,gaps,cfg,principal,events,coverage,sizes,interval:feed?.stats,
    multi,enhanced,trend, ...(suspensions ? { suspensions, reported } : {}) };
}

function simulate(data, rules, start, end, { hold = false, details = false, trace = null } = {}) {
  const { principal, cfg, dates, events, series } = data;
  const previous = data.multi && rules.engine === (data.trend ? 'breadth' : data.enhanced ? 'multi' : 'adaptive');
  const original = data.trend && rules.engine === 'multi';
  const execution = Diagnostics.executionTrace(cfg.fees);
  const audit = data.suspensions ? Suspensions.ledger(data,start,end) : null;
  let account = L.normalizeAccount(null, { globalInitial: principal });
  let risk = null, fees = 0, turnover = 0, bought = 0, sold = 0, wins = 0, blocked = 0;
  const curve = [], fills = [], marks = new Map();
  const blockedBy = new Map();
  const reject = reason => {
    blocked++;
    if (details) blockedBy.set(reason, (blockedBy.get(reason) || 0) + 1);
  };
  let missingDays = 0, investedDays = 0, exposureSum = 0;
  const byId = new Map(series.map(s => [s.secid, s]));
  for (let i = start; i < end; i++) {
    const day = dates[i];
    const at = Date.parse(day + 'T09:30:00+08:00');
    if (!risk && Strategy.multi(rules)) risk = observe(null, principal, 0, rules.drawdownPct, at);
    const actions = events.filter(e => e.exDate === day && byId.has(e.secid));
    if (actions.length) execution.distribute(A.applyCorporateActions({ account, events:actions, todayKey:day, at }).applied);
    let buys = 0, loss = 0, stop = false;
    const traded = new Set();
    const intraday = !!data.interval && !hold;
    let missing = false;
    // 空仓等额对照仍在首日开盘尝试一次，不会利用盘中路径挑选入场时点。
    for (let frame = -1; frame < (intraday ? Minute.times.length : 0); frame++) {
      const intents = [], prices = new Map();
      let incomplete = false;
      const floor = !hold && Exposure.create({ rules, day, quotes:prices, cfg,
        read:() => ({ account, risk:incomplete ? null : risk, today:{ buys, halted:stop } }) });
      const time = frame < 0 ? at : Minute.timestamp(day, Minute.times[frame]);
      for (const stock of series) {
        const { secid } = stock;
        const sample = stock.samples[i];
        const pos = account.positions[secid];
        const held = pos?.shares > 0;
        const point = sample.points?.[frame];
        const price = frame < 0 ? sample.bar?.o : point?.price;
        if (price > 0) prices.set(secid, { price, industry: stock.industry });
        else if (held) { incomplete = true; execution.missing(secid, day); }
        if (intraday && (!Minute.tradable(frame) || traded.has(secid))) continue;
        const signal = intraday ? sample.points[frame - 1] : sample;
        if (!price || signal?.score == null || (hold && i !== start)) continue;
        // 登记除权改变报价基准，不把除权前收盘的意向直接用于除权日开盘。
        if (!intraday && !hold && sample.exDate && Strategy.multi(rules)) continue;
        const prediction = original ? signal.originalPrediction : previous ? signal.previousPrediction : signal.prediction;
        const change = held ? ((intraday ? signal.price : sample.prev) / pos.cost - 1) * 100 : null;
        const decision = hold
          ? { side: 'buy', rank: sample.score, reason: '期初等额买入', budgetPct: 100 / Math.max(1, data.sizes[start]) }
          : Strategy.decide({ held, change, score: signal.score, rules, prediction, risk });
        if (!floor && !decision.side) continue;
        const q = { secid, code:secid.slice(2), name:sample.name, priceMode:'live', price,
          prevClose:sample.prev, amount:intraday ? signal.amount : sample.turnover };
        const entry = { stock, sample, held, signal, prediction, q, ratio:sample.ratio, score:signal.score };
        if (floor) floor.consider(entry);
        if (decision.side) intents.push({ ...entry, ...decision });
      }
      if (incomplete) missing = true;
      const mark = () => {
        if (incomplete) return;
        risk = observe(risk, L.accountTotals(account, prices).total, 0, hold ? 101 : rules.drawdownPct, time);
      };
      mark();
      intents.sort(Strategy.compare);
      for (const item of floor ? floor.orders(intents) : intents) {
        const { stock, sample, held, reason, side, budgetPct, signal, prediction, cap, q } = item;
        const { secid } = stock;
        const { name, ratio } = sample;
        if (!held && !hold && (stop || incomplete || risk?.haltedAt || buys >= rules.maxBuys)) {
          reject(stop ? '日亏停买' : incomplete ? '估值不完整' : risk?.haltedAt ? '回撤停买' : '达到每日买入上限');
          continue;
        }
        const plan = item.plan || Execution.plan({ account, quotes: prices, q, side, day, cfg, rules, ratio, hold,
          budget: principal * (budgetPct || rules.budgetPct) / 100, prediction, cap });
        if (plan.reason) { reject(plan.reason); continue; }
        if (held && floor && floor.retain(item,plan.order)) { reject('整笔卖出将低于最低仓位'); continue; }
        const { price, shares } = plan.order;
        const fill = Execution.submit(account, plan.order, { quote: q, at: time, fees: cfg.fees });
        if (fill.error) { reject(fill.error.message); continue; }
        account = fill.account;
        audit?.trade(secid,day);
        traded.add(secid);
        const t = fill.trade;
        const friction = execution.fill(plan.order, q.price);
        fees += t.fee;
        turnover += t.amount;
        if (held) {
          sold++;
          if (t.realized > 0) wins++;
          loss = L.round2(loss + t.realized);
          if (loss <= -principal * rules.lossPct / 100) stop = true;
        } else { bought++; buys++; }
        mark();
        if (details) fills.push({ day, signalDay: sample.signalDay, secid, name, side, price, shares, reason,
          ...(item.topUp ? { topUp:true } : {}),
          score: signal.score, fee: t.fee, realized: t.realized, ...friction,
          ...(intraday ? { signalTime: Minute.times[frame - 1], fillTime: Minute.times[frame] } : {}),
          ...(cap != null ? { cap:L.round4(cap) } : {}),
          ...(!hold && Strategy.adaptive(rules) ? { prediction,
            budgetPct: held ? null : L.round4(budgetPct), costPct: plan.costPct } : {}) });
      }
    }
    for (const s of series) {
      const bar = s.samples[i].bar;
      if (bar) marks.set(s.secid, { price: bar.c });
      else if (account.positions[s.secid]?.shares > 0) { missing = true; execution.missing(s.secid, day); }
    }
    if (missing) missingDays++;
    // 移出自选后仍有持仓时可能缺少 K 线，沿用最近可得价用于展示，不能当作完整估值通过调参。
    const { total: equity, marketValue } = L.accountTotals(account, marks);
    if (trace) {
      let opening = 0;
      for (const [id,p] of Object.entries(account.positions)) if (p.shares > 0) {
        const bar = byId.get(id).samples[i].bar;
        opening += p.shares * (bar?.o ?? marks.get(id)?.price);
      }
      trace.record(data.indexMap.get(day), opening, marketValue);
    }
    if (marketValue > 0) investedDays++;
    if (equity > 0) exposureSum += marketValue / equity;
    risk = observe(risk, equity, 0, hold ? 101 : rules.drawdownPct, Date.parse(day + 'T15:00:00+08:00'));
    audit?.mark(i, account.positions, byId, marks, equity, risk.peak);
    if (details) curve.push({ day, equity, pct: L.round4((equity / principal - 1) * 100), drawdown: risk.current, estimated:missing });
  }
  return { from: dates[start], to: dates[end - 1], equity: risk.equity, profit: L.round2(risk.equity - principal),
    pct: L.round4((risk.equity / principal - 1) * 100), mdd: risk.max, haltedAt: risk.haltedAt,
    buys: bought, sells: sold, missingDays, ...execution.result(), winPct: sold ? L.round2(wins / sold * 100) : null,
    fees: L.round2(fees), turnoverPct: L.round2(turnover / principal * 100), blocked,
    ...(audit ? {review:audit.result(byId,risk.max,missingDays)} : {}),
    ...(details ? { curve, fills, investedDays, averageExposurePct: L.round4(100 * exposureSum / (end - start)),
      blockedBy: Array.from(blockedBy, ([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count) } : {}) };
}

function candidates(base) {
  const out = new Map();
  for (const buy of [0, -5, 5]) for (const sell of [0, -5, 5]) {
    for (const target of [0, -3, 3]) {
      const buyScore = Math.max(50, Math.min(100, base.buyScore + buy));
      const sellScore = Math.max(0, Math.min(60, base.sellScore + sell));
      const takeProfit = Math.max(1, Math.min(100, base.takeProfit + target));
      if (buyScore <= sellScore) continue;
      out.set([buyScore, sellScore, takeProfit].join('/'), { ...base, buyScore, sellScore, takeProfit });
    }
  }
  return [...out.values()];
}

const objective = s => s.pct - s.mdd;
// 只在每段验证开始前选一次参数。各段从相同本金空仓启动，验证区间互不重叠。
function choose(data, rules, grid, split) {
  const train = simulate(data, rules, 0, split);
  let best = train, selected = rules;
  for (const candidate of grid.slice(1)) {
    const r = simulate(data, candidate, 0, split);
    if (r.sells >= 3 && !r.haltedAt && !r.missingDays && objective(r) > objective(best)) {
      best = r;
      selected = candidate;
    }
  }
  return { train, best, selected };
}

function ruleControl(rules) {
  const { engine, riskBps, edgeBps, minExposurePct, ...control } = rules;
  return control;
}

function rolling(data, rules, search) {
  const adaptive = Strategy.adaptive(rules);
  const n = data.dates.length;
  const grid = search ? candidates(rules) : [];
  const windows = [];
  const split = Math.floor(n * 0.7);
  const width = Math.floor(n/6);
  if (n < 30) return { windows:[], completed:0, wins:0, meanExcess:null, passed:false,
    reason:'可用历史不足 30 个交易日，只展示区间回放' };
  let last;
  for (const [start,end] of [[split-2*width,split-width],[split-width,split],[split,n]]) {
    const selected = search ? choose(data,rules,grid,start) : {selected:rules};
    const baseline = simulate(data,adaptive ? ruleControl(rules) : rules,start,end);
    const candidate = !adaptive && selected.selected === rules ? baseline : simulate(data,selected.selected,start,end);
    const hold = simulate(data,rules,start,end,{hold:true});
    const reference = search || adaptive ? baseline : hold;
    const excess = L.round4(candidate.pct - reference.pct);
    const from = data.dates[start], to = data.dates[end-1];
    const index = data.useIndex ? L.round4((data.indexMap.get(to).c / data.indexMap.get(from).o - 1)*100) : null;
    const adequate = end-start >= 10 && candidate.sells >= 2 && (!(search || adaptive) || baseline.sells >= 2)
      && !candidate.missingDays && !reference.missingDays;
    const passed = adequate && !candidate.haltedAt && excess > 0 && (!(search || adaptive) || candidate.mdd <= baseline.mdd);
    windows.push({from,to,days:end-start,trainFrom:data.dates[0],trainTo:data.dates[start-1],
      selected:selected.selected,baseline,candidate,hold,index,excess,adequate,passed,
      issues:Diagnostics.validationIssues(end-start,candidate,reference,search || adaptive)});
    last = {...selected,validation:baseline,tested:candidate};
  }
  const completed = windows.filter(w=>w.adequate).length;
  const wins = windows.filter(w=>w.passed).length;
  const meanExcess = L.round4(windows.reduce((n,w)=>n+w.excess,0)/windows.length);
  // 每段在当时独立选参。某一段胜出的是另一组参数时，不为最终候选背书。
  const same = (a,b) => a.buyScore===b.buyScore && a.sellScore===b.sellScore && a.takeProfit===b.takeProfit;
  const support = windows.filter(w=>w.passed && same(w.selected,last.selected)).length;
  const stable = !search || (windows.at(-1).passed && support >= 2);
  const passed = completed === 3 && wins >= 2 && meanExcess > 0 && stable && !windows.some(w=>w.candidate.haltedAt);
  const issues = [];
  if (completed < 3) issues.push('仅 ' + completed + '/3 个窗口成交和估值资料充分');
  if (wins < 2) issues.push('胜出不足两个窗口');
  if (meanExcess <= 0) issues.push('平均超额收益未转正');
  if (!stable) issues.push('末段与早期候选未稳定胜出');
  if (windows.some(w=>w.candidate.haltedAt)) issues.push('出现回撤停买');
  return { windows,completed,wins,meanExcess,passed,search,support,adaptive,issues,
    ...(data.suspensions && adaptive && !search ? { review:Suspensions.summary(windows,rules.drawdownPct) } : {}),
    reason:passed?'':completed<3?'部分窗口不足 10 日、卖出少于 2 笔或持仓估值不完整'
      : !stable?'最终候选未在末段和至少一个早期窗口同时胜出':'窗口改善不稳定或出现风险停买',
    ...(search ? {last,grid:grid.length} : {}) };
}

function optimize(data, rules, check, strategy, equal) {
  if (!check.last) return { accepted:false,grid:0,selected:rules,reasons:[check.reason] };
  const {selected,validation,tested} = check.last;
  const reasons = [];
  if (selected === rules) reasons.push('训练期没有更优组合');
  if (check.windows.at(-1).days < 30 || tested.sells < 3 || validation.sells < 3) reasons.push('验证期不足 30 天或双方卖出少于 3 笔');
  if (tested.haltedAt || tested.mdd > validation.mdd) reasons.push('验证回撤触线或高于原策略');
  if (tested.pct <= 0 || tested.pct - validation.pct < 0.5) reasons.push('验证收益未转正或改善不足 0.5 个百分点');
  if (!check.passed) reasons.push(check.reason);
  if (rules.industryPct<100 && data.series.some(s=>!s.industry)) reasons.push('部分行业未确认');
  if (data.coverage.missing) reasons.push('历史自选未覆盖全部请求日期');
  if (strategy.missingDays || equal.missingDays || check.last.train.missingDays) reasons.push('存在持仓缺价，估值不完整');
  if (data.gaps || data.omitted.length || !data.useIndex || data.dates.at(-1) !== data.end) reasons.push('行情、交易日或名单覆盖不完整');
  return { grid:check.grid,...check.last,reasons,accepted:!reasons.length };
}

function assessment(data) {
  const resolved = [], preview = [], byDay = new Map();
  let unavailable = 0, ready = 0, pending = 0, excluded = 0, qualified = 0;
  for (const s of data.series) {
    if (s.preview) preview.push(s.preview);
    for (const sample of s.samples) {
      if (!sample.active) continue;
      const p = sample.prediction;
      if (!p?.ready) { unavailable++; continue; }
      ready++;
      if (p.quality.passed) qualified++;
      if (sample.outcome) {
        const row = { up: p.up, base: p.base, expected: p.expected, ret: sample.outcome.ret,
          ...(data.trend ? { rising:p.trend.rising, originalUp:sample.originalPrediction?.up } : {}),
          previousUp:sample.previousPrediction?.ready ? sample.previousPrediction.up : null,
          passed: p.quality.passed, referenceUp: sample.referenceUp };
        resolved.push(row);
        if (!byDay.has(sample.signalDay)) byDay.set(sample.signalDay, []);
        byDay.get(sample.signalDay).push(row);
      } else if (sample.signalDay >= data.dates.at(-2) || data.dates.length === 1) pending++;
      else excluded++;
    }
  }
  const days = [...byDay.keys()].sort().map(d => ({ comparison: Evidence.compare(byDay.get(d)),
    ...(data.multi ? { panel:Evidence.panel(byDay.get(d)) } : {}) }));
  return { version: data.trend ? Trend.VERSION : data.enhanced ? Breadth.VERSION : data.multi ? Multi.VERSION : Model.VERSION,
    ...(data.trend ? { regimes:trendEvidence(byDay) } : {}),
    target: Model.LABEL, ready, qualified, unavailable, pending, excluded,
    ...(data.multi ? { panel:Evidence.rates(Evidence.panel(resolved)),
      panelIntervals:Evidence.panelIntervals(days.map(d => d.panel)) } : {}),
    comparison: Evidence.compare(resolved), uncertainty: Evidence.uncertainty(days),
    all: Model.metrics(resolved), passed: Model.metrics(resolved.filter(r => r.passed)), preview };
}

// 以信号日状态划分行情，不用下一日收益选择样本。四方共同判断与仅模型可用分别统计。
function trendEvidence(byDay) {
  function measure(rising) {
    const days = [...byDay.keys()].sort().map(d => byDay.get(d).filter(r =>
      (rising == null || rising === r.rising) && Number.isFinite(r.originalUp) && Number.isFinite(r.previousUp)));
    const samples = days.flat();
    const current = Evidence.rates(Evidence.panel(samples));
    const multi = Evidence.rates(Evidence.panel(samples.map(r => ({ ...r, previousUp:r.originalUp }))));
    return { ...current, original:multi.previous, commonOriginal:multi.commonPrevious,
      intervals:Evidence.panelIntervals(days.map(Evidence.panel)) };
  }
  return { all:measure(null), rising:measure(true), other:measure(false) };
}

// 只在撮合全部结束后按实际买入日核对。比较原始开盘价，不将提前卖出后的涨跌算作账户利润。
function entryCheck(data, fills) {
  const byId = new Map(data.series.map(s => [s.secid, s.samples]));
  const dates = new Map(data.dates.map((day, i) => [day, i]));
  const measure = horizon => {
    let n = 0, up = 0, pending = 0, missing = 0, sum = 0;
    for (const f of fills) {
      if (f.side !== 'buy') continue;
      const rows = byId.get(f.secid);
      const i = dates.get(f.day), end = i + horizon;
      if (end >= rows.length) { pending++; continue; }
      if (rows.slice(i, end + 1).some(s => !(s.bar?.v > 0))
          || data.events.some(e => e.secid === f.secid && e.exDate > f.day && e.exDate <= data.dates[end])) {
        missing++;
        continue;
      }
      const ret = rows[end].bar.o / rows[i].bar.o - 1;
      up += Number(ret > 0);
      sum += ret;
      n++;
    }
    return { horizon, n, up, pending, missing, avgPct:n ? L.round4(100 * sum / n) : null };
  };
  return [measure(1), measure(Multi.HORIZON)];
}

// 固定情景只用于检验摩擦成本的敏感性，不按回放结果选择参数。
// 加价后重新走成本过滤、整手预算与完整的账本路径，不能在原收益上直接减固定费用。
function stressScenario(data, rules, extra, impact = false) {
  const { cfg } = data;
  const base = Number(cfg.fees.slippageBps) || 0;
  const trading = impact ? { ...cfg.trading, slippageScale:true, volumeCap:true, volumeCapPct:1 } : cfg.trading;
  if (base + extra > (trading.slippageScale ? 200 : 500)) return null;
  const fees = { ...cfg.fees, slippageBps: base + extra };
  const scenario = { ...data, cfg: { ...cfg, trading, fees } };
  const run = settings => simulate(scenario, settings, 0, data.dates.length);
  return { extra, strategy: run(rules), control: run(ruleControl(rules)),
    ...(data.trend ? { original:run({ ...rules,engine:'multi' }) } : {}),
    ...(data.multi ? { previous: run(Strategy.previousRules(rules)) } : {}) };
}

function stressTest(data, rules) {
  const stress = [5,10].map(extra => stressScenario(data,rules,extra)).filter(Boolean);
  const trading = data.cfg.trading;
  if (!data.multi || (trading.slippageScale && trading.volumeCap && trading.volumeCapPct === 1)) return { stress };
  // 单独叠加按委托金额估算的冲击，并把单笔数量限制在信号时可知成交额的 1% 以内。
  // 使用前一交易日或上一根分时快照的成交额，不读取当日最终成交额。
  const liquidity = stressScenario(data,rules,5,true);
  return liquidity ? { stress, liquidity } : { stress };
}

// 固定降低预算做一次完整的路径对照。仓位、整手、费用与回撤都会改变后续决策。
// 不搜索参数，也不根据比较结果回写规则。
function budgetCheck(data, rules) {
  const half = x => Math.max(1, Math.floor(x / 2));
  const reduced = { ...rules, riskBps:half(rules.riskBps), exposurePct:half(rules.exposurePct) };
  if (Strategy.trend(reduced)) reduced.minExposurePct = Math.min(Exposure.minimum(rules),reduced.exposurePct);
  if (reduced.riskBps === rules.riskBps && reduced.exposurePct === rules.exposurePct) return null;
  const { curve, fills, blockedBy, ...result } = simulate(data,reduced,0,data.dates.length,{ details:true });
  return { riskBps:reduced.riskBps, exposurePct:reduced.exposurePct, ...result };
}

function run(input) {
  const rules = Q.settings(input.rules);
  const adaptive = Strategy.adaptive(rules);
  if (adaptive && input.optimize) throw new Error('量化模型每日重估，不参与规则参数搜索');
  if (input.interval && (!adaptive || input.interval !== '5m' || input.days !== 10)) throw new Error('请选择自适应量化或多周期量化近 10 日分时回放');
  const data = prepare({ ...input, rules });
  const { dates, indexMap, useIndex, omitted, gaps } = data;
  data.end = input.end;
  const n = dates.length;
  const attribution = Diagnostics.canAttribute(data) ? {} : null;
  const detailed = (key,settings) => {
    const trace = attribution ? Diagnostics.exposureTrace(data.principal) : null;
    const report = simulate(data, settings, 0, n, { details:true, trace });
    if (trace) attribution[key] = trace.result(report);
    return report;
  };
  const strategy = detailed('strategy',rules);
  const equal = simulate(data, rules, 0, n, { hold: true, details: true });
  const control = adaptive ? detailed('control',ruleControl(rules)) : null;
  const previous = data.multi ? detailed('previous',Strategy.previousRules(rules)) : null;
  const original = data.trend ? detailed('original',Strategy.previousRules(Strategy.previousRules(rules))) : null;
  const indexOpen = useIndex ? indexMap.get(dates[0]).o : null;
  let indexRisk = null;
  const curve = strategy.curve.map((point, i) => {
    const index = indexOpen ? L.round4((indexMap.get(point.day).c / indexOpen - 1) * 100) : null;
    if (index != null) {
      const bar = indexMap.get(point.day);
      indexRisk = observe(indexRisk, bar.o / indexOpen * 100, 0, 101, point.day);
      indexRisk = observe(indexRisk, bar.c / indexOpen * 100, 0, 101, point.day);
    }
    return { ...point, equal: equal.curve[i].pct, index, members:data.sizes[i],
      ...(original ? { original:original.curve[i].pct } : {}),
      ...(control ? { control: control.curve[i].pct } : {}), ...(previous ? { previous:previous.curve[i].pct } : {}) };
  });
  const fills = strategy.fills;
  const entries = previous && !data.interval ? { strategy:entryCheck(data, fills),
    ...(original ? {original:entryCheck(data,original.fills)} : {}),
    previous:entryCheck(data, previous.fills), control:entryCheck(data, control.fills) } : null;
  delete strategy.curve; delete strategy.fills; delete equal.curve; delete equal.fills;
  if (control) { delete control.curve; delete control.fills; }
  if (previous) { delete previous.curve; delete previous.fills; }
  if (original) { delete original.curve; delete original.fills; }
  const index = useIndex ? { pct: curve.at(-1).index, mdd: indexRisk.max } : null;
  const check = rolling(data, rules, !!input.optimize);
  if (data.enhanced) {
    function compareEarlier(key,settings) {
      const prior = rolling(data,settings,false);
      check[key] = { wins:prior.wins, completed:prior.completed, passed:prior.passed, meanExcess:prior.meanExcess,
        issues:prior.issues, ...(prior.review ? {review:prior.review} : {}) };
      check.windows.forEach((w,i) => {
        const before = prior.windows[i];
        w[key] = before.candidate;
        w[key+'Passed'] = before.passed;
        if (before.review) w[key+'Review'] = before.review;
        w[key+'Issues'] = before.issues;
      });
    }
    compareEarlier('previous',Strategy.previousRules(rules));
    if (data.trend) compareEarlier('original',{ ...rules,engine:'multi' });
  }
  const tuning = input.optimize ? optimize(data, rules, check, strategy, equal) : null;
  delete check.last;
  const { slippageScale, volumeCap, volumeCapPct } = data.cfg.trading;
  return { rules, days: n, principal: input.principal, fees: data.cfg.fees, strategy, equal, index,
    ...(data.suspensions ? {suspensions:data.suspensions} : {}),
    execution:{ slippageScale:!!slippageScale, volumeCap:!!volumeCap, volumeCapPct:volumeCap ? volumeCapPct : null },
    ...(data.interval ? { interval: data.interval } : {}),
    ...(previous ? { previous, excessPrevious:L.round4(strategy.pct - previous.pct), reduced:budgetCheck(data,rules) } : {}),
    ...(original ? { original, excessOriginal:L.round4(strategy.pct - original.pct) } : {}),
    ...(entries ? { entries, attribution, priorFunnel:data.enhanced ? null : Diagnostics.priorFunnel(data,rules) } : {}),
    ...(control ? { control, excessControl: L.round4(strategy.pct - control.pct),
      model: assessment(data), ...stressTest(data, rules) } : {}),
    excess: L.round4(strategy.pct - equal.pct), excessIndex: index ? L.round4(strategy.pct - index.pct) : null,
    universe:data.coverage.universe, coverage:data.coverage, validation:check, included: data.series.length, omitted, gaps, curve, fills,
    names: data.series.map(s => s.secid), staleEnd: dates.at(-1) !== input.end,
    sources: data.series.map(({secid,source})=>({secid,source:source || ''})), tuning };
}

module.exports = { run, prepare, simulate, assessment, entryCheck, candidates, rolling };
