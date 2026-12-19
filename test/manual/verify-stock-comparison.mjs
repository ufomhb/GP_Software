// 手动研究工具，默认只读本地、未入库的匿名行情快照。仅 --fetch 时联网。
// 每段独立建账，同一行情运行生产回放，再通过逐日重算核对收益、归因及风险敏感性。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import BT from '../../src/services/paper-backtest.js';
import Q from '../../src/services/paper-quant.js';
import L from '../../src/services/paper-ledger.js';
import Evidence from '../../src/services/stock-evidence.js';
import M from '../../lib/quant/stock-model.js';
import { attribution, entryFunnel } from './stock-attribution.mjs';
import { members, collect, digest } from './stock-comparison-data.mjs';
import { early } from './stock-comparison-early.mjs';

const end = '2026-12-18';
const rules = Q.settings({ ...Q.DEFAULTS, engine:'multi' });
const prior = { ...rules, engine:'adaptive' };
const limited = Q.settings({ ...rules, riskBps:5, exposurePct:50 });
const principal = 1000000;
const cfg = { fees:L.normalizeFees({}), trading:{ slippageScale:false, volumeCap:false } };
const engines = ['strategy','previous','control'];
const root = new URL('../../', import.meta.url);
const cache = new URL('.probe/stock-multi-20261219.json.gz', root);
const archive = new URL('docs/verification/stock-multi-20261219.json', root);
const code = ['lib/quant/stock-multi.js','src/services/stock-strategy.js','src/services/paper-quant-execution.js'];
// v2.45 的原策略源文件原样移至 stock-strategy-classic.js，档案键保持不变。
export const algorithms = () => Object.fromEntries(code.map(p => {
  const file = p === 'src/services/stock-strategy.js' ? 'src/services/stock-strategy-classic.js' : p;
  return [p,digest(readFileSync(new URL(file,root),'utf8').replace(/\r\n/g,'\n'))];
}));
const selected = (obj, keys) => Object.fromEntries(keys.map(k => [k,obj[k]]));
const net = v => selected(v,['pct','mdd','missingDays','buys','sells','winPct','fees','averageExposurePct','investedDays','blocked','turnoverPct']);
const draw = v => selected(v,['pct','mdd','buys','sells','missingDays']);
const rate = a => a.length ? L.round4(a.reduce((s,v) => s+v,0)/a.length) : null;

export function inputFor(d, group, window) {
  const minutes = !!d.market.minutes;
  const days = minutes ? 10 : 250;
  const last = d.market.bars.at(-1 - (2 - window) * days).d;
  const select = a => a.filter(b => b.d <= last).slice(-days-M.HISTORY);
  assert.ok(d.groups.includes(group));
  assert.ok(!minutes || window === 2);
  const ids = members(group);
  const stocks = d.stocks.filter(s => ids.includes(s.secid)).map(s => ({ ...s, bars:select(s.bars) }));
  assert.deepEqual(stocks.map(s => s.secid),ids);
  const index = select(d.market.bars);
  assert.equal(index.length,days+M.HISTORY);
  return { rules, days, end:last, principal, cfg, optimize:false, index, stocks,
    ...(minutes ? { interval:'5m', minutes:d.market.minutes } : {}) };
}

function dailyPanel(prepared, dayMap) {
  const result = [];
  for (const stock of prepared.series) for (const s of stock.samples) {
    if (!s.active || !s.prediction?.ready || !s.previousPrediction?.ready || !s.outcome) continue;
    const row = { up:s.prediction.up, previousUp:s.previousPrediction.up, referenceUp:s.referenceUp, ret:s.outcome.ret };
    if (!dayMap.has(s.signalDay)) dayMap.set(s.signalDay, []);
    dayMap.get(s.signalDay).push(row);
    result.push(row);
  }
  return Evidence.rates(Evidence.panel(result));
}

// 按日期合并各组后才抽样，避免把同一市场时点的股票当作独立重复试验。
function pooled(dayMap) {
  const days = [...dayMap.keys()].sort().map(day => dayMap.get(day));
  const intervals = {};
  for (const [name, target] of [['previous',r => r.previousUp > .5],['control',r => r.referenceUp]]) {
    const values = days.map(rows => ({ comparison:Evidence.compare(rows.filter(r => typeof r.referenceUp === 'boolean')
      .map(r => ({ ...r, referenceUp:target(r) }))) }));
    intervals[name] = Evidence.uncertainty(values).all;
  }
  return { panel:Evidence.rates(Evidence.panel(days.flat())), intervals };
}

function summarize(list, days) {
  const strategies = {};
  for (const key of [...engines,'limited','equal','index']) {
    const values = list.map(v => v[key]);
    const returns = values.map(x => x.pct).sort((a,b) => a-b);
    strategies[key] = { meanPct:rate(returns), medianPct:returns[Math.floor(returns.length/2)],
      meanMdd:rate(values.map(x => x.mdd)), worstMdd:Math.max(...values.map(x => x.mdd)),
      positive:returns.filter(v => v > 0).length, worstPct:returns[0],
      beats:list.filter(x => x.strategy.pct > x[key].pct).length,
      lowerMdd:list.filter(x => x.strategy.mdd < x[key].mdd).length };
    if (engines.includes(key)) {
      strategies[key].stressMean = [5,10].map(extra => rate(list.map(x => x.stress.find(v => v.extra === extra)[key].pct)));
    }
  }
  return { windows:list.length, strategies, ...pooled(days) };
}

function inspect(input, report, data) {
  const explain = {};
  for (const [key, plan] of [['strategy',rules],['previous',prior],['control',Q.DEFAULTS]]) {
    const replay = BT.simulate(data,plan,0,input.days,{ details:true });
    assert.deepEqual(net(replay),net(report[key]));
    explain[key] = attribution(data,replay);
    assert.deepEqual(report.attribution[key],selected(explain[key],['exposure','timing','stockAndExecution','fees','net']));
    assert.ok(Math.abs(['exposure','timing','stockAndExecution','fees'].reduce((s,k) => s+explain[key][k],0)-replay.pct) < .0003);
    if (key === 'previous') explain.rejected = replay.blockedBy;
  }
  explain.funnel = entryFunnel(BT.prepare({ ...input, rules:prior }),prior);
  assert.deepEqual(report.priorFunnel,explain.funnel);
  return explain;
}

// v2.45 档案完整存储了这三个窗口。仅剥离 v2.46 新增的诊断字段，
// 收益、费用、成交、估值、持仓天数和通过门槛等原字段仍逐一参与指纹核对。
function archivedWindow({issues,...window}) {
  assert.equal(window.passed,!issues.length);
  for(const key of ['candidate','baseline','hold']) {
    const {costs,missingStocks,missingQuotes,...metrics}=window[key];
    assert.ok(costs && missingStocks>=missingQuotes.length);
    window[key]=metrics;
  }
  return window;
}

export function compare(inputs, log = () => {}) {
  const groups = {};
  for (const [label,d] of Object.entries(inputs)) {
    const rows = [], days = new Map();
    for (const g of d.groups) for (const w of (d.market.minutes ? [2] : [0,1,2])) {
      const input = inputFor(d,g,w);
      const report = BT.run(input);
      const data = BT.prepare(input);
      assert.equal(report.strategy.to,input.end);
      assert.equal(report.days,input.days);
      const panel = dailyPanel(data,days);
      assert.deepEqual(panel,report.model.panel);
      const reduced = BT.simulate(data, limited, 0,input.days,{details:true});
      assert.deepEqual(net(reduced),net(report.reduced));
      const main = label === 'development' && g === 1 && w === 1;
      const row = { group:g, from:report.strategy.from, to:report.strategy.to, universe:report.universe, included:report.included,
        omitted:report.omitted.map(s => s.secid), gaps:report.gaps, interval:report.interval,
        strategy:net(report.strategy), previous:net(report.previous), control:net(report.control),
        limited:net(reduced), equal:net(report.equal), index:report.index, panel, entries:report.entries,
        validation:selected(report.validation,['wins','passed','reason']),
        stress:report.stress.map(v => ({ extra:v.extra, strategy:draw(v.strategy), previous:draw(v.previous), control:draw(v.control) })),
        ...(main ? { breakdown:inspect(input,report,data), validationWindows:report.validation.windows.map(archivedWindow),
          monthly:report.curve.filter((p,i,all) => p.day.slice(0,7) !== all[i+1]?.day.slice(0,7))
            .map(p => selected(p,['day','pct','control','previous','index','equal'])) } : {}) };
      rows.push(row);
      log(label,g,row.from,...[...engines,'limited'].map(k => row[k].pct + '/' + row[k].mdd));
    }
    groups[label] = { digest:digest(d), source:d.market.source, end:d.end,
      symbols:d.stocks.length, ...summarize(rows,days), rows };
  }
  return { asOf:end, principal, cfg, rules, limited,
    symbols:'scripts/fixtures/session-universe.json', lists:[1,2,3,4,5].map(members),
    algorithms:algorithms(),
    groups };
}

// 本地缓存仅放上述公开行情，禁止保存服务器配置、账户或认证信息。固定文件名，禁止覆盖。
export function saveCache(data) {
  mkdirSync(new URL('.probe/',root),{recursive:true});
  writeFileSync(cache,gzipSync(JSON.stringify(data)),{ flag:'wx' });
}
export const readCache = () => JSON.parse(gunzipSync(readFileSync(cache),{ maxOutputLength:100*1024*1024 }));
export function encode(report) {
  const s = JSON.stringify(report,(key,v) => key === 'rows' ? null : v,2);
  let i = 0;
  const groups = Object.values(report.groups);
  return s.replace(/"rows": null/g, () => '"rows": [\n' + groups[i++].rows.map(r => '        ' + JSON.stringify(r)).join(',\n') + '\n      ]') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || '--verify';
  assert.ok(['--verify','--fetch','--export'].includes(mode));
  if (mode === '--fetch') {
    const development = await collect([1,2],{asOf:end});
    const holdout = await collect([3,4,5],{asOf:end});
    const past = await early(development);
    const minutes = await collect([1],{asOf:end,minutes:true});
    saveCache({ development, holdout, past, minutes });
  }
  const data = readCache();
  assert.deepEqual(Object.keys(data),['development','holdout','past','minutes']);
  const results = compare(data, console.log);
  const json = encode(results);
  assert.deepEqual(JSON.parse(json),JSON.parse(JSON.stringify(results)));
  if (mode === '--export') {
    mkdirSync(new URL('docs/verification/',root),{recursive:true});
    writeFileSync(archive,json,{flag:'wx'});
  } else {
    const expected = JSON.parse(readFileSync(archive,'utf8'));
    // 首次留组检验以后只增加了除权日的数据衔接。保留首次算法指纹，另校验发布版的指纹。
    const adjusted = JSON.parse(readFileSync(new URL('docs/verification/stock-adjusted-20261219.json',root)));
    assert.deepEqual(results.algorithms,adjusted.algorithms);
    assert.equal(adjusted.base,digest(expected));
    const { algorithms:original, ...baseline } = expected;
    const { algorithms:released, ...replay } = JSON.parse(json);
    assert.equal(digest(replay),digest(baseline),'行情指纹或回测值有变化，不能视为复现');
    console.log('已复核',digest(expected));
  }
}
