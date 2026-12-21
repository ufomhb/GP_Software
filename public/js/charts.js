/* 图表层：封装 ECharts，保持所有视图的视觉语言一致 */

const C = {
  up: '#ff4d5e',
  down: '#16c784',
  flat: '#94a3b8',
  accent: '#38bdf8',
  accent2: '#818cf8',
  gold: '#f5c451',
  text: '#dbe7f6',
  muted: '#7f8fa8',
  line: 'rgba(148,163,184,.12)',
  split: 'rgba(148,163,184,.075)',
  panel: '#0d1523',
};

const TOOLTIP = {
  confine: true,
  backgroundColor: 'rgba(9,16,27,.97)',
  borderColor: 'rgba(148,163,184,.22)',
  borderWidth: 1,
  padding: [8, 11],
  textStyle: { color: '#dbe7f6', fontSize: 11 },
  extraCssText: 'backdrop-filter:blur(10px);border-radius:9px;box-shadow:0 16px 40px rgba(0,0,0,.45);',
};

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (s) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[s]));
}

// 滚动条、侧栏和弹窗会改变绘图区尺寸，即使浏览器窗口本身没有 resize。
let plotObserver, plotFrame = 0;
const resizedPlots = new Map();
const plotLayouts = new WeakMap();
function axisFont() {
  return ({s:10, m:11, l:12, xl:13})[document.documentElement.dataset.font] || 11;
}
// 只调整已经显示的文字。保留各图的 formatter、彩色涨跌刻度、图例选择和数据缩放。
function chartText(option, initial = false) {
  const font = axisFont();
  const ink = document.documentElement.dataset.theme === 'light' ? '#50647f' : '#9eafc6';
  const patch = {};
  for (const key of ['xAxis','yAxis','legend','tooltip']) {
    if (!option[key]) continue;
    const isAxis = key === 'xAxis' || key === 'yAxis';
    const field = isAxis ? 'axisLabel' : 'textStyle';
    const parts = Array.isArray(option[key]) ? option[key] : [option[key]];
    patch[key] = parts.map(part => {
      const label = part?.[field];
      if (!label || label.show === false || !Number.isFinite(label.fontSize)) return {};
      const style = { fontSize:font + (key === 'tooltip' ? 1 : 0) };
      if (isAxis) style.hideOverlap = true;
      if ([C.muted,'#9fb2c9','#50647f','#9eafc6'].includes(label.color)) style.color = ink;
      if (initial) part[field] = { ...label,...style };
      return { [field]:style };
    });
  }
  return patch;
}

function plotSize(el) {
  const {font,theme} = document.documentElement.dataset;
  return [el.clientWidth, el.clientHeight, font, theme].join('/');
}
function fitChart(el, inst, resizing) {
  const fit = plotLayouts.get(el);
  if (!fit || !el.clientWidth || !el.clientHeight) return;
  const key = plotSize(el);
  if (key === fit.size) return;
  fit.size = key;
  // K 线仅更新网格和图例，让 ECharts 保留缩放、游标及用户隐藏的均线。
  inst.setOption(fit.layout(), {silent:true, lazyUpdate:resizing});
}

function syncPlotSize(el, inst, width, height) {
  if (width <= 0 || height <= 0) return;
  const resizing = Math.abs(inst.getWidth()-width) > 1 || Math.abs(inst.getHeight()-height) > 1;
  // 尺寸变化时把几何选项合进同一次 resize，避免先按旧宽度画一次，再按新宽度画一次。
  fitChart(el,inst,resizing);
  if (resizing) inst.resize();
}
function flushPlotSizes() {
  plotFrame = 0;
  for (const [target, {width,height}] of resizedPlots) {
    const inst = window.echarts?.getInstanceByDom(target);
    if (!inst || !target.isConnected) {
      plotObserver.unobserve(target);
      continue;
    }
    syncPlotSize(target,inst,width,height);
  }
  resizedPlots.clear();
}

function observePlot(el) {
  if (!window.ResizeObserver) return;
  // 一帧只应用一次最终宽高，避免在 ResizeObserver 回调里写入画布又触发父容器重排。
  plotObserver ??= new window.ResizeObserver(entries => {
    for (const {target,contentRect} of entries) resizedPlots.set(target, contentRect);
    if (!plotFrame) plotFrame = window.requestAnimationFrame(flushPlotSizes);
  });
  plotObserver.observe(el);
}

function forgetPlot(el) {
  plotObserver?.unobserve(el);
  resizedPlots.delete(el);
  plotLayouts.delete(el);
  el.classList?.remove('chart-host');
}

function getChart(el) {
  if (!el || !window.echarts) return null;
  let inst = window.echarts.getInstanceByDom(el);
  // 外层视图可能用空态替换了原画布。复用之前先检查绘图节点是否仍在。
  if (inst?.getDom && !el.querySelector('canvas')) {
    forgetPlot(el);
    inst.dispose();
    inst = null;
  }
  el.classList?.add('chart-host');
  if (!inst) {
    el.replaceChildren();
    inst = window.echarts.init(el, null, { renderer: 'canvas' });
    observePlot(el);
  }
  return inst;
}

let libraryLoading;
const waitingCharts = new WeakMap();
function shade(x,y,x2,y2,colorStops) {
  return { type:'linear', x, y, x2, y2, colorStops };
}

function loadChartLibrary() {
  if (!libraryLoading) libraryLoading = new Promise((resolve,reject) => {
    const src = document.querySelector('#chartLibrary')?.content.querySelector('script')?.src;
    if (!src) return reject(new Error('图表资源未配置'));
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => window.echarts ? resolve() : reject(new Error('图表未初始化'));
    script.onerror = () => reject(new Error('图表加载失败'));
    document.head.appendChild(script);
  }).catch(err => {libraryLoading=null; throw err;});
  return libraryLoading;
}

function setOption(el, option, layout = null) {
  if (!el) return null;
  if (!window.echarts) {
    if (!el.isConnected || el.closest('.view:not(.is-active)')) return null;
    waitingCharts.set(el,option);
    loadChartLibrary().then(()=>{
      if (!el.isConnected || waitingCharts.get(el)!==option) return;
      waitingCharts.delete(el);
      setOption(el,option,layout);
      if (el.closest('.quote-workbench') || el.id === 'sectorTreemap') el.dispatchEvent(new Event('chartready'));
    }).catch(()=>{
      if (!el.isConnected || waitingCharts.get(el)!==option) return;
      el.innerHTML='<button class="btn small">图表未能加载，点击重试</button>';
      el.firstChild.onclick=()=>{el.replaceChildren();setOption(el,option,layout);};
    });
    return null;
  }
  waitingCharts.delete(el);
  const inst = getChart(el);
  if (!inst) return null;
  if (layout) {
    plotLayouts.set(el,{layout,size:plotSize(el)});
    Object.assign(option,layout());
  } else plotLayouts.delete(el);
  chartText(option,true);
  inst.setOption(option, true);
  return inst;
}

/**
 * 销毁 root 子树里所有 ECharts 实例（v2.33.0）。
 * 用于「先整块 innerHTML 重写、再重新 init」的渲染函数：
 * 旧 DOM 节点被丢掉后，ECharts 实例仍被内部注册表持有，会持续泄漏。
 */
export function disposeChartsIn(root) {
  if (!root || !window.echarts) return 0;
  let n = 0;
  const nodes = root.querySelectorAll('div,span,canvas');
  for (const el of nodes) {
    const inst = window.echarts.getInstanceByDom(el);
    if (inst) {
      forgetPlot(el);
      try { inst.dispose(); n += 1; } catch { /* 单个实例销毁失败不影响其它 */ }
    }
  }
  return n;
}

// 数据缺失或切换标的时，同时清除未加载完的绘图任务和实例注册。
export function clearPlot(el, message = '', className = 'empty') {
  if (!el) return;
  waitingCharts.delete(el);
  forgetPlot(el);
  window.echarts?.getInstanceByDom(el)?.dispose();
  el.onclick = null;
  el.replaceChildren();
  if (message) {
    const status = document.createElement('div');
    status.className = className;
    status.textContent = message;
    el.append(status);
  }
}

export function resizeCharts(refreshText = false) {
  if (!window.echarts) return;
  document.querySelectorAll('.chart-host').forEach((el) => {
    const inst = window.echarts.getInstanceByDom(el);
    if (inst && refreshText) inst.setOption(chartText(inst.getOption()), {silent:true});
    if (inst) syncPlotSize(el,inst,el.clientWidth,el.clientHeight);
  });
}

export function areaChart(el, candles, color = C.accent, options = {}) {
  if (!candles || candles.length < 2) {
    clearPlot(el, '暂无走势数据');
    return null;
  }
  const dates = candles.map((c) => c.d);
  const values = candles.map((c) => c.c);
  const rgb = color === C.up ? '255,77,94' : color === C.down ? '22,199,132' : '56,189,248';
  const axes = options.axes === true;
  const decimals = options.decimals === 4 ? 4 : 2;
  const font = axisFont();
  const ink = document.documentElement.dataset.theme === 'light' ? '#50647f' : '#9eafc6';
  const timeLabel = (v) => {
    const s = String(v == null ? '' : v);
    if (s.includes(' ')) return s.slice(11, 16);
    return s.length > 5 ? s.slice(5) : s;
  };
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.35)' } },
      formatter: (ps) => {
        const p = ps[0];
        return `<div style="color:#b3c4da;font-size:inherit">${esc(p.axisValue)}</div><div style="font-family:Bahnschrift;font-size:15px;margin-top:3px">${Number(p.value).toLocaleString('zh-CN', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</div>`;
      },
    },
    grid: axes
      ? { left: Math.ceil(4*font)+10, right: 22, top: 16, bottom: font+18 }
      : { left: 0, right: 0, top: 8, bottom: 0 },
    xAxis: axes
      ? {
          type: 'category',
          data: dates,
          boundaryGap: false,
          axisLine: { lineStyle: { color: C.line } },
          axisTick: { show: false },
          axisLabel: { color:ink, fontSize:font, formatter:timeLabel, hideOverlap:true },
          splitLine: { show: false },
        }
      : { type: 'category', data: dates, boundaryGap: false, show: false },
    yAxis: axes
      ? {
          type: 'value',
          scale: true,
          axisLine: { show: false },
          axisTick: { show: false },
          splitNumber:4,
          axisLabel:{ color:ink, fontSize:font, hideOverlap:true, formatter:v => Number(v).toFixed(decimals) },
          splitLine:{ lineStyle:{color:'rgba(128,150,173,.15)'} },
        }
      : { type: 'value', scale: true, show: false },
    series: [{
      type: 'line',
      data:values,
      smooth:false,
      showSymbol:false,
      lineStyle:{width:2,color},
      itemStyle:{color},
      ...(axes ? { markPoint:{symbol:'circle',symbolSize:7,silent:true,data:[{coord:[dates.length-1,values.at(-1)]}]} } : {}),
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: `rgba(${rgb},.30)` },
          { offset: 0.72, color: `rgba(${rgb},.045)` },
          { offset: 1, color: `rgba(${rgb},0)` },
        ]),
      },
    }],
  });
}

/**
 * v2.15.0：多日分时 K 线（五日 / 60 分等）里每个交易日的「第一根」下标。
 * 只标这些位置就能得到「一天一个日期标签」，同时可作为日分割线的位置。
 */
export function dayStartIndexes(dates) {
  const out = [];
  let prev = null;
  (dates || []).forEach((d, i) => {
    const key = String(d == null ? '' : d).slice(0, 10);
    if (key !== prev) { out.push(i); prev = key; }
  });
  return out;
}

export function candleChart(el, kline, options = {}) {
  const candles = kline && kline.candles;
  if (!candles || candles.length < 2) {
    clearPlot(el, '暂无 K 线数据');
    return null;
  }
  const series = kline.series || {};
  const dates = candles.map((c) => c.d);
  const ohlc = candles.map((c) => [c.o, c.c, c.l, c.h]);
  const intraday = options.intraday || dates[0].includes(' ');
  // v2.15.0：五日这类跨多个交易日的分时 K 线，X 轴只显示日期（不显示时分），
  // 并在每个交易日的第一根 K 线上画一条竖向分割线。默认自动开启，可用 options 关掉。
  const dayStarts = dayStartIndexes(dates);
  const multiDayIntraday = intraday && dayStarts.length > 1;
  const daySplit = options.daySplit === undefined ? multiDayIntraday : !!options.daySplit;
  const dateOnlyLabels = options.dateOnlyLabels === undefined ? daySplit : !!options.dateOnlyLabels;
  const dayStartSet = new Set(dayStarts);
  const xLabel = (value) => {
    const text = String(value == null ? '' : value);
    if (!intraday) return text.slice(5);
    if (dateOnlyLabels) return text.slice(5, 10);
    return text.includes(' ') ? text.slice(5, 16) : text;
  };
  const volumes = candles.map((c) => c.v);
  const hasVolume = volumes.some((v) => Number(v) > 0);
  // v2.14.0：模拟交易买卖点标注（coord 用 X 轴上的日期/时间标签，price 用成交价）
  const tradeMarks = (Array.isArray(options.marks) ? options.marks : [])
    .map((m) => ({ at: String((m && m.at) || ''), price: Number(m && m.price), side: m && m.side === 'sell' ? 'sell' : 'buy' }))
    .filter((m) => m.at && Number.isFinite(m.price) && m.price > 0);
  const markPointOf = () => (tradeMarks.length ? {
    symbol: 'pin',
    symbolSize: 24,
    symbolOffset: [0, -8],
    label: {
      show: true,
      formatter: (p) => (p.data && p.data.side === 'sell' ? 'S' : 'B'),
      color: '#0b1220',
      fontSize: 9,
      fontWeight: 'bold',
    },
    itemStyle: { borderColor: '#0b1220', borderWidth: 1 },
    emphasis: { scale: 1.1 },
    data: tradeMarks.map((m) => ({
      coord: [m.at, m.price],
      value: m.price,
      side: m.side,
      itemStyle: { color: m.side === 'sell' ? C.down : C.up },
      label: { formatter: m.side === 'sell' ? 'S' : 'B' },
    })),
  } : undefined);
  const zoomState = options.zoomStartValue != null && options.zoomEndValue != null
    ? { startValue: options.zoomStartValue, endValue: options.zoomEndValue }
    : { start: options.zoomStart ?? 30, end: options.zoomEnd ?? 100 };
  // v2.15.0：按交易日画竖向分割线（只画「换天」的那一根，不画每根 K 线）
  const daySplitLine = daySplit ? {
    silent: true,
    symbol: 'none',
    animation: false,
    label: { show: false },
    lineStyle: { color: 'rgba(148,163,184,.35)', width: 1, type: 'dashed' },
    emphasis: { disabled: true },
    data: dayStarts.slice(1).map((idx) => ({ xAxis: dates[idx] })),
  } : null;
  const light = document.documentElement.dataset.theme === 'light';
  const ink = light ? '#50647f' : '#9eafc6';
  const up = light ? '#c42a43' : C.up;
  const down = light ? '#007953' : C.down;
  const digits = options.decimals ?? 2;

  /*
   * 副图指标：macd / kdj / boll / none（默认 macd）。
   * boll 是主图叠加（通道线画在价格图上），macd 与 kdj 各占一个独立副图 grid。
   * 数据不足或字段缺失时自动退回 none，不画空白副图。
   */
  const want = ['macd', 'kdj', 'boll', 'none'].includes(options.indicator) ? options.indicator : 'macd';
  const hasBoll = want === 'boll' && Array.isArray(series.bollMid) && series.bollMid.some((v) => Number.isFinite(v));
  const subKind = (want === 'macd' && Array.isArray(series.dif)) || (want === 'kdj' && Array.isArray(series.kdjK))
    ? want
    : (hasBoll ? 'boll' : 'none');
  const showSub = subKind === 'macd' || subKind === 'kdj';
  const gridCount = 1 + (showSub ? 1 : 0) + (hasVolume ? 1 : 0);
  const subIndex = showSub ? 1 : null;
  const volIndex = hasVolume ? (showSub ? 2 : 1) : null;
  const xAxisIndexes = Array.from({ length: gridCount }, (_, i) => i);

  const font = axisFont();
  const maSeries = [
    ['MA5', series.ma5, light ? '#b65b02' : '#f5c451'],
    ['MA10', series.ma10, light ? '#0075b5' : '#38bdf8'],
    ['MA20', series.ma20, light ? '#9338ba' : '#c084fc'],
    ['MA60', series.ma60, light ? '#566580' : '#94a3b8'],
  ].filter(([, arr]) => Array.isArray(arr)).map(([name, data, color]) => ({
    name,
    type: 'line',
    data,
    smooth: true,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { width: 1, color, opacity: 0.9 },
    itemStyle: { color },
    emphasis: { disabled: true },
  }));

  // BOLL(20,2) 通道：叠加在主图价格上
  const bollSeries = hasBoll ? [
    ['BOLL中轨', series.bollMid, C.muted, 1.2, 'dashed'],
    ['BOLL上轨', series.bollUpper, '#c084fc', 1, 'solid'],
    ['BOLL下轨', series.bollLower, '#c084fc', 1, 'solid'],
  ].map(([name, data, color, width, type]) => ({
    name,
    type: 'line',
    data,
    smooth: true,
    showSymbol: false,
    connectNulls: false,
    lineStyle: { width, color, opacity: 0.9, type },
    itemStyle: { color },
    emphasis: { disabled: true },
  })) : [];

  // 副图指标序列（共用副图 grid）
  const subSeries = subKind === 'macd'
    ? [
        {
          name: 'MACD',
          type: 'bar',
          xAxisIndex: subIndex,
          yAxisIndex: subIndex,
          data: series.macd,
          barWidth: '55%',
          itemStyle: {
            color: (p) => (Number(p.value) >= 0 ? 'rgba(255,77,94,.75)' : 'rgba(22,199,132,.75)'),
          },
          emphasis: { disabled: true },
        },
        {
          name: 'DIF',
          type: 'line',
          xAxisIndex: subIndex,
          yAxisIndex: subIndex,
          data: series.dif,
          showSymbol: false,
          smooth: true,
          connectNulls: false,
          lineStyle: { width: 1.1, color: C.accent },
          itemStyle: { color: C.accent },
          emphasis: { disabled: true },
        },
        {
          name: 'DEA',
          type: 'line',
          xAxisIndex: subIndex,
          yAxisIndex: subIndex,
          data: series.dea,
          showSymbol: false,
          smooth: true,
          connectNulls: false,
          lineStyle: { width: 1.1, color: C.gold },
          itemStyle: { color: C.gold },
          emphasis: { disabled: true },
        },
      ]
    : subKind === 'kdj'
      ? [
          ['K', series.kdjK, C.accent],
          ['D', series.kdjD, C.gold],
          ['J', series.kdjJ, '#c084fc'],
        ].map(([name, data, color]) => ({
          name,
          type: 'line',
          xAxisIndex: subIndex,
          yAxisIndex: subIndex,
          data,
          showSymbol: false,
          smooth: true,
          connectNulls: false,
          lineStyle: { width: 1.1, color },
          itemStyle: { color },
          emphasis: { disabled: true },
        }))
      : [];

  const volumeLabel = v => !Number.isFinite(v) ? '--' : v >= 1e8 ? +(v/1e8).toFixed(1)+'亿' : v >= 1e4 ? +(v/1e4).toFixed(1)+'万' : String(Math.round(v));
  const legendNames = [...maSeries,...bollSeries,...subSeries].map(s => s.name);
  const fit = () => {
    const w = el.clientWidth || 360;
    const h = Math.max(165,el.clientHeight || 320);
    const small = w < 500;
    const itemWidth = small ? 8 : 12;
    const itemGap = small ? 6 : 10;
    // 横竖屏切换后重新分行。把均线和指标分组，正文仍可一眼读完。
    const legendWidth = legendNames.reduce((sum,name)=>sum + itemWidth + itemGap + 6 +
      [...name].reduce((n,c) => n + (c.charCodeAt(0)>255 ? 1 : .68)*font,0), 8);
    const wrap = w < legendWidth && maSeries.length && maSeries.length < legendNames.length;
    const names = legendNames.slice();
    if (wrap) names.splice(maSeries.length,0,'');
    const top = !names.length ? 12 : wrap ? 2*font+itemGap+16 : font+16;
    const gap = font+18; // 主图日期和副图首个刻度
    const between = showSub && hasVolume ? font+2 : 0;
    const usable = Math.max(68,h-top-gap-between-32);
    const subHeight = showSub ? Math.round(usable*.215) : 0;
    const volHeight = hasVolume ? Math.round(usable*.18) : 0;
    const mainHeight = usable-subHeight-volHeight;
    const left = Math.ceil(Math.max(4.35, (digits+5)*.59)*font)+9;
    const axis = (y,height) => ({left,right:12,top:y,height});
    const grid = [axis(top,mainHeight)];
    const subTop = top+mainHeight+gap;
    if (showSub) grid.push(axis(subTop,subHeight));
    if (hasVolume) grid.push(axis(subTop+subHeight+between,volHeight));
    return {
      grid,
      legend:{type:'plain',left:0,right:4,top:0,itemWidth,itemHeight:3,itemGap,
        textStyle:{color:ink,fontSize:font},data:names},
    };
  };
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: 'rgba(56,189,248,.28)' }, crossStyle: { color: 'rgba(56,189,248,.28)' } },
      formatter: (params) => {
        const idx = params[0] && params[0].dataIndex;
        const c = candles[idx];
        if (!c) return '';
        const chg = Number.isFinite(c.pct) ? c.pct : null;
        const tone = chg === null || !chg ? C.flat : chg > 0 ? C.up : C.down;
        const value = n => Number.isFinite(n) ? n.toFixed(digits) : '--';
        const ma = params.filter(p => p.seriesType === 'line' && Number.isFinite(p.value));
        return `<div style="color:#b3c4da;margin-bottom:4px">${esc(c.d)}</div>
          <div style="display:grid;grid-template-columns:auto auto;gap:3px 14px;font-size:${Math.max(12,font)}px">
            <span>开 ${value(c.o)}</span><span>高 ${value(c.h)}</span>
            <span>收 <b style="color:${tone}">${value(c.c)}</b></span><span>低 ${value(c.l)}</span>
            <span style="color:${tone}">${chg === null ? '--' : (chg > 0 ? '+' : '') + chg.toFixed(2) + '%'}</span>
            <span>量 ${volumeLabel(c.v)}</span>
            ${ma.map(p => `<span>${esc(p.seriesName)} ${value(p.value)}</span>`).join('')}
          </div>`;
      },
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    xAxis: xAxisIndexes.map((i) => ({
      type: 'category',
      data: dates,
      gridIndex: i,
      boundaryGap: true,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: i === 0
        ? {
            color: ink,
            fontSize:font,
            formatter: xLabel,
            hideOverlap: true,
            ...(dateOnlyLabels ? { interval: (index) => dayStartSet.has(index) } : {}),
          }
        : { show: false },
      splitLine: { show: false },
    })),
    yAxis: xAxisIndexes.map((i) => {
      const axis = {
        gridIndex: i,
        scale: true,
        position: 'left',
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: C.split } },
      };
      if (i === volIndex) {
        return {
          ...axis,
          splitNumber: 2, scale:false,
          axisLabel: { color:ink, fontSize:font, hideOverlap:true, showMinLabel:false, formatter:volumeLabel },
          splitLine: { show: false },
        };
      }
      if (i === subIndex) {
        return {
          ...axis, splitNumber:2,
          axisLabel:{color:ink, fontSize:font, hideOverlap:true, formatter:v => Number(v).toFixed(subKind === 'kdj' ? 0 : 2)},
          splitLine:{show:false},
        };
      }
      return { ...axis, splitNumber:4, axisLabel:{color:ink, fontSize:font, hideOverlap:true, formatter:v => Number(v).toFixed(digits)} };
    }),
    dataZoom: [
      { type:'inside', xAxisIndex:xAxisIndexes, ...zoomState, preventDefaultMouseMove:false },
      {
        type:'slider',
        xAxisIndex:xAxisIndexes,
        bottom:5,
        height:18,
        moveHandleSize:0,
        showDetail:false,
        ...zoomState,
        borderColor: 'transparent',
        backgroundColor: 'rgba(148,163,184,.05)',
        fillerColor: 'rgba(56,189,248,.1)',
        handleStyle: { color: '#38bdf8', borderColor: '#38bdf8' },
        textStyle: { color: C.muted, fontSize: 8 },
        ...(dateOnlyLabels ? { labelFormatter: (v) => String(v == null ? '' : v).slice(5, 10) } : {}),
        dataBackground: { lineStyle: { color: 'rgba(148,163,184,.25)' }, areaStyle: { color: 'rgba(148,163,184,.08)' } },
      },
    ],
    series: [
      {
        name: 'K线',
        type: 'candlestick',
        data: ohlc,
        itemStyle: {
          color:up, color0:down,
          borderColor:up, borderColor0:down,
        },
        emphasis: { itemStyle: { borderWidth: 1.5 } },
        markPoint: markPointOf(),
        ...(daySplitLine ? { markLine: daySplitLine } : {}),
      },
      ...maSeries,
      ...bollSeries,
      ...subSeries,
      ...(hasVolume ? [{
        name: '成交量',
        type: 'bar',
        xAxisIndex: volIndex,
        yAxisIndex: volIndex,
        data: volumes,
        barWidth: '62%',
        itemStyle: {
          color: (p) => {
            const c = candles[p.dataIndex];
            return c && c.c >= c.o ? 'rgba(255,77,94,.45)' : 'rgba(22,199,132,.45)';
          },
        },
        emphasis: { itemStyle: { opacity: 0.85 } },
      }] : []),
    ],
  },fit);
}

export function csi300RatioGauge(el, ratio) {
  const value = Number(ratio) || 0;
  const max = Math.max(1, Math.ceil(value * 2 * 10) / 10);
  return setOption(el, {
    animationDuration: 650,
    series: [{
      type: 'gauge',
      startAngle: 210,
      endAngle: -30,
      min: 0,
      max,
      splitNumber: 4,
      radius: '92%',
      center: ['50%', '54%'],
      progress: { show: true, width: 10, itemStyle: { color: C.accent } },
      axisLine: { lineStyle: { width: 10, color: [[1, 'rgba(148,163,184,.12)']] } },
      pointer: { show: true, length: '52%', width: 3, itemStyle: { color: C.accent } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { show: false },
      anchor: { show: true, size: 5, itemStyle: { color: C.accent } },
      title: { offsetCenter: [0, '78%'], color: C.muted, fontSize: 8 },
      detail: {
        offsetCenter: [0, '42%'],
        color: '#dff6ff',
        fontFamily: 'Bahnschrift',
        fontSize: 20,
        formatter: () => `${value.toFixed(2)}%`,
      },
      data: [{ value, name: '占流通市值' }],
    }],
  });
}

export function indexCompareChart(el, items) {
  if (!items.length) { clearPlot(el, '共同交易日不足，暂不能比较'); return null; }
  const ink = document.documentElement.dataset.theme === 'light' ? '#50647f' : '#9eafc6';
  const pct = v => Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + '%' : '—';
  const font = axisFont();
  return setOption(el, {
    animation:false,
    tooltip: {
      ...TOOLTIP, trigger:'axis', axisPointer:{type:'line'},
      formatter:ps => !ps.length ? '' : '<strong>'+esc(ps[0].axisValue)+'</strong><br>' +
        ps.map(p => p.marker + esc(p.seriesName)+'　'+pct(p.value)).join('<br>'),
    },
    grid:{ left:4*font+8, right:2*font, top:16, bottom:font+17 },
    xAxis: {
      type:'category', data:items[0].data.map(([d]) => d), boundaryGap:false,
      axisLine:{ onZero:false, lineStyle:{color:C.line} }, axisTick:{show:false},
      axisLabel:{ color:ink, fontSize:font, hideOverlap:true, formatter:v => v.slice(5) },
    },
    yAxis: {
      type:'value', splitNumber:4, axisLabel:{ color:ink, fontSize:font, hideOverlap:true, formatter:v => +v.toFixed(2)+'%' },
      splitLine:{ lineStyle:{ color:'rgba(128,150,173,.17)' } },
    },
    series:items.map((s,i) => ({
      name:s.name, type:'line', data:s.data.map(([,v]) => v),
      smooth:false, showSymbol:false, connectNulls:false,
      lineStyle:{ width:2, color:s.color }, itemStyle:{color:s.color},
      emphasis:{focus:'series'},
      ...(i ? {} : { markLine:{ silent:true, symbol:'none', label:{show:false},
        lineStyle:{color:ink,width:1,type:'dashed'}, data:[{yAxis:0}] } }),
    })),
  });
}

export function indexMiniChart(el, item) {
  const rows = Array.isArray(item?.data) ? item.data.filter(([, v]) => Number.isFinite(v) && v > 0) : [];
  if (!el || rows.length < 2) {
    clearPlot(el, '暂无走势');
    return null;
  }
  const up = Number(item.changePct) >= 0;
  const color = up ? C.up : C.down;
  const rgb = up ? '255,77,94' : '22,199,132';
  const values = rows.map(([, v]) => v);
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.22)' } },
      formatter: (ps) => {
        const p = ps && ps[0];
        if (!p) return '';
        return `<div style="color:#b3c4da;font-size:inherit">${esc(p.axisValue)}</div><div style="font-family:Bahnschrift;font-size:13px;margin-top:3px">${Number(p.value).toLocaleString('zh-CN', { minimumFractionDigits: 2 })}</div>`;
      },
    },
    grid: { left: 4, right: 4, top: 8, bottom: 22 },
    xAxis: {
      type: 'category',
      data: rows.map(([d]) => String(d).slice(0, 10)),
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      // 近一年的日线：大致给出 4 个日期刻度（MM-DD），不再把 X 轴整个藏掉。
      axisLabel: {
        color: C.muted,
        fontSize: 8,
        hideOverlap: true,
        interval: Math.max(0, Math.floor(rows.length / 4) - 1),
        formatter: (v) => String(v).slice(5),
      },
      splitLine: { show: false },
    },
    yAxis: { type: 'value', scale: true, show: false },
    series: [{
      type: 'line',
      data: values,
      smooth: 0.16,
      showSymbol: false,
      lineStyle: { width: 1.5, color },
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: `rgba(${rgb},.24)` },
          { offset: 1, color: `rgba(${rgb},0)` },
        ]),
      },
      markLine: {
        silent: true,
        symbol: 'none',
        label: { show: false },
        lineStyle: { color: 'rgba(148,163,184,.22)', width: 1, type: 'dashed' },
        data: [{ yAxis: values[0] }],
      },
    }],
  });
}

export function csi300RatioLine(el, history) {
  const rows = Array.isArray(history) ? history.filter((x) => Number.isFinite(Number(x.ratio))) : [];
  if (rows.length < 2) {
    clearPlot(el, '暂无近半年占比数据');
    return null;
  }
  const dates = rows.map((x) => String(x.d).slice(5));
  const values = rows.map((x) => Number(x.ratio));
  const min = Math.max(0, Math.floor((Math.min(...values) - 0.08) * 10) / 10);
  const max = Math.ceil((Math.max(...values) + 0.08) * 10) / 10;
  return setOption(el, {
    animation: false,
    grid: { left: 5, right: 18, top: 22, bottom: 6, containLabel:true },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        const row = rows[ps[0].dataIndex];
        return `<div style="color:#b3c4da;font-size:inherit;margin-bottom:4px">${esc(row.d)}</div>
          <div style="font-size:inherit;color:#dbe7f6">占比 <b style="color:${C.accent};font-family:Bahnschrift">${Number(row.ratio).toFixed(2)}%</b></div>
          <div style="font-size:inherit;color:#b3c4da;margin-top:2px">沪深300 ${Number(row.close).toFixed(2)}</div>`;
      },
    },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      min,
      max,
      splitLine: { lineStyle: { color: C.split } },
      axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v.toFixed(1)}%` },
    },
    series: [{
      name: '基金规模/流通市值',
      type: 'line',
      data: values,
      smooth: true,
      symbol: 'none',
      lineStyle: { width: 2, color: C.accent },
      itemStyle: { color: C.accent },
      areaStyle: { color: 'rgba(56,189,248,.14)' },
      markPoint: {
        symbol: 'circle',
        symbolSize: 5,
        data: [{ coord: [dates.length - 1, values[values.length - 1]] }],
        itemStyle: { color: C.accent },
        label: { show: false },
      },
    }],
  });
}

export function distributionChart(el, buckets, total = null) {
  if (!buckets || !buckets.length) {
    clearPlot(el, '暂无涨跌分布数据');
    return null;
  }
  const labels = buckets.map((b) => b.label);
  const values = buckets.map((b) => b.count);
  // 手机下为每个涨跌区间保留一行；空间足够时沿用横向排列的柱状图。
  const layout = () => {
    const font = axisFont();
    const light = document.documentElement.dataset.theme === 'light';
    const ink = light ? '#50647f' : '#9eafc6';
    const horizontal = el.clientWidth > 0 && el.clientWidth < (font*4.3+4)*labels.length + 42;
    const category = {
      type:'category', data:labels, inverse:horizontal,
      axisLine:{lineStyle:{color:C.line}}, axisTick:{show:false},
      axisLabel:{color:ink, fontSize:font, interval:0, hideOverlap:true},
    };
    const amount = {
      type:'value', show:!horizontal, name:horizontal ? '' : '家数',
      nameTextStyle:{color:ink, fontSize:font}, axisLabel:{color:ink, fontSize:font, hideOverlap:true},
      splitLine:{lineStyle:{color:C.split}},
    };
    const colors = light ? { up:'#ce3346',down:'#087f5c' } : { up:C.up,down:C.down };
    return {
      grid:{left:4,right:horizontal ? 4*font+10 : 18,top:horizontal ? 4 : 30,bottom:5,containLabel:true},
      xAxis:horizontal ? amount : category,
      yAxis:horizontal ? category : amount,
      series:[{
        type:'bar', barWidth:'56%', barMaxWidth:36,
        data:values.map((v,i)=>({ value:v, itemStyle:{color:colors[buckets[i].tone] || C.flat,
          borderRadius:horizontal ? [0,3,3,0] : [3,3,0,0]} })),
        label:{show:true, position:horizontal ? 'right' : 'top', color:ink, fontSize:font},
      }],
    };
  };
  return setOption(el, {
    animationDuration:300, animationDurationUpdate:0,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.045)' } },
      formatter: (params) => {
        const p = params[0];
        const count = Number(p.value) || 0;
        const share = total ? ((count / total) * 100).toFixed(1) : null;
        return `<b>${esc(p.name)}</b><br/>${count} 家${share ? ` · 占比 ${share}%` : ''}`;
      },
    },
  },layout);
}

export function sectorFlowBar(el, sectors, options = {}) {
  const rowsIn = Array.isArray(sectors) ? sectors : [];
  const label = options.netOnly ? '同花顺资金净额' : '主力净流入';
  const items = (options.netOnly ? rowsIn.map(s => ({ ...s, main:s.netYi })) : rowsIn).filter(s => Number.isFinite(s.main));
  const n = Math.max(1, Math.min(12, Number(options.limit) || 7));
  const topIn = items.filter(s => s.main > 0).sort((a,b) => b.main - a.main).slice(0,n);
  const topOut = items.filter(s => s.main < 0).sort((a,b) => a.main - b.main).slice(0,n).reverse();
  const rows = [...topIn, ...topOut];
  if (!rows.length) { clearPlot(el, '暂无板块资金净流入或净流出'); return null; }
  // 零轴居中，数值另列，避免负数标签侵占左边的板块名称。
  const bound = Math.max(...rows.map(s => Math.abs(s.main)));
  const names = rows.map(s => s.name || '—');
  const light = document.documentElement.dataset.theme === 'light';
  const text = light ? '#445571' : '#b4c5da';
  const fmt = v => (v > 0 ? '+' : '') + v.toFixed(2);
  const axis = { type:'category', data:names, inverse:true, axisTick:{show:false}, axisLine:{show:false} };
  return setOption(el, {
    animation:false,
    tooltip:{
      ...TOOLTIP, trigger:'axis', axisPointer:{type:'shadow', shadowStyle:{color:'rgba(56,189,248,.06)'}},
      formatter:ps => {
        const s = rows[ps[0].dataIndex];
        const pct = Number.isFinite(s.pct) ? fmt(s.pct) + '%' : '—';
        return '<b>' + esc(s.name) + '</b>　' + pct + '<br>' + label + ' <b style="color:' +
          (s.main > 0 ? C.up : C.down) + '">' + fmt(s.main) + ' 亿</b>';
      },
    },
    grid:{left:2, right:2, top:4, bottom:4, containLabel:true},
    xAxis:{type:'value', min:-bound, max:bound, show:false},
    yAxis:[
      {...axis, position:'left', axisLabel:{interval:0, color:text, fontSize:axisFont(), width:el.clientWidth < 440 ? 6*axisFont() : 104, overflow:'truncate'}},
      {...axis, position:'right', axisLabel:{interval:0, fontSize:axisFont(), color:text, formatter:(_,i) => fmt(rows[i].main)}},
    ],
    series:[{
      name:label, type:'bar', barMaxWidth:13, barWidth:'56%',
      markLine:{silent:true, symbol:'none', label:{show:false}, lineStyle:{color:C.muted, type:'solid', opacity:0.5}, data:[{xAxis:0}]},
      data:rows.map(s => ({value:s.main, itemStyle:{
        color:s.main > 0 ? 'rgba(255,77,94,.82)' : 'rgba(22,199,132,.82)',
        borderRadius:s.main > 0 ? [0,3,3,0] : [3,0,0,3],
      }})),
    }],
  });
}

/**
 * 自选组合建议：建议配置饼图（环形）。
 * slices: [{ name, value, color }]，value 为百分比数值。
 */
export function allocationPie(el, slices) {
  const items = (Array.isArray(slices) ? slices : [])
    .filter((s) => s && Number(s.value) > 0);
  if (!items.length) {
    clearPlot(el, '暂无配置建议', 'empty small');
    return null;
  }
  const total = items.reduce((sum, s) => sum + Number(s.value), 0);
  return setOption(el, {
    animationDuration: 550,
    title: {
      text: `${Math.round(total)}%`,
      subtext: '建议配置',
      left: '50%',
      top: '36%',
      textAlign: 'center',
      itemGap: 2,
      textStyle: {
        color: '#dbe7f6',
        fontFamily: 'Bahnschrift',
        fontSize: 22,
        fontWeight: 600,
      },
      subtextStyle: { color: '#64748b', fontSize: 9 },
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'item',
      formatter: (p) => `<div style="font-size:inherit;color:#dbe7f6">${esc(p.name)}</div><div style="font-size:inherit;color:#b3c4da;margin-top:3px">建议比例 <b style="color:${p.color};font-family:Bahnschrift">${p.percent}%</b></div>`,
    },
    series: [{
      type: 'pie',
      radius: ['50%', '76%'],
      center: ['50%', '50%'],
      avoidLabelOverlap: true,
      minAngle: 2,
      itemStyle: {
        borderColor: '#0b1320',
        borderWidth: 2,
        borderRadius: 3,
      },
      label: { show: false },
      labelLine: { show: false },
      emphasis: {
        scale: true,
        scaleSize: 4,
        itemStyle: { shadowBlur: 12, shadowColor: 'rgba(0,0,0,.45)' },
      },
      data: items.map((s) => ({
        name: s.name,
        value: Number(s.value),
        itemStyle: { color: s.color },
      })),
    }],
  });
}

function heatColor(pct) {
  if (!Number.isFinite(pct) || !pct) return '#465366';
  const base = pct > 0 ? [107,46,65] : [20,74,72];
  const strong = pct > 0 ? [201,43,65] : [1,129,88];
  const t = Math.min(1, Math.abs(pct) / 4);
  return 'rgb(' + base.map((v,i) => Math.round(v+(strong[i]-v)*t)).join(',') + ')';
}

export function rankHeatSectors(sectors, limit) {
  return (Array.isArray(sectors) ? sectors : [])
    .filter(s => Number.isFinite(s.amountYi) && s.amountYi > 0)
    .sort((a,b) => b.amountYi - a.amountYi)
    .slice(0, limit);
}

export function sectorTreemap(el, items) {
  if (!items.length) { clearPlot(el, '暂无成交额数据'); return null; }
  const compact = el.clientWidth < 500;
  const dense = items.length > (compact ? 12 : 30);
  const fmt = (v, unit) => Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(2) + unit : '—';
  return setOption(el, {
    animation:false,
    tooltip: {
      ...TOOLTIP,
      formatter:({data:d}) => '<b>'+esc(d.name)+'</b>　'+fmt(d.pct,'%')+
        '<br>主力净流入 '+fmt(d.main,' 亿')+'<br>成交额 '+d.value.toFixed(1)+' 亿',
    },
    series:[{
      type:'treemap', squareRatio:1.12, animation:false, animationDurationUpdate:0, width:'100%', height:'100%', roam:false, nodeClick:false, breadcrumb:{show:false},
      label:{
        show:true, color:'#fff', fontSize:axisFont() + (dense ? 0 : compact ? 1 : 2), lineHeight:axisFont()+6,
        overflow:'truncate', ellipsis:'…', padding:[1,2],
        formatter:({data:d}) => dense ? d.name : d.name+'\n'+fmt(d.pct,'%'),
      },
      labelLayout:{hideOverlap:true},
      itemStyle:{ borderColor:document.documentElement.dataset.theme === 'light' ? '#fff' : '#0a111d', borderWidth:1, gapWidth:1 },
      data:items.map(s => ({
        name:s.name, code:s.code, value:s.amountYi, pct:s.pct, main:s.main, itemStyle:{color:heatColor(s.pct)},
      })),
    }],
  });
}

export function gaugeChart(el, score, tone = 'flat') {
  const color = tone === 'up' ? C.up : tone === 'down' ? C.down : C.accent;
  const safe = Math.max(0, Math.min(100, Number(score) || 0));
  return setOption(el, {
    animation: false,
    series: [{
      type: 'gauge',
      startAngle: 210,
      endAngle: -30,
      min: 0,
      max: 100,
      center: ['50%', '56%'],
      radius: '92%',
      progress: { show: true, width: 9, roundCap: true, itemStyle: { color } },
      axisLine: { lineStyle: { width: 9, color: [[1, 'rgba(148,163,184,.12)']] } },
      pointer: { show: true, length: '56%', width: 3.5, itemStyle: { color } },
      anchor: { show: true, size: 7, itemStyle: { color, borderColor: '#0d1523', borderWidth: 2 } },
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { show: false },
      title: { show: false },
      detail: {
        valueAnimation: false,
        offsetCenter: [0, '22%'],
        fontSize: 34,
        fontWeight: 700,
        fontFamily: 'Bahnschrift',
        color: '#e9f0fa',
        formatter: () => String(Math.round(safe)),
      },
      data: [{ value: safe }],
    }],
  });
}

export function flowLine(el, flow) {
  const points = (flow && flow.points) || [];
  if (!points.length) {
    clearPlot(el, '暂无分时资金数据');
    return null;
  }
  const last = points[points.length - 1].main;
  const color = last >= 0 ? C.up : C.down;
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        const p = ps[0];
        return `<div style="font-size:inherit;color:#b3c4da">${esc(p.axisValue)}</div><div style="margin-top:3px;font-size:inherit;color:#9fb2c9">主力净流入 <b style="font-family:Bahnschrift;color:${Number(p.value) >= 0 ? C.up : C.down}">${Number(p.value).toFixed(2)} 亿</b></div>`;
      },
    },
    grid: { left: 5, right: 18, top: 12, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: points.map((p) => p.t),
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, interval: Math.max(1, Math.floor(points.length / 6)) },
    },
    yAxis: {
      type: 'value',
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v}亿` },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      type: 'line',
      data: points.map((p) => p.main),
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 1.5, color },
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: last >= 0 ? 'rgba(255,77,94,.22)' : 'rgba(22,199,132,.22)' },
          { offset: 1, color: 'rgba(0,0,0,0)' },
        ]),
      },
      markLine: {
        silent: true,
        symbol: 'none',
        lineStyle: { color: 'rgba(148,163,184,.2)', type: 'dashed' },
        data: [{ yAxis: 0 }],
      },
    }],
  });
}

let sparkSeq = 0;

export function sparkline(values, color) {
  const nums = (values || []).map(Number).filter(Number.isFinite);
  if (nums.length < 2) return '<span class="spark"></span>';
  const id = `sg${sparkSeq += 1}`;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const step = 100 / (nums.length - 1);
  const pts = nums.map((v, i) => [i * step, 30 - ((v - min) / span) * 26 - 2]);
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(2)} ${p[1].toFixed(2)}`).join(' ');
  const area = `${line} L100 32 L0 32 Z`;
  const c = color || C.accent;
  return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${c}" stop-opacity=".25"/>
      <stop offset="100%" stop-color="${c}" stop-opacity="0"/>
    </linearGradient></defs>
    <path d="${area}" fill="url(#${id})"/>
    <path d="${line}" fill="none" stroke="${c}" stroke-width="1.4" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>
  </svg>`;
}

export function sectorMiniChart(el, kline) {
  return candleChart(el, kline, { zoomStart: 10 });
}

/* =========================================================
   作战中心：封板节奏 / 竞价分布 / 时间轴
   ========================================================= */
export function sealHistogram(el, bins) {
  const rows = Array.isArray(bins) ? bins : [];
  if (!rows.length) {
    clearPlot(el, '暂无封板数据');
    return null;
  }
  return setOption(el, {
    animation: false,
    legend: {
      top: 0,
      right: 6,
      itemWidth: 9,
      itemHeight: 6,
      itemGap: 10,
      textStyle: { color: C.muted, fontSize: 9 },
      data: ['封板', '炸板'],
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.04)' } },
      formatter: (ps) => {
        const row = rows[ps[0] && ps[0].dataIndex];
        if (!row) return '';
        return `<div style="font-size:inherit;color:#dbe7f6">${esc(row.label)}</div>
          <div style="font-size:inherit;color:#9fb2c9;margin-top:3px">封板 <b style="color:${C.up};font-family:Bahnschrift">${row.sealed}</b> · 炸板 <b style="color:${C.down};font-family:Bahnschrift">${row.broken}</b></div>`;
      },
    },
    grid: { left: 5, right: 18, top: 26, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: rows.map((r) => r.label),
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, interval: 0, rotate: rows.length > 9 ? 28 : 0 },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8 },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [
      {
        name: '封板',
        type: 'bar',
        stack: 'seal',
        barWidth: '52%',
        data: rows.map((r) => r.sealed),
        itemStyle: { color: 'rgba(255,77,94,.82)', borderRadius: [2, 2, 0, 0] },
      },
      {
        name: '炸板',
        type: 'bar',
        stack: 'seal',
        data: rows.map((r) => r.broken),
        itemStyle: { color: 'rgba(22,199,132,.72)' },
      },
    ],
  });
}

export function auctionBars(el, buckets, total = 0) {
  const rows = (Array.isArray(buckets) ? buckets : []).filter((b) => Number(b.count) > 0);
  if (!rows.length) {
    clearPlot(el, '正在扫描全市场开盘价…');
    return null;
  }
  const max = Math.max(...rows.map((b) => Number(b.count) || 0), 1);
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.04)' } },
      formatter: (ps) => {
        const row = rows[ps[0] && ps[0].dataIndex];
        if (!row) return '';
        const pct = total ? ((row.count / total) * 100).toFixed(1) : '--';
        return `<div style="font-size:inherit;color:#dbe7f6">开盘 ${esc(row.label)}</div><div style="font-size:inherit;color:#9fb2c9;margin-top:3px">${row.count} 家 · 占比 <b style="color:${row.tone === 'up' ? C.up : row.tone === 'down' ? C.down : C.flat};font-family:Bahnschrift">${pct}%</b></div>`;
      },
    },
    grid: { left: 52, right: 38, top: 4, bottom: 4 },
    xAxis: {
      type: 'value',
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { show: false },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'category',
      data: rows.map((b) => b.label),
      inverse: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: '#9fb2c9', fontSize: 8 },
    },
    series: [{
      type: 'bar',
      barWidth: '56%',
      label: {
        show: true,
        position: 'right',
        color: '#9fb2c9',
        fontFamily: 'Bahnschrift',
        fontSize: 8,
        formatter: (p) => String(p.value),
      },
      data: rows.map((b) => ({
        value: b.count,
        itemStyle: {
          color: b.tone === 'up'
            ? `rgba(255,77,94,${0.35 + 0.55 * (b.count / max)})`
            : b.tone === 'down'
              ? `rgba(22,199,132,${0.3 + 0.5 * (b.count / max)})`
              : 'rgba(148,163,184,.45)',
          borderRadius: 2,
        },
      })),
    }],
  });
}

export function timelineCumulative(el, events, playhead = null) {
  const list = (Array.isArray(events) ? events : []).slice().sort((a, b) => a.min - b.min);
  if (!list.length) {
    clearPlot(el, '暂无封板事件');
    return null;
  }
  const series = [
    { key: 'zt', name: '涨停累计', color: C.up, kinds: new Set(['seal', 'reseal']) },
    { key: 'zb', name: '炸板累计', color: C.down, kinds: new Set(['break']) },
    { key: 'dt', name: '跌停累计', color: C.gold, kinds: new Set(['limitdown']) },
  ];
  const points = { zt: [[565, 0]], zb: [[565, 0]], dt: [[565, 0]] };
  for (const e of list) {
    for (const s of series) {
      if (!s.kinds.has(e.kind)) continue;
      const last = points[s.key][points[s.key].length - 1][1];
      points[s.key].push([Math.max(565, Math.min(900, e.min)), last + 1]);
    }
  }
  for (const s of series) {
    const last = points[s.key][points[s.key].length - 1][1];
    points[s.key].push([900, last]);
  }
  const minuteLabel = (v) => {
    const m = Math.max(565, Math.min(900, Number(v)));
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(Math.round(m % 60)).padStart(2, '0')}`;
  };
  return setOption(el, {
    animation: false,
    legend: {
      top: 0,
      right: 4,
      itemWidth: 9,
      itemHeight: 2,
      itemGap: 10,
      textStyle: { color: C.muted, fontSize: 9 },
      data: series.map((s) => s.name),
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.3)' } },
      formatter: (ps) => {
        if (!ps || !ps.length) return '';
        return `<div style="font-size:inherit;color:#b3c4da">${minuteLabel(ps[0].axisValue)}</div>` +
          ps.map((p) => `<div style="font-size:inherit;color:#9fb2c9;margin-top:2px">${esc(p.seriesName)} <b style="color:${p.color};font-family:Bahnschrift">${p.value[1]}</b></div>`).join('');
      },
    },
    grid: { left: 5, right: 18, top: 26, bottom: 6, containLabel:true },
    xAxis: {
      type: 'value',
      min: 565,
      max: 900,
      interval: 30,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, formatter: minuteLabel },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      minInterval: 1,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8 },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: series.map((s, i) => ({
      name: s.name,
      type: 'line',
      step: 'end',
      showSymbol: false,
      data: points[s.key],
      lineStyle: { width: 1.7, color: s.color },
      itemStyle: { color: s.color },
      areaStyle: i === 0 ? {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: 'rgba(255,77,94,.22)' },
          { offset: 1, color: 'rgba(255,77,94,0)' },
        ]),
      } : undefined,
      markLine: i === 0 && playhead !== null && Number.isFinite(Number(playhead))
        ? {
            silent: true,
            symbol: 'none',
            label: { show: false },
            lineStyle: { color: 'rgba(56,189,248,.75)', width: 1.2, type: 'solid' },
            data: [{ xAxis: Math.max(565, Math.min(900, Number(playhead))) }],
          }
        : undefined,
    })),
  });
}

/* =========================================================
   分时图：价格线 + 均价线 + 昨收基准 + 分钟成交量
   ========================================================= */
/* A 股完整交易时段分钟标签：09:30-11:30 + 13:00-15:00（含两端，共 242 个）。
   分时图按这套标签铺 X 轴，盘中数据只填已走过的分钟，右边缘固定停在 15:00 而不是「现在几点」。 */
const CN_INTRADAY_LABELS = (() => {
  const mins = [];
  for (let t = 9 * 60 + 30; t <= 11 * 60 + 30; t += 1) mins.push(t);
  for (let t = 13 * 60; t <= 15 * 60; t += 1) mins.push(t);
  return mins.map((t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`);
})();
const CN_INTRADAY_MARKS = new Set(['09:30', '10:00', '10:30', '11:00', '11:30', '13:30', '14:00', '14:30', '15:00']);

export function intradayChart(el, options = {}) {
  const candles = Array.isArray(options.candles) ? options.candles : [];
  if (!el) return null;
  const prices = candles.map(c => c?.c != null && c.c !== '' && Number.isFinite(Number(c.c)) ? Number(c.c) : null);
  const validPrices = prices.filter(Number.isFinite);
  if (validPrices.length < 2) {
    clearPlot(el, '暂无当天分时数据');
    return null;
  }
  const preClose = Number(options.preClose) > 0 ? Number(options.preClose) : NaN;
  const times = candles.map(c => String(c?.d).slice(11,16));
  const volumes = candles.map(c => Number.isFinite(c?.v) ? c.v : null);
  // 完整交易时段模式（A 股指数分时）：按交易时段对齐分钟标签，空缺留 null，
  // 这样 X 轴总是从 09:30 铺到 15:00，盘中右边缘停在当前时刻而不是把当前时刻当成终点。
  const fullSession = Boolean(options.fullSession);
  let cumAmount = 0;
  let cumVolume = 0;
  const hasAmount = candles.some(c => Number(c?.a) > 0);
  let cumPrice = 0;
  let count = 0;
  const computedAvg = candles.map((c, i) => {
    if (prices[i] == null) return null;
    const a = Number(c.a), v = volumes[i];
    if (Number.isFinite(a) && a > 0 && v > 0) {
      cumAmount += a;
      cumVolume += v;
    }
    cumPrice += prices[i];
    if (++count < 2) return null;
    if (!options.index && hasAmount && cumVolume) return cumAmount / cumVolume;
    // 指数点位与交易额、成交量没有可直接相除的单位关系。
    return cumPrice / count;
  });
  // 期货/贵金属的分时接口自带官方均价，优先用源端均价而不是近似值。
  const srcAvg = Array.isArray(options.avgLine) ? options.avgLine : null;
  const avg = srcAvg && srcAvg.length === candles.length
    ? srcAvg.map((v, i) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : computedAvg[i]))
    : computedAvg;

  // 默认（期货/美股/历史分时）：X 轴就是实际分钟点。
  let axisLabels = times;
  let priceData = prices;
  let avgData = avg;
  let volumeData = volumes.map((v, i) => ({
    value: v,
    itemStyle: { color: prices[i] >= (prices[i - 1] ?? prices[i]) ? 'rgba(255,77,94,.55)' : 'rgba(22,199,132,.55)' },
  }));
  let labelToCandle = null;
  if (fullSession) {
    labelToCandle = new Map(times.map((t, i) => [t, i]));
    axisLabels = CN_INTRADAY_LABELS;
    priceData = CN_INTRADAY_LABELS.map((lb) => {
      const i = labelToCandle.get(lb);
      return i === undefined ? null : prices[i];
    });
    avgData = CN_INTRADAY_LABELS.map((lb) => {
      const i = labelToCandle.get(lb);
      return i === undefined ? null : avg[i];
    });
    volumeData = CN_INTRADAY_LABELS.map((lb) => {
      const i = labelToCandle.get(lb);
      if (i === undefined) return { value: null };
      return {
        value: volumes[i],
        itemStyle: { color: prices[i] >= (prices[i - 1] ?? prices[i]) ? 'rgba(255,77,94,.55)' : 'rgba(22,199,132,.55)' },
      };
    });
  }
  const last = validPrices.at(-1);
  // 没有可靠的昨收时，用当日开盘（第一根分钟线）作为基准，避免默认画成红色。
  const up = Number.isFinite(preClose) ? last >= preClose : last >= validPrices[0];
  const main = up ? C.up : C.down;
  const rgb = up ? '255,77,94' : '22,199,132';
  // v2.17.0：模拟盘未结委托的委托价横线（与 X 轴平行，挂在价格轴上）
  const orderLines = (Array.isArray(options.orderLines) ? options.orderLines : [])
    .map((o) => ({
      price: Number(o && o.price),
      side: o && o.side === 'sell' ? 'sell' : 'buy',
      label: String((o && o.label) || ''),
    }))
    .filter((o) => Number.isFinite(o.price) && o.price > 0);
  const extent = [
    ...validPrices,
    ...(Number.isFinite(preClose) ? [preClose] : []),
    ...orderLines.map((o) => o.price),
  ];
  const lo = Math.min(...extent);
  const hi = Math.max(...extent);
  const pad = (hi - lo) * 0.09 || Math.max(hi * 0.002, 0.01);
  const yMin = lo - pad;
  const yMax = hi + pad;
  const hasVolume = options.volume !== false && volumes.some((v) => v > 0);
  const pctLabel = v => Number.isFinite(preClose) ? (Math.abs(v-preClose) < 1e-8 ? '0.00%' : ((v/preClose-1)*100).toFixed(2)+'%') : '';
  // 分时刻度取决于实际可绘宽度，横竖屏切换或开关股票列表时都要重算。
  const font = axisFont();
  const bounds = { left:Math.ceil((hi >= 10000 ? 4.5 : 3.9)*font)+9, right:Number.isFinite(preClose) ? 4*font+7 : 2*font };
  const layout = () => {
    const available = (el.clientWidth || 0) - bounds.left - bounds.right;
    // 11:30 与 13:00 在交易时间轴相邻，仅标注午休的一端。
    const marks = available < font*24
      ? new Set(['09:30','11:00','13:30','15:00'])
      : available < font*36
        ? new Set(['09:30','10:30','11:30','13:30','14:30','15:00'])
        : CN_INTRADAY_MARKS;
    const volumeHeight = Math.max(24, Math.round(el.clientHeight * 0.16));
    const timeLabels = fullSession
      ? { interval:0, formatter:v => marks.has(v) ? v : '' }
      : { interval:Math.max(1, Math.floor(times.length / Math.max(3, Math.min(8, Math.floor(available / (font * 4)))))) };
    return {
      grid: hasVolume
        ? [{ ...bounds, top:12, bottom:volumeHeight+font+24 }, { ...bounds, height:volumeHeight, bottom:6 }]
        : [{ ...bounds, top:12, bottom:font+16 }],
      xAxis: [
        { type:'category', data:axisLabels, boundaryGap:false, axisLine:{lineStyle:{color:C.line}}, axisTick:{show:false},
          axisLabel:{ color:ink, fontSize:font, hideOverlap:true, ...timeLabels }, splitLine:{show:false} },
        ...(hasVolume ? [{ type:'category', data:axisLabels, gridIndex:1, boundaryGap:false, show:false }] : []),
      ],
    };
  };
  // v2.14.0：分时图买卖点（只有落在当前 X 轴标签上的点才画，避免错位）
  const tradeMarks = (Array.isArray(options.marks) ? options.marks : [])
    .map((m) => ({ at: String((m && m.at) || ''), price: Number(m && m.price), side: m && m.side === 'sell' ? 'sell' : 'buy' }))
    .filter((m) => m.at && axisLabels.includes(m.at) && Number.isFinite(m.price) && m.price > 0);
  const ink = document.documentElement.dataset.theme === 'light' ? '#50647f' : '#9eafc6';
  const tick = { color:ink, fontSize:font, hideOverlap:true };
  const splits = el.clientHeight < 230 ? 4 : 6;
  const priceAxis = { min:yMin, max:yMax, splitNumber:splits, axisLine:{show:false}, axisTick:{show:false} };
  // 将昨收对齐到双轴的同一刻度。单边走势多留几格给价格变化较大的一侧。
  if (Number.isFinite(preClose) && fullSession) {
    const below = Math.max(1, Math.min(splits-1, Math.round(splits*(preClose-yMin)/(yMax-yMin))));
    const step = Math.max((preClose-yMin)/below, (yMax-preClose)/(splits-below));
    priceAxis.min = preClose - below*step;
    priceAxis.max = preClose + (splits-below)*step;
    priceAxis.interval = step;
  }

  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.3)' } },
      formatter: (ps) => {
        const i = ps[0] && ps[0].dataIndex;
        const lb = axisLabels[i];
        const ci = labelToCandle ? labelToCandle.get(lb) : i;
        const c = ci === undefined ? null : candles[ci];
        if (!c || prices[ci] == null) return esc(lb || '') + '　暂无该分钟行情';
        const pct = Number.isFinite(preClose) ? ((Number(c.c) - preClose) / preClose) * 100 : null;
        const color = !pct ? C.flat : pct > 0 ? C.up : C.down;
        const avgNow = avg[ci];
        return `<b>${esc(c.d)}</b><br>价格 <b style="color:${color}">${Number(c.c).toFixed(2)}${pct === null ? '' : '　' + (pct > 0 ? '+' : '') + pct.toFixed(2) + '%'}</b>
          ${avgNow ? `<br>${options.index || !hasAmount && !srcAvg ? '分钟均值' : '均价'} <b style="color:#f5c451">${Number(avgNow).toFixed(2)}</b>` : ''}
          ${Number.isFinite(c.v) ? '<br>成交量 '+Number(c.v).toLocaleString('zh-CN') : ''}`;
      },
    },
    axisPointer: { link:[{xAxisIndex:'all'}] },
    yAxis: [
      { ...priceAxis, axisLabel:{ ...tick, formatter:v => Number(v).toFixed(2) }, splitLine:{ lineStyle:{color:'rgba(128,150,173,.16)'} } },
      { ...priceAxis, position:'right', axisLabel:{ ...tick, formatter:pctLabel, color:v => Math.abs(v-preClose) < 1e-8 ? ink : v > preClose ? C.up : v < preClose ? C.down : ink }, splitLine:{show:false} },
      ...(hasVolume ? [{ gridIndex:1, min:0, show:false }] : []),
    ],
    series: [
      {
        name: '价格',
        type: 'line',
        data: priceData,
        connectNulls: false,
        showSymbol: false,
        smooth: false,
        lineStyle: { width: 1.6, color: main },
        itemStyle: { color: main },
        areaStyle: {
          color: shade(0, 0, 0, 1, [
            { offset: 0, color: `rgba(${rgb},.26)` },
            { offset: 1, color: `rgba(${rgb},0)` },
          ]),
        },
        markLine: (Number.isFinite(preClose) && preClose) || orderLines.length
          ? {
              silent: true,
              symbol: 'none',
              data: [
                ...(Number.isFinite(preClose) && preClose
                  ? [{
                      yAxis: preClose,
                      label: { position:'insideEndTop', formatter:() => el.clientWidth >= 450 ? `昨收 ${preClose.toFixed(2)}` : '', color:ink, fontSize:font },
                      lineStyle: { color: 'rgba(148,163,184,.55)', width: 1, type: 'dashed' },
                    }]
                  : []),
                ...orderLines.map((o) => ({
                  yAxis: o.price,
                  label: {
                    show: true,
                    position: 'insideStartTop',
                    formatter: o.label || `委托${o.side === 'sell' ? '卖' : '买'} ${o.price.toFixed(2)}`,
                    color: o.side === 'sell' ? C.down : C.up,
                    fontSize: 8,
                  },
                  lineStyle: { color: o.side === 'sell' ? C.down : C.up, width: 1, type: 'dashed', opacity: 0.85 },
                })),
              ],
            }
          : undefined,
        markPoint: tradeMarks.length ? {
          symbol: 'pin',
          symbolSize: 24,
          symbolOffset: [0, -8],
          itemStyle: { borderColor: '#0b1220', borderWidth: 1 },
          data: tradeMarks.map((m) => ({
            coord: [m.at, m.price],
            value: m.price,
            side: m.side,
            itemStyle: { color: m.side === 'sell' ? C.down : C.up },
            label: { formatter: m.side === 'sell' ? 'S' : 'B', color: '#0b1220', fontSize: 9, fontWeight: 'bold', show: true },
          })),
        } : undefined,
      },
      {
        name: '均价',
        type: 'line',
        data: avgData,
        showSymbol: false,
        smooth: false,
        connectNulls: false,
        lineStyle: { width: 1.1, color: '#f5c451', opacity: 0.9 },
        itemStyle: { color: '#f5c451' },
      },
      ...(hasVolume
        ? [{
            name: '成交量',
            type: 'bar',
            xAxisIndex: 1,
            yAxisIndex: 2,
            barWidth: '60%',
            data: volumeData,
          }]
        : []),
    ],
  }, layout);
}

/* =========================================================
   美股迷你分时（10 只热门股卡片）
   points: [[ 'HH:MM', price ], ...]
   ========================================================= */
export function usMiniChart(el, points, options = {}) {
  const list = (Array.isArray(points) ? points : []).filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1])));
  if (!el) return null;
  if (list.length < 2) {
    clearPlot(el, '该时段暂无成交', 'umi-empty');
    return null;
  }
  const preClose = Number(options.preClose);
  const base = Number.isFinite(preClose) && preClose > 0 ? preClose : Number(list[0][1]);
  const up = Number(list[list.length - 1][1]) >= base;
  const color = up ? C.up : C.down;
  const rgb = up ? '255,77,94' : '22,199,132';
  const values = list.map((p) => Number(p[1]));
  const times = list.map((p) => p[0]);
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.3)' } },
      formatter: (ps) => {
        const i = ps[0] && ps[0].dataIndex;
        if (i == null) return '';
        const pct = base ? ((values[i] - base) / base) * 100 : 0;
        return `<div style="font-size:inherit;color:#b3c4da">${esc(times[i])} 美东</div><div style="font-size:inherit;color:${color};font-family:Bahnschrift">${values[i].toFixed(2)} <span style="font-size:inherit">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</span></div>`;
      },
    },
    grid: { left: 4, right: 4, top: 6, bottom: 4 },
    xAxis: { type: 'category', data: times, boundaryGap: false, show: false },
    yAxis: { type: 'value', scale: true, show: false, min: (v) => v.min - (v.max - v.min) * 0.15, max: (v) => v.max + (v.max - v.min) * 0.15 },
    series: [{
      type: 'line',
      data: values,
      showSymbol: false,
      smooth: true,
      lineStyle: { width: 1.3, color },
      itemStyle: { color },
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: `rgba(${rgb},.3)` },
          { offset: 1, color: `rgba(${rgb},0)` },
        ]),
      },
      markLine: Number.isFinite(preClose) && preClose > 0
        ? { silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: 'rgba(148,163,184,.4)', width: 1, type: 'dashed' }, data: [{ yAxis: preClose }] }
        : undefined,
    }],
  });
}

/* =========================================================
   板块资金：本期 vs 上期 对比（TOP10 流入 / 流出）
   data: { inflow: [{name,current,previous}], outflow: [...], currentLabel, previousLabel }
   ========================================================= */
export function sectorCompareBar(el, data, options = {}) {
  const inflow = (data?.inflow || []).filter(x => Number.isFinite(x.current));
  const outflow = (data?.outflow || []).filter(x => Number.isFinite(x.current));
  const rows = [...inflow, ...outflow];
  if (!el) return null;
  if (!rows.length) {
    clearPlot(el, '暂无可对比的历史资金数据');
    return null;
  }
  const names = rows.map((x) => (x.name && x.name.length > 8 ? `${x.name.slice(0, 8)}…` : x.name || ''));
  const currentLabel = data.currentLabel || options.currentLabel || '本期';
  const previousLabel = data.previousLabel || options.previousLabel || '上期';
  return setOption(el, {
    animation: false,
    legend: { top: 0, right: 8, itemWidth: 10, itemHeight: 3, textStyle: { color: C.muted, fontSize: 9 } },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.05)' } },
      formatter: (ps) => {
        const row = rows[ps[0].dataIndex];
        const fmt = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '--' : `${v >= 0 ? '+' : ''}${Number(v).toFixed(2)} 亿`);
        return `<div style="font-size:inherit;color:#dbe7f6">${esc(row.name)}</div>
          <div style="font-size:inherit;color:#9fb2c9;margin-top:3px">${esc(currentLabel)} <b style="color:${row.current >= 0 ? C.up : C.down};font-family:Bahnschrift">${fmt(row.current)}</b></div>
          <div style="font-size:inherit;color:#9fb2c9">${esc(previousLabel)} <b style="color:#94a3b8;font-family:Bahnschrift">${fmt(row.previous)}</b></div>`;
      },
    },
    grid: { left: 92, right: 46, top: 18, bottom: 6 },
    xAxis: { type: 'value', axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v}亿` }, splitLine: { lineStyle: { color: C.split } } },
    yAxis: { type: 'category', data: names, inverse: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: '#9fb2c9', fontSize: 9 } },
    series: [
      {
        name: currentLabel,
        type: 'bar',
        barWidth: 7,
        itemStyle: { color: 'rgba(255,77,94,.8)' },
        data: rows.map((x) => ({ value: Number(x.current), itemStyle: { color: Number(x.current) >= 0 ? 'rgba(255,77,94,.8)' : 'rgba(22,199,132,.8)', borderRadius: 3 } })),
      },
      {
        name: previousLabel,
        type: 'bar',
        barWidth: 7,
        itemStyle: { color: 'rgba(148,163,184,.5)' },
        data: rows.map((x) => ({ value: Number.isFinite(x.previous) ? x.previous : null, itemStyle: { color: 'rgba(148,163,184,.5)', borderRadius: 3 } })),
      },
    ],
  });
}

/* =========================================================
   美股板块资金：横向条形图
   ========================================================= */
export function usSectorFlowBar(el, items) {
  const list = (Array.isArray(items) ? items : []).filter((x) => Number.isFinite(Number(x.flowYi)));
  if (!el) return null;
  if (!list.length) {
    clearPlot(el, '暂无美股板块资金');
    return null;
  }
  const sorted = [...list].sort((a, b) => b.flowYi - a.flowYi);
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.05)' } },
      formatter: (ps) => {
        const row = sorted[ps[0].dataIndex];
        return `<div style="font-size:inherit;color:#dbe7f6">${esc(row.name)}</div>
          <div style="font-size:inherit;color:#9fb2c9;margin-top:3px">资金流估算 <b style="color:${row.flowYi >= 0 ? C.up : C.down};font-family:Bahnschrift">${row.flowYi >= 0 ? '+' : ''}${Number(row.flowYi).toFixed(2)} 亿</b></div>
          <div style="font-size:inherit;color:#9fb2c9">板块涨跌 <b style="color:${row.pct >= 0 ? C.up : C.down}">${row.pct >= 0 ? '+' : ''}${Number(row.pct).toFixed(2)}%</b> · 成交额 ${Number(row.amountYi).toFixed(0)} 亿</div>
          <div style="font-size:inherit;color:#b3c4da">${row.up} 涨 / ${row.down} 跌 / 共 ${row.count} 只</div>`;
      },
    },
    grid: { left: 76, right: 56, top: 4, bottom: 4 },
    xAxis: { type: 'value', axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v}亿` }, splitLine: { lineStyle: { color: C.split } } },
    yAxis: { type: 'category', data: sorted.map((x) => x.name), inverse: true, axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: '#9fb2c9', fontSize: 9 } },
    series: [{
      type: 'bar',
      barWidth: 10,
      data: sorted.map((x) => ({
        value: Number(x.flowYi),
        itemStyle: { color: x.flowYi >= 0 ? 'rgba(255,77,94,.75)' : 'rgba(22,199,132,.75)', borderRadius: 3 },
      })),
      label: {
        show: true,
        position: 'right',
        formatter: (p) => `${Number(p.value) >= 0 ? '+' : ''}${Number(p.value).toFixed(1)}`,
        color: C.muted,
        fontFamily: 'Bahnschrift',
        fontSize: 8,
      },
    }],
  });
}

/* =========================================================
   美股详情：整幅分时图（23/5：夜盘 21:00–04:00 + 盘前 / 盘中 / 盘后）
   points: [[ 'HH:MM', price ], ...]，来自 /api/us/minutes 的 night/pre/regular/post 拼接
   options: { preClose, segments: [{ label, time }] } 用竖线标出 04:00 / 09:30 / 16:00 / 20:00 / 21:00 分界
   ========================================================= */
export function usIntradayChart(el, points, options = {}) {
  const list = (Array.isArray(points) ? points : []).filter((p) => Array.isArray(p) && Number.isFinite(Number(p[1])));
  if (!el) return null;
  if (list.length < 2) {
    clearPlot(el, '该时段暂无成交数据');
    return null;
  }
  const preClose = Number(options.preClose);
  const base = Number.isFinite(preClose) && preClose > 0 ? preClose : Number(list[0][1]);
  const times = list.map((p) => p[0]);
  const values = list.map((p) => Number(p[1]));
  const last = values[values.length - 1];
  const up = last >= base;
  const color = up ? C.up : C.down;
  const rgb = up ? '255,77,94' : '22,199,132';

  // 左右两轴按同一价格区间换算，右轴显示相对昨收的百分比
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  const span = Math.max(rawMax - rawMin, base * 0.001, 0.01);
  const pad = span * 0.16;
  const yMin = Math.min(rawMin, base) - pad;
  const yMax = Math.max(rawMax, base) + pad;
  const pctOf = (v) => (base ? ((v - base) / base) * 100 : 0);

  // 分界线标出夜盘 | 盘前 | 盘中 | 盘后
  const segmentLines = (options.segments || []).filter((s) => times.includes(s.time)).map((s) => ({
    xAxis: s.time,
    lineStyle: { color: 'rgba(148,163,184,.35)', width: 1, type: 'dashed' },
    label: { formatter: s.label, color: C.muted, fontSize: 8, position: 'start' },
  }));
  // X 轴只标关键整点，避免 23 小时的一千多个分钟点把刻度挤在一起
  const keyTimes = new Set(['04:00', '09:30', '11:30', '16:00', '20:00', '21:00', '00:00']);
  const labelTimes = new Set([times[0], times[times.length - 1]]);
  for (const t of times) if (keyTimes.has(t)) labelTimes.add(t);

  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'cross', lineStyle: { color: 'rgba(56,189,248,.28)' }, crossStyle: { color: 'rgba(56,189,248,.28)' } },
      formatter: (ps) => {
        const p = ps[0];
        if (!p) return '';
        const i = p.dataIndex;
        const diff = values[i] - base;
        const tone = diff >= 0 ? C.up : C.down;
        return `<div style="color:#b3c4da;font-size:inherit;margin-bottom:3px">${esc(times[i])} 美东</div>
          <div style="font-family:Bahnschrift;font-size:15px;color:${tone}">${values[i].toFixed(2)}
            <span style="font-size:inherit">${diff >= 0 ? '+' : ''}${diff.toFixed(2)} (${diff >= 0 ? '+' : ''}${pctOf(values[i]).toFixed(2)}%)</span>
          </div>
          <div style="color:#b3c4da;font-size:inherit;margin-top:2px">昨收 ${base.toFixed(2)}</div>`;
      },
    },
    grid: { left: 5, right: 5, top: 18, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: times,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 9, interval: 0, hideOverlap: true, formatter: (v) => (labelTimes.has(v) ? v : '') },
      splitLine: { show: false },
    },
    yAxis: [
      {
        type: 'value',
        scale: true,
        min: yMin,
        max: yMax,
        position: 'left',
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: C.muted, fontSize: 9, formatter: (v) => Number(v).toFixed(2) },
        splitLine: { lineStyle: { color: C.split } },
      },
      {
        type: 'value',
        min: pctOf(yMin),
        max: pctOf(yMax),
        position: 'right',
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: C.muted, fontSize: 9, formatter: (v) => `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%` },
        splitLine: { show: false },
      },
    ],
    series: [{
      name: '价格',
      type: 'line',
      data: values,
      smooth: false,
      showSymbol: false,
      lineStyle: { width: 1.6, color },
      itemStyle: { color },
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: `rgba(${rgb},.26)` },
          { offset: 1, color: `rgba(${rgb},0)` },
        ]),
      },
      markLine: {
        silent: true,
        symbol: 'none',
        label: { show: false },
        lineStyle: { color: 'rgba(148,163,184,.45)', width: 1, type: 'dashed' },
        data: [{ yAxis: base }, ...segmentLines],
      },
    }],
  });
}

/* =========================================================
   自选基金盈亏（v2.8.0）：组合市值曲线 + 月度盈亏柱
   ========================================================= */
// 只在无损时缩写大额刻度，避免相邻刻度因四舍五入显示成同一个数。
function amountTick(n) {
  if (!Number.isFinite(n)) return '--';
  if (Math.abs(n) >= 100000 && n % 100 === 0) return +(n / 10000).toFixed(2) + '万';
  return n.toLocaleString('zh-CN', { maximumFractionDigits:2 });
}

export function fundPnlAreaChart(el, points, options = {}) {
  const rows = (Array.isArray(points) ? points : []).filter(p => p?.v != null && p.v !== "" && Number.isFinite(Number(p.v)));
  if (!el) return null;
  if (rows.length < 2) {
    clearPlot(el, options.emptyText || '净值历史不足，暂时画不出曲线', 'empty small');
    return null;
  }
  const cost = options.cost != null && Number.isFinite(Number(options.cost)) ? Number(options.cost) : null;
  const valueLabel = String(options.label || '组合市值');
  const costLabel = String(options.costLabel || '成本');
  const dates = rows.map((p) => String(p.d).slice(0, 10));
  const values = rows.map((p) => Number(p.v));
  const up = values[values.length - 1] >= values[0];
  const color = up ? C.up : C.down;
  const rgb = up ? '255,77,94' : '22,199,132';
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: 'rgba(56,189,248,.28)' } },
      formatter: (ps) => {
        const p = ps && ps[0];
        if (!p) return '';
        const idx = p.dataIndex;
        const v = values[idx];
        const pnl = cost ? v - cost : null;
        return `<div style="color:#b3c4da;font-size:inherit">${esc(dates[idx])}</div>
          <div style="font-size:inherit;color:#dbe7f6;margin-top:3px">${valueLabel} <b style="font-family:Bahnschrift">${v.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}</b></div>
          ${pnl === null ? '' : `<div style="font-size:inherit;color:${pnl >= 0 ? C.up : C.down};margin-top:2px">对成本 ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</div>`}`;
      },
    },
    // v2.32.0：右侧留出 30px，最后一个日期刻度不会被容器裁掉（手机端尤其明显）
    grid: { left: 5, right: 18, top: 14, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, hideOverlap: true, formatter: (v) => String(v).slice(5) },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true, minInterval:0.01, splitNumber:4,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: C.muted,
        fontSize: 8,
        formatter: amountTick,
      },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      type: 'line',
      data: values,
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 1.7, color },
      itemStyle: { color },
      areaStyle: {
        color: shade(0, 0, 0, 1, [
          { offset: 0, color: `rgba(${rgb},.26)` },
          { offset: 1, color: `rgba(${rgb},0)` },
        ]),
      },
      markLine: cost === null ? undefined : {
        silent: true,
        symbol: 'none',
        label: {
          show: true,
          position: 'insideEndTop',
          color: document.documentElement.dataset.theme === 'light' ? '#50647f' : '#9eafc6',
          fontSize: axisFont(),
          formatter: costLabel,
        },
        lineStyle: { color: 'rgba(245,196,81,.55)', width: 1, type: 'dashed' },
        data: [{ yAxis: cost }],
      },
    }],
  });
}

export function fundPnlMonthlyBars(el, months) {
  const rows = (Array.isArray(months) ? months : []).filter(m => m?.pnl != null && m.pnl !== "" && Number.isFinite(Number(m.pnl)));
  if (!el) return null;
  if (!rows.length) {
    clearPlot(el, '还没有满月数据', 'empty small');
    return null;
  }
  return setOption(el, {
    animationDuration: 400,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      axisPointer: { type: 'shadow', shadowStyle: { color: 'rgba(56,189,248,.04)' } },
      formatter: (ps) => {
        const row = rows[ps[0] && ps[0].dataIndex];
        if (!row) return '';
        return `<div style="font-size:inherit;color:#dbe7f6">${esc(row.label)}</div>
          <div style="font-size:inherit;color:${row.pnl >= 0 ? C.up : C.down};margin-top:3px">盈亏 <b style="font-family:Bahnschrift">${row.pnl >= 0 ? '+' : ''}${Number(row.pnl).toFixed(2)}</b></div>`;
      },
    },
    grid: { left: 5, right: 18, top: 14, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: rows.map((m) => m.label),
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, interval: 0 },
    },
    yAxis: {
      type: 'value',
      scale: true, minInterval:0.01, splitNumber:4,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: C.muted,
        fontSize: 8,
        formatter: amountTick,
      },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      type: 'bar',
      barWidth: '58%',
      data: rows.map((m) => ({
        value: Number(m.pnl),
        itemStyle: {
          color: Number(m.pnl) >= 0 ? 'rgba(255,77,94,.78)' : 'rgba(22,199,132,.78)',
          borderRadius: 3,
        },
      })),
    }],
  });
}

/* =========================================================
   v2.10.0：基金主题 / 组合对比 / 基金比较
   ---------------------------------------------------------
   所有入参都已在调用方归一化：
   - 主题历史：points = [{ d:'YYYY-MM-DD', v:number }]（等权归一，起点 100）
   - 组合对比：{ d, v }，v 为「相对区间起点的百分比」
   - 当日对比：{ t:'HH:MM', v:number }（百分比）
   ========================================================= */

/** 按日期并集对齐多条序列，缺失点前向填充（首点之前保持 null） */
function alignByKeySeries(seriesList, key = 'd') {
  const keys = [...new Set(seriesList.flatMap((s) => (s.points || []).map((p) => String(p[key]))))].sort();
  const filled = seriesList.map((s) => {
    const map = new Map((s.points || []).map((p) => [String(p[key]), Number(p.v)]));
    let last = null;
    return keys.map((k) => {
      const v = map.get(k);
      if (Number.isFinite(v)) last = v;
      return last;
    });
  });
  return { keys, filled };
}

export function themeHistoryChart(el, points) {
  const rows = (Array.isArray(points) ? points : []).filter((p) => Number.isFinite(Number(p.v)));
  if (!el) return null;
  if (rows.length < 2) {
    clearPlot(el, '历史走势暂不可用');
    return null;
  }
  const dates = rows.map((p) => String(p.d).slice(0, 10));
  const values = rows.map((p) => Number(p.v));
  const up = values[values.length - 1] >= values[0];
  const color = up ? C.up : C.down;
  return setOption(el, {
    animation: false,
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        const p = ps && ps[0];
        if (!p) return '';
        return `<div style="color:#b3c4da;font-size:inherit">${esc(dates[p.dataIndex])}</div>
          <div style="font-size:inherit;color:#dbe7f6;margin-top:3px">等权指数 <b style="font-family:Bahnschrift">${Number(values[p.dataIndex]).toFixed(2)}</b></div>`;
      },
    },
    grid: { left: 5, right: 18, top: 14, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, hideOverlap: true, formatter: (v) => String(v).slice(5) },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8 },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      type: 'line',
      data: values,
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 1.8, color },
      itemStyle: { color },
      areaStyle: { color: up ? 'rgba(255,77,94,.12)' : 'rgba(22,199,132,.12)' },
      markLine: {
        silent: true,
        symbol: 'none',
        label: { show: false },
        lineStyle: { color: 'rgba(148,163,184,.35)', width: 1, type: 'dashed' },
        data: [{ yAxis: 100 }],
      },
    }],
  });
}

export function dualSeriesChart(el, options = {}) {
  const primary = (options.primary || []).filter((p) => Number.isFinite(Number(p.v)));
  const secondary = (options.secondary || []).filter((p) => Number.isFinite(Number(p.v)));
  if (!el) return null;
  if (primary.length < 2 && secondary.length < 2) {
    clearPlot(el, '区间数据不足，暂时画不出对比曲线');
    return null;
  }
  const { keys, filled } = alignByKeySeries([
    { points: primary.map((p) => ({ d: p.d, v: p.v })) },
    { points: secondary.map((p) => ({ d: p.d, v: p.v })) },
  ]);
  const dates = keys;
  const meName = options.primaryName || '我的组合';
  const idxName = options.secondaryName || '上证指数';
  return setOption(el, {
    animation: false,
    legend: {
      top: 0,
      right: 6,
      itemWidth: 10,
      itemHeight: 6,
      textStyle: { color: C.muted, fontSize: 9 },
      data: [meName, idxName],
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        if (!ps || !ps.length) return '';
        const idx = ps[0].dataIndex;
        const lines = ps.map((p) => `<div style="font-size:inherit;color:${p.color};margin-top:2px">${esc(p.seriesName)} <b style="font-family:Bahnschrift">${Number(p.value).toFixed(2)}%</b></div>`);
        return `<div style="color:#b3c4da;font-size:inherit">${esc(dates[idx])}</div>${lines.join('')}`;
      },
    },
    grid: { left: 5, right: 18, top: 24, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: dates,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, hideOverlap: true, formatter: (v) => String(v).slice(5) },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v > 0 ? '+' : ''}${Number(v).toFixed(1)}%` },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      name: meName,
      type: 'line',
      data: filled[0],
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 2, color: C.accent },
      itemStyle: { color: C.accent },
      markLine: {
        silent: true,
        symbol: 'none',
        label: { show: false },
        lineStyle: { color: 'rgba(148,163,184,.3)', width: 1, type: 'dashed' },
        data: [{ yAxis: 0 }],
      },
    }, {
      name: idxName,
      type: 'line',
      data: filled[1],
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 1.4, color: 'rgba(245,196,81,.85)' },
      itemStyle: { color: 'rgba(245,196,81,.85)' },
    }],
  });
}

export function intradayCompareChart(el, options = {}) {
  const idx = (options.indexPoints || []).filter((p) => p && p.t && Number.isFinite(Number(p.v)));
  const mine = (options.portfolioPoints || []).filter((p) => p && p.t && Number.isFinite(Number(p.v)));
  if (!el) return null;
  if (!idx.length && !mine.length) {
    clearPlot(el, '盘中对比曲线暂不可用');
    return null;
  }
  const { keys, filled } = (() => {
    const all = [...new Set([...idx, ...mine].map((p) => String(p.t)))].sort();
    const build = (points) => {
      const map = new Map(points.map((p) => [String(p.t), Number(p.v)]));
      let last = null;
      return all.map((t) => {
        const v = map.get(t);
        if (Number.isFinite(v)) last = v;
        return last;
      });
    };
    return { keys: all, filled: [build(mine), build(idx)] };
  })();
  const meName = options.primaryName || '我的组合';
  const idxName = options.secondaryName || '上证指数';
  return setOption(el, {
    animation: false,
    legend: {
      top: 0,
      right: 6,
      itemWidth: 10,
      itemHeight: 6,
      textStyle: { color: C.muted, fontSize: 9 },
      data: [meName, idxName],
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        if (!ps || !ps.length) return '';
        const t = keys[ps[0].dataIndex];
        const lines = ps.map((p) => `<div style="font-size:inherit;color:${p.color};margin-top:2px">${esc(p.seriesName)} <b style="font-family:Bahnschrift">${Number(p.value).toFixed(2)}%</b></div>`);
        return `<div style="color:#b3c4da;font-size:inherit">${esc(t)}</div>${lines.join('')}`;
      },
    },
    grid: { left: 5, right: 18, top: 24, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: keys,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, interval: Math.max(0, Math.floor(keys.length / 8)), formatter: (v) => String(v).slice(0, 5) },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, formatter: (v) => `${v > 0 ? '+' : ''}${Number(v).toFixed(1)}%` },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: [{
      name: meName,
      type: 'line',
      data: filled[0],
      smooth: 0.1,
      showSymbol: false,
      connectNulls: true,
      lineStyle: { width: 2, color: C.accent },
      itemStyle: { color: C.accent },
    }, {
      name: idxName,
      type: 'line',
      data: filled[1],
      smooth: 0.1,
      showSymbol: false,
      connectNulls: true,
      lineStyle: { width: 1.4, color: 'rgba(245,196,81,.85)' },
      itemStyle: { color: 'rgba(245,196,81,.85)' },
    }],
  });
}

export function compareTrendChart(el, seriesList) {
  const list = (Array.isArray(seriesList) ? seriesList : [])
    .map((s) => ({ name: s.name || s.code || '', points: (s.points || []).filter((p) => Number.isFinite(Number(p.v))) }))
    .filter((s) => s.points.length >= 2);
  if (!el) return null;
  if (list.length < 2) {
    clearPlot(el, '对比走势需要至少两只基金的历史净值');
    return null;
  }
  const { keys, filled } = alignByKeySeries(list);
  const palette = ['#38bdf8', '#f5c451', '#a78bfa', '#34d399'];
  return setOption(el, {
    animation: false,
    legend: {
      top: 0,
      left: 0,
      itemWidth: 10,
      itemHeight: 6,
      textStyle: { color: C.muted, fontSize: 9 },
      data: list.map((s) => s.name),
    },
    tooltip: {
      ...TOOLTIP,
      trigger: 'axis',
      formatter: (ps) => {
        if (!ps || !ps.length) return '';
        const lines = ps.map((p) => `<div style="font-size:inherit;color:${p.color};margin-top:2px">${esc(p.seriesName)} <b style="font-family:Bahnschrift">${Number(p.value).toFixed(2)}</b></div>`);
        return `<div style="color:#b3c4da;font-size:inherit">${esc(keys[ps[0].dataIndex])}</div>${lines.join('')}`;
      },
    },
    grid: { left: 5, right: 18, top: 26, bottom: 6, containLabel:true },
    xAxis: {
      type: 'category',
      data: keys,
      boundaryGap: false,
      axisLine: { lineStyle: { color: C.line } },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8, hideOverlap: true, formatter: (v) => String(v).slice(5) },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: { color: C.muted, fontSize: 8 },
      splitLine: { lineStyle: { color: C.split } },
    },
    series: list.map((s, i) => ({
      name: s.name,
      type: 'line',
      data: filled[i],
      smooth: 0.2,
      showSymbol: false,
      lineStyle: { width: 1.6, color: palette[i % palette.length] },
      itemStyle: { color: palette[i % palette.length] },
    })),
  });
}

export { C as COLORS };
