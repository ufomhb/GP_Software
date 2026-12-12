/**
 * 图表层 option 快照测试（v2.33.0）
 *
 * 为什么需要：charts.js 有两千多行，但测试里一直用「ECharts 替身」把 setOption 吞掉，
 * 等于这层从来没被真正执行过——改错一个 series 类型、xAxis 少一维，单测全绿、页面才炸。
 *
 * 做法：用 jsdom + 一个会记录 option 的 ECharts 替身，调真实函数断言关键结构
 * （series 类型、数据长度、轴数据条数）。只锁「结构契约」，不锁颜色/边距这类样式细节。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 记录最后一次 setOption 的 ECharts 替身 */
function makeEcharts() {
  const calls = [];
  const inst = {
    setOption(option) { calls.push(option); return this; },
    resize() {},
    dispose() {},
    getOption() { return {}; },
    getWidth() { return 600; },
    getHeight() { return 320; },
    on() {},
    off() {},
    dispatchAction() {},
  };
  const echarts = {
    calls,
    init() { return inst; },
    getInstanceByDom() { return inst; },
    dispose() {},
    registerMap() {},
    graphic: { LinearGradient: class { constructor(...args) { this.args = args; } } },
    format: {},
  };
  return echarts;
}

async function mount() {
  const dom = new JSDOM('<!doctype html><html><body><div id="chart"></div></body></html>', { pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  dom.window.echarts = makeEcharts();
  const url = `${pathToFileURL(join(ROOT, 'public/js/charts.js')).href}?t=${Date.now()}`;
  const mod = await import(url);
  return { dom, mod, echarts: dom.window.echarts, el: dom.window.document.getElementById('chart') };
}

const candles = Array.from({ length: 40 }, (_, i) => ({
  d: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
  o: 10 + i * 0.1,
  c: 10 + i * 0.12,
  h: 10.5 + i * 0.12,
  l: 9.8 + i * 0.1,
  v: 1000 + i * 10,
  pct: 0.5,
}));

test('图表：areaChart 输出折线序列与日期轴', async () => {
  const { mod, echarts, el } = await mount();
  mod.areaChart(el, candles);
  assert.equal(echarts.calls.length, 1, '应当调用一次 setOption');
  const opt = echarts.calls[0];
  assert.ok(Array.isArray(opt.series) && opt.series.length >= 1, 'series 不能为空');
  assert.equal(opt.series[0].type, 'line');
  assert.equal(opt.series[0].data.length, candles.length, '折线点数应与 K 线根数一致');
  assert.equal(opt.xAxis.data.length, candles.length, 'x 轴刻度应逐根对应');
});

test('图表：candleChart 输出 K 线 + 均线 + 成交量', async () => {
  const { mod, echarts, el } = await mount();
  mod.candleChart(el, { candles, series: {}, analysis: null }, { zoomStart: 20 });
  const opt = echarts.calls[0];
  const types = opt.series.map((s) => s.type);
  assert.ok(types.includes('candlestick') || types.includes('line'), '至少要有价格序列');
  assert.ok(opt.series.length >= 2, 'K 线图应当有主图 + 成交量/均线');
  assert.ok(opt.dataZoom, 'K 线图必须带 dataZoom（否则用户无法缩放）');
});

test('图表：distributionChart 每个分桶一根柱', async () => {
  const { mod, echarts, el } = await mount();
  const buckets = [
    { key: 'lt-7', label: '≤-7%', count: 3 },
    { key: 'flat', label: '平', count: 10 },
    { key: 'gt7', label: '≥7%', count: 2 },
  ];
  mod.distributionChart(el, buckets, 15);
  const opt = echarts.calls[0];
  const bar = opt.series.find((s) => s.type === 'bar') || opt.series[0];
  assert.ok(bar, '应当有柱状序列');
  assert.equal(bar.data.length, buckets.length, '分桶数与柱子数必须一致');
});

test('图表：数据不足时走空态，不抛错', async () => {
  const { mod, echarts, el } = await mount();
  mod.areaChart(el, []);
  assert.equal(echarts.calls.length, 0, '空数据不应调用 setOption');
  assert.match(el.innerHTML, /暂无/, '应当给出空态提示');
});

test('图表：disposeChartsIn 能销毁子树里的实例', async () => {
  const { dom, mod, el } = await mount();
  const child = dom.window.document.createElement('div');
  el.appendChild(child);
  let disposed = 0;
  dom.window.echarts.getInstanceByDom = (node) => (node === child ? { dispose() { disposed += 1; } } : null);
  const n = mod.disposeChartsIn(el);
  assert.equal(n, 1);
  assert.equal(disposed, 1, '实例必须真的被 dispose');
});
