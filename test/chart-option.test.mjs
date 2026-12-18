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

test('分时昨收缺报时不压低价格轴、不显示涨跌百分比；缺失分钟保留空档', async () => {
  const {mod, echarts, el} = await mount();
  const minute = [101, null, 99].map((c,i) => ({d:'2026-12-15 09:3'+i, c, a:1000000, v:10}));
  mod.intradayChart(el, {candles:minute, preClose:null, index:true, fullSession:true, volume:false});
  const opt = echarts.calls[0];
  assert.ok(opt.yAxis[0].min > 90 && opt.yAxis[0].max < 110);
  assert.equal(opt.yAxis[1].axisLabel.formatter(101),'');
  assert.equal(opt.series[0].markLine,undefined);
  assert.equal(opt.xAxis[0].data[0],'09:30');
  assert.equal(opt.xAxis[0].data.at(-1),'15:00');
  assert.ok(!opt.xAxis[0].data.includes('12:00'));
  assert.deepEqual(opt.series[0].data.slice(0,4),[101,null,99,null]);
  assert.equal(opt.series[0].connectNulls,false);
  assert.equal(opt.series[1].data[2],100);
  assert.equal(opt.series.length,2);
  assert.match(opt.tooltip.formatter([{dataIndex:1}]),/暂无/);
  assert.doesNotMatch(opt.tooltip.formatter([{dataIndex:2}]),/NaN|%/);
  mod.intradayChart(el, {candles:minute, preClose:100, index:true, fullSession:true});
  const live = echarts.calls[1];
  assert.match(live.tooltip.formatter([{dataIndex:0}]),/\+1\.00%/);
  assert.match(live.tooltip.formatter([{dataIndex:2}]),/-1\.00%/);
  assert.equal(live.series.at(-1).type,'bar');
});

test('叠加图使用百分比坐标，缺失位置断线，提示文字转义', async () => {
  const {mod,echarts,el} = await mount();
  const dates = ['2026-12-11','2026-12-14','2026-12-15'];
  mod.indexCompareChart(el,[{name:'甲',color:'#123456',data:dates.map((d,i)=>[d,[0,null,1.2][i]])}]);
  const opt = echarts.calls[0];
  assert.deepEqual(opt.xAxis.data,dates);
  assert.equal(opt.yAxis.axisLabel.formatter(2.5),'2.5%');
  assert.equal(opt.series[0].connectNulls,false);
  assert.deepEqual(opt.series[0].data,[0,null,1.2]);
  const title = opt.tooltip.formatter([{axisValue:dates[1],marker:'',seriesName:'<img>',value:null}]);
  assert.match(title,/&lt;img&gt;.*—/);
  assert.doesNotMatch(title,/0\.00%|<img>/);
});

test('板块热力图仅取成交额最大的有效记录，原排行不变，缺报不显示为 0%', async () => {
  const {mod,echarts,el} = await mount();
  const input = [0,2,4,null,6,-1].map((amountYi,i) => ({code:'A'+i,amountYi,pct:null,name:'<金融>',main:null}));
  const items = mod.rankHeatSectors(input,2);
  assert.deepEqual(items.map(s=>s.code),['A4','A2']);
  assert.equal(input[0].code,'A0');
  mod.sectorTreemap(el,items);
  const opt = echarts.calls[0];
  const data = opt.series[0].data[0];
  assert.equal(data.value,6);
  assert.equal(data.code,'A4');
  const tip = opt.tooltip.formatter({data});
  assert.match(tip,/&lt;金融&gt;.*—/);
  assert.doesNotMatch(tip,/0\.00%|<金融>|NaN/);
});

test('资金条两边使用同一量尺，净流出保留符号，上期缺报不画成零值', async () => {
  const {mod,echarts,el} = await mount();
  mod.sectorFlowBar(el,[5,-30,-10,4,0,null].map((main,i)=>({name:'板块'+i,main,pct:null})),{limit:1});
  const bar = echarts.calls[0];
  assert.equal(bar.xAxis.min,-30);
  assert.equal(bar.xAxis.max,30);
  assert.deepEqual(bar.series[0].data.map(x=>x.value),[5,-30]);
  assert.match(bar.yAxis[1].axisLabel.formatter('',1),/^-30/);
  assert.doesNotMatch(bar.tooltip.formatter([{dataIndex:1}]),/0\.00%|NaN/);
  mod.sectorCompareBar(el,{inflow:[{name:'甲',current:1,previous:null},{name:'乙',current:null,previous:3}]});
  assert.deepEqual(echarts.calls[1].series[1].data.map(x=>x.value),[null]);
});

test('K 线起点为 0 时首根可见，指标与成交量同步，缺涨幅不补零', async () => {
  const {mod,echarts,el} = await mount();
  const rows = candles.map(c=>({...c,pct:null}));
  const values = rows.map(c=>c.c);
  mod.candleChart(el,{candles:rows,series:{kdjK:values,kdjD:values,kdjJ:values}},
    {indicator:'kdj',zoomStartValue:0,zoomEndValue:29});
  const opt = echarts.calls[0];
  for (const z of opt.dataZoom) {
    assert.equal(z.startValue,0);
    assert.equal(z.endValue,29);
    assert.deepEqual(z.xAxisIndex,[0,1,2]);
  }
  assert.match(opt.tooltip.formatter([{dataIndex:0}]),/--/);
  assert.doesNotMatch(opt.tooltip.formatter([{dataIndex:0}]),/0\.00%|NaN/);
});

test('清空图表同时释放实例、点击操作与旧图层，错误信息按文本处理', async () => {
  const {mod,echarts,el} = await mount();
  let count=0;
  echarts.getInstanceByDom=()=>({dispose(){count++;}});
  el.innerHTML='<canvas></canvas>';
  el.onclick=()=>{};
  mod.clearPlot(el,'<i>数据暂缺</i>');
  assert.equal(count,1);
  assert.equal(el.onclick,null);
  assert.equal(el.querySelector('i,canvas'),null);
  assert.equal(el.textContent,'<i>数据暂缺</i>');
});

test('图表跟随容器尺寸变化，忽略不可见或未变的尺寸，弹窗关闭时停止监听', async () => {
  const {mod,echarts,el} = await mount();
  el.className = 'modal-chart';
  const instance = echarts.getInstanceByDom(el);
  let active = false, callback, watched, resized = 0;
  echarts.getInstanceByDom = target => target === el && active ? instance : null;
  echarts.init = () => { active = true; return instance; };
  instance.resize = () => { resized++; };
  window.ResizeObserver = class {
    constructor(fn) { callback = fn; }
    observe(target) { watched = target; }
    unobserve(target) { if (watched === target) watched = null; }
  };
  mod.areaChart(el, candles);
  assert.equal(watched,el);
  let frame;
  window.requestAnimationFrame = fn => { frame = fn; return 1; };
  const notify = (width,height) => callback([{target:el, contentRect:{width,height}}]);
  notify(0,0);
  frame();
  notify(600,320);
  frame();
  assert.equal(resized,0);
  notify(592,320);
  notify(600,296);
  assert.equal(resized,0);
  frame();
  assert.equal(resized,1);
  notify(400,296);
  mod.disposeChartsIn(el.parentNode);
  frame();
  assert.equal(resized,1);
  assert.equal(watched,null);
});

test('基金净值轴、提示框都保留四位小数，普通行情仍用两位，小字与特大字分级', async () => {
  const { mod, echarts, el } = await mount();
  const data = [{d:'2026-11-16',c:1.2344},{d:'2026-11-17',c:1.2345}];
  document.documentElement.dataset.font = 's';
  mod.areaChart(el,data,undefined,{axes:true});
  const stock = echarts.calls.at(-1);
  assert.equal(stock.yAxis.axisLabel.formatter(1.2345),'1.23');
  document.documentElement.dataset.font = 'xl';
  mod.areaChart(el,data,undefined,{axes:true,decimals:4});
  const fund = echarts.calls.at(-1);
  assert.equal(fund.yAxis.axisLabel.formatter(1.2345),'1.2345');
  assert.match(fund.tooltip.formatter([{axisValue:data[1].d, value:data[1].c}]),/1\.2345/);
  assert.ok(fund.xAxis.axisLabel.fontSize > stock.xAxis.axisLabel.fontSize);
  assert.ok(fund.grid.left > stock.grid.left);
});

test('K 线转竖屏时图例分行且主副图不重叠，尺寸更新不重置选股者的缩放和指标', async () => {
  const { mod, echarts, el } = await mount();
  document.documentElement.dataset.font = 'xl';
  el.className = 'modal-chart';
  let width = 786;
  Object.defineProperties(el,{clientWidth:{get:()=>width},clientHeight:{value:288}});
  const series = Object.fromEntries(['ma5','ma10','ma20','ma60','macd','dif','dea'].map(k=>[k,candles.map(c=>c.c)]));
  mod.candleChart(el,{candles,series},{indicator:'macd',zoomStartValue:10,zoomEndValue:39});
  const wide = echarts.calls.at(-1);
  assert.ok(!wide.legend.data.includes(''));
  assert.ok(wide.dataZoom);
  width = 294;
  mod.resizeCharts();
  const narrow = echarts.calls.at(-1);
  assert.ok(narrow.legend.data.includes(''));
  assert.ok(narrow.grid[0].top > wide.grid[0].top);
  assert.equal(narrow.grid.length,3);
  narrow.grid.forEach((g,i) => {
    assert.ok(g.height > 0);
    assert.ok(g.top + g.height < (narrow.grid[i+1]?.top ?? el.clientHeight));
  });
  assert.equal(narrow.dataZoom,undefined);
  assert.equal(narrow.series,undefined);
  width = 786;
  mod.resizeCharts();
  assert.deepEqual(echarts.calls.at(-1).legend.data, wide.legend.data);
});

test('分时图根据旋转后的可用宽度调整刻度，午休标签不挤在一起', async () => {
  const { mod, echarts, el } = await mount();
  document.documentElement.dataset.font = 'xl';
  el.className = 'main-chart';
  let width = 314;
  Object.defineProperties(el,{clientWidth:{get:()=>width},clientHeight:{value:226}});
  mod.intradayChart(el,{preClose:10, fullSession:true, candles:candles.map((c,i)=>({
    ...c,d:'2026-12-10 10:'+String(i).padStart(2,'0')
  }))});
  const portrait = echarts.calls.at(-1);
  const labels = opt => opt.xAxis[0].data.filter(t=>opt.xAxis[0].axisLabel.formatter(t));
  assert.equal(labels(portrait).length,4);
  assert.ok(portrait.grid[0].bottom > portrait.grid[1].height+portrait.xAxis[0].axisLabel.fontSize);
  width = 790;
  mod.resizeCharts();
  const landscape = echarts.calls.at(-1);
  assert.ok(labels(landscape).length > labels(portrait).length);
  assert.ok(labels(landscape).includes('11:30'));
  assert.ok(!labels(landscape).includes('13:00'));
  assert.equal(landscape.series,undefined);
});

test('涨跌分布按宽度切换横条和竖柱，分类、数值与提示保持相同顺序', async () => {
  const {mod, echarts, el} = await mount();
  document.documentElement.dataset.font = 'xl';
  let width = 285;
  Object.defineProperties(el, {clientWidth:{get:()=>width},clientHeight:{value:300}});
  const buckets = Array.from({length:11}, (_,i)=>({label:'分组'+i,count:i*4,tone:i<5?'up':'down'}));
  mod.distributionChart(el,buckets,220);
  const portrait = echarts.calls.at(-1);
  assert.equal(portrait.yAxis.type,'category');
  assert.equal(portrait.yAxis.inverse,true);
  assert.deepEqual(portrait.yAxis.data,buckets.map(b=>b.label));
  assert.match(portrait.tooltip.formatter([{name:'分组1',value:4}]),/分组1.*4 家/);
  width = 804;
  mod.resizeCharts();
  const landscape = echarts.calls.at(-1);
  assert.equal(landscape.xAxis.type,'category');
  assert.deepEqual(landscape.xAxis.data,portrait.yAxis.data);
  assert.deepEqual(landscape.series[0].data.map(p=>p.value),buckets.map(b=>b.count));
});

test('组合市值和月盈亏刻度保留足够精度，空数据释放旧图，缺报不会画成零', async () => {
  const {mod, echarts, el} = await mount();
  document.documentElement.dataset.font = 'xl';
  mod.fundPnlAreaChart(el,[{d:'2026-11-01',v:13500},{d:'2026-11-02',v:null},{d:'2026-11-03',v:14000}],{cost:null});
  const area = echarts.calls.at(-1);
  assert.deepEqual(area.series[0].data,[13500,14000]);
  assert.equal(area.series[0].markLine,undefined);
  assert.equal(area.tooltip.textStyle.fontSize,14);
  mod.fundPnlMonthlyBars(el,[{label:'11',pnl:null},{label:'12',pnl:-123.45}]);
  const bars = echarts.calls.at(-1);
  assert.equal(bars.series[0].data.length,1);
  for (const graph of [area,bars]) {
    const label = graph.yAxis.axisLabel;
    assert.ok(label.hideOverlap);
    assert.equal(label.fontSize,13);
    assert.notEqual(label.formatter(13500),label.formatter(14000));
    assert.notEqual(label.formatter(2.01),label.formatter(2.02));
    assert.equal(label.formatter(-125000),'-12.5万');
  }
  let disposed = 0;
  echarts.getInstanceByDom(el).dispose = ()=>disposed++;
  mod.fundPnlAreaChart(el,[],{emptyText:'<i>尚无数据</i>'});
  assert.equal(disposed,1);
  assert.ok(!el.classList.contains('chart-host'));
  assert.equal(el.querySelector('i'),null);
  assert.equal(el.textContent,'<i>尚无数据</i>');
});
