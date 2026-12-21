/* 基金页渲染（P2 从 app.js 抽出，第一个按视图拆的模块）
   只负责把 state 里的数据渲染成 DOM；数据加载与交互仍留在 app.js。
   依赖：core.js（state）、util.js（格式化/转义）、dom.js（$）。 */
import { state, LEGACY_ADDED_DATE } from '../core.js?v=2.54.0';
import { isNum, nf, priceFmt, pctFmt, signedFmt, yiFmt, toneClass, cleanName, esc } from '../util.js?v=2.54.0';
import { $ } from '../dom.js?v=2.54.0';


function fundCategoryOf(name = '') {
  const s = String(name);
  if (/债|货币|现金|短融|存单|利率/.test(s)) return 'bond';
  if (/黄金|白银|有色|商品|原油|豆粕|能源化工/.test(s)) return 'gold';
  if (/纳指|纳斯达克|标普|道琼斯|恒生|港股|日经|德国|法国|美国|中概|海外|全球/.test(s)) return 'overseas';
  if (/沪深300|中证500|中证1000|中证A500|上证50|创业板|科创|宽基|全指|MSCI|A50/.test(s)) return 'broad';
  if (/医药|医疗|消费|白酒|食品|半导体|芯片|军工|新能源|光伏|证券|银行|地产|红利|人工智能|AI|机器人|通信|计算机|传媒|农业|化工|煤炭|钢铁|汽车|电力|环保|建材|旅游|游戏|云计算|大数据|创新药|科技/.test(s)) return 'sector';
  return 'mixed';
}

function getFundHolding(code) {
  const h = state.fundHoldings && state.fundHoldings[String(code)];
  if (!h) return null;
  const shares = Number(h.shares);
  const cost = Number(h.cost);
  if (!Number.isFinite(shares) || shares <= 0) return null;
  // v2.10.6：这里以前只回 shares / cost，把 addedAt 丢了，导致「我的持仓」表的建仓日
  // 永远显示「未记录」（后台恢复持仓保留了原建仓日也看不出来）。建仓日原样带出去。
  const addedAt = Number(h.addedAt);
  const updatedAt = Number(h.updatedAt);
  return {
    shares,
    cost: Number.isFinite(cost) && cost > 0 ? cost : null,
    addedAt: Number.isFinite(addedAt) && addedAt > 0 ? addedAt : null,
    updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : null,
    // v2.16.0：加减仓流水（逐日盈亏按「当天的实际份额」算，历史日不会被之后的加减仓改写）
    ops: Array.isArray(h.ops) ? h.ops : [],
  };
}

function fundHoldingRow(x) {
  const h = getFundHolding(x.code);
  if (!h) return { shares: null, marketValue: null, profit: null, profitPct: null, dayProfit: null, dayPending: false, pctDate: '' };
  const price = Number(x.price);
  const cost = h.cost;
  const marketValue = Number.isFinite(price) ? price * h.shares : null;
  const costValue = cost ? cost * h.shares : null;
  const profit = marketValue !== null && costValue !== null ? marketValue - costValue : null;
  const profitPct = profit !== null && costValue ? (profit / costValue) * 100 : null;
  // 当日盈亏只认「今天」的涨跌口径：昨天净值、未更新的，一律不给数，标成待更新。
  const fresh = !x.pctStale && x.pctKind !== 'stale' && isNum(x.pct);
  const dayProfit = marketValue !== null && fresh ? (marketValue * Number(x.pct)) / (100 + Number(x.pct)) : null;
  return {
    shares: h.shares,
    cost,
    marketValue,
    profit,
    profitPct,
    dayProfit,
    dayPending: !fresh,
    pctDate: fresh ? (x.pctDate || x.date || '') : (x.navDate || x.date || ''),
    navPct: isNum(x.navPct) ? Number(x.navPct) : null,
  };
}

function fundPortfolio() {
  const items = (state.fundWatchData && state.fundWatchData.items) || [];
  let marketValue = 0;
  let costValue = 0;
  let dayProfit = 0;
  let dayValue = 0;
  let counted = 0;
  let pending = 0;
  let fresh = 0;
  for (const x of items) {
    const r = fundHoldingRow(x);
    if (r.marketValue === null) continue;
    counted += 1;
    marketValue += r.marketValue;
    if (r.profit !== null && r.cost) costValue += r.cost * r.shares;
    if (r.dayPending) pending += 1;
    if (r.dayProfit !== null) {
      dayProfit += r.dayProfit;
      dayValue += r.marketValue;
      fresh += 1;
    }
  }
  return {
    counted,
    marketValue,
    costValue,
    profit: counted ? marketValue - costValue : null,
    profitPct: costValue > 0 ? ((marketValue - costValue) / costValue) * 100 : null,
    dayProfit: fresh ? dayProfit : null,
    dayPct: dayValue > 0 ? (dayProfit / dayValue) * 100 : null,
    dayFresh: fresh,
    dayPending: pending,
  };
}

/* 「今日盈亏 / 当日盈亏」当前是按什么口径算的（2026-11-20 用户要求）：
   以前只有表格单元格里有小字，上方汇总卡片没有说明，9:00 前（前日净值）、
   盘中（当日估值）、收盘后（估值终值 / 今日净值）看起来一模一样。
   这里把「当前口径」抽成一个纯函数，两个面板共用同一份文案。 */
const FUND_PHASE_LABEL = {
  preopen: '开盘前',
  call: '集合竞价',
  open: '盘中',
  closed: '收盘后',
  weekend: '周末休市',
};

function fundDayBasis(items) {
  const list = Array.isArray(items) ? items : [];
  const data = state.fundWatchData || {};
  const at = Number(data.updatedAt) || 0;
  const hm = at
    ? new Date(at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    : '';
  const phase = String(data.phase || '');
  const phaseText = FUND_PHASE_LABEL[phase] || '';
  let nav = 0;
  let frozen = 0;
  let est = 0;
  for (const x of list) {
    if (x.navPctIsToday === true || isNum(x.navPctToday)) nav += 1;
    if (x.estimateFrozen === true) frozen += 1;
    if (isNum(x.estimatePct)) est += 1;
  }
  if (nav) {
    return {
      key: 'nav',
      label: '按今日净值',
      sub: `今日净值已公布${hm ? ` · ${hm}` : ''}`,
      tip: '今天公布的净值已经出来了，今日盈亏按「今日净值涨跌幅」计算（不是盘中估值）。',
    };
  }
  if (frozen) {
    return {
      key: 'frozen',
      label: '按 15:00 估值终值',
      sub: `15:00 估值已冻结${hm ? ` · ${hm}` : ''}`,
      tip: '已过 15:00：今日盈亏按收盘那一刻冻结的估值终值计算，等晚上净值公布后会自动切到今日净值。',
    };
  }
  if (est) {
    return {
      key: 'estimate',
      label: '按当日估值',
      sub: `当日估值${hm ? ` · ${hm}` : ''}`,
      tip: '盘中：今日盈亏按当日估值（前十大重仓 / 目标 ETF 穿透）计算，估值会随行情变动，15:00 后冻结。',
    };
  }
  return {
    key: 'prev',
    label: '按前日净值',
    sub: `今日数据未出${phaseText ? ` · ${phaseText}` : ''}`,
    tip: '9:00 前（或今天还没出成交价 / 净值）没有今日口径，今日盈亏先按前日净值处理；9:00–15:00 用当日估值，15:00 后用估值终值，今日净值公布后按今日净值。',
  };
}

function fundDayBasisLine(basis) {
  if (!basis) return '';
  return `<span class="badge" title="${esc(basis.tip)}">${esc(basis.label)}</span><span class="muted small" style="margin-left:8px">${esc(basis.sub)}</span>`;
}


/* 「当日涨跌」列 = 真实净值涨跌幅（不是估值）。
   口径（2026-11-17 按用户要求改）：只要有一期准确净值就填上；
   只有「今天是交易日、已过 15:00、今天净值还没出」时才留 --，不拿昨天的涨跌冒充今天。
   显示最近一期净值时，副标题写「最新净值 · 日期」，一眼能看出不是今天。 */
function fundDayPctCell(x) {
  const type = x.type || 'open';
  if (type === 'etf' || x.pctKind === 'market') {
    return `${pctFmt(x.pct)}<div class="t-sub">场内实时</div>`;
  }
  const pct = isNum(x.navPctShow) ? x.navPctShow : x.navPctToday;
  const showDate = String(x.navPctShowDate || x.navDate || x.date || '').slice(5);
  const isToday = x.navPctIsToday === true
    || (x.navPctIsToday === undefined && isNum(x.navPctToday));
  if (isNum(pct)) {
    const lagging = x.navPctLagging === true;
    let tip;
    if (isToday) {
      tip = `今天已公布的净值涨跌幅${showDate ? `（净值日 ${showDate}）` : ''}`;
    } else if (lagging) {
      tip = `该基金净值公布有滞后（如 QDII / 境外市场基金），今天还拿不到当日净值，显示最近一期已公布的净值涨跌幅${showDate ? `（净值日 ${showDate}）` : ''}`;
    } else {
      tip = `今天还没到 15:00 收盘（或今天休市），显示最近一期已公布的净值涨跌幅${showDate ? `（净值日 ${showDate}）` : ''}`;
    }
    const sub = isToday
      ? (showDate ? `今日净值 · ${showDate}` : '今日净值')
      : (showDate ? `最新净值 · ${showDate}` : '最新净值');
    return `<span class="${toneClass(pct)}" title="${esc(tip)}">${pctFmt(pct)}</span><div class="t-sub">${esc(sub)}</div>`;
  }
  const navDate = showDate;
  const tip = `今天是交易日且已过 15:00，今日净值尚未公布${navDate ? `，最新净值日 ${navDate}` : ''}；预估涨跌幅见「当日估值」列`;
  return `<span class="muted" title="${esc(tip)}">--</span><div class="t-sub">${esc(`当日未出${navDate ? ` · ${navDate}` : ''}`)}</div>`;
}

/* 「当日估值」列 = 预估涨跌幅：15:00 收盘时的最终估值，冻结后不随净值公布而改变，
   这样才能和「当日涨跌」的真实净值对比，看估值准不准。
   注意：估值必须与「今日净值是否已出」无关——净值一公布就清空估值，两列就没法对比了。 */
function fundEstimateCell(x) {
  const type = x.type || 'open';
  if (type === 'etf' || x.pctKind === 'market') {
    return '<span class="muted">--</span><div class="t-sub">场内无估值</div>';
  }
  if (isNum(x.estimatePct)) {
    const hm = x.estimateAt ? String(x.estimateAt).slice(11, 16) : '';
    const frozen = x.estimateFrozen === true;
    const kindText = x.estimateKind === 'etf'
      ? '目标 ETF 场内涨跌穿透'
      : x.estimateKind === 'holdings'
        ? '前十大重仓涨跌穿透加权'
        : '天天基金官方盘中估值';
    let tip = frozen
      ? `15:00 收盘估值（来源：${kindText}；已冻结，不会因为晚上的准确净值而改动）${hm ? `　取值时刻 ${hm}` : ''}`
      : `盘中估值（来源：${kindText}）；还没到 15:00，仍会变动，15:00 后冻结成当日估值`;
    let diff = null;
    if (isNum(x.navPctToday)) {
      diff = Number(x.estimatePct) - Number(x.navPctToday);
      tip += `；与今日净值（${pctFmt(x.navPctToday)}）的偏差 ${diff >= 0 ? '+' : ''}${diff.toFixed(2)} 个百分点`;
    }
    const sub = frozen ? '15:00 估值' : `盘中估值${hm ? ` ${hm}` : ''}`;
    const diffLine = diff === null
      ? ''
      : `<div class="t-sub ${diff >= 0 ? 'tone-up' : 'tone-down'}">差 ${diff >= 0 ? '+' : ''}${diff.toFixed(2)}pp</div>`;
    return `<span class="${toneClass(x.estimatePct)}" title="${esc(tip)}">${pctFmt(x.estimatePct)}</span><div class="t-sub">${esc(sub)}</div>${diffLine}`;
  }
  // 没有独立估值时，用场内穿透估算兜底，但明确标出口径。
  if (x.pctKind === 'etf' || x.pctKind === 'holdings') {
    return `<span class="${toneClass(x.pct)}">${pctFmt(x.pct)}</span><div class="t-sub">穿透估算</div>`;
  }
  return '<span class="muted">--</span><div class="t-sub">暂无估值</div>';
}

function fundPctCell(x) {
  const stale = x.pctStale || x.pctKind === 'stale' || !isNum(x.pct);
  const kindLabel = x.pctLabel || '';
  const shortDate = (d) => (d ? String(d).slice(5) : '');
  if (stale) {
    const navDate = shortDate(x.navDate || x.date);
    const full = isNum(x.navPct)
      ? `当日涨跌未出，最新 ${navDate} 净值 ${Number(x.navPct) > 0 ? '+' : ''}${Number(x.navPct).toFixed(2)}%`
      : '当日涨跌未出';
    return `<span class="muted" title="${esc(full)}">--</span><div class="t-sub">${esc(`当日未出${navDate ? ` · ${navDate}` : ''}`)}</div>`;
  }
  const sub = x.pctKind === 'holdings' || x.pctKind === 'etf'
    ? `${kindLabel} · ${shortDate(x.pctDate || x.date)}`
    : kindLabel;
  return `${pctFmt(x.pct)}${sub ? `<div class="t-sub">${esc(sub)}</div>` : ''}`;
}

function renderFundSummary() {
  const el = $('#fundSummary');
  if (!el) return;
  const f = state.fundFlow;
  if (!f) {
    el.innerHTML = Array.from({ length: 4 }).map(() => '<div class="summary-card"><div class="sc-label">加载中</div><div class="sc-value">--</div></div>').join('');
    return;
  }
  if (f.unavailable) {
    if (f.disabled) {
      el.innerHTML = '<div class="empty" style="grid-column:1/-1">ETF 资金全榜已停用</div>';
      return;
    }
    el.innerHTML = Array.from({ length: 4 }).map(() => '<div class="summary-card"><div class="sc-label">ETF 资金流</div><div class="sc-value">不可用</div><div class="sc-sub">需东方财富接口</div></div>').join('');
    return;
  }
  const topIn = f.topInflow || [...(f.items || [])].sort((a, b) => b.mainYi - a.mainYi)[0];
  const topOut = f.topOutflow || [...(f.items || [])].sort((a, b) => a.mainYi - b.mainYi)[0];
  el.innerHTML = `
    <div class="summary-card"><div class="sc-label">ETF 样本主力净流入</div><div class="sc-value ${toneClass(f.totalNet)}">${yiFmt(f.totalNet)}</div><div class="sc-sub">${f.universe} 只样本 · ${f.date || '--'}</div></div>
    <div class="summary-card"><div class="sc-label">净流入 / 净流出</div><div class="sc-value"><span class="tone-up">${f.inflowCount}</span> <span class="muted">/</span> <span class="tone-down">${f.outflowCount}</span></div><div class="sc-sub">ETF 数量对比</div></div>
    <div class="summary-card"><div class="sc-label">资金最强</div><div class="sc-value">${esc(topIn ? topIn.name : '--')}</div><div class="sc-sub ${topIn ? toneClass(topIn.mainYi) : ''}">${topIn ? yiFmt(topIn.mainYi) : '--'}</div></div>
    <div class="summary-card"><div class="sc-label">资金最弱</div><div class="sc-value">${esc(topOut ? topOut.name : '--')}</div><div class="sc-sub ${topOut ? toneClass(topOut.mainYi) : ''}">${topOut ? yiFmt(topOut.mainYi) : '--'}</div></div>`;
}

function renderFundWatchSummary() {
  const el = $('#fundWatchSummary');
  if (!el) return;
  const items = (state.fundWatchData && state.fundWatchData.items) || [];
  if (!items.length) {
    el.innerHTML = Array.from({ length: 3 }).map(() => '<div class="summary-card"><div class="sc-label">自选基金</div><div class="sc-value">--</div></div>').join('');
    return;
  }
  const fresh = items.filter((x) => !x.pctStale && x.pctKind !== 'stale' && isNum(x.pct));
  const pending = items.length - fresh.length;
  const avg = fresh.length ? fresh.reduce((s, x) => s + Number(x.pct), 0) / fresh.length : null;
  const etfs = items.filter((x) => x.type === 'etf' && isNum(x.mainYi));
  const etfNet = etfs.length ? etfs.reduce((s, x) => s + Number(x.mainYi), 0) : null;
  const best = [...fresh].sort((a, b) => Number(b.pct) - Number(a.pct))[0];
  el.innerHTML = `
    <div class="summary-card"><div class="sc-label">自选基金数量</div><div class="sc-value">${items.length}</div><div class="sc-sub">ETF + 场外基金</div></div>
    <div class="summary-card"><div class="sc-label">平均日涨跌</div><div class="sc-value ${avg === null ? '' : toneClass(avg)}">${avg === null ? '--' : pctFmt(avg)}</div><div class="sc-sub">${fresh.length}/${items.length} 只有当日口径${pending ? ` · ${pending} 只未更新` : ''}</div></div>
    <div class="summary-card"><div class="sc-label">ETF 资金净流入</div><div class="sc-value ${toneClass(etfNet)}">${yiFmt(etfNet)}</div><div class="sc-sub">仅 ETF 口径</div></div>
    <div class="summary-card"><div class="sc-label">表现最好</div><div class="sc-value">${esc(best ? cleanName(best.name || state.fundWatchlist.find((f) => f.code === best.code)?.name) : '--')}</div><div class="sc-sub ${best ? toneClass(best.pct) : ''}">${best ? pctFmt(best.pct) : '当日数据未出'}</div></div>`;
}

function renderFundWatchTable() {
  const el = $('#fundWatchTable');
  if (!el) return;
  if ($('#fundWatchCount')) $('#fundWatchCount').textContent = `${state.fundWatchlist.length} 只`;
  if (!state.fundWatchlist.length) {
    el.innerHTML = '<div class="empty">还没有自选基金。在上方搜索基金代码或名称，加入自选后可查看 ETF 资金流或场外基金净值。</div>';
    return;
  }
  const items = (state.fundWatchData && state.fundWatchData.items) || [];
  if (!items.length) {
    el.innerHTML = '<div class="empty">正在加载自选基金…</div>';
    return;
  }
  const order = new Map(state.fundWatchlist.map((f, i) => [f.code, i]));
  const meta = new Map(state.fundWatchlist.map((f) => [f.code, f]));
  // v2.17.0：手动顺序之外，「按日涨跌 / 按名称」真正生效；排序模式强制手动顺序
  const sorting = Boolean(state.fundSortMode);
  const sortMode = sorting ? 'manual' : (state.watchFundSort || 'manual');
  const sorted = [...items].sort((a, b) => {
    if (sortMode === 'day') {
      const av = Number(a.navPctShow ?? a.navPctToday ?? a.pct);
      const bv = Number(b.navPctShow ?? b.navPctToday ?? b.pct);
      const an = Number.isFinite(av) ? av : -1e9;
      const bn = Number.isFinite(bv) ? bv : -1e9;
      if (bn !== an) return bn - an;
    } else if (sortMode === 'name') {
      const an = (meta.get(a.code) || {}).name || a.name || a.code;
      const bn = (meta.get(b.code) || {}).name || b.name || b.code;
      const cmp = String(an).localeCompare(String(bn), 'zh-CN');
      if (cmp) return cmp;
    }
    return (order.get(a.code) ?? 999) - (order.get(b.code) ?? 999);
  });
  if ($('#fundSortBtn')) $('#fundSortBtn').textContent = sorting ? '完成排序' : '排序';
  el.innerHTML = `${sorting ? '<div class="sort-mode-bar"><span>排序模式：点 ↑↓ 调整位置，调完点「完成排序」</span><button type="button" class="btn small primary" data-fund-sort-done>完成</button></div>' : ''}
    <div class="table-scroll"><table class="table fund-watch-table${sorting ? ' is-sorting' : ''}">
      <thead><tr><th>基金</th><th data-col="type">类型</th><th data-col="nav">最新</th><th title="真实净值涨跌幅：今日净值已出就显示今日；未出则显示最近一期已公布净值（QDII 等滞后披露的基金同样回退显示）；只有普通基金在交易日 15:00 后等当日净值时才显示 --">当日涨跌</th><th data-col="est" title="15:00 收盘时的预估涨跌幅，冻结后不随准确净值改动；今日净值公布后仍保留，便于与当日涨跌对比">当日估值</th><th data-col="flow">主力净流入</th><th data-col="mv">持有市值</th><th>持有收益</th><th data-col="score">技术评分</th><th data-col="rating">评级 / 仓位</th><th>操作</th></tr></thead>
      <tbody>${sorted.map((x) => {
        const m = meta.get(x.code) || {};
        const type = x.type || m.type || 'open';
        const name = m.name || x.name || x.code;
        const av = x.advice;
        const hr = fundHoldingRow(x);
        return `<tr data-fund-code="${esc(x.code)}" data-fund-name="${esc(cleanName(name))}" data-fund-type="${esc(type)}">
          <td><button type="button" class="fund-watch-name" aria-label="查看${esc(cleanName(name))}详情"><span class="t-name">${esc(cleanName(name))}</span><span class="t-code">${esc(x.code)}</span></button>
            ${sorting ? '' : '<button type="button" class="fund-tools-toggle" aria-expanded="false" aria-label="'+esc(cleanName(name))+'的操作">操作</button>'}</td>
          <td data-col="type"><span class="fund-tag ${type}">${type === 'etf' ? 'ETF' : '场外'}</span></td>
          <td data-col="nav" data-label="最新" class="t-price">${priceFmt(x.price)}${x.pctKind === 'holdings' || x.pctKind === 'etf' ? '<div class="t-sub">估算净值</div>' : ''}</td>
          <td data-col="day" data-label="当日涨跌" class="t-chg ${toneClass(x.navPctShow ?? x.navPctToday ?? (type === 'etf' ? x.pct : null))}">${fundDayPctCell(x)}</td>
          <td data-col="est" data-label="当日估值" class="t-chg">${fundEstimateCell(x)}</td>
          <td data-col="flow" class="t-chg ${toneClass(x.mainYi)}">${type === 'etf' ? yiFmt(x.mainYi) : '--'}</td>
          <td data-col="mv" data-label="持有市值" class="t-price">${hr.marketValue === null ? '<span class="muted">--</span>' : nf(hr.marketValue, 2)}</td>
          <td data-col="profit" data-label="持有收益" class="t-chg ${toneClass(hr.profit)}">${hr.profit === null ? '<span class="muted">--</span>' : `${signedFmt(hr.profit, 2)}<div class="t-sub">${isNum(hr.profitPct) ? `${hr.profitPct >= 0 ? '+' : ''}${Number(hr.profitPct).toFixed(2)}%` : ''}</div>`}</td>
          <td data-col="score" class="t-price ${av && av.score >= 60 ? 'tone-up' : av && av.score < 45 ? 'tone-down' : ''}">${av ? av.score : '--'}</td>
          <td data-col="rating">${av ? `<span class="badge tone-${av.rating.tone}">${esc(av.rating.label)}</span><div class="t-sub">${esc(av.position.text)}</div>` : '--'}</td>
          <td><div class="fund-watch-actions">
            <button data-fund-action="hold" data-code="${esc(x.code)}" data-name="${esc(cleanName(name))}" title="录入持仓" aria-label="录入持仓">仓</button>
            <button data-fund-action="detail" data-code="${esc(x.code)}" title="查看详情" aria-label="查看详情">K</button>
            <button data-fund-action="up" data-code="${esc(x.code)}" title="上移">↑</button>
            <button data-fund-action="down" data-code="${esc(x.code)}" title="下移">↓</button>
            <button class="del" data-fund-action="remove" data-code="${esc(x.code)}" title="移除" aria-label="移出自选">×</button>
          </div></td>
        </tr>`;
      }).join('')}</tbody>
    </table></div>`;
  for (const toggle of el.querySelectorAll('.fund-tools-toggle')) {
    toggle.onclick = e => {
      e.stopPropagation();
      const opened = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!opened));
      toggle.textContent = opened ? '操作' : '收起';
    };
  }
  const done = el.querySelector('[data-fund-sort-done]');
  if (done) done.addEventListener('click', () => {
    state.fundSortMode = false;
    renderFundWatchTable();
  });
}

function renderFundHoldSummary() {
  const el = $('#fundHoldSummary');
  if (!el) return;
  const p = fundPortfolio();
  const items = (state.fundWatchData && state.fundWatchData.items) || [];
  const held = items.filter((x) => getFundHolding(x.code));
  if (!held.length) {
    el.innerHTML = `<div class="summary-card"><div class="sc-label">我的持仓</div><div class="sc-value">未录入</div><div class="sc-sub">在下方表格点「仓」录入份额与成本</div></div>
      <div class="summary-card"><div class="sc-label">自选基金</div><div class="sc-value">${items.length}</div><div class="sc-sub">ETF + 场外基金</div></div>`;
    return;
  }
  const basis = fundDayBasis(held);
  // v2.9.2：两个面板统一叫「今日盈亏」，并在卡片副标题写清当前口径（前日净值 / 当日估值 / 今日净值）
  el.innerHTML = `
    <div class="summary-card"><div class="sc-label">持有市值</div><div class="sc-value">${nf(p.marketValue, 2)}</div><div class="sc-sub">${held.length} 只已录入份额的基金</div></div>
    <div class="summary-card"><div class="sc-label">累计收益</div><div class="sc-value ${toneClass(p.profit)}">${signedFmt(p.profit, 2)}</div><div class="sc-sub ${toneClass(p.profitPct)}">${isNum(p.profitPct) ? `${p.profitPct >= 0 ? '+' : ''}${Number(p.profitPct).toFixed(2)}%` : '需录入成本净值'}</div></div>
    <div class="summary-card"><div class="sc-label">今日盈亏</div><div class="sc-value ${toneClass(p.dayProfit)}">${p.dayProfit === null ? '--' : signedFmt(p.dayProfit, 2)}</div><div class="sc-sub">${p.dayProfit === null
      ? `${esc(basis.label)} · 今日数据未出`
      : `${isNum(p.dayPct) ? `${p.dayPct >= 0 ? '+' : ''}${Number(p.dayPct).toFixed(2)}%` : ''}${p.dayPending ? ` · 其中 ${p.dayPending} 只当日未出` : ''} · ${esc(basis.label)}`}</div></div>
    <div class="summary-card"><div class="sc-label">投入本金</div><div class="sc-value">${nf(p.costValue, 2)}</div><div class="sc-sub">份额 × 成本净值</div></div>`;
  const note = $('#fundHoldBasis');
  if (note) note.innerHTML = fundDayBasisLine(basis);
}

function renderFundHoldTable() {
  const el = $('#fundHoldTable');
  if (!el) return;
  const items = (state.fundWatchData && state.fundWatchData.items) || [];
  const rows = items.filter((x) => getFundHolding(x.code));
  if (!rows.length) {
    el.innerHTML = '<div class="empty">还没有录入持仓。点组合 TAB 右侧的「持仓调整」批量填份额，或切换「自选基金」页签在表格里点「仓」逐只录入，就能看到持有收益、当日涨跌与组合结构。</div>';
    return;
  }
  const withR = rows.map((x) => ({ x, r: fundHoldingRow(x) })).filter((o) => o.r.marketValue !== null);
  const total = withR.reduce((s, o) => s + o.r.marketValue, 0);
  const addedText = (code) => {
    const h = getFundHolding(code);
    const ts = Number(h && h.addedAt);
    if (!Number.isFinite(ts) || ts <= 0) {
      // v2.10.7：旧版本没记录建仓日 → 统一按 2026-11-01 计（不再显示「未记录」）
      return `<span title="旧版本没记录建仓日：统一按 ${esc(LEGACY_ADDED_DATE)} 起算（点「仓」可修改）">${esc(LEGACY_ADDED_DATE.slice(5))}</span>`;
    }
    const d = new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    return `<span title="盈亏从这天起算（点「仓」可修改）">${esc(d.slice(5))}</span>`;
  };
  el.innerHTML = `<div class="table-scroll"><table class="table fund-hold-table">
    <thead><tr><th>基金</th><th data-col="shares">份额</th><th data-col="cost">成本净值</th><th data-col="nav">最新</th><th class="t-chg" title="真实净值涨跌幅：今日净值已出就显示今日；未出则显示最近一期已公布净值（QDII 等滞后披露的基金同样回退）；只有普通基金在交易日 15:00 后等当日净值时才显示 --">当日涨跌</th><th class="t-chg" title="15:00 收盘时的预估涨跌幅，冻结后不随准确净值改动；和「当日涨跌」对比就能看估值准不准">当日估值</th><th>市值</th><th>持有收益</th><th data-col="ret">收益率</th><th title="盈亏统计从建仓日起算，建仓前的净值不参与">建仓日</th><th data-col="weight">占比</th><th>操作</th></tr></thead>
    <tbody>${withR.sort((a, b) => b.r.marketValue - a.r.marketValue).map(({ x, r }) => {
      const type = x.type || 'open';
      const share = total > 0 ? (r.marketValue / total) * 100 : null;
      return `<tr data-fund-code="${esc(x.code)}" data-fund-name="${esc(cleanName(x.name))}" data-fund-type="${esc(type)}">
        <td><span class="t-name">${esc(cleanName(x.name) || x.code)}</span><span class="t-code">${esc(x.code)} · <span class="fund-tag ${type}">${type === 'etf' ? 'ETF' : '场外'}</span></span></td>
        <td data-col="shares" class="t-price">${nf(r.shares, 2)}</td>
        <td data-col="cost" class="t-price">${r.cost ? nf(r.cost, 4) : '--'}</td>
        <td data-col="nav" class="t-price">${priceFmt(x.price)}${x.pctKind === 'holdings' || x.pctKind === 'etf' ? '<div class="t-sub">估算净值</div>' : ''}</td>
        <td class="t-chg ${toneClass(x.navPctShow ?? x.navPctToday ?? (type === 'etf' ? x.pct : null))}">${fundDayPctCell(x)}</td>
        <td data-col="est" class="t-chg">${fundEstimateCell(x)}</td>
        <td class="t-price">${nf(r.marketValue, 2)}</td>
        <td class="t-chg ${toneClass(r.profit)}">${signedFmt(r.profit, 2)}</td>
        <td data-col="ret" class="t-chg ${toneClass(r.profitPct)}">${isNum(r.profitPct) ? `${r.profitPct >= 0 ? '+' : ''}${Number(r.profitPct).toFixed(2)}%` : '--'}</td>
        <td class="t-dim">${addedText(x.code)}</td>
        <td data-col="weight" class="t-dim">${isNum(share) ? `${share.toFixed(1)}%` : '--'}</td>
        <td><div class="fund-watch-actions fund-hold-ops">
          <button data-hold-action="add" data-code="${esc(x.code)}" data-name="${esc(cleanName(x.name) || x.code)}" title="加仓：新增份额，只影响操作日之后，不改历史收益">加</button>
          <button data-hold-action="reduce" data-code="${esc(x.code)}" data-name="${esc(cleanName(x.name) || x.code)}" title="减仓：减少份额，只影响操作日之后，不改历史收益">减</button>
          <button data-hold-action="edit" data-code="${esc(x.code)}" data-name="${esc(cleanName(x.name) || x.code)}" title="修改份额 / 成本 / 建仓日（会按新份额重算历史，只用于修正录入）">改</button>
          <button class="del" data-hold-action="delete" data-code="${esc(x.code)}" data-name="${esc(cleanName(x.name) || x.code)}" title="删除这条持仓（服务端会留档，可在后台「持仓数据 → 持仓回收站」恢复）">删</button>
        </div></td>
      </tr>`;
    }).join('')}</tbody>
  </table></div>
  <div class="fund-hold-actions"><button class="btn small" id="fundHoldExport">导出持仓 JSON</button><span class="muted small">份额与成本保存在你的账号里（服务端），换设备会自动恢复；当日涨跌 / 当日估值与「我的自选基金」同一口径，删掉的持仓在后台留档 365 天，可以恢复。</span></div>`;
}

export {
  fundCategoryOf,
  getFundHolding,
  fundHoldingRow,
  fundPortfolio,
  fundDayBasis,
  fundDayBasisLine,
  fundPctCell,
  fundDayPctCell,
  fundEstimateCell,
  renderFundSummary,
  renderFundWatchSummary,
  renderFundWatchTable,
  renderFundHoldSummary,
  renderFundHoldTable,
};
