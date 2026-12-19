// 独立报告中每种口径、滑点、风险预算都重新建账。图表抽取每五日收盘和首末点，
// 所有指标均来自完整路径。逐项核对三个滑点、冲击限量及降低预算的已归档数据。
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import BT from '../../src/services/paper-backtest.js';
import Q from '../../src/services/paper-quant.js';
import {inputFor,readCache,algorithms} from './verify-stock-comparison.mjs';
import {readActions} from './stock-comparison-actions.mjs';
import {members,digest} from './stock-comparison-data.mjs';
const path = new URL('../../docs/verification/stock-report-20261219.html',import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file,path)));

// 核对研究说明中出现的两笔路径分歧及回撤停买。只对固定名单和归档行情断言。
function checkPath(v,cost) {
  if (cost===10) {
    assert.equal(new Date(v.haltedAt).toISOString().slice(0,10),'2025-04-07');
    return;
  }
  const trade = v.fills.find(f => f.day==='2025-02-13' && f.secid==='1.600732' && f.side==='buy');
  assert.equal(trade?.shares,cost==='impact' ? 1700 : 1800);
  const next = v.fills.find(f => f.day==='2025-02-14' && f.secid==='1.600720' && f.side==='buy');
  assert.equal(next?.shares,cost==='impact' ? 100 : undefined);
}

function vintage() {
  const d = read('stock-vintage-status-20261219.json');
  assert.equal(d.today,digest(read('stock-vintage-20261219.json')));
  return d.results.map(w=>{
    const {name,from,end,days,index,panel,costAndImpact} = w;
    const {n,up} = panel.commonModel;
    const values = ['strategy','previous','control'].map(k=>{
      const {pct,mdd,missingDays,halted} = costAndImpact[k];
      return {pct,mdd,missingDays,halted};
    });
    return {name,from,end,days,values,index:index.pct,n,up,
      hits:[panel.commonModel,panel.commonPrevious,panel.commonScore].map(x=>100*(x.hitUp+x.hitOther)/n)};
  });
}

export function build(snapshots,actions) {
  const first = read('stock-multi-20261219.json'), adjusted = read('stock-adjusted-20261219.json');
  const sensitive = read('stock-sensitivity-20261219.json');
  assert.deepEqual(adjusted.algorithms,algorithms());
  assert.equal(digest(actions.events),adjusted.eventsDigest);
  assert.equal(sensitive.base,digest(first));
  assert.equal(sensitive.actions,adjusted.eventsDigest);
  const results = [];
  const maps = ['commonModel','commonPrevious','commonScore'];
  for (const [key,d] of Object.entries(snapshots)) {
    assert.equal(digest(d),first.groups[key].digest);
    for (const group of d.groups) for (const w of d.market.minutes ? [2] : [0,1,2]) {
      const input = inputFor(d,group,w), ids = members(group);
      const row = first.groups[key].rows.find(q => q.to===input.end && q.group===group);
      const check = adjusted.rows.find(q => q.name===key && q.to===input.end && q.group===group);
      const extra = sensitive.rows.find(q => q.key===key && q.to===input.end && q.group===group);
      const window = {key,group,w,from:row.from,to:row.to,included:row.included,total:ids.length,
        gaps:row.gaps,index:row.index.pct,interval:row.interval};
      for (const use of [false,true]) {
        const expected = use ? check : row;
        const events = !use ? [] : actions.events.filter(e => ids.includes(e.secid)
          && e.exDate >= input.index[0].d && e.exDate <= input.end);
        const data = BT.prepare({...input,events});
        const measured = BT.assessment(data);
        assert.deepEqual(measured.panel,expected.panel);
        if (use) assert.deepEqual(measured.panelIntervals,check.intervals);
        const series = data.dates.map((day,i) => i).filter(i => !i || d.market.minutes || (i+1)%5===0);
        assert.equal(series.at(-1),input.days-1);
        window.dates = series.map(i=>data.dates[i]);
        const scenarios = {};
        for (const bps of [0,5,10,'impact']) {
          const scenario = {...data,cfg:bps==='impact' ? sensitive.fillCosts
            : {...data.cfg,fees:{...data.cfg.fees,slippageBps:bps}}};
          const choices = [input.rules,{...input.rules,engine:'adaptive'},Q.DEFAULTS,first.limited];
          scenarios[bps] = choices.map((rules,i)=>{
            const label = ['strategy','previous','control','limited'][i];
            const v = BT.simulate(scenario,rules,0,input.days,{details:true});
            if (use && row.breakdown && i===2 && bps) checkPath(v,bps);
            const entries = d.market.minutes ? null : BT.entryCheck(scenario,v.fills);
            if (!bps) {
              if (entries && i<3) assert.deepEqual(entries,expected.entries[label]);
              for (const k of ['pct','mdd','buys','sells','winPct','averageExposurePct','missingDays']) {
                assert.equal(v[k],expected[label][k]);
              }
            } else if (bps==='impact') {
              if(use && extra) for (const k of ['pct','mdd','buys','sells']) assert.equal(v[k],extra.costs[label][k]);
            } else if (i<3) {
              const value = use ? check.stress.find(x => x[0]===bps)[i+1] : row.stress.find(x => x.extra===bps)[label].pct;
              assert.equal(v.pct,value);
            }
            return {pct:v.pct,mdd:v.mdd,exposure:v.averageExposurePct,win:v.winPct,buys:v.buys,sells:v.sells,
              gaps:v.missingDays,fees:v.fees,series:series.map(i=>v.curve[i].pct),entries};
          });
        }
        const {n,up} = expected.panel.commonModel;
        window[use?'actions':'regular'] = {scenarios, events:use ? check.events : 0,
          ready:measured.ready, intervals:measured.panelIntervals,
          n, up, equal:expected.equal.pct, validation:use ? check.validation : row.validation.passed,
          hits:maps.map(k => {const v=expected.panel[k];return [v.hitUp,v.hitOther,v.brier];})};
      }
      results.push(window);
      console.log(key,group,row.from,'ok');
    }
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || '--verify';
  assert.ok(['--verify','--build'].includes(mode));
  const data = build(readCache(),readActions());
  let html = readFileSync(path,'utf8');
  for (const [id,rows] of [['dataset',data],['vintage-data',vintage()]]) {
    const start = '<script type="application/json" id="'+id+'">';
    const i = html.indexOf(start), j = html.indexOf('</script>',i);
    assert.ok(i>=0 && j>i && html.indexOf(start,i+1)===-1);
    if (mode==='--build') {
      const text = '[\n'+rows.map(r=>JSON.stringify(r).replaceAll('<','\\u003c')).join(',\n')+'\n]';
      html = html.slice(0,i+start.length)+text+html.slice(j);
    } else assert.equal(digest(JSON.parse(html.slice(i+start.length,j))),digest(rows));
  }
  if (mode==='--build') writeFileSync(path,html);
}
