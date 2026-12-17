'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { randomUUID, createHash } = require('node:crypto');
const L = require('./paper-ledger');
const Q = require('./paper-quant');
const A = require('./paper-automation');

if (!isMainThread && workerData?.paperResearch) {
  try { parentPort.postMessage({ result: require('./paper-backtest').run(workerData.input) }); }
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

function createResearch({ users, isAdmin, portfolio, accountOf, save, lock, config, holidaysOf, corporateOf,
  limitRatio, writable, historyFor, loadReport, saveReport, industries, clock = Date.now, calculate = compute }) {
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
  function basis(principal, cfg, events, end) {
    return createHash('sha256').update(JSON.stringify([principal, cfg.fees, cfg.trading, events, end])).digest('hex');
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
    if (job && !runId) return { ...job };
    const head = loadReport(u.id);
    if (!head) return { phase: 'idle' };
    const {past=[], ...latestRun}=head;
    const all=[latestRun,...past];
    const saved=runId ? all.find(r=>r.runId===runId) : latestRun;
    if (!saved) throw error(404,'回测报告已轮换');
    const history=all.filter(r=>r.report && r.runId).map(r=>({at:r.at,id:r.runId,days:r.report.days,pct:r.report.strategy?.pct}));
    const account = accountOf(u);
    const principal = L.round2(account.initial + account.capital.injected);
    return { ...saved, history, changed: saved.signature !== JSON.stringify(watch(u))
      || saved.basis !== basis(principal, config(), corporateOf(), latest(clock(), holidaysOf())) };
  }
  async function execute(id, job, context) {
    const { stocks, version, rules, days, end, optimize, scheduled, signature, principal, cfg, events } = context;
    function check() {
      if (job.cancelled) throw error(409,'已取消回测');
      const u = admin(id);
      if (!writable()) throw error(409, '运行实例已切换');
      if ((accountOf(u).adminAuto?.version || '') !== version || JSON.stringify(watch(u)) !== signature) {
        throw error(409, '策略或自选已变动，请重新回测');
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
            const data = await historyFor(secid, days + 125);
            if (!data?.stale && data?.candles?.length) fetched.set(secid, { bars: data.candles, source: data.source });
          } catch { /* 缺报列入报告，禁止自动替换 */ }
          job.done++;
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, load));
      check();
      const labels=rules.industryPct<100 && industries ? await industries(stocks.map(s=>s.secid),new Map()) : new Map();
      check();
      job.phase = 'computing';
      const report = await calculate({ days, end, principal, rules, cfg, events, optimize,
        index: fetched.get('1.000300')?.bars,
        stocks: stocks.map(stock => ({ ...stock, industry:labels.get(stock.secid), ...(fetched.get(stock.secid) || { error: '日线请求失败或已过期' }) })),
      });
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
          const allowed = !state.observeOnly && !state.lastScan?.incomplete && report.tuning.accepted && !state.risk?.haltedAt && !Q.daily(state, end).halted
            && latest(at, holidaysOf()) === end && L.shanghaiDateKey(at) === end;
          const lastTune = { at, applied: allowed, end, previous: rules, selected: report.tuning.selected,
            reason: allowed ? '已通过独立验证并更新' : report.tuning.reasons.join('，') || '风险停买或已过更新时段' };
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
        archive(id, { phase: 'done', at, scheduled, applied, signature, basis: basis(principal, cfg, events, end), report });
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
    if (!body || ![60, 120, 250].includes(body.days) || typeof body.optimize !== 'boolean'
      || Object.keys(body).some(k => !['days', 'rules', 'optimize'].includes(k))) throw error(400, '请选择回测周期和模式');
    const rules = Q.settings(body.rules);
    const stocks = watch(u);
    if (!stocks.length) throw error(400, '请先添加支持的沪深自选股');
    const account = accountOf(u);
    const version = account.adminAuto?.version || '';
    const principal = L.round2(account.initial + account.capital.injected);
    const { fees, trading } = config();
    const end = latest(clock(), holidaysOf());
    const context = { stocks, version, rules, principal, cfg: { fees, trading }, events: corporateOf(), days: body.days,
      signature: JSON.stringify(stocks), end, optimize: body.optimize, scheduled };
    const job = { phase: 'queued', done: 0, total: stocks.length + 1, at: clock(), scheduled };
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
        if (!state?.enabled || !state.autoTune || state.lastAttempt === day || jobs.has(u.id) || !watch(u).length) continue;
        // 先持久化当周检查点，重启后不会重复消耗同一段验证数据。
        account.adminAuto = { ...state, lastAttempt: day };
        save(u, account, { touch: false });
        start(u, { days: 250, optimize: true, rules: state.rules }, true);
      } catch (err) { console.error('自动调参未启动', err.message); }
    }
  }
  return { start, status, tick, cancel, jobs:()=>jobs.size, idle: () => queue };
}

module.exports = { createResearch, latest, compute };
