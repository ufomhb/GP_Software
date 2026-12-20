/* 沪深指数和个股共用的图表操作。只维护当前图表的视窗，不修改原始行情。 */
import { esc, pctFmt } from './util.js?v=2.50.0';

export function selectButton(group, selected) {
  if (!group) return;
  for (const btn of group.querySelectorAll('button')) {
    const active = btn === selected;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}

// 取共同起止日，保留区间中的缺口。停牌或缺失的收盘价不能算成 0%。
export function compareReturns(items, days) {
  const series = [];
  for (const item of items) {
    const points = new Map();
    for (const row of item?.data || []) {
      if (!Array.isArray(row)) continue;
      const [d, close] = row;
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(close) && close > 0) points.set(d, close);
    }
    if (points.size >= 2) series.push({ item, points });
  }
  if (series.length < 2) return [];
  const dates = [...new Set(series.flatMap(s => [...s.points.keys()]))].sort();
  const shared = d => series.every(s => s.points.has(d));
  const end = dates.findLastIndex(shared);
  // 与多周期表一致，N 日收益需要 N+1 个收盘点。遇到端点缺报则缩短至实际共同区间。
  const start = dates.findIndex((d, i) => i >= end - days && shared(d));
  if (start < 0 || start >= end) return [];
  const range = dates.slice(start, end + 1);
  return series.map(({ item, points }) => {
    const base = points.get(range[0]);
    const data = range.map(d => [d, points.has(d) ? (points.get(d) / base - 1) * 100 : null]);
    return { name:item.name, secid:item.secid, changePct:data.at(-1)[1], data };
  });
}

export function compareLegend(series, hidden) {
  return series.map(s =>
    '<button type="button" data-series-id="' + esc(s.secid) + '" aria-pressed="' + !hidden.has(s.secid) +
    '" style="--series-color:' + s.color + '"><i></i>' + esc(s.name) +
    ' <b>' + pctFmt(s.changePct) + '</b></button>').join('');
}

export function initialWindow(dates, width, saved) {
  const last = dates.length - 1;
  // 紧贴右端的视窗跟随新 K 线。向前翻看的历史区间则按日期定位。
  if (Number.isInteger(saved?.followBars) && saved.followBars >= 0) {
    const count = saved.followBars || dates.length;
    return { start: Math.max(0, dates.length - count), end: last };
  }
  const start = saved ? dates.indexOf(saved.startValue) : -1;
  const end = saved ? dates.indexOf(saved.endValue) : -1;
  if (start >= 0 && end > start) return { start, end };
  const count = width && width < 560 ? 60 : 120;
  return { start:Math.max(0, last - count + 1), end:last };
}

// ECharts 的 startValue 在初始化时可能是日期，拖动滑块后可能是下标。
export function readWindow(dates, zoom) {
  const last = dates.length - 1;
  const index = (v, percent) => {
    const i = Number.isInteger(v) ? v : dates.indexOf(v);
    return i >= 0 && i <= last ? i : Math.max(0, Math.min(last, Math.round(percent / 100 * last)));
  };
  return { start:index(zoom.startValue, zoom.start ?? 0), end:index(zoom.endValue, zoom.end ?? 100) };
}

export function bindWindow(el, chart, dates, rememberWindow) {
  const row = el.closest('.quote-workbench')?.querySelector('.plot-range');
  if (!row || !chart || dates.length < 2) return;
  const n = dates.length;
  row.hidden = false;
  row.innerHTML = row.hasAttribute('data-period-window')
    ? '<button type="button" class="text-link" data-bars="0">恢复区间</button><span class="chart-caption"></span>'
    : '<div role="group" class="seg" aria-label="显示最近多少根 K 线">' +
    [30,60,120,0].filter(count => count < n).map(count =>
      '<button type="button" data-bars="' + count + '">' + (count ? count + '根' : '全部') + '</button>'
    ).join('') + '</div><span class="chart-caption"></span>';
  const compact = el.closest('.quote-workbench')?.querySelector('#stockWindow');
  if (compact) {
    compact.hidden = false;
    compact.innerHTML = '<option value="" disabled>区间</option>' + Array.from(row.querySelectorAll('[data-bars]'),
      btn => '<option value="' + btn.dataset.bars + '">' + btn.textContent + '</option>').join('');
    compact.onchange = () => row.querySelector('[data-bars="' + compact.value + '"]')?.click();
  }
  function update(changed) {
    const dz = chart.getOption().dataZoom?.[0];
    if (!dz) return;
    const {start,end} = readWindow(dates, dz);
    const count = end - start + 1;
    const key = end !== n - 1 ? -1 : count === n ? 0 : count;
    if (row.hasAttribute('data-period-window')) row.querySelector('button').disabled = key === 0;
    else selectButton(row, row.querySelector('[data-bars="' + key + '"]'));
    if (compact) {
      const matched = row.querySelector('[data-bars="' + key + '"]');
      compact.options[0].textContent = count + '根';
      compact.value = matched ? String(key) : '';
    }
    const first = dates[start], last = dates[end];
    row.querySelector('span').textContent = first.slice(0,10) + ' – ' + last.slice(0,10);
    if (changed) {
      const saved = {startValue:first, endValue:last};
      if (end === n - 1) saved.followBars = count === n ? 0 : count;
      rememberWindow(saved);
    }
  }
  row.onclick = e => {
    const control = e.target.closest('[data-bars]');
    if (!control) return;
    chart.dispatchAction({type:'dataZoom', startValue:n - (Number(control.dataset.bars) || n), endValue:n - 1});
  };
  chart.off('dataZoom');
  chart.on('dataZoom', () => update(true));
  update(false);
}

// 移动现有节点而非复制 DOM。放大和退出时保持周期、缩放、图例和异步请求不变。
export function expandChart(button) {
  const panel = button.closest('.quote-workbench');
  if (!panel || document.querySelector('.plot-dialog')) return;
  const anchor = document.createComment('chart');
  const dialog = document.createElement('dialog');
  dialog.className = 'plot-dialog';
  dialog.setAttribute('aria-label', '放大看图');
  dialog.innerHTML = '<header><b></b><button class="btn" data-plot-close type="button" autofocus>退出放大</button></header>';
  const exit = dialog.querySelector('[data-plot-close]');
  const stock = panel.closest('.modal-stock');
  const stepper = stock?.querySelector('.stock-stepper');
  const slot = document.createComment('stock-stepper');
  if (stock) {
    dialog.classList.add('stock-plot-dialog');
    const quote = document.createElement('span');
    quote.className = 'expanded-price';
    for (const part of stock.querySelectorAll('.modal-price-row > :is(.modal-price,.modal-chg)')) quote.append(part.cloneNode(true));
    exit.before(quote);
    if (stepper) {
      stepper.before(slot);
      exit.before(stepper);
    }
  }
  dialog.querySelector('b').textContent = panel.dataset.title || '行情走势';
  const chart = panel.querySelector('.main-chart,.modal-chart');
  // 节点移出后原页面可能暂时变短，保住位置避免退出时上下跳动。
  const holder = panel.parentElement;
  const priorHeight = holder.style.minHeight;
  holder.style.minHeight = holder.offsetHeight + 'px';
  const resize = () => window.echarts?.getInstanceByDom(chart)?.resize();
  const closeExpandedChart = () => {
    if (!dialog.isConnected) return;
    if (dialog.open) dialog.close();
    anchor.replaceWith(panel);
    if (stepper) slot.replaceWith(stepper);
    panel.dispatchEvent(new Event('stocklayout'));
    holder.style.minHeight = priorHeight;
    dialog.remove();
    resize();
    button.focus({preventScroll:true});
  };
  panel.before(anchor);
  dialog.append(panel);
  document.body.append(dialog);
  exit.onclick = closeExpandedChart;
  dialog.addEventListener('cancel', e => { e.preventDefault(); closeExpandedChart(); });
  dialog.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeExpandedChart(); }
    if (stepper && !e.target.closest('select,input,textarea') && ['ArrowUp','ArrowDown'].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      stepper.querySelector(e.key === 'ArrowUp' ? '[data-step="-1"]' : '[data-step="1"]')?.click();
    }
  });
  dialog.showModal();
  panel.dispatchEvent(new Event('stocklayout'));
  resize();
}
