'use strict';

// 只消费已经结束的一轮扫描。随 adminAuto 一起落盘，读取盯盘页不取行情、不重跑决策。
const L = require('./paper-ledger');
const Q = require('./paper-quant');
const A = require('./paper-automation');

const sameMinute = (a, b) => Math.floor(a / 60000) === Math.floor(b / 60000);

// 只累计两个扫描时点间一直在管的仓位。首次接管以当时市价起算，外部变动重新定基。
// 先按成交前股数盯市，再计入本轮自动成交的价差和实际费用，卖出不会把历史浮盈再算一次。
function mark(previous, before, after, rows, trades, pending) {
  const prior = new Map(previous?.marks?.map(p => [p.secid, p]));
  const fills = new Map(trades.map(t => [t.secid, t]));
  const marks = [];
  let delta = 0, missing = 0, rebased = 0, matched = 0, fillCash = 0;
  for (const { secid, price } of rows) {
    if (!Q.isStock(secid)) continue;
    const start = before.positions[secid], end = after.positions[secid];
    if (!(start?.shares > 0 || end?.shares > 0)) continue;
    const last = prior.get(secid);
    const continuous = last && last.shares === start?.shares && last.cost === start?.cost;
    if (last && !continuous) rebased++;
    if (!(price > 0) || pending.has(secid)) {
      missing++;
      // 报价恢复后补计同一持仓在缺口期间的变化。除权或仓位已变时不能沿用旧价格。
      if (continuous && !pending.has(secid)) marks.push(last);
      continue;
    }
    if (continuous) delta += (price - last.price) * start.shares;
    const fill = fills.get(secid);
    if (fill) {
      const sign = fill.side === 'buy' ? 1 : -1;
      delta += sign * price * fill.shares;
      fillCash -= sign * fill.amount + fill.fee;
      matched++;
    }
    if (end?.shares > 0) marks.push({ secid, price, shares: end.shares, cost: end.cost });
  }
  // 同一轮锁内只有自动成交会改变现金。账本先扣费再对余额取整，逐笔展示的费用可能差一分。
  // 只在本轮成交全部匹配时取现金差，避免计入缺价或不在管的交易以及两轮之间的入金。
  if (matched) {
    delta += matched === trades.length && Number.isFinite(before.cash) && Number.isFinite(after.cash)
      ? L.round2(after.cash - before.cash) : fillCash;
  }
  return { marks, missing, rebased: (previous?.rebased || 0) + rebased, total: L.round2((previous?.total || 0) + delta) };
}

function advance(before, after, report, trades, quotes, corporate, holidays) {
  const { at, version, rows } = report;
  const state = before.adminAuto;
  const observation = !!state.observeOnly;
  const day = L.shanghaiDateKey(at);
  const saved = state.monitor;
  const previous = saved?.day === day && saved.version === version && saved.observation === observation ? saved : null;
  const points = previous ? previous.points.slice() : [];
  // 只补充本轮通过校验的扫描价，不从行情缓存回填、不重算买卖信号。
  for (const row of rows) {
    const prevClose = quotes.get(row.secid)?.prevClose;
    if (row.price > 0 && prevClose > 0) row.changePct = L.round4((row.price / prevClose - 1) * 100);
  }
  const priced = rows.filter(r => Number.isFinite(r.changePct));
  const meanPct = priced.length ? L.round4(priced.reduce((sum, r) => sum + r.changePct, 0) / priced.length) : null;
  const pending = new Set();
  if (report.incomplete && !observation) {
    // 全户可能仅因别的股票缺价而估值不全。登记日以后才建的仓位不受旧分派影响。
    for (const e of corporate) {
      if (e.exDate > day || before.corporate?.[e.id + ':' + e.secid] || !before.positions[e.secid]?.shares) continue;
      if (e.exDate < day) {
        const held = A.sharesHeldAt(before, e.secid, e.recordDate || A.prevTradingDay(e.exDate, holidays));
        if (!held.truncated && !held.shares) continue;
      }
      pending.add(e.secid);
    }
  }
  const measured = observation ? null : mark(previous, before, after, rows, trades, pending);
  const point = {
    at, meanPct, quoted: priced.length,
    ...(!observation && !report.incomplete && Number.isFinite(report.equity) ? {equity:report.equity} : {}),
    pnl: measured && !measured.missing ? measured.total : null,
    buys: observation ? 0 : trades.filter(t => t.side === 'buy').length,
    sells: observation ? 0 : trades.filter(t => t.side === 'sell').length,
  };
  // 重复调度只更新同一分钟的点，保留该分钟已成交的标志。观察信号不累计重复出现次数。
  if (points.length && sameMinute(points.at(-1).at, at)) {
    const old = points.pop();
    if (!observation) {
      point.buys += old.buys;
      point.sells += old.sells;
    }
  }
  points.push(point);
  const track = {
    version, day, observation, since: previous?.since || at,
    principal: previous?.principal ?? L.round2(before.initial + (before.capital?.injected || 0)),
    points: points.slice(-250), ...measured,
  };
  if (observation) {
    const prior = new Map(previous && state.lastScan?.rows.map(r => [r.secid, r]));
    const notes = new Map(trades.map(t => [t.secid, t.note]));
    const plans = previous?.plans?.slice() || [];
    for (const { secid, name, planned, shares, price, reason } of rows) {
      const last = prior.get(secid);
      if (!planned || (last?.planned === planned && last.shares === shares)) continue;
      plans.push({ ts: at, secid, name, side: planned, shares, price, note: notes.get(secid) || reason });
    }
    track.plans = plans.slice(-60);
  }
  return track;
}

// 成交日汇总只保留最近 250 日。由账户累计值逆推，截断后仍与账本一致。
function realizedCurve(state) {
  let running = state.realized || 0;
  return (state.days || []).slice(-250).reverse().map(({ day, buys, sells, realized }) => {
    const point = { day, buys, sells, realized, cumulative: running };
    running = L.round2(running - realized);
    return point;
  }).reverse();
}

// 期初取上一交易日收盘，扣掉上次收盘后的入金。没有可核实的起点时不展示猜测值。
function equityChange(account,track,holidays) {
  const last=track?.points?.at(-1);
  if(!last || track.observation)return null;
  const previous=A.prevTradingDay(track.day,holidays);
  const opening=account.equity?.[previous], close=account.equity?.[track.day];
  const closed=Number.isFinite(close);
  const end=closed?close:last.equity;
  if(!Number.isFinite(opening)||!Number.isFinite(end))return null;
  const startAt=Date.parse(previous+'T15:00:00+08:00');
  const endAt=closed?Date.parse(track.day+'T15:00:00+08:00'):last.at;
  const events=account.capital?.events||[];
  if(events.length>=50&&events.every(e=>e.at>startAt))return null;
  const flow=L.round2(events.filter(e=>e.at>startAt&&e.at<=endAt).reduce((s,e)=>s+e.amount,0));
  return {previous,opening,day:track.day,closed,end,flow,pnl:L.round2(end-opening-flow)};
}

function view(account, version, holidays=[]) {
  const state = account.adminAuto || {};
  const track = state.monitor?.version === version && state.monitor?.observation === !!state.observeOnly
    ? state.monitor : null;
  // 限制在当前启动版本。观察中仅返回拟操作，不返回旧版本的模拟成交。
  const operations = state.observeOnly ? (track?.plans || []).slice().reverse()
    : account.trades.filter(t => t.source === 'quant' && t.signal?.version === version)
      .slice(-60).reverse().map(({ ts, secid, name, side, shares, price, fee, realized, note, signal }) =>
        ({ ts, secid, name, side, shares, price, fee, realized, note,
          ...(signal?.origin==='carry' ? {origin:'carry'} : {}) }));
  return {
    operations,
    scans: (state.scans || []).filter(s => s.version === version).slice(-30).reverse(),
    equityChange:equityChange(account,track,holidays),
    curve: track ? { day: track.day, since: track.since, principal: track.principal,
      missing: track.missing, rebased: track.rebased, points: track.points } : null,
    history: realizedCurve(state),
  };
}

module.exports = { advance, view };
