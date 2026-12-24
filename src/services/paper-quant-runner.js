'use strict';

const { randomUUID } = require('node:crypto');
const Q = require('./paper-quant');
const Monitor = require('./paper-quant-monitor');
const L = require('./paper-ledger');
const A = require('./paper-automation');
const Model = require('../../lib/quant/stock-model');
const Multi = require('../../lib/quant/stock-multi');
const Strategy = require('./stock-strategy');
const Training = require('./stock-training');
const Evidence = require('./stock-evidence');
const TrendEvidence = require('./stock-trend-evidence');
const Pool = require('./trend-pool');
const Exposure = require('./trend-exposure');

const fail = (status, msg) => Object.assign(new Error(msg), { status });

// 仅供盘后与次日盘前显示。保留上次扫描原值，不能把后来入金的现金套进旧扫描。
function closeExposure(account, now, today, holidays) {
  if (!account.equityCloseFrom) return null;
  const trading = A.isTradingDay(today, holidays);
  const beforeOpen = now < Date.parse(today + 'T09:30:00+08:00');
  if (trading && !beforeOpen && now < Date.parse(today + 'T15:00:00+08:00')) return null;
  const day = trading && !beforeOpen ? today : A.prevTradingDay(today, holidays);
  const close = account.equity?.[day];
  if (day < account.equityCloseFrom || !Number.isFinite(close) || !(close > 0) || !Number.isFinite(account.cash)) return null;
  const at = L.snapshotTime(account, day);
  // 盘后成交或公司行动可能改变持股和现金，旧收盘价已无法反推当前市值。
  if (account.trades.some(t => t.ts > at) || Object.values(account.corporate || {}).some(e => e.at > at)) return null;
  const flow = L.capitalBetween(account, at, now);
  if (flow === null) return null;
  const equity = L.round2(close + flow);
  const value = L.round2(equity - account.cash);
  if (!(equity > 0) || value < 0 || value > equity
      || (value > 0) !== Object.values(account.positions).some(p => p.shares > 0)) return null;
  return { day, flow, equity, value, currentPct:L.round4(value / equity * 100) };
}

// 一个进程共用历史日线。每分钟最多新取 20 只，最多 4 个并发；慢请求不占用模拟盘写锁。
// 只缓存当日所需的历史部分。盘中报价每轮重新批取，不能用历史缓存触发交易。
function createQuantRunner({ users, isAdmin, portfolio, accountOf, save, lock, quotesFor, historyFor,
  config, holidaysOf, corporateOf, limitRatio, slippage, writable, industries, trendPool, clock = Date.now }) {
  const reports = new Map();
  const histories = new Map();
  const attempts = new Map();
  const models = new Map();
  let modelKey = '';
  const signature = (day, holidays, corporate) => JSON.stringify([day, Array.from(holidays || []),
    corporate.map(e => [e.secid, e.exDate, e.recordDate, e.cashPerShare, e.shareRatio])]);
  let warming = false;
  let running = false;
  let historyDay = '', historyPrevious = '';

  const watchOf = user => portfolio(user).watchlist || [];
  function scopeOf(user,account,day,rules=account.adminAuto?.rules) {
    const watch=watchOf(user);
    return trendPool && Pool.applies(user,rules)
      ? Pool.scope(watch,account,trendPool.info(user,day)) : {watch};
  }
  function currentAdmin(id) {
    const user = users().find(u => u.id === id);
    if (!user || !isAdmin(user)) throw fail(403, '仅管理员可用');
    return user;
  }

  function status(actor, live = false) {
    const user = currentAdmin(actor.id);
    const account = accountOf(user);
    const state = account.adminAuto || {};
    const now = clock();
    const today = Q.daily(state, L.shanghaiDateKey(now));
    const session = Q.session(now, holidaysOf());
    const {watch,pool}=scopeOf(user,account,today.day);
    // 暂停会生成新版本号，盯盘页可回看刚暂停的版本。重新启动后绝不套用旧版判断。
    const version = live && !state.enabled
      ? state.versions?.at(-1)?.version || state.lastScan?.version || '' : state.version || '';
    const recent = reports.get(user.id);
    const failure = live && recent?.version === version && recent.failed ? recent.error : '';
    const report = !failure && recent?.version === version ? recent : state.lastScan;
    const last = report && report.version === version ? report : null;
    const freshScope = !pool || !last || L.shanghaiDateKey(last.at)===today.day;
    const rows = new Map(freshScope ? last?.rows?.map(r => [r.secid, r]) : []);
    const frozen = L.frozenOf(account, config().fees);
    const items = watch.map(({ secid, name, origin, selection }) => {
      const row = rows.get(secid);
      const pos = account.positions[secid];
      const shares = pos?.shares || 0;
      return { secid, name, action: 'skip', reason: Q.isStock(secid) ? '等待盘中扫描' : '仅支持沪深普通 A 股',
        ...row, ...(pool?{origin,selection}:{}), held: shares, cost: shares ? pos.cost : null,
        floating: shares && row?.price > 0 ? L.round2((row.price - pos.cost) * shares) : null };
    });
    if (pool) {
      // 例如非自选的手动仓，仍参与全户估值。显式列出，不能据此自动接管。
      const covered = new Set(items.map(r => r.secid));
      pool.valuationOnly = Object.keys(account.positions).filter(id =>
        account.positions[id]?.shares > 0 && Q.isStock(id) && !covered.has(id));
    }
    const multi = Strategy.multi(state.rules);
    const rules = { ...Q.DEFAULTS, ...state.rules };
    const target = Exposure.minimum(rules);
    if (Strategy.trend(rules)) rules.minExposurePct = target;
    const settled = Strategy.trend(rules) && closeExposure(account, now, today.day, holidaysOf());
    // 旧扫描没有最低仓位信息，不能把可用现金误当全户权益。只有空仓可直接显示当前缺口。
    const measured = last && L.shanghaiDateKey(last.at) === today.day && last.exposureFloor?.targetPct === target
      ? last.exposureFloor : null;
    const empty = !Object.values(account.positions).some(p => p.shares > 0);
    const exposureFloor = target ? measured || { targetPct:target,
      ...(empty ? Exposure.measure(account, { equity:account.cash },target) : {}),
      reason:state.enabled ? '等待下一轮估值' : '策略已暂停' } : null;
    const topUpsToday = target ? account.trades.filter(t => t.source === 'quant' && t.side === 'buy'
      && t.signal?.topUp && L.shanghaiDateKey(t.ts) === today.day).length : 0;
    const shared = {
      enabled: state.enabled === true, username: user.username, version: state.version || '',
      rules, changedAt: state.changedAt || null, ...(exposureFloor ? { exposureFloor:{...exposureFloor,topUpsToday} } : {}),
      ...(settled ? { closeExposure:settled } : {}),
      venue: 'paper', risk: state.risk || null, incomplete: freshScope && !!last?.incomplete, observeOnly: !!state.observeOnly,
      writable: writable(), session, items, eligible: items.filter(i => Q.isStock(i.secid)).length,
      lastAt: last?.at || null, error: failure || (freshScope && last?.error) || '', scored: items.filter(i => Number.isFinite(i.score)).length,
      principal: L.round2(account.initial + account.capital.injected),
      ...(trendPool && user.primary ? {trendUniverse:true} : {}),
      ...(pool ? {pool:{...pool, warmed:watch.reduce((n,s)=>n+Number(historyDay===today.day&&!!models.get(s.secid)?.breadth),0)}} : {}),
      available: L.round2(Math.max(0, account.cash - frozen.cash)), today,
    };
    const modelStatus = {
      ready: items.filter(i => i.prediction?.ready).length, passed: items.filter(i => i.prediction?.quality?.passed).length,
      allocation: multi ? Strategy.allocation(state.rules, state.risk) : null,
    };
    if (live) {
      return { ...shared, now, model: modelStatus, ...Monitor.view(account, version, holidaysOf()) };
    }
    const attribution = new Map();
    for (const t of account.trades) {
      const source=t.source || 'manual';
      const entry=attribution.get(source)||{source,count:0,fees:0,realized:0,amount:0};
      entry.count++;
      entry.fees=L.round2(entry.fees+(Number(t.fee)||0));
      entry.amount=L.round2(entry.amount+(Number(t.amount)||0));
      if (t.side==='sell') entry.realized=L.round2(entry.realized+(Number(t.realized)||0));
      attribution.set(source,entry);
    }
    const held = items.filter(i => i.held);
    const floating = held.some(i => i.floating == null) ? null : L.round2(held.reduce((n, i) => n + i.floating, 0));
    const evidence = Evidence.summary(state.evidence);
    const multiEvidence = Evidence.summary(state.multiEvidence, Multi.VERSION);
    const enhanced = Strategy.enhanced(state.rules);
    const breadthEvidence = Evidence.summary(state.breadthEvidence, Strategy.version({engine:'breadth'}));
    const trend = Strategy.trend(state.rules);
    const trendEvidence = TrendEvidence.summary(state.trendEvidence);
    const activeEvidence = trend ? trendEvidence : enhanced ? breadthEvidence : multi ? multiEvidence : evidence;
    return {
      ...shared, adaptiveDefaults: Strategy.DEFAULTS,
      model: { ...modelStatus, version: Strategy.version(state.rules), target: Model.LABEL, train: Model.TRAIN,
        calibrate:multi ? null : Model.CALIBRATE, test: Model.TEST,
        evidence: activeEvidence, otherEvidence: trend ? breadthEvidence : enhanced ? multiEvidence : multi ? evidence : multiEvidence,
        thirdEvidence:trend ? multiEvidence : enhanced ? evidence : breadthEvidence,
        fourthEvidence:trend ? evidence : trendEvidence },
      autoTune: !!state.autoTune, tuneHistoryOnly:state.tuneHistoryOnly===true,
      lastTune: state.lastTune || null, scans:state.scans || [], versions:state.versions || [],
      floating, held: held.length,
      realized: state.realized || 0, count: state.count || 0, days: [...(state.days || [])].reverse(),
      attribution:[...attribution.values()],
      trades: account.trades.filter(t => t.source === 'quant').slice(-100).reverse(),
    };
  }

  function change(actor, body) {
    return lock(() => {
      const user = currentAdmin(actor.id);
      if (typeof body?.enabled !== 'boolean') throw fail(400, '请指定启用或暂停');
      const account = accountOf(user);
      const state = account.adminAuto || {};
      if (!writable()) throw fail(503, '本机非活动实例，不能变更策略');
      if (body.enabled) {
        if (body.tuneHistoryOnly!==undefined && typeof body.tuneHistoryOnly!=='boolean') throw fail(400,'请确认自动调参使用的自选范围');
        if (body.confirm !== true) throw fail(400, '请确认使用现有模拟盘及自选持仓');
        if (state.enabled || body.version !== (state.version || '')) throw fail(409, '策略状态已改变，请刷新后重试');
        if (!scopeOf(user,account,L.shanghaiDateKey(clock()),body.rules).watch.some(w => Q.isStock(w.secid))
          && !(trendPool && Pool.applies(user,body.rules))) throw fail(400, '请先添加支持的沪深自选股票');
      }
      const rules = body.enabled ? Q.settings(body.rules) : state.rules || Q.DEFAULTS;
      if (body.enabled && Strategy.adaptive(rules) && body.autoTune) throw fail(400, '量化模型每日重估，不接受规则自动调参');
      if (body.enabled && ['observeOnly', 'autoTune'].some(k => body[k] !== undefined && typeof body[k] !== 'boolean')) {
        throw fail(400, '请确认观察与自动调参模式');
      }
      // 观察默认值也必须参与风控校验，只有显式取消观察才能重设自适应策略的回撤基准。
      const observeOnly = body.observeOnly === true || (Strategy.adaptive(rules) && body.observeOnly === undefined);
      if (body.resetRisk && observeOnly) throw fail(400, '观察模式不能重设回撤基准');
      if (body.resetRisk && (!body.enabled || body.resetRisk !== true || !state.risk?.haltedAt)) throw fail(400, '仅可在回撤停买后重新启动时重设基准');
      account.adminAuto = { ...state, enabled: body.enabled, rules, version: randomUUID(), changedAt: clock() };
      if (body.enabled) {
        // 新模式必须显式取消观察才会在模拟账本上成交，旧评分策略兼容原有调用。
        account.adminAuto.observeOnly = observeOnly;
        account.adminAuto.autoTune = body.autoTune === true && !account.adminAuto.observeOnly;
        if (body.tuneHistoryOnly!==undefined) account.adminAuto.tuneHistoryOnly = body.tuneHistoryOnly;
        account.adminAuto.versions = [...(state.versions || []),{ at:clock(), version:account.adminAuto.version, rules,
          source:account.adminAuto.observeOnly?'观察':'启动' }].slice(-20);
      }
      if (body.resetRisk) delete account.adminAuto.risk;
      save(user, account, { touch: false });
      reports.delete(user.id);
      return status(user);
    });
  }

  // 角色变更路径同步执行，降权后即使再次提权也须手动开启。与成交提交之间没有 await。
  function disable(user) {
    const account = accountOf(user);
    if (account.adminAuto?.enabled) {
      account.adminAuto = { ...account.adminAuto, enabled: false, version: randomUUID(), changedAt: clock() };
      save(user, account, { touch: false });
    }
    reports.delete(user.id);
  }

  async function warm(ids, day, holidays, adaptiveIds = new Set(),early=false) {
    if (warming) return;
    warming = true;
    try {
      const off = new Set(holidays);
      const previous = A.prevTradingDay(day, off);
      if (historyDay !== day || historyPrevious !== previous) {
        histories.clear(); attempts.clear(); models.clear();
        historyDay = day; historyPrevious = previous;
      }
      for (const key of histories.keys()) if (!ids.has(key)) histories.delete(key);
      for (const key of attempts.keys()) if (!ids.has(key)) attempts.delete(key);
      const depthOf = id => id === Model.INDEX || adaptiveIds.has(id) ? Model.HISTORY : 120;
      const queue = [...ids].filter(id => (!histories.has(id) || histories.get(id).depth < depthOf(id))
        && (!attempts.has(id) || clock() - attempts.get(id) >= 180000))
        .sort((a, b) => (attempts.get(a) || 0) - (attempts.get(b) || 0)).slice(0, 20);
      const load = async () => {
        while (queue.length && (early ? Pool.preopen(clock(),holidays) : Q.session(clock(), holidays).open) && writable()) {
          const id = queue.shift();
          attempts.set(id, clock());
          try {
            const depth = depthOf(id);
            const history = trendPool?.history?.(id,day) || await historyFor(id, depth);
            // 乱序或重复的日线进入冷却，避免同一批坏数据反复占满每日模型的预热名额。
            if (Training.completed(history, day, off).at(-1)?.d === previous) {
              histories.set(id, { candles: history.candles, source: history.source, depth });
              models.delete(id);
              if (id === Model.INDEX) models.clear();
              attempts.delete(id);
            }
          } catch { /* 本轮显示缺日线，冷却后再取 */ }
        }
      };
      await Promise.all(Array.from({ length: 4 }, load));
    } finally {
      warming = false;
    }
  }

  async function prepareModels(ids, multiIds, enhancedIds, day, holidays) {
    if (!ids.size) { models.clear(); modelKey = ''; return ''; }
    const corporate = corporateOf();
    const key = signature(day, holidays, corporate);
    if (modelKey !== key) { models.clear(); modelKey = key; }
    for (const id of models.keys()) if (!ids.has(id)) models.delete(id);
    const market = histories.get(Model.INDEX);
    if (!market || historyDay !== day) return '';
    const stocks = [];
    for (const secid of ids) {
      const history = histories.get(secid);
      const multi = multiIds.has(secid), enhanced = enhancedIds.has(secid), cached = models.get(secid);
      if ((!cached || (multi && !cached.multi) || (enhanced && !cached.breadth)) && history?.depth === Model.HISTORY) {
        stocks.push({ secid, history, multi, enhanced, limit: limitRatio({ code: secid.slice(2), name: '' }) });
      }
      if (stocks.length >= 20) break;
    }
    if (!stocks.length) return '';
    try {
      const contexts = await Training.compute({ stocks, market, day, holidays, corporate });
      for (const [id, context] of contexts) models.set(id, context);
      return '';
    } catch (err) {
      console.error('个股模型预热失败', err.message);
      return '模型预热异常，未就绪的股票暂停模型交易';
    }
  }

  async function scan(user, version, ids, day, needIndustry, modelError) {
    const quotes = new Map();
    let missing = false;
    for (let i = 0; i < ids.length; i += 50) {
      try {
        const part = await quotesFor(ids.slice(i, i + 50));
        for (const q of part) quotes.set(q.secid, q);
      } catch { missing = true; }
    }
    if (needIndustry && industries) {
      const labels=await industries(ids,quotes);
      for (const [key,q] of quotes) quotes.set(key,{...q,industry:labels.get(key)||''});
    }
    return lock(() => {
      // 行情请求期间可暂停、移除自选、重置账户、改权限或切换主备。锁内重读，旧任务不可恢复已暂停的策略。
      const current = currentAdmin(user.id);
      const account = accountOf(current);
      const now = clock();
      const holidays = holidaysOf();
      if (!account.adminAuto?.enabled || version !== account.adminAuto.version || !writable()
          || L.shanghaiDateKey(now) !== day || !Q.session(now, holidays).open) return;
      const corporate = corporateOf();
      const adaptive = Strategy.adaptive(account.adminAuto.rules);
      const contexts = adaptive && modelKey === signature(day, holidays, corporate) ? models : null;
      const scope=scopeOf(current,account,day);
      const result = Q.evaluate({ account, watch:scope.watch, quotes, histories, models: contexts,
        now, holidays, cfg: config(), corporate, limitRatio, slippage });
      if(scope.pool)Pool.annotate(result,scope.watch,account,day);
      const observation = account.adminAuto.observeOnly;
      // 观察模式仅展示这轮模拟决策，不提交假设持仓、风控或成交。
      const rows = result.rows;
      if (observation) for (const row of rows) {
        if (['buy','sell'].includes(row.action)) {
          row.planned = row.action;
          row.reason=(row.action==='buy'?'拟买入':'拟卖出')+' '+row.shares+' 股 · '+row.reason;
          row.action='hold';
        }
      }
      const equity=observation||result.incomplete?null:result.account.adminAuto.risk?.equity;
      const report = { at:now, version, rows, incomplete:result.incomplete, equity,
        ...(result.exposureFloor ? { exposureFloor:result.exposureFloor } : {}),
        error: [missing && '部分行情请求失败，缺报标的未交易', result.marketIssue, adaptive && modelError].filter(Boolean).join('。') };
      // 落选仓清仓后立即离开下一轮名单。本轮覆盖、成交按当时的快照保留。
      const carried=scope.pool?.carried ? rows.filter(r=>r.origin==='carry') : [];
      const scans = [...(account.adminAuto.scans||[]), {at:now, version, observation:!!observation,
        count:rows.length, scored:rows.filter(r=>r.score!=null).length, signals:result.trades.length,
        ...(scope.pool ? { buys:result.trades.filter(t=>t.side==='buy').length,
          sells:result.trades.filter(t=>t.side==='sell').length } : {}),
        ...(carried.length ? { carried:carried.length, carryQuoted:carried.filter(r=>r.price>0).length,
          carryReady:carried.filter(r=>r.prediction?.ready).length } : {}),
        ...(adaptive ? { modelReady: rows.filter(r => r.prediction?.ready).length,
          modelPassed: rows.filter(r => r.prediction?.quality?.passed).length } : {}),
        skipped:rows.filter(r=>r.action==='skip').length, incomplete:result.incomplete }].slice(-30);
      const next = observation ? account : result.account;
      // 展示记录损坏不能阻断已完成的模拟成交，也不应将断档前的曲线当作本轮结果。
      let monitor = null;
      try {
        monitor = Monitor.advance(account, next, report, result.trades, quotes, corporate, holidays);
      } catch (err) {
        report.error = [report.error, '本轮盯盘曲线未记录'].filter(Boolean).join('。');
        console.error('量化盯盘记录异常', err.message);
      }
      next.adminAuto={...next.adminAuto,scans,lastScan:report,monitor};
      if(scope.pool && !observation)next.adminAuto.poolOwned=Pool.recordFills(next,rows,result.trades);
      if (adaptive) {
        const field = Strategy.trend(account.adminAuto.rules) ? 'trendEvidence'
          : Strategy.enhanced(account.adminAuto.rules) ? 'breadthEvidence'
          : Strategy.multi(account.adminAuto.rules) ? 'multiEvidence' : 'evidence';
        const book = field === 'trendEvidence' ? TrendEvidence : Evidence;
        next.adminAuto[field] = book.advance(account.adminAuto[field],
          { day, rows, histories, corporate, holidays, rules: account.adminAuto.rules });
      }
      save(current,next,{touch:!observation && !!result.trades.length});
      reports.set(user.id,report);
      return report;
    });
  }

  async function tick() {
    if (running || !writable()) return;
    const now = clock();
    const holidays = holidaysOf();
    const early=!!trendPool && Pool.preopen(now,holidays);
    if (!early && !Q.session(now, holidays).open) return;
    running = true;
    try {
      const day = L.shanghaiDateKey(now);
      const jobs = [];
      const ids = new Set();
      const pendingIds = new Set();
      const adaptiveIds = new Set();
      const multiIds = new Set();
      const enhancedIds = new Set();
      for (const user of users().filter(isAdmin)) {
        const account = accountOf(user);
        if (account.adminAuto?.enabled !== true) continue;
        if(early && !Pool.applies(user,account.adminAuto.rules))continue;
        const scope=scopeOf(user,account,day);
        const stocks = [...new Set(scope.watch.map(w => w.secid).filter(Q.isStock))];
        // 已落选的股票仍需要日线来核对早先的预测，但不把它们加回实时报价和交易范围。
        if(scope.pool)for(const batch of account.adminAuto.trendEvidence?.pending||[]){
          if(batch.day<day)for(const item of batch.items||[])if(Q.isStock(item.secid))pendingIds.add(item.secid);
        }
        stocks.sort((a, b) => (account.positions[b]?.shares || 0) - (account.positions[a]?.shares || 0));
        stocks.forEach(id => ids.add(id));
        const held = Object.keys(account.positions).filter(id => account.positions[id].shares > 0);
        const adaptive = Strategy.adaptive(account.adminAuto.rules);
        if (adaptive) stocks.forEach(id => adaptiveIds.add(id));
        if (Strategy.multi(account.adminAuto.rules)) stocks.forEach(id => multiIds.add(id));
        if (Strategy.enhanced(account.adminAuto.rules)) stocks.forEach(id => enhancedIds.add(id));
        jobs.push({ user, version: account.adminAuto.version, needIndustry:account.adminAuto.rules?.industryPct<100,
          stocks: [...new Set([...held, ...stocks, ...(adaptive ? [Model.INDEX] : [])])] });
      }
      if (!jobs.length) return;
      for(const id of pendingIds)ids.add(id);
      // 行情慢时，优先让已有日线的标的正常扫描。其余标的下一轮继续。
      const warmingUp = warm(adaptiveIds.size ? new Set([Model.INDEX, ...ids]) : ids, day, holidays, adaptiveIds,early);
      let timer;
      try {
        await Promise.race([warmingUp, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
      } finally { clearTimeout(timer); }
      const modelError = await prepareModels(adaptiveIds, multiIds, enhancedIds, day, holidays);
      if(early)return {detail:'盘前预热 '+models.size+'/'+adaptiveIds.size+' 只',error:modelError};
      let count=0, failures=0;
      for (const { user, version, stocks, needIndustry } of jobs) {
        try {
          const report = await scan(user, version, stocks, day, needIndustry, modelError);
          if (report) count++;
          if (report?.error || report?.incomplete) failures++;
        }
        catch (err) {
          if (err.status !== 403) {
            failures++;
            reports.set(user.id, { at: clock(), version, rows: [], failed: true, error: '本轮扫描异常，请查看服务日志' });
            console.error('自选量化扫描异常', err.message);
          }
        }
      }
      return { detail:'已扫描 '+count+'/'+jobs.length+' 户', error:failures ? failures+' 户异常或估值不完整' : '' };
    } finally { running = false; }
  }

  return { status, live: actor => status(actor, true), change, disable, tick };
}

module.exports = { createQuantRunner };
