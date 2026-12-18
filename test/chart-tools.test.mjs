import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { compareReturns, compareLegend, initialWindow, readWindow, bindWindow } from '../public/js/chart-tools.js';

const days = Array.from({length:251}, (_,i) => new Date(Date.UTC(2025,0,i+1)).toISOString().slice(0,10));
const line = (name, base, step) => ({name,secid:name,data:days.map((d,i) => [d,base+i*step])});

test('指数对比与多周期表都从 N 个交易日前的收盘价算起，使用同一日期轴', () => {
  const items = [line('甲',100,1),line('乙',2000,-1)];
  for (const n of [20,60,120,250]) {
    const [a,b] = compareReturns(items,n);
    assert.equal(a.data.length,n+1);
    assert.equal(a.data[0][0], days.at(-1-n));
    assert.deepEqual(a.data.map(p => p[0]), b.data.map(p => p[0]));
    assert.equal(a.data[0][1],0);
    assert.equal(b.data[0][1],0);
    assert.equal(a.changePct,(350/(350-n)-1)*100);
    assert.equal(b.changePct,(1750/(1750+n)-1)*100);
  }
  assert.equal(items[0].data.length,251);
});

test('指数缺报时缩短共同区间，中间缺口保留为空值，不把零或空值当作有效报价', () => {
  const a = line('甲',10,1), b = line('乙',200,2);
  b.data.pop();
  b.data[229][1] = 0;
  b.data[232][1] = null;
  a.data.reverse();
  const rows = compareReturns([a,b,{data:[]}],20);
  assert.equal(rows[0].data[0][0],days[230]);
  assert.equal(rows[0].data.at(-1)[0],days[249]);
  assert.equal(rows[1].data[2][1],null);
  assert.deepEqual(compareReturns([a],20),[]);
  assert.deepEqual(compareReturns([a,{data:[['2000-01-01',1],['2000-01-02',2]]}],20),[]);
});

test('对比图例转义外部名称，按代码保存显隐', () => {
  const unsafe = '<img src=x onerror=alert(1)>';
  const html = compareLegend([{name:unsafe,secid:'a" onclick="x',color:'#000',changePct:0}],new Set(['a" onclick="x']));
  const el = JSDOM.fragment(html).querySelector('button');
  assert.equal(el.getAttribute('aria-pressed'),'false');
  assert.equal(el.getAttribute('onclick'),null);
  assert.equal(el.querySelector('img'),null);
  assert.ok(el.textContent.includes(unsafe));
});

test('K 线：窄屏默认近 60 根，桌面近 120 根，优先使用仍有效的日期区间', () => {
  assert.deepEqual(initialWindow(days,390),{start:191,end:250});
  assert.deepEqual(initialWindow(days,1200),{start:131,end:250});
  assert.deepEqual(initialWindow(days.slice(0,16),320),{start:0,end:15});
  const zoom = {startValue:days[42],endValue:days[95]};
  assert.deepEqual(initialWindow(days,390,zoom),{start:42,end:95});
  assert.deepEqual(initialWindow(days.slice(100),390,zoom),{start:91,end:150});
  assert.deepEqual(readWindow(days,zoom),{start:42,end:95});
  assert.deepEqual(readWindow(days,{startValue:0,endValue:51}),{start:0,end:51});
  assert.deepEqual(readWindow(days,{start:20,end:80}),{start:50,end:200});
});

test('拖动与快捷区间双向联动，全部包含首条，缩放后保存的是日期', () => {
  const root = JSDOM.fragment('<div class="quote-workbench"><div id="plot"></div><div class="plot-range" hidden></div></div>');
  let dz = {startValue:191,endValue:250}, updated, callback;
  const chart = {
    getOption:()=>({dataZoom:[dz]}),
    on:(_,fn)=>{callback=fn;}, off:()=>{},
    dispatchAction:action=>{dz=action;callback();},
  };
  bindWindow(root.querySelector('#plot'),chart,days,value=>{updated=value;});
  const active = () => root.querySelector('.is-active')?.dataset.bars;
  assert.equal(active(),'60');
  root.querySelector('[data-bars="30"]').click();
  assert.equal(active(),'30');
  assert.deepEqual(updated,{startValue:days[221],endValue:days[250],followBars:30});
  const next = [...days,'2025-09-09'];
  assert.deepEqual(initialWindow(next,390,updated),{start:222,end:251});
  root.querySelector('[data-bars="0"]').click();
  assert.equal(active(),'0');
  assert.equal(updated.startValue,days[0]);
  assert.deepEqual(initialWindow(next,390,updated),{start:0,end:251});
  chart.dispatchAction({startValue:0,endValue:29});
  assert.equal(active(),undefined);
  assert.equal(updated.endValue,days[29]);
  assert.deepEqual(initialWindow(next,390,updated),{start:0,end:29});
});
