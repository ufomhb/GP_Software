'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
const { analyze, dayKey, clock, profileOf, MARKET, VERSION, calendarOf } = require('../../lib/quant/qdii');

// 与自选基金列表的 30 只上限一致。历史导入的更多持仓按代码轮转，避免尾部永远不验证。
const MAX_FUNDS = 30;
function batch(held,cursor) {
  const first = held.length > MAX_FUNDS && cursor ? held.findIndex(f => f.code > cursor) : 0;
  const list = first > 0 ? held.slice(first) : held;
  const selected = list.slice(0,MAX_FUNDS);
  return { selected, cursor:list.length>MAX_FUNDS ? selected.at(-1).code : '',
    remaining:Math.max(0,list.length-selected.length) };
}
const digest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const universe = held => held
  .filter(r => r.held && /^\d{6}$/.test(r.code) && r.type !== 'etf' && !/^(51(?!9)|56|58|15|16|18)/.test(r.code))
  .map(r => ({ code:String(r.code), name:String(r.name || ''), ftype:String(r.ftype || '') }))
  .sort((a,b) => a.code.localeCompare(b.code));

// 部分日线源盘中只发已收盘的日线。只在首选序列完整到前一交易日时补一条
// 来自备用源的真实上证日线。实时报价用来核实时间与昨收，不能代替日线或进入模型特征。
function supplementCalendar(cn, evidence, at) {
  if (!cn || cn.stale || !Array.isArray(cn.candles) || !Array.isArray(evidence?.candles)) return null;
  const { quote, candles, holidays } = evidence;
  const { executableQuote, prevTradingDay } = require('./paper-automation');
  const today = dayKey(at);
  if (at < clock(today) || at >= clock(today,'14:55') || !Array.isArray(holidays)
    || quote?.secid !== MARKET.cn[0] || !executableQuote(quote,at,holidays)
    || ![quote.price,quote.prevClose,quote.volume].every(v=>Number.isFinite(v) && v>0)
    || !Number.isFinite(cn.updatedAt) || cn.updatedAt < clock(today,'09:30')
    || cn.updatedAt > at || at-cn.updatedAt > 15*60000) return null;
  const previous = prevTradingDay(today,holidays);
  const last = cn.candles.at(-1), base = candles.at(-2), current = candles.at(-1);
  if (last?.d !== previous || base?.d !== previous || current?.d !== today
    || calendarOf(cn,at).at(-1) !== previous || cn.candles.some(p=>p.d>=today)
    || candles.filter(p=>p?.d===previous || p?.d===today).length!==2
    || ![last.c,base.c,current.c,current.v].every(v=>Number.isFinite(v) && v>0)
    || [base,current].some(p=>p.availableAt!=null && !(Number.isFinite(p.availableAt) && p.availableAt<=at))
    || [last,base].some(p=>Math.abs(p.c-quote.prevClose)>0.02)) return null;
  return {...cn, candles:cn.candles.concat({d:today,c:current.c,availableAt:at}),
    proof:{day:today,previous,quoteAt:quote.quoteAt}};
}

function trainInWorker(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, {workerData:{qdii:input}});
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('QDII 训练超时'));
    }, 60000);
    worker.once('error', reject);
    worker.once('message', data => data.ok ? resolve(data.result) : reject(new Error('QDII 训练未完成')));
    worker.once('exit', () => { clearTimeout(timer); reject(new Error('QDII 训练中断')); });
  });
}

if (!isMainThread && workerData?.qdii) {
  const { entries, quotes, bands, at, capturedAt } = workerData.qdii;
  try {
    const result = {};
    for (const e of entries) {
      const r = analyze({ ...e, quotes, bands, at, capturedAt });
      if (quotes.cn?.proof && r.summary.session===quotes.cn.proof.day)
        r.summary.sessionProof = quotes.cn.proof;
      // 指纹只含公开的估值日、价格和模型输入，不含账户、份额、成本或密钥。
      r.summary.digest = digest([e.profile, bands, e.points, ['cn',...e.profile.keys].map(k =>
        [k,(quotes[k]?.candles || []).filter(c => c.d < dayKey(at)).map(c => [c.d,c.c])])]);
      result[e.profile.code] = r;
    }
    parentPort.postMessage({ok:true,result});
  } catch { parentPort.postMessage({ok:false}); }
}

async function mapTwo(items, fn) {
  const results = [];
  let next = 0;
  async function work() {
    while (next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i]); } catch { results[i] = null; }
    }
  }
  await Promise.all([work(),work()]);
  return results;
}

function createQdiiService(deps, getBands) {
  const { currentHoldings, strategyStore, getKline, getQdiiNav, getQdiiBasic, getQdiiCalendar,
    nowQdii = Date.now, canWrite = () => true } = deps;
  const enabled = Boolean(currentHoldings && getKline && getQdiiNav && getQdiiBasic);
  let running = false, lastAttempt = 0;
  const read = () => strategyStore.loadMeta()?.qdii || {};
  const settings = () => {
    const b = getBands();
    return { addBand:Number(b.addBand), cutBand:Number(b.cutBand) };
  };
  const keyOf = () => digest([VERSION, universe(currentHoldings()), settings()]);
  function state() {
    const base = { version:VERSION, running, items:[], analyticalOnly:true };
    if (!enabled) return base;
    const saved = read();
    if (!saved.at) return base;
    const changed = saved.key !== keyOf();
    const today = dayKey(nowQdii());
    const items = [];
    if (!changed) for (const item of saved.items || []) {
      const clean = { ...item };
      for (const k of ['pendingNav','nextNav']) {
        const run = item[k];
        if (!run?.current) continue;
        // 收盘后可核对当日留存，不能把旧预测当成今天的新信号。
        if (run.current.date !== today || run.current.at > nowQdii())
          clean[k] = { ...run, current:null, note:'等待新的交易日留存' };
      }
      items.push(clean);
    }
    return { ...base, at:saved.at, changed, items, missing:changed ? 0 : saved.missing,
      limited:changed ? 0 : saved.limited, partial:saved.partial === true };
  }
  async function refresh({auto=false} = {}) {
    if (!enabled) return {ok:false,reason:'QDII 数据源未就绪'};
    if (running) return {ok:false,reason:'QDII 正在采集，请稍候'};
    if (!canWrite()) return {ok:false,reason:'无写入许可'};
    const capturedAt = nowQdii();
    const key = keyOf();
    const held = universe(currentHoldings());
    const bands = settings();
    const saved = read();
    if (saved.at > capturedAt) return {ok:false,reason:'本机时钟早于上次留存'};
    running = true;
    lastAttempt = capturedAt;
    try {
      const sameSet=saved.key===key;
      const round=batch(held,sameSet ? saved.cursor : '');
      const meta = await mapTwo(round.selected, async f => {
        const info=await getQdiiBasic(f.code);
        return !info?.stale && String(info?.FCODE)===f.code && (info.FTYPE || info.SHORTNAME) ? info : null;
      });
      const detected = round.selected.map((f,i) => meta[i] && profileOf(f,meta[i])).filter(Boolean);
      const selected = detected.filter(p => !p.reason);
      const other = detected.filter(p => p.reason);
      const unknown = round.selected.filter((f,i) => !meta[i]);
      const missing = unknown.length;
      // 接口离线、份额不匹配时，不凭持仓简称猜币种和市场。保留已认定的 QDII 隔离标识。
      const unresolved = unknown.filter(f => profileOf(f) || saved.funds?.[f.code] ||
        saved.items?.some(r=>r.code===f.code)).map(f=>({code:f.code,name:f.name,reason:'未核实基金类别或份额，等待资料恢复'}));
      const keys = selected.length ? [...new Set(['cn', ...selected.flatMap(p => p.keys)])] : [];
      const data = await mapTwo(keys, k => getKline(MARKET[k][0], 101, 320, 0));
      const quotes = {};
      for (let i = 0; i < keys.length; i++) {
        const row = data[i];
        if (!row || row.stale || !Array.isArray(row.candles) || !row.candles.length) continue;
        quotes[keys[i]] = { updatedAt:row.updatedAt,
          candles:row.candles.map(({d,c,availableAt}) => ({ d,c,availableAt })) };
      }
      const points = await mapTwo(selected, p => getQdiiNav(p.code));
      const today=dayKey(capturedAt);
      const captureWindow=capturedAt>=clock(today) && capturedAt<clock(today,'14:55');
      let proof;
      if (captureWindow && quotes.cn && getQdiiCalendar && !quotes.cn.candles.some(p=>p.d>=today)) {
        try { proof=await getQdiiCalendar(); } catch { /* 不猜测开市，保留历史回放 */ }
      }
      const at = nowQdii();
      if (at<capturedAt || dayKey(at)!==today || (capturedAt<clock(today,'14:55') && at>=clock(today,'14:55')))
        return {ok:false,reason:'采集期间跨过留存截止时刻或本机时钟异常，请重新验证'};
      if (proof) quotes.cn=supplementCalendar(quotes.cn,proof,at) || quotes.cn;
      const entries = [];
      const failed = [...unresolved];
      for (let i = 0; i < selected.length; i++) {
        const profile = selected[i], previous = saved.funds?.[profile.code] || {};
        const series = points[i];
        const last = Array.isArray(series) ? series.map(r => r.d).sort().at(-1) : '';
        const gaps = ['cn', ...profile.keys].filter(k => !quotes[k]);
        const reason = !last || last < (previous.summary?.navDate || '') ? '正式净值缺失或倒退'
          : gaps.length ? '缺少' + gaps.map(k => MARKET[k][1]).join('、') : '';
        if (reason) { failed.push({ ...profile, reason }); continue; }
        entries.push({ profile, points:series, previous:{ ledger:previous.ledger, observations:previous.observations } });
      }
      const updated = entries.length ? await trainInWorker({ entries, quotes, at, bands, capturedAt }) : {};
      const finished=nowQdii();
      if (finished<at || dayKey(finished)!==dayKey(at) ||
        (at<clock(dayKey(at),'14:55') && finished>=clock(dayKey(at),'14:55')))
        return {ok:false,reason:'采集期间跨过留存截止时刻或本机时钟异常，请重新验证'};
      if (key !== keyOf()) return {ok:false,reason:'持仓或判定阈值已变，本轮未写入'};
      const latest = strategyStore.loadMeta() || {};
      if (auto && !(latest.quant?.enabled && latest.quant?.autoTrain !== false))
        return {ok:false,reason:'自动训练已关闭'};
      if (!canWrite()) return {ok:false,reason:'写入许可已失效'};
      if ((latest.qdii?.at || 0) !== (saved.at || 0)) return {ok:false,reason:'已有更新的数据'};
      const funds = { ...updated };
      // 失败和短期移出不抹掉核对记录。留存最近的非活跃标的，同时限制体积。
      const keep = [...failed.map(f => f.code), ...Object.keys(saved.funds || {}).sort((a,b) =>
        saved.funds[b].summary.at - saved.funds[a].summary.at)];
      for (const code of keep) if (!funds[code] && saved.funds?.[code] && Object.keys(funds).length < MAX_FUNDS * 2)
        funds[code] = saved.funds[code];
      const handled = new Set(round.selected.map(f=>f.code));
      const carried = sameSet ? (saved.items || []).filter(r=>!handled.has(r.code)) : [];
      const items = [...Object.values(updated).map(r => r.summary), ...failed, ...other, ...carried]
        .sort((a,b)=>a.code.localeCompare(b.code));
      // 开市确认暂缺时同一时段允许稍后重试。防重、15 分钟间隔和最晚留存时间仍生效。
      const calendarPending=captureWindow && entries.length>0 && (calendarOf(quotes.cn,at).at(-1)!==today
        || quotes.cn.updatedAt<clock(today,'09:30') || at-quotes.cn.updatedAt>15*60000);
      const qdii = { version:VERSION, at, key, funds, items, missing, cursor:round.cursor, limited:round.remaining,
        partial:Boolean(failed.length || missing || round.remaining || calendarPending) };
      strategyStore.saveMeta({ ...latest, qdii });
      return { ok:true, qdii:{ ...state(), running:false } };
    } finally { running = false; }
  }

  // 沿用持仓策略已有的 tick，不新增系统计划任务。只在量化自动训练已启用时留存。
  function tick(quant) {
    if (!enabled || !quant?.enabled || !quant.autoTrain || running) return;
    const at = nowQdii(), today = dayKey(at);
    if (at - lastAttempt < 15 * 60000 || new Date(today).getUTCDay() % 6 === 0) return;
    const slot = [['10:05','11:15'],['13:20','14:20'],['20:30','21:45']].find(([start,end]) =>
      at >= clock(today,start) && at < clock(today,end));
    if (!slot) return;
    const saved = read();
    if (saved.key === keyOf() && !saved.partial && saved.at >= clock(today,slot[0])) {
      // 兼容已在旧版时段内核验过、开市确认失败但没有标为 partial 的记录。
      if (slot[0]==='20:30' || !saved.items?.some(i=>i.nextNav && i.session!==today)) return;
    }
    // 计算在独立线程，取数不阻塞本轮推送、记录与评价。失败不覆盖既有状态。
    refresh({auto:true}).catch(() => {});
  }
  return { state, refresh, tick };
}

module.exports = { createQdiiService, trainInWorker, universe, batch, supplementCalendar };
