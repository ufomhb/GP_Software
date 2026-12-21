'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { randomUUID, createHash } = require('node:crypto');
const L = require('./paper-ledger');
const Q = require('./paper-quant');
const A = require('./paper-automation');
const H = require('./watch-history');
const Model = require('../../lib/quant/stock-model');
const Strategy = require('./stock-strategy');
const Actions = require('./stock-actions');
const Suspensions = require('./stock-halt-sources');

if (!isMainThread && workerData?.paperResearch) {
  try {
    const {input}=workerData;
    const result=require('./paper-backtest').run(input);
    if(input.budgetTrials)result.budgetTrials=require('./stock-budget-trials').run(input,result);
    parentPort.postMessage({result});
  }
  catch (err) { parentPort.postMessage({ error: err.message }); }
}

function compute(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { paperResearch: true, input } });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('计算超时，请缩短回测周期'));
    }, 180000);
    worker.once('message', msg => msg.error ? reject(new Error(msg.error)) : resolve(msg.result));
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('计算进程提前退出'));
    });
  });
}

const error = (status, msg) => Object.assign(new Error(msg), { status });
const latest = (now, holidays) => {
  const day = L.shanghaiDateKey(now);
  return A.isTradingDay(day, holidays) && now >= Date.parse(day + 'T15:30:00+08:00') ? day : A.prevTradingDay(day, holidays);
};

// 只用于这一次回测。保留较高的现有基础滑点，不触碰模拟账户的交易配置。
function withImpact(cfg) {
  const slippageBps = Math.max(5, Number(cfg.fees.slippageBps) || 0);
  if (slippageBps > 200) throw error(400, '现有基础滑点超过成交冲击模型的 200 基点上限');
  return { fees:{ ...cfg.fees, slippageBps },
    trading:{ ...cfg.trading, slippageScale:true, volumeCap:true, volumeCapPct:1 } };
}

function createResearch({ users, isAdmin, portfolio, accountOf, save, lock, config, holidaysOf, corporateOf,
  limitRatio, writable, historyFor, intradayFor, loadReport, saveReport, industries, timeline = () => [], clock = Date.now,
  calculate = compute, supplement = Actions.supplement, verifyHalts = Suspensions.supplement }) {
  const jobs = new Map();
  let queue = Promise.resolve();
  function admin(id) {
    const u = users().find(x => x.id === id);
    if (!u || !isAdmin(u)) throw error(403, '仅管理员可用');
    return u;
  }
  function watch(user) {
    const items = portfolio(user).watchlist || [];
    return [...new Map(items.filter(s => Q.isStock(s.secid)).map(s => [s.secid, {
      secid: s.secid, name: s.name, ratio: limitRatio({ code: s.secid.slice(2), name: s.name }),
    }])).values()];
  }
  function basis(principal, cfg, events, end, digest = '') {
    return createHash('sha256').update(JSON.stringify([principal, cfg.fees, cfg.trading, events, end, holidaysOf(), digest])).digest('hex');
  }
  function archive(id,entry) {
    const old=loadReport(id);
    const { past=[], ...prior } = old || {};
    const history=prior.report ? [prior,...past] : past;
    saveReport(id,{...entry,runId:randomUUID(),past:history.slice(0,7)});
  }
  function cancel(actor) {
    const job=jobs.get(admin(actor.id).id);
    if (!job || !['queued','loading'].includes(job.phase)) throw error(409,'任务已进入计算或已结束');
    job.cancelled=true;
    return {ok:true};
  }
  function status(actor,runId='') {
    const u = admin(actor.id);
    const job = jobs.get(u.id);
    const rows = timeline(u);
    const available = { first:rows[0]?.date || null, last:rows.at(-1)?.date || null, count:rows.length };
    if (job && !runId) return { ...job, available };
    const head = loadReport(u.id);
    if (!head) return { phase: 'idle', available };
    const {past=[], ...latestRun}=head;
    const all=[latestRun,...past];
    const saved=runId ? all.find(r=>r.runId===runId) : latestRun;
    if (!saved) throw error(404,'回测报告已轮换');
    const history=all.filter(r=>r.report && r.runId).map(r=>({at:r.at,id:r.runId,days:r.report.days,pct:r.report.strategy?.pct,
      engine:r.report.rules?.engine || 'rules',intraday:!!r.report.interval,mode:r.report.coverage?.mode || 'current',
      ...(r.report.actions ? {publicActions:true} : {}), ...(r.report.withImpact ? {withImpact:true} : {}),
      ...(r.report.budgetTrials ? {budgetTrials:true} : {}), ...(r.report.suspensions ? {publicSuspensions:true} : {})}));
    const account = accountOf(u);
    const principal = L.round2(account.initial + account.capital.injected);
    const end = saved.report?.asOf || latest(clock(), holidaysOf());
    const coverage = saved.report?.coverage;
    const digest = coverage?.mode === 'history' ? H.plan(rows,end,coverage.requested,limitRatio).digest : '';
    return { ...saved, history, available, changed: saved.signature !== JSON.stringify(watch(u))
      || (saved.report?.model && saved.report.model.version !== Strategy.version(saved.report.rules))
      || saved.basis !== basis(principal, config(), corporateOf(), end, digest) };
  }
  async function execute(id, job, context) {
    const { stocks, version, rules, days, end, asOf, interval, optimize, scheduled, signature, principal, cfg, events, plan, holidays } = context;
    function check() {
      if (job.cancelled) throw error(409,'已取消回测');
      const u = admin(id);
      if (!writable()) throw error(409, '运行实例已切换');
      if ((accountOf(u).adminAuto?.version || '') !== version || JSON.stringify(watch(u)) !== signature) {
        throw error(409, '策略或自选已变动，请重新回测');
      }
      if (JSON.stringify(holidays)!==JSON.stringify(holidaysOf())
        || (plan && H.plan(timeline(u),end,days,limitRatio).digest !== plan.digest)) {
        throw error(409,'自选快照或交易日历有变化，请重新回测');
      }
      return u;
    }
    try {
      check();
      job.phase = 'loading';
      const ids = ['1.000300', ...stocks.map(s => s.secid)];
      const fetched = new Map();
      let cursor = 0;
      async function load() {
        while (cursor < ids.length && !job.cancelled) {
          const secid = ids[cursor++];
          try {
            const need = days + (Strategy.adaptive(rules) ? Model.HISTORY : 125);
            const data = await historyFor(secid, asOf ? 1000 : need);
            if (!data?.stale && data?.candles?.length) {
              const bars = asOf ? data.candles.filter(b => String(b.d).slice(0, 10) <= end).slice(-need) : data.candles;
              fetched.set(secid, { bars, source:data.source });
            }
          } catch { /* 缺报列入报告，禁止自动替换 */ }
          job.done++;
          if (interval && !job.cancelled) {
            try {
              const ticks = fetched.has(secid) && await intradayFor(secid);
              // Both readers return Sina's real 5m bars with volume in shares.
              const sinaBars = ticks?.source === 'sina' ||
                (ticks?.source === 'akshare' && ticks.akshareInterface === 'stock_zh_a_hist_min_sina');
              if (sinaBars && !ticks.stale && Array.isArray(ticks.candles)) {
                fetched.get(secid).minutes = ticks.candles;
              }
            } catch { /* 统计分钟线缺口，不使用日线推演分钟路径 */ }
            job.done++;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, load));
      check();
      if (asOf) {
        const index = fetched.get(Model.INDEX)?.bars;
        if (index?.at(-1)?.d?.slice(0, 10) !== end || index.length < days + Model.HISTORY) {
          throw error(400, '截止日缺少沪深 300 行情或预热历史不足，请改选较近的交易日');
        }
      }
      let supplementResult;
      if (context.publicActions) {
        const index = fetched.get(Model.INDEX)?.bars;
        const from = index?.find(b => typeof b?.d === 'string' && b.d.slice(0,10) <= end)?.d.slice(0,10);
        if (!from) throw error(400,'缺少沪深 300 交易日，无法确定公司行动查询区间');
        job.loadingActions = true;
        supplementResult = await supplement({ids:stocks.map(s=>s.secid),from,to:end,registered:events,check});
        check();
        delete job.loadingActions;
      }
      let suspensions;
      if (context.publicSuspensions) {
        const market = fetched.get(Model.INDEX)?.bars;
        // 与日线回放相同的截止日和交易日，重复日期不用于推算停复牌。
        const calendar = market?.map(b=>String(b?.d).slice(0,10))
          .filter(d=>d<=end&&A.isTradingDay(d,holidays)).sort().slice(-days);
        const from = calendar?.[0];
        if (!from) throw error(400,'缺少沪深 300 交易日，无法核对停复牌');
        job.loadingSuspensions = true;
        suspensions = await verifyHalts({ids:stocks.map(s=>s.secid),from,to:end,check,calendar,
          stocks:stocks.map(({secid})=>({secid,bars:fetched.get(secid)?.bars}))});
        check();
        delete job.loadingSuspensions;
      }
      const labels=rules.industryPct<100 && industries ? await industries(stocks.map(s=>s.secid),new Map()) : new Map();
      check();
      job.phase = 'computing';
      const report = await calculate({ days, end, principal, rules, cfg:context.withImpact ? withImpact(cfg) : cfg,
        events:supplementResult?.events || events, optimize, holidays, snapshots:plan?.events,
        interval, index: fetched.get(Model.INDEX)?.bars, minutes: fetched.get(Model.INDEX)?.minutes,
        ...(suspensions ? {suspensions} : {}), ...(context.budgetTrials ? {budgetTrials:true} : {}),
        stocks: stocks.map(stock => ({ ...stock, industry:labels.get(stock.secid),
          boardLimit: limitRatio({ code: stock.secid.slice(2), name: '' }),
          ...(fetched.get(stock.secid) || { error: '日线请求失败或已过期' }) })),
      });
      if (supplementResult) report.actions = supplementResult.detail;
      if (context.withImpact) report.withImpact = true;
      if (asOf) {
        if (report.strategy.to !== end) throw error(400, '指定截止日缺少有效行情，未采用其他日期替代');
        report.asOf = end;
      }
      await lock(() => {
        const u = check();
        const account = accountOf(u);
        const state = account.adminAuto;
        const at = clock();
        const currentCfg = config();
        if (principal !== L.round2(account.initial + account.capital.injected)
          || JSON.stringify(cfg) !== JSON.stringify({ fees: currentCfg.fees, trading: currentCfg.trading })
          || JSON.stringify(events) !== JSON.stringify(corporateOf())) throw error(409, '本金、费用或模拟规则变化，请重新回测');
        let applied = false;
        if (scheduled && state?.enabled && state.autoTune && state.lastAttempt === end) {
          const coverage=report.coverage;
          const historyBlocked=state.tuneHistoryOnly && !(plan && coverage?.mode==='history'
            && coverage.covered===days && coverage.missing===0);
          const allowed = !historyBlocked && !state.observeOnly && !state.lastScan?.incomplete && report.tuning.accepted && !state.risk?.haltedAt && !Q.daily(state, end).halted
            && latest(at, holidaysOf()) === end && L.shanghaiDateKey(at) === end;
          const lastTune = { at, applied: allowed, end, previous: rules, selected: report.tuning.selected,
            mode:plan?'history':'current',
            reason: historyBlocked ? '历史自选未完整覆盖 250 个交易日，保留原参数' : allowed ? '已通过多窗口验证并更新' : report.tuning.reasons.join('，') || '风险停买或已过更新时段' };
          account.adminAuto = { ...state, lastTune };
          if (allowed) {
            account.adminAuto.rules = Q.settings(report.tuning.selected);
            account.adminAuto.version = randomUUID();
            account.adminAuto.versions = [...(state.versions||[]), {at,version:account.adminAuto.version,
              rules:account.adminAuto.rules,source:'每周优化'}].slice(-20);
            applied = true;
          }
          save(u, account, { touch: false });
        }
        archive(id, { phase: 'done', at, scheduled, applied, signature, basis: basis(principal, cfg, events, end, plan?.digest), report });
      });
    } catch (err) {
      if (writable() && users().some(u => u.id === id && isAdmin(u))) {
        archive(id, { phase: 'failed', at: clock(), scheduled, signature, error: err.message });
      }
    } finally { jobs.delete(id); }
  }
  function start(actor, body, scheduled = false) {
    const u = admin(actor.id);
    const id = u.id;
    if (!writable()) throw error(503, '请在活动主机回测');
    if (jobs.has(id)) throw error(409, '本账号已有回测任务');
    const intraday = body?.interval === '5m';
    if (!body || (body.interval !== undefined && !intraday)
      || (intraday ? body.days !== 10 || !Strategy.adaptive(body.rules) : ![60, 120, 250].includes(body.days))
      || typeof body.optimize !== 'boolean' || (body.mode !== undefined && !['history','current'].includes(body.mode))
      || Object.keys(body).some(k => !['days', 'rules', 'optimize','mode','interval','asOf','publicActions','withImpact','publicSuspensions','budgetTrials'].includes(k))) throw error(400, '请选择回测周期和模式');
    const rules = Q.settings(body.rules);
    if (body.publicActions !== undefined && (scheduled || !Strategy.multi(rules) || typeof body.publicActions !== 'boolean')) {
      throw error(400,'只有手动多周期回测可以选择补充公开分红送转');
    }
    if (body.withImpact !== undefined && (scheduled || !Strategy.multi(rules) || typeof body.withImpact !== 'boolean')) {
      throw error(400,'只有手动多周期回测可以叠加滑点与成交冲击');
    }
    if (body.budgetTrials !== undefined && (scheduled || intraday || !Strategy.trend(rules) || typeof body.budgetTrials !== 'boolean')) {
      throw error(400,'只有手动趋势版日线回测可以试算多档预算');
    }
    if (body.publicSuspensions !== undefined && (scheduled || intraday || !Strategy.multi(rules) || typeof body.publicSuspensions !== 'boolean')) {
      throw error(400,'只有手动多周期日线回测可以核对公开停复牌');
    }
    if (Strategy.adaptive(rules) && body.optimize) throw error(400, '量化模型每日重估，不参与规则参数搜索');
    const current = watch(u);
    const holidays = holidaysOf();
    const last = latest(clock(), holidays);
    const asOf = body.asOf;
    if (asOf !== undefined && (scheduled || intraday || !Strategy.multi(rules) || typeof asOf !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(asOf) || asOf > last || !A.isTradingDay(asOf, holidays)
      || A.dateAddDays(asOf, 0) !== asOf)) {
      throw error(400, '多周期日线回测的截止日须为已收盘交易日');
    }
    const end = asOf || last;
    const plan = body.mode === 'history' ? H.plan(timeline(u),end,body.days,limitRatio) : null;
    const stocks = plan ? plan.stocks : current;
    if (!stocks.length) throw error(400, plan ? '尚无可用于下一交易日回放的历史自选，请等待积累或改选当前自选' : '请先添加支持的沪深自选股');
    if (stocks.length > 600) throw error(400,'历史名单累计超过 600 只，请缩短区间。不对名单做截断。');
    const account = accountOf(u);
    const version = account.adminAuto?.version || '';
    const principal = L.round2(account.initial + account.capital.injected);
    const { fees, trading } = config();
    if (body.withImpact) withImpact({ fees, trading });
    const context = { stocks, plan, holidays, version, rules, principal, cfg: { fees, trading }, events: corporateOf(), days: body.days, asOf,
      signature: JSON.stringify(current), end, interval: body.interval, optimize: body.optimize, scheduled,
      publicActions:body.publicActions === true, withImpact:body.withImpact === true,
      publicSuspensions:body.publicSuspensions === true, budgetTrials:body.budgetTrials === true };
    const job = { phase: 'queued', done: 0, total: (stocks.length + 1) * (intraday ? 2 : 1), at: clock(), scheduled, intraday };
    jobs.set(id, job);
    // 同时只允许一个计算任务，每位管理员最多排一个。用户刷新或关闭页面不会重复启动。
    queue = queue.then(() => execute(id, job, context)).catch(err => console.error('回测异常', err.message));
    return { ...job };
  }

  function tick() {
    if (!writable()) return;
    const now = clock();
    const day = L.shanghaiDateKey(now);
    const holidays = holidaysOf();
    if (latest(now, holidays) !== day) return;
    const friday = A.dateAddDays(day, 5 - A.weekdayOf(day));
    if (A.nextWorkday(A.dateAddDays(day, 1), holidays) <= friday) return;
    for (const u of users().filter(isAdmin)) {
      try {
        const account = accountOf(u);
        const state = account.adminAuto;
        if (!state?.enabled || !state.autoTune || Strategy.adaptive(state.rules)
            || state.lastAttempt === day || jobs.has(u.id) || !watch(u).length) continue;
        // 先持久化当周检查点，重启后不会重复消耗同一段验证数据。
        account.adminAuto = { ...state, lastAttempt: day };
        // 原有策略在历史不足时沿用当前名单。勾选完整历史时绝不降级。
        const rows = timeline(u);
        let first = day;
        for (let i=0;i<250;i++) first = A.prevTradingDay(first,holidays);
        const mode = rows[0]?.date <= first ? 'history' : 'current';
        if (state.tuneHistoryOnly && mode!=='history') {
          account.adminAuto.lastTune={at:now,end:day,previous:state.rules,selected:state.rules,mode:'history',
            reason:'历史自选未完整覆盖 250 个交易日，保留原参数',applied:false};
          save(u,account,{touch:false});
          continue;
        }
        save(u,account,{touch:false});
        start(u, { days:250, optimize:true, rules:state.rules, mode }, true);
      } catch (err) { console.error('自动调参未启动', err.message); }
    }
  }
  return { start, status, tick, cancel, jobs:()=>jobs.size, idle: () => queue };
}

module.exports = { createResearch, latest, compute };
