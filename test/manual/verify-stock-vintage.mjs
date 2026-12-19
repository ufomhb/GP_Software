// 固定在回测开始之前公布的选股名单。完全独立于管理后台与账户，只有 --fetch 访问公开行情。
// 华夏上证50ETF 2023年中期报告，7.3 节按公允价值排序的前 50 只，不复制组合权重。
// https://static.cninfo.com.cn/finalpage/2023-08-30/1217726185.PDF#page=58
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {gunzipSync,gzipSync} from 'node:zlib';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import BT from '../../src/services/paper-backtest.js';
import Q from '../../src/services/paper-quant.js';
import M from '../../lib/quant/stock-model.js';
import Actions from '../../src/services/stock-actions.js';
import {collect,digest,previouslyUsed} from './stock-comparison-data.mjs';
import {algorithms} from './verify-stock-comparison.mjs';

const ids = (
  '600519 601318 600036 601166 600900 600276 600030 601899 600887 601012' + ' ' +
  '601398 600309 603259 600028 601668 601288 601888 601088 600031 600048' + ' ' +
  '600406 600438 600050 600809 600690 601728 688111 600089 600436 601857' + ' ' +
  '603501 603288 601390 600905 603986 601225 600104 600111 601919 603799' + ' ' +
  '601628 600893 688599 600745 600010 601669 600196 601066 601633 603260'
).split(' ').map(code=>'1.'+code);
assert.equal(new Set(ids).size,50);
const novel = ids.filter(id=>!previouslyUsed(id));
const archive = new URL('../../docs/verification/stock-vintage-20261219.json',import.meta.url);
const timeline = new URL('stock-vintage-status-20261219.json',archive);
const cache = new URL('../../.probe/stock-vintage-20261219.json.gz',import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file,archive)));
const base = read('stock-multi-20261219.json');
const reference = read('stock-adjusted-20261219.json');
const modes = ['noActions','withActions','costAndImpact'];
const fillCosts = { fees:{...base.cfg.fees,slippageBps:5}, trading:{slippageScale:true,volumeCap:true,volumeCapPct:1} };
const groups = [0,1];
const list = g => ids.slice(25*g,25*g+25);

async function snapshot() {
  const data = await collect(groups,{asOf:base.asOf,list});
  assert.equal(data.market.bars.at(-1)?.d,base.asOf);
  const from = data.market.bars[0].d;
  const rows = [];
  for (const g of groups) rows.push(...await Actions.request(list(g),from,base.asOf));
  Actions.convert(rows,ids,from,base.asOf);
  mkdirSync(new URL('.',cache),{recursive:true});
  writeFileSync(cache,gzipSync(JSON.stringify({data,rows})),{flag:'wx'});
}

const compact = ({pct,mdd,buys,sells,averageExposurePct,missingDays,winPct,fees,haltedAt}) =>
  ({pct,mdd,buys,sells,exposure:averageExposurePct,missingDays,winPct,fees,halted:!!haltedAt});

function measure(data,rules,limited,cfg) {
  const simulate = (plan,hold=false) => compact(BT.simulate({...data,cfg},plan,0,data.dates.length,{details:true,hold}));
  return {strategy:simulate(rules), previous:simulate({...rules,engine:'adaptive'}),
    control:simulate(Q.DEFAULTS), limited:simulate(limited), equal:simulate(rules,true)};
}

// 每个 250 日窗口分别建账，再独立跑 750 日，防止重置回撤高点和停买状态扭曲结论。
// 主检验使用未出现在前几轮研究中的股票，补充分红，单边 5 基点再加成交冲击和 1% 成交份额上限。
// 另报全名单、原口径和补充分红零滑点，禁止事后从中选择结果或修改策略。
// 2026 年 4 月 30 日停牌，5 月 6 日起实施风险警示。此前不能倒用今天的 *ST 名称排除该股。
// 公告 https://static.cninfo.com.cn/finalpage/2026-04-30/1225266560.PDF#page=2
// 已有持仓按系统原逻辑继续估值，不假定可以在停牌日卖出。
function statusEvents(stocks,end) {
  const first = '2023-08-30', change = '2026-04-30';
  return [first,change].filter(date=>date<=end).map(date=>({
    date, at:Date.parse(date+'T09:00:00+08:00'),
    items:stocks.map(({secid,name,ratio})=>secid==='1.600745'
      ? {secid,name:date===first ? '闻泰科技' : '*ST闻泰',ratio:date===first ? .1 : .05} : {secid,name,ratio}),
  }));
}

export function examine(snapshot,log=()=>{},historical=false) {
  assert.equal(digest(base),reference.base);
  assert.deepEqual(algorithms(),reference.algorithms);
  const {data,rows} = snapshot, {rules,limited,principal,cfg} = base;
  const market = data.market.bars;
  assert.deepEqual(data.stocks.map(s=>s.secid),ids);
  assert.equal(market.at(-1).d,base.asOf);
  assert.ok(market.length>=750+M.HISTORY);
  const actions = Actions.convert(rows,ids,market[0].d,base.asOf);
  const results = [];
  for (const [name,universe] of [['new',novel],['all',ids]]) {
    for (const [period,days] of [[0,250],[1,250],[2,250],[2,750]]) {
      const end = market.at(-1-(2-period)*250).d;
      const select = b => b.filter(a=>a.d<=end).slice(-days-M.HISTORY);
      const index = select(market);
      const stocks = data.stocks.filter(s=>universe.includes(s.secid)).map(s=>({...s,bars:select(s.bars)}));
      const input = {index,stocks,days,end,principal,cfg,rules,optimize:false,
        ...(historical?{ snapshots:statusEvents(stocks,end) }:{})};
      const events = actions.filter(e=>universe.includes(e.secid) && e.exDate>=index[0].d && e.exDate<=end);
      const raw = BT.prepare(input);
      const report = BT.run({...input,events,cfg:fillCosts});
      const adjusted = BT.prepare({...input,events});
      const from = raw.dates[0];
      const row = {name,days,from,end,included:report.included,total:stocks.length,omitted:report.omitted.map(s=>s.secid),
        events:events.filter(e=>e.exDate>=from).length,gaps:report.gaps,index:report.index,
        noActions:measure(raw,rules,limited,cfg),withActions:measure(adjusted,rules,limited,cfg),
        costAndImpact:measure(adjusted,rules,limited,fillCosts),
        passed:report.validation.passed, panel:report.model.panel,intervals:report.model.panelIntervals};
      assert.equal(report.strategy.to,end);
      assert.equal(report.strategy.from,from);
      assert.equal(report.days,days);
      for(const k of ['strategy','previous','control','equal','limited']) {
        assert.deepEqual(row.costAndImpact[k],compact(report[k==='limited'?'reduced':k]));
      }
      log(name,days,from,end,row.included,row.gaps,...modes.map(k=>[row[k].strategy.pct,row[k].strategy.mdd,row[k].previous.pct,row[k].control.pct].join('/')));
      results.push(row);
    }
  }
  return { inputs:digest(snapshot),base:reference.base,algorithms:reference.algorithms,ids,novel,
    published:'2023-08-30',end:base.asOf,fillCosts,results };
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const mode=process.argv[2] || '--verify';
  assert.ok(['--fetch','--export','--verify'].includes(mode));
  if(mode==='--fetch') await snapshot();
  const input = JSON.parse(gunzipSync(readFileSync(cache),{maxOutputLength:20*1024*1024}));
  if(mode==='--fetch') console.log('固定名单',ids.length,'只，全新股票',novel.length,'只，快照',digest(input));
  else {
    const historical=process.argv.includes('--timeline');
    const target=historical?timeline:archive;
    const result = examine(input,console.log,historical);
    if(historical) {
      const current=read(archive);
      assert.equal(current.inputs,result.inputs);
      result.today=digest(current);
      result.status={secid:'1.600745',suspended:'2026-04-30',warning:'2026-05-06'};
      for (const [i,r] of result.results.entries()) {
        const original=current.results[i];
        assert.equal(r.included,original.included+1);
        assert.equal(r.from,original.from);
        assert.equal(r.end,original.end);
      }
    }
    if(mode==='--export') writeFileSync(target,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
    else assert.deepEqual(result,read(target));
  }
}
