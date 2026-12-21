/* 模拟盘自动化视图（v2.12.0）
   ---------------------------------------------------------------
   委托单 / 条件单（止盈止损）/ 网格 / 定投 / 跟单 / 持仓预警 / 复盘报告。
   只负责 state → DOM 与少量按钮回调（小操作直接走 apiPost，成功后调 opts.reload），
   账本与撮合口径全部在服务端 src/services/paper-*.js。 */
import { state } from '../core.js?v=2.54.0';
import {
  isNum, nf, signedFmt, toneClass, cleanName, esc, timeText, pctFmt, hintIcon, setNoteTip,
} from '../util.js?v=2.54.0';
import { $, $$, toast } from '../dom.js?v=2.54.0';
import { api, apiPost } from '../api.js?v=2.54.0';
import { pushOverlay } from '../overlay.js?v=2.54.0';
// v2.30.0：重绘前后复位页面纵向位置（自动刷新不再把滚动条往上挪）
import { beginPageScrollPin, endPageScrollPin } from '../scrollpin.js?v=2.54.0';

/** v2.29.0：委托列表默认只显示前 6 条（面板标题右侧「展开全部 / 收起」） */
const PAPER_ORDERS_PREVIEW = 6;
const sourceNames = { manual: '手动', quant: '自选量化', condition: '条件单', dca: '定投', grid: '网格', follow: '跟单', batch: '批量操作', repair: '补记' };
function paperSourceName(source) {
  return Object.hasOwn(sourceNames, source) ? sourceNames[source] : '来源未记录';
}
let paperOrdersToggleBound = false;

/** v2.27.0：自动交易 5 个表单的提交防重复（以前连点两次会建两条一样的规则） */
const paperSubmitBusy = new Set();
function guardSubmit(key) {
  if (paperSubmitBusy.has(key)) return false;
  paperSubmitBusy.add(key);
  return true;
}
function releaseSubmit(key) {
  paperSubmitBusy.delete(key);
}

/** v2.24.0：把服务端给的 CSV 文本触发成下载（带 BOM，Excel 直接打开） */
async function downloadPaperCsv(type, label = '数据') {
  try {
    const data = await api(`/api/paper/export?type=${encodeURIComponent(type)}`, 20000);
    if (!data || !data.csv) { toast('没有可导出的数据', 'warn'); return; }
    const blob = new Blob([data.csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = data.filename || `模拟盘${label}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    toast(`已导出 ${nf(data.count, 0)} 条${label}`, 'ok');
  } catch (err) {
    toast(`导出失败：${err.message}`, 'err');
  }
}

const ORDER_STATUS_LABEL = {
  pending: '挂单中',
  partial: '部分成交',
  filled: '已成交',
  cancelled: '已撤单',
  expired: '已失效',
  rejected: '已拒绝',
};

const CONDITION_LABEL = {
  takeProfit: '止盈（浮盈 ≥ %）',
  stopLoss: '止损（浮亏 ≥ %）',
  trailingStop: '移动止损（距峰值回撤 ≥ %）',
  priceAbove: '价格 ≥',
  priceBelow: '价格 ≤',
};

const PLAN_LABEL = { grid: '网格', dca: '定投' };
const FREQ_LABEL = { daily: '每个交易日', weekly: '每周', monthly: '每月' };
const WEEKDAY_LABEL = ['', '周一', '周二', '周三', '周四', '周五'];

export function paperOrderStatusLabel(status) {
  return ORDER_STATUS_LABEL[status] || status || '--';
}

export function conditionText(c) {
  if (!c) return '';
  const v = Number(c.value);
  if (c.kind === 'takeProfit') return `浮盈 ≥ ${nf(v, 2)}%`;
  if (c.kind === 'stopLoss') return `浮亏 ≥ ${nf(Math.abs(v), 2)}%`;
  if (c.kind === 'trailingStop') return `距峰值回撤 ≥ ${nf(Math.abs(v), 2)}%`;
  if (c.kind === 'priceAbove') return `价格 ≥ ${nf(v, 3)}`;
  if (c.kind === 'priceBelow') return `价格 ≤ ${nf(v, 3)}`;
  return String(c.kind || '');
}

function pctCell(v) {
  if (!isNum(v)) return '<span class="muted">--</span>';
  return `<span class="${toneClass(v)}">${pctFmt(v)}</span>`;
}

function sideTag(side) {
  return `<span class="tag ${side === 'buy' ? 'in' : 'out'}">${side === 'buy' ? '买' : '卖'}</span>`;
}

/* ---------------- 委托单 ---------------- */

export function renderPaperOrders() {
  // v2.30.0：委托列表行数 / 展开状态变化会让页面变矮，重绘前后复位滚动位置
  beginPageScrollPin();
  try {
    renderPaperOrdersInner();
  } finally {
    endPageScrollPin();
  }
}

function renderPaperOrdersInner() {
  const box = $('#paperOrderBody');
  if (!box) return;
  const snap = captureAutoUi(box);
  const meta = $('#paperOrderMeta');
  const paper = state.paper;
  const orders = (paper && paper.orders) || [];
  const active = orders.filter((o) => o && (o.status === 'pending' || o.status === 'partial'));
  const done = orders.filter((o) => o && !(o.status === 'pending' || o.status === 'partial'));
  if (!orders.length) {
    box.innerHTML = '<div class="empty">还没有委托记录。在「模拟买入」弹窗里选「限价（挂单等价格）」提交后会出现在这里，可随时撤单。</div>';
    if (meta) meta.textContent = '没有委托';
    // 空态时收起按钮要一起隐藏，否则会留一个点不动的「展开全部」
    const emptyToggle = $('#paperOrdersToggle');
    if (emptyToggle) emptyToggle.hidden = true;
    return;
  }
  // v2.27.0：状态筛选（全部 / 未结 / 已成交 / 已撤 / 已失效）
  const filter = state.paperOrderFilter || 'all';
  const keep = (o) => {
    const isActive = o.status === 'pending' || o.status === 'partial';
    if (filter === 'active') return isActive;
    if (filter === 'filled') return o.status === 'filled';
    if (filter === 'cancelled') return o.status === 'cancelled';
    if (filter === 'expired') return o.status === 'expired';
    return true;
  };
  const filtered = [...active, ...done].filter(keep);
  // v2.29.0：默认只列前 6 条，其余靠标题右侧「展开全部」；展开后表格可纵向滚动
  const showAll = !!state.paperOrdersOpen;
  const visible = showAll ? filtered : filtered.slice(0, PAPER_ORDERS_PREVIEW);
  const rows = visible.map((o) => {
    const status = paperOrderStatusLabel(o.status);
    const isActive = o.status === 'pending' || o.status === 'partial';
    const filled = Number(o.filledShares) || 0;
    const shares = Number(o.shares) || 0;
    const progress = shares > 0 ? Math.round((filled / shares) * 100) : 0;
    const fills = Array.isArray(o.fills) ? o.fills.slice(-3).reverse() : [];
    const fillText = fills.map((f) => `${esc(timeText(f.ts))} ${nf(f.shares, 0)} 股 @ ${nf(f.price, 3)}${Number(f.fee) > 0 ? `（费 ${nf(f.fee, 2)}）` : ''}`).join('<br>');
    return `<tr class="${isActive ? 'paper-order-active' : ''}">
      <td class="t-dim">${o.createdAt ? esc(timeText(o.createdAt)) : '--'}<div class="t-sub">${esc((o.expiresDate || '') ? `${o.expiresDate} 15:00 前` : '')}</div><div class="t-sub only-mobile"><span class="badge ${isActive ? '' : 'muted'}">${esc(status)}</span></div></td>
      <td><span class="t-name">${esc(cleanName(o.name) || o.code || '')}</span><span class="t-sub">${esc(o.code || '')}</span></td>
      <td>${sideTag(o.side)}</td>
      <td>${o.type === 'limit' ? `限价 ${nf(o.limitPrice, 3)}` : '市价'}<div class="t-sub"><span class="only-mobile">${o.side === 'buy' ? '买入' : '卖出'} · </span>${esc(paperSourceName(o.source))}</div></td>
      <td data-label="已成交 / 委托">${nf(filled, 0)} / ${nf(shares, 0)}<div class="t-sub">${progress}%</div>${fillText ? `<div class="t-sub">${fillText}</div>` : ''}</td>
      <td data-label="成交均价">${o.avgPrice === null || o.avgPrice === undefined ? '--' : nf(o.avgPrice, 3)}</td>
      <td><span class="badge ${isActive ? '' : 'muted'}">${esc(status)}</span>${o.lastCheck && o.lastCheck.reason && isActive ? `<div class="t-sub">${esc(o.lastCheck.reason)}</div>` : ''}${o.rejectReason ? `<div class="t-sub">${esc(o.rejectReason)}</div>` : ''}${o.cancelReason ? `<div class="t-sub">${esc(o.cancelReason)}</div>` : ''}</td>
      <td>${isActive ? `<div class="paper-order-actions">${o.type === 'limit' ? `<button class="text-link" data-paper-replace-order="${esc(o.id)}">改单</button>` : ''}<button class="text-link" data-paper-cancel-order="${esc(o.id)}">撤单</button></div>` : '<span class="muted">--</span>'}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="8"><div class="empty small">这个筛选下没有委托。</div></td></tr>`;
  const seg = [['all', '全部'], ['active', '未结'], ['filled', '已成交'], ['cancelled', '已撤'], ['expired', '已失效']]
    .map(([k, label]) => `<button type="button" class="${filter === k ? 'is-active' : ''}" data-paper-order-filter="${k}">${label}</button>`).join('');
  box.innerHTML = `<div class="paper-export-row"><span class="seg paper-order-filter" role="group" aria-label="委托状态筛选">${seg}</span>${active.length > 1 ? `<button class="text-link" type="button" data-paper-cancel-all>全部撤单（${active.length}）</button>` : ''}<button class="text-link" type="button" data-paper-export="orders">导出委托 CSV</button></div>
    <div class="table-scroll${showAll && filtered.length > PAPER_ORDERS_PREVIEW ? ' tall-table' : ''}"><table class="table paper-order-table">
    <thead><tr><th>委托时间</th><th>标的</th><th>方向</th><th>类型 / 委托价</th><th>已成交 / 委托</th><th>成交均价</th><th>状态</th><th>操作</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
  // v2.29.0：展开 / 收起（按钮在面板标题里，是静态 DOM，只绑一次）
  if (!paperOrdersToggleBound) {
    const toggle = $('#paperOrdersToggle');
    if (toggle) {
      toggle.addEventListener('click', () => {
        state.paperOrdersOpen = !state.paperOrdersOpen;
        renderPaperOrders();
      });
      paperOrdersToggleBound = true;
    }
  }
  const toggleNow = $('#paperOrdersToggle');
  if (toggleNow) {
    const canToggle = filtered.length > PAPER_ORDERS_PREVIEW;
    toggleNow.hidden = !canToggle;
    toggleNow.setAttribute('aria-expanded', showAll ? 'true' : 'false');
    toggleNow.textContent = showAll ? '收起' : `展开全部 ${filtered.length} 条`;
  }
  $$('[data-paper-export]', box).forEach((btn) => btn.addEventListener('click', () => {
    const type = btn.dataset.paperExport;
    downloadPaperCsv(type, type === 'orders' ? '委托' : type === 'conditions' ? '条件单' : '成交');
  }));
  $$('[data-paper-order-filter]', box).forEach((btn) => btn.addEventListener('click', () => {
    state.paperOrderFilter = btn.dataset.paperOrderFilter;
    renderPaperOrders();
  }));
  if (meta) {
    const base = active.length
      ? `${active.length} 笔未结 · 共 ${orders.length} 笔委托（每 60 秒自动撮合一次）`
      : `${orders.length} 笔委托 · 当前没有未结委托`;
    const shown = !showAll && filtered.length > PAPER_ORDERS_PREVIEW
      ? ` · 只显示最新 ${PAPER_ORDERS_PREVIEW} 笔，点「展开全部」看其余 ${filtered.length - PAPER_ORDERS_PREVIEW} 笔`
      : (showAll && filtered.length > PAPER_ORDERS_PREVIEW ? ` · 已展开 ${filtered.length} 笔（可上下滚动）` : '');
    meta.textContent = `${base}${shown}`;
  }
  // v2.27.0：改单（只有限价委托会出现这个按钮）
  $$('[data-paper-replace-order]', box).forEach((btn) => {
    btn.addEventListener('click', () => openPaperReplaceOrder(btn.dataset.paperReplaceOrder));
  });
  $$('[data-paper-cancel-order]', box).forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await apiPost('/api/paper/order/cancel', { orderId: btn.dataset.paperCancelOrder });
        toast('已撤单', 'ok');
        if (state.paperReload) state.paperReload();
      } catch (err) {
        toast(`撤单失败：${err.message}`, 'err');
        btn.disabled = false;
      }
    });
  });
  const cancelAll = $('[data-paper-cancel-all]', box);
  if (cancelAll) {
    cancelAll.addEventListener('click', async () => {
      if (typeof window !== 'undefined' && typeof window.confirm === 'function'
        && !window.confirm(`确认撤掉全部 ${active.length} 笔未结委托？撤单后冻结的资金 / 份额会立即释放。`)) return;
      cancelAll.disabled = true;
      let ok = 0;
      let fail = 0;
      for (const o of active) {
        try {
          await apiPost('/api/paper/order/cancel', { orderId: o.id });
          ok += 1;
        } catch { fail += 1; }
      }
      toast(fail ? `已撤 ${ok} 笔，${fail} 笔失败` : `已撤掉 ${ok} 笔委托`, fail ? 'warn' : 'ok');
      if (state.paperReload) state.paperReload();
    });
  }
  restoreAutoUi(box, snap);
}

/**
 * 改单弹窗（v2.27.0）：未成交的限价委托改价 / 改量。
 * 沿用原委托 id 与创建时间（不重新计时），服务端会再校验涨跌停 / 价格笼子 / 申报数量。
 */
export function openPaperReplaceOrder(orderId) {
  const orders = (state.paper && state.paper.orders) || [];
  const o = orders.find((x) => x && String(x.id) === String(orderId));
  if (!o) { toast('委托不存在，刷新后再试', 'warn'); return; }
  if (!(o.status === 'pending' || o.status === 'partial')) { toast('该委托已结束，不能改单', 'warn'); return; }
  if (o.type !== 'limit') { toast('只有限价委托可以改单；市价单请撤单后重下', 'warn'); return; }
  const root = $('#overlayRoot');
  if (!root) return;
  const tick = /^(11|12)\d{4}$/.test(String(o.code || '')) || /^(15|16|18|5[0-9])\d{4}$/.test(String(o.code || '')) ? 0.001 : 0.01;
  const filled = Math.floor(Number(o.filledShares) || 0);
  const html = `<div class="modal modal-sm paper-replace-modal">
    <div class="modal-head">
      <div class="modal-title"><h2>改单</h2><span class="muted small">${esc(cleanName(o.name) || o.code || '')} ${esc(o.code || '')} · ${o.side === 'buy' ? '买入' : '卖出'}</span></div>
      <button class="modal-close" data-close>×</button>
    </div>
    <form id="paperReplaceForm" class="pw-form" autocomplete="off" novalidate>
      <div class="paper-preview">
        <div class="paper-preview-row"><span>原委托</span><b>限价 ${nf(o.limitPrice, 3)} × ${nf(o.shares, 0)} 股</b></div>
        <div class="paper-preview-row"><span>已成交</span><b>${nf(filled, 0)} 股${filled ? `（均价 ${nf(o.avgPrice, 3)}）` : ''}</b></div>
        <div class="paper-preview-row"><span>到期</span><b>${esc(o.expireLabel || '--')}</b></div>
      </div>
      <label class="input-wrap"><span>新限价（元）</span><input id="paperReplacePrice" type="number" min="0" step="${tick}" inputmode="decimal" value="${Number(o.limitPrice).toFixed(tick === 0.001 ? 3 : 2)}" required></label>
      <label class="input-wrap"><span>新委托股数</span><input id="paperReplaceShares" type="number" min="1" step="1" inputmode="numeric" value="${Math.floor(Number(o.shares) || 0)}" required></label>
      <p class="muted small" id="paperReplaceHint">改单沿用原委托时间与到期日；改价 / 改量后会立刻重新冻结资金或份额，并立即撮合一次。已成交 ${nf(filled, 0)} 股不能再改小。</p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close>取消</button>
        <button class="btn primary" type="submit" id="paperReplaceSubmit">确认改单</button>
      </div>
    </form>
  </div>`;
  const ov = pushOverlay(html);
  if (!ov) return;
  const form = $('#paperReplaceForm', ov);
  if (!form) return;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const price = Number($('#paperReplacePrice', ov) ? $('#paperReplacePrice', ov).value : 0);
    const shares = Math.floor(Number($('#paperReplaceShares', ov) ? $('#paperReplaceShares', ov).value : 0));
    if (!(price > 0)) { toast('限价必须大于 0', 'warn'); return; }
    if (!(shares > 0)) { toast('股数必须是正整数', 'warn'); return; }
    if (shares < filled) { toast(`已成交 ${nf(filled, 0)} 股，改后的股数不能小于它`, 'warn'); return; }
    if (!guardSubmit('replace')) return;
    const btn = $('#paperReplaceSubmit', ov);
    if (btn) { btn.disabled = true; btn.textContent = '提交中…'; }
    try {
      const res = await apiPost('/api/paper/order/replace', { id: o.id, limitPrice: price, shares }, 20000);
      if (res && res.trade) toast('改单成功，并已按新价成交', 'ok');
      else if (res && res.pending) toast('已改单，等待撮合', 'ok');
      else toast('已改单', 'ok');
      // 走统一的关闭路径（[data-close] 由 app.js 的委托监听处理，会正确释放 body 滚动锁）
      const closeBtn = ov.querySelector('[data-close]');
      if (closeBtn) closeBtn.click();
      if (state.paperReload) state.paperReload();
    } catch (err) {
      toast(`改单失败：${err.message}`, 'err');
      if (btn) { btn.disabled = false; btn.textContent = '确认改单'; }
    } finally {
      releaseSubmit('replace');
    }
  });
}

/* ---------------- 自动交易（条件单 / 网格 / 定投 / 跟单） ---------------- */

function holdingOptions(selected = '') {
  const list = (state.paper && state.paper.positions) || [];
  // v2.24.0：清仓当天保留的 0 股行不参与「选标的」（它们只在持仓表里提供「再买」入口）
  return list.filter((p) => Number(p.shares) > 0).map((p) => `<option value="${esc(p.secid)}" data-code="${esc(p.code || '')}" data-name="${esc(p.name || '')}"${p.secid === selected ? ' selected' : ''}>${esc(cleanName(p.name) || p.code || p.secid)}（${nf(p.shares, 0)} 股）</option>`).join('');
}

function conditionRow(c) {
  const active = c.status === 'active';
  return `<tr class="${active ? '' : 'is-dim'}">
    <td><span class="t-name">${esc(cleanName(c.name) || c.code || '')}</span><span class="t-sub">${esc(c.code || '')}</span></td>
    <td>${esc(conditionText(c))}</td>
    <td>${c.side === 'buy' ? '买入' : '卖出'}${c.shares > 0 ? ` ${nf(c.shares, 0)} 股` : ' 可用全部'}</td>
    <td><span class="badge ${active ? '' : 'muted'}">${active ? '监控中' : c.status === 'triggered' ? '已触发' : '已取消'}</span>${c.lastError ? `<div class="t-sub">${esc(c.lastError)}</div>` : ''}${c.lastCheck && c.lastCheck.reason && active ? `<div class="t-sub">${esc(c.lastCheck.reason)}</div>` : ''}</td>
    <td>${active ? `<button class="text-link" data-paper-cancel-cond="${esc(c.id)}">取消</button>` : `<span class="t-dim">${c.triggeredAt ? esc(timeText(c.triggeredAt)) : '--'}</span>`}</td>
  </tr>`;
}

function planRowsHtml() {
  const plans = (state.paper && state.paper.plans) || [];
  if (!plans.length) return '<tr><td colspan="6"><div class="empty small">还没有网格 / 定投计划。用下面的表单新建一个，服务端每分钟按规则自动执行。</div></td></tr>';
  return plans.map((p) => {
    const active = p.status === 'active';
    const pauseBtn = active
      ? `<button class="text-link" data-paper-plan-status="paused" data-paper-plan-id="${esc(p.id)}">暂停</button>`
      : `<button class="text-link" data-paper-plan-status="active" data-paper-plan-id="${esc(p.id)}">启用</button>`;
    const detail = p.kind === 'grid'
      ? `${nf(p.lower, 2)} ~ ${nf(p.upper, 2)} · ${nf(p.grids, 0)} 格 · 每格 ${nf(p.sharesPerGrid, 0)} 股${Number.isFinite(Number(p.gridIndex)) ? ` · 当前第 ${Number(p.gridIndex) + 1} 段` : ''}`
      : `每期 ${nf(p.amount, 0)} 元 · ${esc(FREQ_LABEL[p.freq] || p.freq)}${p.freq === 'weekly' ? `（${esc(WEEKDAY_LABEL[p.weekday] || '')}）` : ''}${p.freq === 'monthly' ? `（每月 ${nf(p.dayOfMonth, 0)} 日）` : ''} · 下次 ${esc(p.nextDateKey || '--')}`;
    const st = p.stats || {};
    const statText = Number(st.trades) > 0
      ? `买 ${nf(st.buys, 0)} / 卖 ${nf(st.sells, 0)} 笔<div class="t-sub">已实现 <span class="${toneClass(st.realized)}">${signedFmt(st.realized, 2)}</span>${Number(st.sellShares) > 0 ? ` · 卖出 ${nf(st.sellShares, 0)} 股` : ''}</div>`
      : '';
    return `<tr class="${active ? '' : 'is-dim'}">
      <td><span class="badge">${esc(PLAN_LABEL[p.kind] || p.kind)}</span></td>
      <td><span class="t-name">${esc(cleanName(p.name) || p.code || '')}</span><span class="t-sub">${esc(p.code || '')}</span></td>
      <td class="t-dim">${esc(detail)}</td>
      <td>${nf(p.runs, 0)} 次${statText ? `<div class="t-sub">${statText}</div>` : ''}${p.lastAction ? `<div class="t-sub">${esc(p.lastAction)}</div>` : ''}${p.lastError ? `<div class="t-sub tone-down">${esc(p.lastError)}</div>` : ''}</td>
      <td><span class="badge ${active ? '' : 'muted'}">${active ? '运行中' : p.status === 'paused' ? '已暂停' : '已停止'}</span></td>
      <td>${pauseBtn} <button class="text-link" data-paper-plan-del="${esc(p.id)}">删除</button></td>
    </tr>`;
  }).join('');
}

function followRowsHtml() {
  const following = (state.paper && state.paper.following) || [];
  const followers = (state.paper && state.paper.followers) || [];
  const mine = following.map((f) => `<div class="paper-follow-row"><span>跟单 <b>${esc(f.target)}</b> · 比例 ${nf(Number(f.ratio) * 100, 0)}%${f.maxShares ? ` · 单笔上限 ${nf(f.maxShares, 0)} 股` : ''}</span><button class="text-link" data-paper-unfollow="${esc(f.target)}">取消跟单</button></div>`).join('');
  const who = followers.map((f) => `<div class="paper-follow-row"><span>${esc(f.target)} 在跟你的单 · 比例 ${nf(Number(f.ratio) * 100, 0)}%</span></div>`).join('');
  return `${mine || '<p class="muted small">还没有跟单别人。跟单后，对方每笔成交会按比例复制到你的账户（只复制一层，不链式扩散）。</p>'}
    <div class="modal-section-title mt8">跟我的单（${followers.length}）</div>
    ${who || '<p class="muted small">暂时没有人在跟你的单。</p>'}`;
}

function alertRowsHtml() {
  const alerts = (state.paper && state.paper.alerts) || { enabled: false, items: [] };
  const items = (alerts.items || []).map((a) => {
    const label = a.kind === 'holdingPct' ? '持仓收益率' : a.kind === 'accountPct' ? '账户收益率' : a.kind === 'pct' ? '当日涨跌幅' : '价格';
    const opText = a.op === 'below' ? '低于' : a.kind === 'holdingPct' || a.kind === 'accountPct' || a.kind === 'pct' ? '高于' : '突破';
    return `<div class="paper-follow-row"><span>${esc(a.name || a.code || '账户')} · ${label} ${opText} ${nf(a.value, 2)}${a.kind === 'priceAbove' ? '' : '%'}</span>
      ${a.active ? `<button class="text-link" data-paper-alert-del="${esc(a.id)}">删除</button>` : '<span class="badge muted">已触发</span>'}</div>`;
  }).join('');
  return `<label class="paper-toggle"><input type="checkbox" id="paperAlertEnabled"${alerts.enabled ? ' checked' : ''}> 开启持仓条件预警（关闭页面也会每 60 秒检查，命中走推送）</label>
    ${items || '<p class="muted small">还没有预警规则：止盈/止损/持仓收益率/账户收益率都能设一条。</p>'}`;
}

/* v2.17.0：自动交易子窗口也被模拟盘 15 秒自动刷新重绘，正在填的输入框 / 下拉框
   以前会被清空。重绘前快照、重绘后还原（滚动位置 + 字段值 + 焦点）。 */
function captureAutoUi(box) {
  const scrolls = [];
  box.querySelectorAll('.table-scroll').forEach((el, i) => {
    if (el.scrollTop || el.scrollLeft) scrolls.push({ i, top: el.scrollTop, left: el.scrollLeft });
  });
  const fields = [];
  box.querySelectorAll('input[id],select[id],textarea[id]').forEach((el) => {
    const isCheck = el.type === 'checkbox' || el.type === 'radio';
    let start = null;
    let end = null;
    try { start = el.selectionStart; end = el.selectionEnd; } catch { start = null; end = null; }
    fields.push({
      id: el.id,
      value: isCheck ? '' : el.value,
      checked: isCheck ? el.checked : undefined,
      focused: document.activeElement === el,
      start,
      end,
    });
  });
  return { scrolls, fields };
}

function restoreAutoUi(box, snap) {
  if (!snap) return;
  snap.scrolls.forEach((s) => {
    const el = box.querySelectorAll('.table-scroll')[s.i];
    if (!el) return;
    el.scrollTop = s.top;
    el.scrollLeft = s.left;
  });
  let focusEl = null;
  snap.fields.forEach((f) => {
    const el = document.getElementById(f.id);
    if (!el || !box.contains(el)) return;
    if (el.tagName === 'SELECT') {
      if ([...el.options].some((o) => o.value === f.value)) el.value = f.value;
      else if (f.value && el.id.endsWith('Symbol')) el.selectedIndex = -1;
    } else {
      // v2.27.0：空值也还原，避免用户清空输入框后被默认值顶回去
      el.value = f.value;
    }
    if (f.checked !== undefined) el.checked = f.checked;
    if (f.focused) focusEl = { el, start: f.start, end: f.end };
  });
  if (focusEl) {
    try {
      focusEl.el.focus({ preventScroll: true });
      if (focusEl.start !== null && focusEl.end !== null) focusEl.el.setSelectionRange(focusEl.start, focusEl.end);
    } catch { /* 部分 input 类型不支持 selection API */ }
  }
}

// 先恢复输入，再同步依赖其他字段的控件与预览，避免刷新后把买单显示为卖单。
function bindAutoPreview(box) {
  const form = $('#paperCondForm', box);
  if (form) {
    const kind = $('#paperCondKind', form);
    const side = $('#paperCondSide', form);
    const threshold = $('#paperCondValue', form);
    const sync = () => {
      const price = ['priceBelow', 'priceAbove'].includes(kind.value);
      side.disabled = !price;
      if (!price) side.value = 'sell';
      side.parentElement.classList.toggle('is-disabled', !price);
      threshold.previousElementSibling.textContent = price ? '触发价（元）' : '触发值（%）';
      threshold.step = price ? '0.001' : '0.01';
      threshold.placeholder = price ? '输入价格' : '例如 8 表示 8%';
      const shares = $('#paperCondShares', form).value;
      const unit = Number(shares) ? nf(shares, 0) + ' 股' : side.value === 'sell' ? '全部可卖股数' : '全部可用资金';
      const name = $('#paperCondSymbol', form).selectedOptions[0]?.dataset.name || '';
      $('.paper-auto-preview', form).textContent = threshold.value && name && shares !== ''
        ? name + ' · ' + conditionText({ kind: kind.value, value: threshold.value }) + ' 时' + (side.value === 'sell' ? '卖出' : '买入') + ' · ' + unit
        : '选择触发条件并填写数值，股数填 0 表示全部';
    };
    kind.addEventListener('change', () => {
      side.value = kind.value === 'priceBelow' ? 'buy' : 'sell';
      threshold.value = '';
      sync();
    });
    form.addEventListener('input', sync);
    form.addEventListener('change', sync);
    sync();
  }
  const grid = $('#paperGridForm', box);
  if (!grid) return;
  const choose = (key) => {
    box.dataset.createPlan = key;
    $$('[data-create]', box).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.create === key)));
  };
  choose(box.dataset.createPlan || 'grid');
  $$('[data-create]', box).forEach((b) => b.addEventListener('click', () => choose(b.dataset.create)));
  const syncGrid = () => {
    const lo = Number($('#paperGridLower').value);
    const hi = Number($('#paperGridUpper').value);
    const n = Number($('#paperGridGrids').value);
    const initial = Number($('#paperGridBase').value) * Number($('#paperGridShares').value);
    $('.paper-auto-preview', grid).textContent = lo > 0 && hi > lo && n >= 2
      ? '每格价差约 ' + nf((hi - lo) / n, 3) + ' 元 · ' + (initial > 0 ? '计划建仓 ' + nf(initial, 0) + ' 股' : '仅记录初始位置')
      : '输入价格上下界，查看网格间距';
  };
  grid.addEventListener('input', syncGrid);
  syncGrid();
  const freq = $('#paperDcaFreq');
  const day = $('#paperDcaDay');
  const syncSchedule = () => {
    const weekly = freq.value === 'weekly';
    day.parentElement.hidden = day.disabled = freq.value === 'daily';
    day.max = weekly ? '5' : '28';
    day.required = !day.disabled;
    day.previousElementSibling.textContent = weekly ? '星期（1 至 5）' : '每月几号（1 至 28）';
    const schedule = weekly ? WEEKDAY_LABEL[Number(day.value)] : '每月 ' + day.value + ' 日';
    $('.paper-auto-preview', $('#paperDcaForm')).textContent = day.disabled ? '每个交易日执行' :
      day.validity.valid && schedule ? schedule + '执行，休市顺延' : '请检查执行日期';
  };
  freq.addEventListener('change', syncSchedule);
  day.addEventListener('input', syncSchedule);
  syncSchedule();
}

export function renderPaperAuto(opts = {}) {
  const box = $('#paperAutoBody');
  if (!box) return;
  const snap = captureAutoUi(box);
  try {
    renderPaperAutoInner(opts);
  } finally {
    const next = $('#paperAutoBody');
    if (next) {
      restoreAutoUi(next, snap);
      bindAutoPreview(next);
    }
  }
}

function renderPaperAutoInner(opts = {}) {
  const box = $('#paperAutoBody');
  if (!box) return;
  const tab = ['condition', 'plan', 'follow', 'alert'].includes(state.paperAutoTab) ? state.paperAutoTab : 'condition';
  const seg = $('#paperAutoSeg');
  if (seg) [...seg.querySelectorAll('[data-paper-auto-tab]')].forEach((b) => {
    b.classList.toggle('is-active', b.dataset.paperAutoTab === tab);
    b.setAttribute('aria-selected', String(b.dataset.paperAutoTab === tab));
  });
  const conditions = (state.paper && state.paper.conditions) || [];
  const positions = (state.paper && state.paper.positions) || [];
  if (!state.paper) { box.innerHTML = '<div class="empty">加载中…</div>'; return; }

  if (tab === 'condition') {
    box.innerHTML = `
      <p class="note-tip muted small">${hintIcon('止盈 / 止损 / 移动止损按「持仓收益率」或「距峰值回撤」触发；价格条件按现价触发，可以选买入（跌到某价建仓）或卖出（涨到某价减仓）。命中后按市价成交（0 股 = 可用全部），服务端每分钟检查一次。', '条件单说明')}<span class="hint-label">条件单说明</span></p>
      <div class="paper-export-row"><button class="text-link" type="button" data-paper-export="conditions">导出条件单 CSV</button></div>
      <div class="table-scroll"><table class="table paper-cond-table">
        <thead><tr><th>标的</th><th>条件</th><th>动作</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${conditions.map(conditionRow).join('') || '<tr><td colspan="5"><div class="empty small">还没有条件单。先在持仓里选一只，再填止盈/止损或价格条件。</div></td></tr>'}</tbody>
      </table></div>
      <form class="paper-auto-form mt12" id="paperCondForm" autocomplete="off">
        <label class="input-wrap"><span>标的</span><select id="paperCondSymbol">${holdingOptions() || '<option value="">先买入一只股票</option>'}</select></label>
        <label class="input-wrap"><span>条件</span><select id="paperCondKind">
          <option value="takeProfit">止盈（浮盈 ≥ X%）</option>
          <option value="stopLoss">止损（浮亏 ≥ X%）</option>
          <option value="trailingStop">移动止损（距峰值回撤 ≥ X%）</option>
          <option value="priceAbove">价格 ≥ X 元</option>
          <option value="priceBelow">价格 ≤ X 元</option>
        </select></label>
        <label class="input-wrap"><span>方向</span><select id="paperCondSide">
          <option value="sell">卖出</option>
          <option value="buy">买入</option>
        </select></label>
        <label class="input-wrap"><span>触发值</span><input id="paperCondValue" type="number" min="0" step="0.01" inputmode="decimal" placeholder="如 8（% ）或 1500（元）"></label>
        <label class="input-wrap"><span>股数（0=全部）</span><input id="paperCondShares" required type="number" min="0" step="1" inputmode="numeric" value="0"></label>
        <output class="paper-auto-preview"></output><button class="btn small primary" type="submit">新增条件单</button>
      </form>`;
    $$('[data-paper-cancel-cond]', box).forEach((btn) => btn.addEventListener('click', async () => {
      if (!window.confirm('确认取消这条条件单？')) return;
      btn.disabled = true;
      try {
        await apiPost('/api/paper/condition/cancel', { id: btn.dataset.paperCancelCond });
        toast('条件单已取消', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`取消失败：${err.message}`, 'err'); btn.disabled = false; }
    }));
    $$('[data-paper-export]', box).forEach((btn) => btn.addEventListener('click', () => {
      downloadPaperCsv(btn.dataset.paperExport, btn.dataset.paperExport === 'conditions' ? '条件单' : '成交');
    }));
    const form = $('#paperCondForm');
    if (form) form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const symbol = $('#paperCondSymbol');
      const opt = symbol && symbol.selectedOptions ? symbol.selectedOptions[0] : null;
      const secid = symbol ? symbol.value : '';
      if (!secid) { toast('先选一个持仓标的', 'warn'); return; }
      const kind = $('#paperCondKind').value;
      const body = {
        secid,
        code: opt ? opt.dataset.code || '' : '',
        name: opt ? opt.dataset.name || '' : '',
        kind,
        value: Number($('#paperCondValue').value),
        shares: Number($('#paperCondShares').value),
        side: ['takeProfit', 'stopLoss', 'trailingStop'].includes(kind)
          ? 'sell'
          : ($('#paperCondSide') && $('#paperCondSide').value === 'buy' ? 'buy' : 'sell'),
      };
      if (!(body.value > 0)) { toast('触发值必须大于 0（止盈 / 止损填百分数，如 8 表示 8%）', 'warn'); return; }
      if ($('#paperCondShares').value === '') { toast('请填写股数', 'warn'); return; }
      if (!body.shares && !window.confirm('将使用' + (body.side === 'buy' ? '全部可用资金买入' : '全部可卖股数卖出') + body.name + '，确认创建条件单？')) return;
      if (!guardSubmit('condition')) return;
      try {
        await apiPost('/api/paper/condition', body);
        toast('条件单已保存', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`保存失败：${err.message}`, 'err'); } finally { releaseSubmit('condition'); }
    });
    return;
  }

  if (tab === 'plan') {
    box.innerHTML = `
      <p class="note-tip muted small">${hintIcon('网格：价格每跌一格买「每格股数」，每涨一格卖同样股数（一次 tick 只走一格）；定投：按周期买入固定金额，跳过周末。', '网格 / 定投说明')}<span class="hint-label">网格 / 定投说明</span></p>
      <div class="table-scroll tall-table"><table class="table paper-plan-table">
        <thead><tr><th>类型</th><th>标的</th><th>规则</th><th>已执行</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>${planRowsHtml()}</tbody>
      </table></div>
      <div class="paper-plan-choice" role="group" aria-label="新建计划"><button type="button" data-create="grid">新建网格</button><button type="button" data-create="dca">新建定投</button></div>
      <div class="paper-auto-grid mt12">
        <form class="paper-auto-form" id="paperGridForm" autocomplete="off">
          <div class="modal-section-title">新建网格</div>
          <label class="input-wrap"><span>标的</span><select id="paperGridSymbol">${holdingOptions() || '<option value="">先买入一只股票</option>'}</select></label>
          <label class="input-wrap"><span>下界</span><input id="paperGridLower" type="number" min="0" step="0.001" inputmode="decimal" placeholder="如 10"></label>
          <label class="input-wrap"><span>上界</span><input id="paperGridUpper" type="number" min="0" step="0.001" inputmode="decimal" placeholder="如 20"></label>
          <label class="input-wrap"><span>格数</span><input id="paperGridGrids" type="number" min="2" max="30" step="1" inputmode="numeric" value="6"></label>
          <label class="input-wrap"><span>每格股数</span><input id="paperGridShares" type="number" min="100" step="100" inputmode="numeric" value="100"></label>
          <label class="input-wrap"><span>建底仓份数（0=只记位置）</span><input id="paperGridBase" type="number" min="0" max="30" step="1" inputmode="numeric" value="0"></label>
          <output class="paper-auto-preview"></output><button class="btn small primary" type="submit">创建网格</button>
        </form>
        <form class="paper-auto-form" id="paperDcaForm" autocomplete="off">
          <div class="modal-section-title">新建定投</div>
          <label class="input-wrap"><span>标的</span><select id="paperDcaSymbol">${holdingOptions() || '<option value="">先买入一只股票</option>'}</select></label>
          <label class="input-wrap"><span>每期金额（元，≥1000）</span><input id="paperDcaAmount" type="number" min="1000" step="1000" inputmode="numeric" value="5000"></label>
          <label class="input-wrap"><span>周期</span><select id="paperDcaFreq">
            <option value="weekly">每周</option>
            <option value="monthly">每月</option>
            <option value="daily">每个交易日</option>
          </select></label>
          <label class="input-wrap"><span>周几 / 每月几号</span><input id="paperDcaDay" type="number" min="1" max="28" step="1" inputmode="numeric" value="1"></label>
          <output class="paper-auto-preview"></output><button class="btn small primary" type="submit">创建定投</button>
        </form>
      </div>`;
    $$('[data-paper-plan-status]', box).forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await apiPost('/api/paper/plan/update', { id: btn.dataset.paperPlanId, status: btn.dataset.paperPlanStatus });
        toast(btn.dataset.paperPlanStatus === 'active' ? '计划已启用' : '计划已暂停', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`操作失败：${err.message}`, 'err'); btn.disabled = false; }
    }));
    $$('[data-paper-plan-del]', box).forEach((btn) => btn.addEventListener('click', async () => {
      if (!window.confirm('确定删除这个计划？已经成交的部分不受影响。')) return;
      btn.disabled = true;
      try {
        await apiPost('/api/paper/plan/delete', { id: btn.dataset.paperPlanDel });
        toast('计划已删除', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`删除失败：${err.message}`, 'err'); btn.disabled = false; }
    }));
    const gridForm = $('#paperGridForm');
    if (gridForm) gridForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const sel = $('#paperGridSymbol');
      const opt = sel && sel.selectedOptions ? sel.selectedOptions[0] : null;
      const body = {
        kind: 'grid',
        secid: sel ? sel.value : '',
        code: opt ? opt.dataset.code || '' : '',
        name: opt ? opt.dataset.name || '' : '',
        lower: Number($('#paperGridLower').value),
        upper: Number($('#paperGridUpper').value),
        grids: Number($('#paperGridGrids').value),
        sharesPerGrid: Number($('#paperGridShares').value),
        baseLots: Number(($('#paperGridBase') || {}).value) || 0,
      };
      if (!body.secid) { toast('先选一个持仓标的', 'warn'); return; }
      if (!(body.lower > 0) || !(body.upper > body.lower)) { toast('下界必须小于上界', 'warn'); return; }
      if (!(body.sharesPerGrid > 0)) { toast('每格股数必须大于 0', 'warn'); return; }
      // v2.24.0：现价不在区间内时先提示（网格会从区间外的位置起算，第一次触及边界才动作）
      const pos = ((state.paper && state.paper.positions) || []).find((x) => x.secid === body.secid);
      const cur = pos ? Number(pos.price) : 0;
      if (cur > 0 && (cur < body.lower || cur > body.upper)) {
        const tip = cur < body.lower
          ? `现价 ${nf(cur, 3)} 低于下界 ${nf(body.lower, 3)}：网格会先记位置，回到区间内才按格买卖`
          : `现价 ${nf(cur, 3)} 高于上界 ${nf(body.upper, 3)}：网格会先记位置，回到区间内才按格买卖`;
        toast(tip, 'warn', 6500);
      }
      if (body.baseLots > 0 && !window.confirm('首次执行计划买入 ' + body.name + ' ' + nf(body.baseLots * body.sharesPerGrid, 0) + ' 股，确认创建网格？')) return;
      if (!guardSubmit('grid')) return;
      try {
        await apiPost('/api/paper/plan', body);
        toast('网格已创建', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`创建失败：${err.message}`, 'err'); } finally { releaseSubmit('grid'); }
    });
    const dcaForm = $('#paperDcaForm');
    if (dcaForm) dcaForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const sel = $('#paperDcaSymbol');
      const opt = sel && sel.selectedOptions ? sel.selectedOptions[0] : null;
      const freq = $('#paperDcaFreq').value;
      const day = Number($('#paperDcaDay').value);
      const body = {
        kind: 'dca',
        secid: sel ? sel.value : '',
        code: opt ? opt.dataset.code || '' : '',
        name: opt ? opt.dataset.name || '' : '',
        amount: Number($('#paperDcaAmount').value),
        freq,
        weekday: freq === 'weekly' ? Math.max(1, Math.min(5, day)) : 1,
        dayOfMonth: freq === 'monthly' ? Math.max(1, Math.min(28, day)) : 1,
      };
      if (!body.secid) { toast('先选一个持仓标的', 'warn'); return; }
      if (!(body.amount >= 1000)) { toast('每期金额至少 1000 元', 'warn'); return; }
      if (freq !== 'daily' && (!Number.isInteger(day) || day < 1 || day > (freq === 'weekly' ? 5 : 28))) { toast('请检查执行日期', 'warn'); return; }
      if (!guardSubmit('dca')) return;
      try {
        await apiPost('/api/paper/plan', body);
        toast('定投已创建', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`创建失败：${err.message}`, 'err'); } finally { releaseSubmit('dca'); }
    });
    return;
  }

  if (tab === 'follow') {
    const allowFollow = state.paper.allowFollow !== false;
    box.innerHTML = `
      <p class="note-tip muted small">${hintIcon('跟单只复制「一层」：你跟的人成交后，按比例给你买/卖同样的标的（整手取整）；对方关闭跟单或你资金不足时，那一笔自动跳过。', '跟单说明')}<span class="hint-label">跟单说明</span></p>
      ${followRowsHtml()}
      <div class="paper-auto-grid mt12">
        <form class="paper-auto-form" id="paperFollowForm" autocomplete="off">
          <div class="modal-section-title">跟单别人</div>
          <label class="input-wrap"><span>用户名</span><input id="paperFollowName" type="text" maxlength="40" placeholder="排行榜里的用户名"></label>
          <label class="input-wrap"><span>复制比例</span><select id="paperFollowRatio">
            <option value="0.5">50%</option>
            <option value="1">100%</option>
            <option value="0.3">30%</option>
            <option value="0.2">20%</option>
          </select></label>
          <label class="input-wrap"><span>单笔股数上限（0=不限）</span><input id="paperFollowMax" type="number" min="0" step="100" inputmode="numeric" value="0"></label>
          <button class="btn small primary" type="submit">开始跟单</button>
        </form>
        <div class="paper-auto-form">
          <div class="modal-section-title">我的跟单权限</div>
          <label class="paper-toggle"><input type="checkbox" id="paperAllowFollow"${allowFollow ? ' checked' : ''}> 允许别人跟我的单</label>
          <p class="muted small mt8">关掉后，别人不能再新增跟单；已经跟单的人自动跳过你的新成交。</p>
        </div>
      </div>`;
    $$('[data-paper-unfollow]', box).forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await apiPost('/api/paper/unfollow', { username: btn.dataset.paperUnfollow });
        toast('已取消跟单', 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`取消失败：${err.message}`, 'err'); btn.disabled = false; }
    }));
    const followForm = $('#paperFollowForm');
    if (followForm) followForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const name = ($('#paperFollowName').value || '').trim();
      if (!name) { toast('输入要跟单的用户名', 'warn'); return; }
      if (!guardSubmit('follow')) return;
      try {
        await apiPost('/api/paper/follow', {
          username: name,
          ratio: Number($('#paperFollowRatio').value),
          maxShares: Number($('#paperFollowMax').value) || 0,
        });
        toast(`已开始跟单 ${name}`, 'ok');
        if (opts.reload) opts.reload();
      } catch (err) { toast(`跟单失败：${err.message}`, 'err'); } finally { releaseSubmit('follow'); }
    });
    const allow = $('#paperAllowFollow');
    if (allow) allow.addEventListener('change', async () => {
      try {
        await apiPost('/api/paper/follow/allow', { allow: allow.checked });
        toast(allow.checked ? '已允许别人跟单' : '已关闭跟单', 'ok');
      } catch (err) { toast(`设置失败：${err.message}`, 'err'); allow.checked = !allow.checked; }
    });
    return;
  }

  // tab === 'alert'
  box.innerHTML = `
    <p class="note-tip muted small">${hintIcon('持仓条件预警复用自选股预警的规则与推送通道：可以按「持仓收益率」「账户收益率」「当日涨跌幅」「价格」设阈值，命中后推送并自动失效（可重复添加）。', '持仓预警说明')}<span class="hint-label">持仓预警说明</span></p>
    ${alertRowsHtml()}
    ${state.paper.alerts && state.paper.alerts.enabled ? `
    <form class="paper-auto-form mt12" id="paperAlertForm" autocomplete="off">
      <label class="input-wrap"><span>标的</span><select id="paperAlertSymbol">${holdingOptions() || '<option value="">先买入一只股票</option>'}</select></label>
      <label class="input-wrap"><span>类型</span><select id="paperAlertKind">
        <option value="holdingPct">持仓收益率（%）</option>
        <option value="accountPct">账户累计收益率（%）</option>
        <option value="pct">当日涨跌幅（%）</option>
        <option value="price">价格（元）</option>
      </select></label>
      <label class="input-wrap"><span>方向</span><select id="paperAlertOp">
        <option value="above">高于 / 突破</option>
        <option value="below">低于 / 跌破</option>
      </select></label>
      <label class="input-wrap"><span>阈值</span><input id="paperAlertValue" type="number" step="0.01" inputmode="decimal" placeholder="如 8 或 -5"></label>
      <button class="btn small primary" type="submit">新增预警</button>
    </form>` : '<p class="muted small">先勾上上面的开关，才能新增预警规则。</p>'}`;

  const enable = $('#paperAlertEnabled');
  if (enable) enable.addEventListener('change', async () => {
    try {
      const cur = (state.paper.alerts && state.paper.alerts.items) || [];
      await apiPost('/api/paper/alerts', { enabled: enable.checked, items: cur });
      if (opts.reload) opts.reload();
    } catch (err) { toast(`设置失败：${err.message}`, 'err'); enable.checked = !enable.checked; }
  });
  $$('[data-paper-alert-del]', box).forEach((btn) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const cur = ((state.paper.alerts && state.paper.alerts.items) || []).filter((a) => String(a.id) !== btn.dataset.paperAlertDel);
      await apiPost('/api/paper/alerts', { enabled: true, items: cur });
      toast('预警已删除', 'ok');
      if (opts.reload) opts.reload();
    } catch (err) { toast(`删除失败：${err.message}`, 'err'); btn.disabled = false; }
  }));
  const alertForm = $('#paperAlertForm');
  if (alertForm) alertForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const sel = $('#paperAlertSymbol');
    const opt = sel && sel.selectedOptions ? sel.selectedOptions[0] : null;
    const kind = $('#paperAlertKind').value;
    const value = Number($('#paperAlertValue').value);
    if (!(value > 0)) { toast('阈值必须大于 0（低于方向会自动取负判断）', 'warn'); return; }
    if (kind !== 'accountPct' && !(sel && sel.value)) { toast('先选一个持仓标的', 'warn'); return; }
    const items = ((state.paper.alerts && state.paper.alerts.items) || []).concat([{
      id: `pa-${Date.now()}-${Math.floor(Math.random() * 999)}`,
      secid: kind === 'accountPct' ? '' : sel.value,
      code: opt ? opt.dataset.code || '' : '',
      name: opt ? opt.dataset.name || '' : '',
      kind,
      op: $('#paperAlertOp').value,
      value,
    }]);
    if (!guardSubmit('alert')) return;
    try {
      await apiPost('/api/paper/alerts', { enabled: true, items });
      toast('预警已保存', 'ok');
      if (opts.reload) opts.reload();
    } catch (err) { toast(`保存失败：${err.message}`, 'err'); } finally { releaseSubmit('alert'); }
  });
}

/* ---------------- 复盘报告 ---------------- */

function reviewCard(label, main, sub = '', tone = '') {
  return `<div class="summary-card"><div class="sc-label">${esc(label)}</div><div class="sc-value ${tone}">${main}</div><div class="sc-sub">${esc(sub)}</div></div>`;
}

export function renderPaperReview() {
  // v2.30.0：同上
  beginPageScrollPin();
  try {
    renderPaperReviewInner();
  } finally {
    endPageScrollPin();
  }
}

function renderAttribution(data, mode) {
  const panel = $('#paperAttribution');
  if (!panel || !data) return;
  const rows = mode === 'bySymbol' ? data.bySymbol : data.bySource;
  panel.dataset.mode = mode;
  $$('[data-attribute]', panel).forEach((btn) => btn.setAttribute('aria-pressed', String(btn.dataset.attribute === mode)));
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.net)));
  $('.paper-attribution-list', panel).innerHTML = rows.map((r) => {
    const label = mode === 'bySymbol' ? cleanName(r.name) || r.secid : paperSourceName(r.source);
    const rate = r.sells ? '胜率 ' + nf(r.winRate, 1) + '%' : '暂无已结算卖出';
    return `<div class="paper-contribution">
      <div><b>${esc(label)}</b><b class="${toneClass(r.net)}">${r.sells ? signedFmt(r.net, 2) : '--'}</b></div>
      <div class="paper-net-bar"><i class="${toneClass(r.net)}" style="width:${Math.abs(r.net) * 100 / max}%"></i></div>
      <div class="muted small"><span>${r.sells} 笔结算 · ${rate}</span><span>费用 ${nf(r.fees, 2)}</span></div>
    </div>`;
  }).join('');
}

function attributionHtml(b) {
  if (!b) return '';
  return `<section class="paper-insights" id="paperAttribution">
    <h3>已实现盈亏归因 <small>元</small></h3>
    <div class="paper-plan-choice" role="group" aria-label="分析维度">
      <button type="button" data-attribute="bySource">按成交来源</button>
      <button type="button" data-attribute="bySymbol">按股票</button>
    </div>
    <div class="paper-attribution-list"></div>
    <p class="muted small">按卖出成交归因，盈亏已扣费。费用含买卖两侧，仅列有记录的金额。${b.unknown ? ` ${b.unknown} 笔卖出缺结算金额，未计入胜率。` : ''}${b.unknownFees ? ` ${b.unknownFees} 笔费用缺失。` : ''}</p>
    <h3>操作质量</h3>
    <div class="paper-quality">
      <span>卖出平均净盈亏<b class="${toneClass(b.meanNet)}">${signedFmt(b.meanNet, 2)}</b></span>
      <span>最长连续亏损<b>${b.maxLossStreak} 笔</b></span>
      <span>每万元成交费用<b>${nf(b.feePer10k, 2)}</b></span>
    </div>
    <p class="muted small">${esc(b.first)} 至 ${esc(b.last)} · 按已结算卖出顺序统计连亏，买入不打断。${b.limited ? '仅分析最近保留的成交。' : ''}</p>
  </section>`;
}

function renderPaperReviewInner() {
  const box = $('#paperReviewBody');
  if (!box) return;
  // v2.27.0：复盘表每 15 秒重绘一次，滚动位置要保住
  const snap = captureAutoUi(box);
  const meta = $('#paperReviewMeta');
  const note = $('#paperReviewNote');
  const mode = $('#paperAttribution')?.dataset.mode || 'bySource';
  const data = state.paperReview;
  const paper = state.paper;
  if (!paper) { box.innerHTML = '<div class="empty">加载中…</div>'; return; }
  if (!data) {
    box.innerHTML = '<div class="empty">正在生成复盘报告…</div>';
    if (meta) meta.textContent = '统计中';
    return;
  }
  if (data.error) {
    box.innerHTML = `<div class="empty">复盘报告加载失败：${esc(data.error)}</div>`;
    if (meta) meta.textContent = '加载失败';
    return;
  }
  if (!data.trades) {
    box.innerHTML = '<div class="empty">还没有成交，无法统计胜率与盈亏比。先做几笔模拟交易再来看。</div>';
    if (meta) meta.textContent = '没有成交';
    if (note) setNoteTip(note, '胜率 = 盈利的卖出笔数 / 有结算金额的卖出笔数；盈亏比 = 平均盈利单 / 平均亏损单（亏损取绝对值）。');
    return;
  }
  const winRate = isNum(data.winRate) ? `${nf(data.winRate, 1)}%` : '--';
  const pf = isNum(data.profitFactor) ? nf(data.profitFactor, 2) : '--';
  const payoff = isNum(data.payoffRatio) ? nf(data.payoffRatio, 2) : '--';
  const mdd = isNum(data.mdd) ? `-${nf(data.mdd, 2)}%` : '--';
  const topW = isNum(data.topWeight) ? `${nf(data.topWeight, 1)}%` : '--';
  const toneWin = !isNum(data.winRate) ? 'muted' : Number(data.winRate) >= 50 ? 'tone-up' : 'tone-down';
  const tonePf = Number(data.profitFactor) >= 1 ? 'tone-up' : Number(data.profitFactor) > 0 ? 'tone-down' : 'muted';
  // v2.24.0：跑赢大盘了吗（指数区间涨跌 + 超额收益）
  const basis = data.basis && Array.isArray(data.basis.items) ? data.basis : null;
  const basisRows = basis ? basis.items.map((b) => `<tr>
      <td>${esc(b.name)}</td>
      <td>${pctCell(b.pct)}</td>
      <td class="${toneClass(b.excessPct)}">${isNum(b.excessPct) ? `${Number(b.excessPct) >= 0 ? '+' : ''}${nf(b.excessPct, 2)}%` : '--'}</td>
      <td class="t-dim">${esc(b.baseDate)} → ${esc(b.lastDate)}</td>
    </tr>`).join('') : '';
  const signals = Array.isArray(data.signalStats) ? data.signalStats.filter((s) => s.trades > 0) : [];
  const signalRows = signals.map((s) => `<tr>
      <td>${esc(s.rating)}</td>
      <td>${nf(s.trades, 0)}${isNum(s.avgScore) ? `<div class="t-sub">均分 ${nf(s.avgScore, 0)}</div>` : ''}</td>
      <td>${nf(s.buys, 0)} / ${nf(s.sells, 0)}</td>
      <td class="${toneClass(s.realized)}">${signedFmt(s.realized, 2)}</td>
      <td>${isNum(s.winRate) ? `${nf(s.winRate, 1)}%` : '--'}</td>
    </tr>`).join('');
  box.innerHTML = `<div class="paper-export-row"><button class="text-link" type="button" data-paper-export="trades">导出成交 CSV</button></div>
    <div class="fund-summary-grid">
      ${reviewCard('胜率', winRate, `${nf(data.winCount, 0)} 胜 / ${nf(data.sells, 0)} 笔卖出`, toneWin)}
      ${reviewCard('盈亏比', payoff, `平均盈 ${nf(data.avgWin, 2)} / 平均亏 ${nf(data.avgLoss, 2)}`, isNum(data.payoffRatio) && data.payoffRatio >= 1 ? 'tone-up' : 'tone-down')}
      ${reviewCard('利润因子', pf, `总盈利 / 总亏损`, tonePf)}
      ${reviewCard('最大回撤', mdd, data.mddFrom ? `${esc(data.mddFrom)} → ${esc(data.mddTo || '')}` : '快照不足')}
      ${reviewCard('集中度', topW, data.topName ? `最大持仓：${esc(cleanName(data.topName))}` : '空仓 / 全现金')}
      ${reviewCard('交易笔数', `${nf(data.trades, 0)}`, `买 ${nf(data.buys, 0)} / 卖 ${nf(data.sells, 0)}${isNum(data.avgHoldDays) ? ` · 平均持有 ${nf(data.avgHoldDays, 1)} 天` : ''}`)}
    </div>
    ${attributionHtml(data.breakdown)}
    <div class="table-scroll mt12"><table class="table paper-review-table">
      <thead><tr><th>指标</th><th>数值</th><th>说明</th></tr></thead>
      <tbody>
        <tr><td>累计已实现（卖出落袋）</td><td class="${toneClass(data.realizedTotal)}">${signedFmt(data.realizedTotal, 2)}</td><td class="t-dim">只算卖出，不含持仓浮盈</td></tr>
        <tr><td>账户累计收益率</td><td>${pctCell(data.totalPct)}</td><td class="t-dim">= 累计盈亏 / 本金（含追加资金）</td></tr>
        <tr><td>今日 / 本周 / 本月 / 今年</td><td>${pctCell(data.todayPct)} / ${pctCell(data.weekPct)} / ${pctCell(data.monthPct)} / ${pctCell(data.yearPct)}</td><td class="t-dim">按日终总资产，入金不算收益</td></tr>
        <tr><td>赫芬达尔集中度（HHI）</td><td>${isNum(data.hhi) ? nf(data.hhi, 3) : '--'}</td><td class="t-dim">1 = 全现金或单一持仓；越小越分散</td></tr>
        <tr><td>最好的一笔</td><td class="${toneClass(data.bestTrade && data.bestTrade.realized)}">${data.bestTrade ? `${signedFmt(data.bestTrade.realized, 2)} · ${esc(cleanName(data.bestTrade.name) || data.bestTrade.code || '')}` : '--'}</td><td class="t-dim">${data.bestTrade && data.bestTrade.at ? esc(timeText(data.bestTrade.at)) : ''}</td></tr>
        <tr><td>最差的一笔</td><td class="${toneClass(data.worstTrade && data.worstTrade.realized)}">${data.worstTrade ? `${signedFmt(data.worstTrade.realized, 2)} · ${esc(cleanName(data.worstTrade.name) || data.worstTrade.code || '')}` : '--'}</td><td class="t-dim">${data.worstTrade && data.worstTrade.at ? esc(timeText(data.worstTrade.at)) : ''}</td></tr>
      </tbody>
    </table></div>
    ${basisRows ? `<div class="modal-section-title mt12">跑赢大盘了吗（${esc(basis.fromDate)} 起）</div>
    <div class="table-scroll"><table class="table paper-review-table">
      <thead><tr><th>指数</th><th>同期涨跌</th><th>你的超额</th><th>区间</th></tr></thead>
      <tbody>${basisRows}</tbody>
    </table></div>` : ''}
    ${signalRows ? `<div class="modal-section-title mt12">按成交时的大盘评级复盘</div>
    <div class="table-scroll"><table class="table paper-review-table">
      <thead><tr><th>当时评级</th><th>成交笔数</th><th>买 / 卖</th><th>已实现</th><th>胜率</th></tr></thead>
      <tbody>${signalRows}</tbody>
    </table></div>` : ''}`;
  $$('[data-paper-export]', box).forEach((btn) => btn.addEventListener('click', () => {
    downloadPaperCsv(btn.dataset.paperExport, '成交');
  }));
  if (data.breakdown) {
    renderAttribution(data.breakdown, mode);
    $$('[data-attribute]', box).forEach((b) => b.addEventListener('click', () => renderAttribution(data.breakdown, b.dataset.attribute)));
  }
  if (meta) meta.textContent = `共 ${nf(data.trades, 0)} 笔成交 · 权益快照 ${nf(data.equityDays, 0)} 天`;
  if (note) {
    setNoteTip(note, '胜率 = 盈利的卖出笔数 / 有结算金额的卖出笔数；盈亏比 = 平均盈利单 / 平均亏损单（亏损取绝对值）；利润因子 = 总盈利 / 总亏损；最大回撤按「剔除入金后」的日终权益曲线算；集中度 = 单一最大持仓市值 / 总资产。');
  }
  restoreAutoUi(box, snap);
}
