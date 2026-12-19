// 仅供手动复核。旧区间超出应用日线缓存深度，取独立行情源的未复权 day 字段。
// 历史比较沿用同一固定名单和当前名称过滤，不能消除生存者偏差。
import assert from 'node:assert/strict';
import { members } from './stock-comparison-data.mjs';
import M from '../../lib/quant/stock-model.js';

const end = '2023-11-15';
const ranges = [['2019-06-01','2021-11-30'], ['2021-12-01',end]];

async function segment(symbol, from, to) {
  const query = [symbol,'day',from,to,640,''].join(',');
  const url = 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=' + encodeURIComponent(query);
  const res = await fetch(url, { signal:AbortSignal.timeout(15000) });
  assert.ok(res.ok);
  const rows = (await res.json()).data?.[symbol]?.day;
  assert.ok(Array.isArray(rows), '缺少未复权行情');
  const bars = rows.map(([d,o,c,h,l,v]) => ({ d, o:Number(o), h:Number(h), l:Number(l),
    c:Number(c), v:Number(v), a:null }));
  assert.ok(bars.every((b,i) => b.d >= from && b.d <= to && (!i || b.d > bars[i-1].d)
    && M.validBar(b) && Number.isFinite(b.v) && b.v >= 0));
  return bars;
}

export async function early(data) {
  const ids = members(1);
  const queue = [M.INDEX,...ids], feed = new Map();
  async function worker() {
    while (queue.length) {
      const id = queue.shift();
      const symbol = (id.startsWith('1.') ? 'sh' : 'sz') + id.slice(2);
      const bars = [], missing = [];
      for (const [from,to] of ranges) {
        try { bars.push(...await segment(symbol,from,to)); }
        catch {
          try { bars.push(...await segment(symbol,from,to)); }
          catch { missing.push([from,to]); }
        }
      }
      bars.forEach((b,i) => { b.pct = i ? (b.c / bars[i-1].c - 1) * 100 : null; });
      feed.set(id,{ source:'tencent', bars, missing });
    }
  }
  await Promise.all(Array.from({ length:3 },worker));
  const market = feed.get(M.INDEX);
  assert.equal(market.bars.at(-1)?.d, end);
  assert.ok(market.bars.length >= M.HISTORY + 750);
  // 两个数据源重叠的指数交易日应能对齐，遇到数据异常先停止对比。
  const current = new Map(data.market.bars.map(b => [b.d,b.c]));
  const overlap = market.bars.filter(b => current.has(b.d));
  assert.ok(overlap.length > 0 && overlap.every(b => Math.abs(current.get(b.d) - b.c) < .02));
  const stocks = ids.map(secid => {
    const { name, ratio } = data.stocks.find(s => s.secid === secid);
    return { secid, name, ratio, ...feed.get(secid) };
  });
  return { end, groups:[1], ranges, market, stocks };
}
