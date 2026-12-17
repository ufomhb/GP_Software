'use strict';

const { bucket, predict, evaluate, metrics } = require('./qdii-fit');

const VERSION = 'qdii-1';
const MARKET = {
  cn: ['1.000001', '上证交易日'],
  sp: ['100.SPX', '标普500'], nd: ['100.NDX100', '纳斯达克100'], dj: ['100.DJIA', '道琼斯'],
  hk: ['100.HSI', '恒生'], tech: ['124.HSTECH', '恒生科技'],
  jp: ['100.N225', '日经225'], de: ['100.GDAXI', '德国DAX'], eu: ['100.SX5E', '欧洲50'],
  cnh: ['133.USDCNH', '美元兑离岸人民币'], yen: ['119.USDJPY', '美元兑日元'],
  euro: ['119.EURUSD', '欧元兑美元'], hkd: ['119.USDHKD', '美元兑港币'],
};
const DAY = 86400000;
const dayKey = ts => new Date(ts + 8 * 3600000).toISOString().slice(0, 10);
const clock = (d, time = '10:05') => Date.parse(d + 'T' + time + ':00+08:00');
function dateOf(d) {
  if (typeof d !== 'string' || !/^20\d{2}-\d{2}-\d{2}$/.test(d)) return '';
  const t = clock(d);
  return Number.isFinite(t) && dayKey(t) === d ? d : '';
}
const number = v => (typeof v === 'number' || (typeof v === 'string' && /^[-+]?\d*\.?\d+$/.test(v.trim())))
  && Number.isFinite(Number(v)) ? Number(v) : null;

// 仅识别场外份额。名称里的“全球”/“美元”或单纯港股通字样不足以证明属于 QDII。
// 基金资料只用于预先定义代理市场，不用未来净值相关性挑选表现最好的序列。
function profileOf(fund, basic = {}) {
  const code = String(fund.code || '');
  if (!/^\d{6}$/.test(code) || /^(51(?!9)|56|58|15|16|18)/.test(code) || fund.type === 'etf') return null;
  if (basic?.FCODE && String(basic.FCODE) !== code) return null;
  const name = String(basic?.SHORTNAME || fund.name || '').slice(0, 120);
  const type = String(basic?.FTYPE || fund.ftype || '');
  if (!/QDII/i.test(type + name) && (!/海外股票/.test(type) || /港股通/.test(name))) return null;
  const common = { code, name };
  const reject = reason => ({ ...common, reason, keys: [] });
  if (/债券|货币|美元债|原油|商品|黄金|白银|期货|REIT|FOF|杠杆|反向/i.test(type + name))
    return reject('该类别暂缺可靠的跟踪市场');
  const declared = name + ' ' + String(basic?.INDEXNAME || '') + ' ' + String(basic?.BENCH || '');
  let markets, group;
  if (/全球|环球|世界|全市场|MSCI World/i.test(name)) {
    group = '全球股票';
    markets = /纳斯达克|纳指|互联|科技|创新/i.test(declared) ? ['nd','sp','hk','jp','de'] : ['sp','nd','hk','jp','de'];
  } else if (/恒生科技|香港科技/.test(declared)) { group = '香港科技'; markets = ['tech','hk']; }
  else if (/海外.*互联|中概|中国互联/.test(name)) { group = '中概股票'; markets = ['tech','hk','nd']; }
  else if (/恒生|港股|香港|大中华/.test(name)) { group = '香港股票'; markets = ['hk']; }
  else if (/日经|日本/.test(name)) { group = '日本股票'; markets = ['jp']; }
  else if (/德国|DAX/i.test(name)) { group = '德国股票'; markets = ['de']; }
  else if (/欧洲|欧元区/.test(name)) { group = '欧洲股票'; markets = ['eu']; }
  else if (/纳斯达克|纳指|NASDAQ|NDX/i.test(declared)) { group = '美国成长股'; markets = ['nd','sp']; }
  else if (/道琼斯/.test(declared)) { group = '美国股票'; markets = ['dj']; }
  else if (/标普|美国|美股|罗素|S&P *500/i.test(declared)) { group = '美国股票'; markets = ['sp','nd']; }
  else return reject('未确认对应的市场，暂不预测');
  const hedged = /对冲|汇率避险|hedged/i.test(name) && !/未对冲|不对冲|非对冲|unhedged/i.test(name);
  if (/英镑|欧元份额|日元份额|澳元/.test(name)) return reject('暂不支持该份额币种');
  const currency = /美元|美钞|USD/i.test(name) ? '美元' : /港币|港元|HKD/i.test(name) ? '港币' : '人民币';
  const fx = [];
  if (!hedged) {
    if (currency === '人民币') fx.push('cnh');
    if (markets.includes('jp')) fx.push('yen');
    if (markets.includes('de') || markets.includes('eu')) fx.push('euro');
    if (markets.includes('hk') || currency === '港币') fx.push('hkd');
  }
  return { ...common, group, currency, hedged, markets, fx, keys: markets.concat(fx) };
}

// 禁止择取重复日期最后一条，不让冲突数据把前一版观测“修正”成命中。
function uniqueSeries(rows, today) {
  const map = new Map();
  for (const p of rows || []) {
    const d = dateOf(p?.d);
    if (!d || d > today) continue;
    if (map.has(d) || !(number(p.c) > 0)) { map.set(d, null); continue; }
    map.set(d, { ...p, c: number(p.c), pct: number(p.pct) });
  }
  return map;
}

function calendarOf(kline, at) {
  if (!kline || kline.stale || !Number.isFinite(kline.updatedAt) || kline.updatedAt > at) return [];
  return [...uniqueSeries(kline.candles, dayKey(kline.updatedAt))]
    .filter(([d, p]) => p && new Date(d).getUTCDay() % 6 && (!p.availableAt || p.availableAt <= at))
    .map(([d]) => d).sort();
}

function prepareMarkets(profile, quotes, at) {
  const dict = {};
  for (const k of profile.keys) {
    const q = quotes[k];
    if (!q || q.stale || !Number.isFinite(q.updatedAt) || q.updatedAt > at) continue;
    const rows = uniqueSeries(q.candles, dayKey(q.updatedAt));
    // 统一到标记日次日北京时间 09:00 后。排除未收盘美股、夏令时边界、
    // 当日汇率和拿到时仍属盘中的缓存。显式可用时间只能推迟，不能提前。
    for (const [d, p] of rows) {
      if (!p) continue;
      const end = clock(d, '09:00') + DAY;
      p.known = Math.max(end, p.availableAt == null ? 0 : number(p.availableAt) ?? Infinity);
      if (p.known > q.updatedAt) rows.delete(d);
    }
    dict[k] = rows;
  }
  return dict;
}

function features(profile, dict, sessions, i, cutoff) {
  if (i < 2) return null;
  const start = sessions[i - 2], end = sessions[i - 1];
  const moves = {};
  for (const k of profile.keys) {
    const a = dict[k]?.get(start), b = dict[k]?.get(end);
    // 缺任一端点就跳过，不拿其他市场上一天价格填零或把多日累计当成单日变动。
    if (!a || !b || a.known > cutoff || b.known > cutoff) return null;
    const pct = 100 * (b.c / a.c - 1);
    if (!Number.isFinite(pct) || Math.abs(pct) > 35) return null;
    moves[k] = pct;
  }
  const lead = profile.markets[0];
  const primary = dict[lead];
  const prev = [];
  for (let j = i - 1; j >= 0 && prev.length < 21; j--) {
    const p = primary.get(sessions[j]);
    if (p && p.known <= cutoff) prev.push(p.c);
  }
  if (prev.length < 21) return null;
  const trend = n => 100 * (prev[0] / prev[n] - 1);
  const vol = n => Math.sqrt(prev.slice(1, n + 1).reduce((s, c, j) => s + (100 * (prev[j] / c - 1)) ** 2, 0) / n);
  const x = profile.keys.map(k => moves[k]);
  const assetFx = lead === 'jp' ? 1/(1+(moves.yen || 0)/100)
    : ['de','eu'].includes(lead) ? 1+(moves.euro || 0)/100
    : ['hk','tech'].includes(lead) ? 1/(1+(moves.hkd || 0)/100) : 1;
  const currencyFx = profile.currency === '港币' ? moves.hkd : moves.cnh;
  const proxy = 100 * ((1 + moves[lead]/100) * assetFx * (1 + (currencyFx || 0)/100) - 1);
  const nextX = [...x, trend(5), trend(20), vol(5), vol(20)];
  if (!nextX.every(Number.isFinite)) return null;
  return { start, end, x, nextX, proxy };
}

function navData(points, at) {
  const today = dayKey(at);
  // 截止时间之后的记录不得影响“最近净值日”、首次观察位置、核对或模型是否可用。
  // 境内尚未收盘时，估值日为当日的行可能是盘中预估，不能当成正式披露。
  const visible = (points || []).filter(p => dateOf(p?.d) && !(p.d===today && at<clock(today,'15:00'))
    && (p.availableAt==null || (number(p.availableAt)>=clock(p.d,'00:00') && number(p.availableAt)<=at)));
  const map = uniqueSeries(visible, today);
  const dates = [...map.keys()].sort();
  const prior = new Map(dates.map((d, i) => [d, dates[i - 1]]));
  return { map, dates, prior };
}

function labelFor(nav, base, target, at) {
  const p = nav.map.get(target);
  const b = nav.map.get(base);
  if (!p || !b || nav.prior.get(target) !== base || p.pct == null || Math.abs(p.pct) > 40) return null;
  for (const v of [p,b]) {
    if (v.availableAt != null && (!(number(v.availableAt) >= clock(v.d, '00:00')) || v.availableAt > at)) return null;
  }
  return { y:p.pct, availableAt:Math.max(p.availableAt || 0, b.availableAt || 0) };
}


// 跟踪开始前的历史日线没有真实披露时刻，历史研究额外隔离 5 个交易日。
// 开始跟踪后的值按本机首次观测，修订或迟到的数据不得改写既有预测及结算。
function track(old, nav, at) {
  const from = old?.from || nav.dates.at(-1) || dayKey(at);
  const seen = { ...old?.seen };
  for (const d of nav.dates) {
    const v = nav.map.get(d);
    if (!v || d < from || (v.availableAt != null && !(v.availableAt <= at))) continue;
    if (!seen[d]) seen[d] = { at, pct:v.pct, c:v.c };
    else if (v.c !== seen[d].c || v.pct !== seen[d].pct) seen[d] = { ...seen[d], revised:true };
  }
  const keys = Object.keys(seen).sort().slice(-366);
  return { from, seen:Object.fromEntries(keys.map(d => [d,seen[d]])) };
}

function research({ profile, kind, nav, observations, sessions, inputs, bands, at, live }) {
  const history = [], scored = [];
  let current = null;
  const skipped = { quote:0, nav:0, early:0, cold:0 };
  for (let i = 21; i < sessions.length; i++) {
    const date = sessions[i];
    const today = date === dayKey(at);
    const cutoff = today ? at : clock(date);
    const f = inputs[i];
    if (!f) { skipped.quote++; continue; }
    const pending = kind === 'pendingNav';
    const index = pending ? i - 1 : i + 1;
    const target = sessions[index] || '';
    const base = sessions[index - 1];
    const input = { x: pending ? f.x : f.nextX, proxy:f.proxy };
    // 历史回放的标签只在当时已知后进入后续的窗口。发生在今天的实时预测
    // 可以用已实际取回的早期历史段，绝不提前揭示未来净值。
    const train = history.filter(r => today ? r.observedAt <= cutoff && r.target < date : r.knownAt <= cutoff);
    if (today) {
      if (!live || (pending && nav.dates.at(-1) !== base)) break;
      const prediction = predict(train, input, kind, bands);
      if (prediction) current = { ...prediction, date, target, base, through:f.end,
        kind, bands, at, code:profile.code, version:VERSION };
      break;
    }
    const sample = labelFor(nav, base, target, at);
    const observed = observations.seen[target];
    if (!sample || observed?.revised || observations.seen[base]?.revised) { skipped.nav++; continue; }
    const publish = nav.map.get(target).availableAt || observed?.at;
    if (publish && publish <= cutoff) { skipped.early++; continue; }
    const assumed = sessions[index + 5];
    const observedAt = Math.max(sample.availableAt, observed?.at || 0, observations.seen[base]?.at || 0);
    const knownAt = Math.max(observedAt, publish ? 0 : assumed ? clock(assumed) : Infinity);
    const predicted = predict(train, input, kind, bands);
    if (predicted) scored.push({ ...predicted, date, target, bands,
      label:bucket(sample.y, bands), y:sample.y });
    else skipped.cold++;
    history.push({ ...input, target, knownAt, y:sample.y, observedAt,
      absoluteError:predicted ? Math.abs(sample.y - predicted.expected) : null });
  }
  return { report: { ...evaluate(scored, kind), usableRows:history.length, skipped }, current, scored };
}

function settle(entry, nav, sessions, observations, at) {
  if (entry.status !== 'open' || at <= entry.at) return entry;
  const skip = reason => ({ ...entry, status:'excluded', reason, closedAt:at });
  const i = sessions.indexOf(entry.date);
  if (i < 1) return sessions[0] > entry.date ? skip('交易日历超窗') : entry;
  const target = entry.target || sessions[i + 1];
  if (!target) return at - entry.at > 30 * DAY ? skip('未取得下一交易日') : entry;
  const seen = observations.seen[target];
  if (seen?.revised || observations.seen[entry.base]?.revised) return skip('净值修订');
  const label = labelFor(nav, entry.base, target, at);
  if (!label) {
    if (nav.dates.at(-1) > target || at - entry.at > 30 * DAY) return skip('缺少连续两期正式净值');
    return { ...entry, target };
  }
  const firstSeen = seen?.at || at;
  if (firstSeen <= entry.at || (nav.map.get(target).availableAt && nav.map.get(target).availableAt <= entry.at))
    return skip('预测前已披露');
  return { ...entry, target, status:'settled', firstSeen, closedAt:at, y:label.y, label:bucket(label.y, entry.bands) };
}

function analyze({ profile, points, quotes, previous = {}, at, bands, capturedAt = at, includeRows = false }) {
  if (!Number.isFinite(at) || !Number.isFinite(capturedAt) || capturedAt > at) throw new Error('采集时钟异常');
  if (!bands || ![bands.addBand,bands.cutBand].every(n => Number.isFinite(n) && n > 0)) throw new Error('判定阈值无效');
  bands = { addBand:bands.addBand, cutBand:bands.cutBand };
  const sessions = calendarOf(quotes.cn, at);
  const nav = navData(points, at);
  const observations = track(previous.observations, nav, at);
  const today = dayKey(at);
  const navDate = nav.dates.at(-1) || '';
  const signature = JSON.stringify([VERSION, profile.code, profile.keys, profile.hedged, profile.currency, bands]);
  const liveWindow = capturedAt >= clock(today) && at < clock(today,'14:55');
  const dict = prepareMarkets(profile, quotes, at);
  const inputs = sessions.map((d,i) => features(profile, dict, sessions, i, d === today ? at : clock(d)));
  let reason = '';
  if (!navDate || !nav.map.get(navDate)) reason = '未取到有效的正式净值';
  else if (!liveWindow) reason = '交易日 10:05 至 14:55 前留存';
  else if (!sessions.length || sessions.at(-1) !== today || quotes.cn.updatedAt < clock(today,'09:30')
    || at - quotes.cn.updatedAt > 15 * 60000) reason = '未确认今日开市或日线过期';
  else if (navDate < sessions.at(-3) || sessions.length < 3) reason = '最近净值滞后，等待披露';
  else if (!inputs.at(-1)) reason = '缺少完整的前期市场收盘或汇率';
  const updated = (previous.ledger || []).map(e => settle(e, nav, sessions, observations, at));
  const runs = {};
  for (const kind of ['pendingNav','nextNav']) {
    const res = research({ profile, kind, nav, observations, sessions, inputs, bands, at, live:!reason });
    if (res.current && !updated.some(e => e.kind === kind && e.date === today)) {
      updated.push({ ...res.current, status:'open', signature, qualified:res.report.passed });
    }
    const match = updated.filter(e => e.kind === kind && e.signature === signature);
    const active = match.find(e => e.date === today && e.status === 'open');
    const validated = match.filter(e => e.status === 'settled');
    const actual = metrics(validated, kind);
    const recent = validated.slice(-5).reverse().map(e => ({ date:e.date, target:e.target, at:e.at,
      firstSeen:e.firstSeen, y:e.y, label:e.label, predicted:e.probs.indexOf(Math.max(...e.probs)),
      qualified:e.qualified }));
    const excluded = match.filter(e => e.status === 'excluded');
    const current = active && active.qualified && res.report.passed ? active : null;
    const note = current ? '' : active ? '未通过历史对照，仅留存验证'
      : match.some(e => e.date === today) ? '本期已结束'
      : updated.some(e => e.date === today && e.kind === kind) ? '参数已变，今日不重记'
      : reason || (kind === 'pendingNav' && navDate >= sessions.at(-2) ? '上期净值已披露' : '训练样本不足');
    runs[kind] = { history:res.report, actual:{ ...actual, recent, open:match.filter(e => e.status === 'open').length,
      excluded:excluded.length, lastExcluded:excluded.at(-1)?.reason || '' }, note,
      current:current ? { ...current, signature:undefined, effects:undefined } : null,
      ...(includeRows ? { scored:res.scored } : {}) };
  }
  return { summary: { ...profile, markets:profile.keys.map(k => MARKET[k][1]), at, navDate,
    session:sessions.at(-1) || '', bands, ...runs },
    observations, ledger:updated.slice(-500) };
}

module.exports = { VERSION, MARKET, profileOf, dayKey, clock, analyze, prepareMarkets,
  features, calendarOf, navData, labelFor, settle };
