import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, createFundPaperData } from '../src/services/fund-paper-data.js';
import Training from '../src/services/stock-training.js';
import Model from '../lib/quant/stock-model.js';
import Signal from '../src/services/fund-add-signal.js';
import { sample, market, id, at } from './helpers/adaptive-stock.mjs';

const day = '2026-12-01';
const fund = { code: '010001', name: '测试基金', held: true };
const positions = (weights = [5, 5, 5, 5], first = 600001) =>
  weights.map((weight, i) => ({ market: '1', code: String(first + i), weight }));

function pooled(weights, votes, total = weights.reduce((sum, v) => sum + v, 0)) {
  const stocks = positions(weights).map(s => ({ secid: '1.' + s.code, weight: s.weight }));
  const signals = new Map(stocks.map(({ secid }, i) => [secid, votes[i]]));
  return aggregate({ code: fund.code, proxy: '', stocks, total }, signals);
}

test('以有效披露权重判断 65% 多空方向，多周期三个版本合成一票，冲突弃权', () => {
  const split = pooled([7.1, 5.9, 4.8, 2.2], [1, 1, -1, -1].map(side => ({ rules: side, adaptive: side })));
  assert.deepEqual(split.engines.rules, { count: 4, weight: 20, side: 1 });
  assert.equal(split.side, 1);
  const weak = pooled([7, 5.99, 4.8, 2.21], [1, 1, -1, -1].map(side => ({ rules: side, adaptive: -1 })));
  assert.equal(weak.engines.rules.side, 0);
  assert.equal(weak.side, 0);
  const side = vote => pooled([5, 5, 5, 5], Array(4).fill(vote)).side;
  assert.equal(side({ multi: 1, breadth: 1, trend: 1 }), 0);
  assert.equal(side({ rules: 1, adaptive: 1, multi: 1, breadth: -1 }), 0);
  assert.equal(side({ adaptive: 1, multi: -1, trend: -1 }), 0);
  assert.equal(side({ rules: -1, trend: -1 }), -1);
});

test('有效权重须覆盖披露的一半且达到 15%，每个引擎需四只有方向的股票', () => {
  const votes = Array(4).fill({ rules: 1, adaptive: 1 });
  assert.equal(pooled([4, 4, 4, 3], votes, 30).side, 1);
  assert.deepEqual(pooled([4, 4, 4, 3], votes, 30.01).engines, {});
  assert.deepEqual(pooled([4, 4, 4, 2.99], votes).engines, {});
  for (const invalid of [undefined, { adaptive: 0 }, { adaptive: true }, { rules: 2 }]) {
    assert.deepEqual(pooled([6, 6, 6, 6], [...votes.slice(0, 3), invalid]).engines, {});
  }
});

function fixture(options = {}) {
  const e = { now: at(day, '14:20'), profiles: [], runs: [], batches: [], holidays: [], corporate: [] };
  e.service = createFundPaperData({
    clock: () => e.now, holidaysOf: () => e.holidays, corporateOf: () => e.corporate,
    isQdii: name => /QDII/.test(name),
    profileFor: code => {
      e.profiles.push(code);
      return e.profile?.(code) ?? { stocks: positions() };
    },
    routeFor: p => p.etfName === 'QDII' ? 'qdii' : p.etfCode && p.stockWeight < 15 ? 'etf' : 'holdings',
    historyFor: () => ({ candles: [{ d: '2026-11-30' }], source: 'fixture' }),
    limitRatio: () => .1,
    compute: input => {
      e.runs.push(input);
      return new Map(input.stocks.map(s => [s.secid, {}]));
    },
    quotesFor: ids => {
      e.batches.push(ids);
      return ids.map(secid => ({ secid, side: e.side ?? 1 }));
    },
    signalsFor: ({ ids, quotes }) => new Map(ids.map(k => [k, { rules: quotes.get(k).side, multi: quotes.get(k).side }])),
    ...options,
  });
  return e;
}

test('联接基金只取目标 ETF 持股，排除 QDII、延迟披露、未持有、重复、无效及过期重仓', async () => {
  const e = fixture();
  e.profile = code => ({
    '010001': { stocks: positions([.5], 600123), etfCode: '510300' },
    '010005': { stocks: positions(), etfName: 'QDII' },
    '010006': { stocks: [...positions(), ...positions([5])] },
    '010007': { stocks: positions(), stale: true },
    '010008': { stocks: positions([5, -1, 5, 5, 5]) },
    '010009': { stocks: [], etfCode: '010009' },
  }[code]);
  const rows = Array.from({ length: 9 }, (_, i) => ({ ...fund, code: '01000' + (i + 1) }));
  rows[1].held = false;
  rows[2].name = '海外 QDII';
  const result = await e.service.collect(rows, day, ['010004']);
  assert.deepEqual(e.profiles.sort(), ['010001', '010005', '010006', '010007', '010008', '010009', '510300']);
  assert.deepEqual(e.batches, [[Model.INDEX, ...positions().map(s => '1.' + s.code)]]);
  assert.deepEqual(result.funds.map(f => [f.code, f.proxy, f.side]), [[fund.code, '510300', 1]]);
});

test('同日并发预热共用模型，报价每次重取，缓存到期、股票事件或组合变化重新预热', async () => {
  const e = fixture();
  const rows = [fund, { ...fund, code: '010002' }];
  const first = e.service.warm(rows, day);
  assert.equal(e.service.warm([...rows].reverse(), day), first);
  await first;
  assert.equal(e.batches.length, 0);
  assert.equal(e.runs[0].stocks.length, 4);
  assert.ok(e.runs[0].stocks.every(s => s.multi && s.enhanced && s.limit === .1));
  e.now = at(day, '14:30');
  assert.equal((await e.service.collect(rows, day)).funds[0].side, 1);
  e.side = -1;
  assert.equal((await e.service.collect(rows, day)).funds[0].side, -1);
  assert.equal(e.runs.length, 1);
  assert.equal(e.batches.length, 2);
  e.now = at(day, '14:35');
  await e.service.warm(rows, day);
  e.corporate = [{ secid: id, exDate: day }];
  await e.service.warm(rows, day);
  await e.service.warm([fund], day);
  assert.equal(e.runs.length, 3);
  assert.deepEqual(e.runs.at(-1).corporate, e.corporate);
});

test('报价时补识别出 QDII，剔除其独有股票，不反复训练或纳入广度',async () => {
  const e = fixture();
  e.profile = code => ({ stocks:positions([5,5,5,5], code === fund.code ? 600001 : 600101) });
  const other = { ...fund, code:'010002' };
  await e.service.warm([fund,other],day);
  const result = await e.service.collect([fund,{...other,name:'海外 QDII'}],day);
  assert.equal(e.runs.length,1);
  assert.equal(result.funds.length,1);
  assert.deepEqual(e.batches[0],[Model.INDEX, ...positions().map(s=>'1.'+s.code)]);
});

test('多只基金轮流纳入重仓股，80 只上限下每只基金均有覆盖，报价分批请求', async () => {
  const e = fixture();
  const rows = Array.from({ length: 9 }, (_, i) => ({ ...fund, code: '01000' + (i + 1) }));
  e.profile = code => ({ stocks: positions(Array(10).fill(4), 600001 + 10 * Number(code.at(-1))) });
  const { funds } = await e.service.collect(rows, day);
  assert.deepEqual(e.batches.map(b => b.length), [50, 31]);
  assert.equal(new Set(e.batches.flat()).size, 81);
  assert.deepEqual(e.runs.map(run => run.stocks.length),[20,20,20,20]);
  assert.equal(new Set(e.runs.flatMap(run => run.stocks.map(s=>s.secid))).size,80);
  assert.deepEqual(funds.map(f => f.engines.rules.count), [9, 9, 9, 9, 9, 9, 9, 9, 8]);
});

test('缺少一只报价或日线时，真实引擎不以其余三只替代门槛，不重复使用上次投票', async () => {
  const { histories, quotes } = market(sample(285), day);
  const get = (map, secid) => map.get(secid === Model.INDEX ? secid : id);
  let missing = false, stale = false;
  const e = fixture({
    compute: Training.train, signalsFor: undefined,
    historyFor: secid => ({ ...get(histories, secid), stale: stale && secid === id }),
    quotesFor: ids => ids.filter(k => !missing || k !== id).map(secid =>
      ({ ...get(quotes, secid), secid, code: secid.slice(2), quoteAt: e.now })),
  });
  e.now = at(day);
  const scan = async () => (await e.service.collect([fund], day)).funds[0];
  const live=await scan();
  assert.ok(Signal.validInput(live.basket));
  assert.deepEqual(live.engines, {
    rules: { count: 4, weight: 20, side: -1 }, adaptive: { count: 4, weight: 20, side: 1 },
  });
  missing = true;
  assert.deepEqual((await scan()).engines, {});
  assert.equal((await scan()).basket,undefined);
  missing = false;
  stale = true;
  e.now = at(day, '14:55');
  assert.deepEqual((await scan()).engines, {});
});

test('指数缺报、昨收冲突或报价过期时，依然保持原技术评分，禁止用旧分时为基金预测',async()=>{
  const {histories,quotes}=market(sample(285),day);
  const get=(map,k)=>map.get(k===Model.INDEX?k:id);
  let state='ok';
  const e=fixture({
    compute:Training.train,signalsFor:undefined,
    historyFor:k=>get(histories,k),
    quotesFor:ids=>ids.filter(k=>k!==Model.INDEX || state!=='missing').map(secid=>{
      const q={...get(quotes,secid),secid,code:secid.slice(2),quoteAt:e.now};
      if(secid===Model.INDEX){
        if(state==='stale')q.quoteAt-=90001;
        if(state==='changed')q.prevClose+=.1;
      }
      return q;
    }),
  });
  e.now=at(day);
  for (state of ['ok','missing','changed','stale']) {
    const row=(await e.service.collect([fund],day)).funds[0];
    assert.equal(row.engines.rules.side,-1);
    assert.equal(!!row.basket,state==='ok');
  }
});

test('预热异常只短暂缓存，恢复后可用新信号', async () => {
  let attempts = 0;
  const e = fixture({ compute: () => {
    if (++attempts === 1) throw new Error('模拟预热超时');
    return new Map([[id, {}]]);
  } });
  const collect = () => e.service.collect([fund], day);
  assert.equal(await collect(), null);
  e.now += 59999;
  assert.equal(await collect(), null);
  assert.equal(attempts, 1);
  e.now++;
  assert.equal((await collect()).funds[0].side, 1);
  assert.equal(attempts, 2);
});

test('休市、日期不符、请求跨日或超时均无结果，数据源和计算故障可降级', async () => {
  const e = fixture();
  assert.equal(await e.service.collect([fund], '2026-12-02'), null);
  e.holidays = [day];
  assert.equal(await e.service.collect([fund], day), null);
  assert.equal(e.profiles.length, 0);
  const bad = () => { throw new Error('模拟故障'); };
  for (const key of ['profileFor', 'historyFor', 'compute', 'quotesFor', 'signalsFor']) {
    assert.equal(await fixture({ [key]: bad }).service.collect([fund], day), null, key);
  }
  for (const end of [at('2026-12-02', '14:20'), at(day, '14:20') + 3000]) {
    const x = fixture({ quotesFor: () => { x.now = end; return []; }, signalsFor: () => new Map() });
    assert.equal(await x.service.collect([fund], day), null);
  }
  const slow = fixture({ timeout: 20, quotesFor: () => new Promise(() => {}) });
  assert.equal(await slow.service.collect([fund], day), null);
});
