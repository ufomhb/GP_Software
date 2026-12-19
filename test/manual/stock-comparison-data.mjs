// 联网对照测试只使用项目公开名单。临时实例不启用自动交易，行情不含用户信息。
import assert from 'node:assert/strict';
import { existsSync, realpathSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { startApp, bootstrapAdmin } from '../helpers/app.mjs';
import Q from '../../src/services/paper-quant.js';
import M from '../../lib/quant/stock-model.js';
import L from '../../src/services/paper-ledger.js';

const universe = JSON.parse(readFileSync(new URL('../../scripts/fixtures/session-universe.json', import.meta.url)));
assert.equal(new Set(universe).size, 200);
// 前版已检查名单前 80 只及下列 14 只。其余三组保留到定版后单独检验，缺报不补位。
const seen = new Set(['0.000001','1.600000','1.600519','0.000333','1.600036','1.601318','1.600276',
  '0.300750','0.000858','0.002594','1.601088','1.600900','1.601398','0.000651']);
export const previouslyUsed = id => seen.has(id) || universe.includes(id);
export function members(group) {
  assert.ok(Number.isInteger(group) && group >= 1 && group <= 5);
  return universe.slice((group - 1) * 40, group * 40).filter(id => group <= 2 || !seen.has(id));
}
export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

export async function collect(groups, { asOf, minutes = false, depth = 1000, list = members } = {}) {
  const ids = groups.flatMap(list);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length > 0 && ids.length <= 200 && ids.every(Q.isStock));
  const now = Date.now(), today = L.shanghaiDateKey(now);
  const last = now >= Date.parse(today + 'T15:30:00+08:00') ? today
    : L.shanghaiDateKey(now - 86400000);
  const end = asOf && asOf < last ? asOf : last;
  const app = await startApp({ mode: 'sqlite', env: {
    GP_IMAC_DISABLE: '1', GP_NAS_DISABLE: '1', GP_SWITCH_DISABLE: '1', GP_LOGS_LOCAL: '1',
    GP_WRITER_DIR: '', GP_WRITER_HOME: '', GP_REQUIRE_WRITER: '', GP_REQUIRE_WITNESS: '',
    GP_ROLE_FILE: '', GP_DATA_DIR: '', GP_INSTANCE: '', GP_PAPER_CLOCK: '', GP_PAPER_HOURS_DISABLE: '0',
  } });
  const result = { end, groups, depth, stocks: [] };
  try {
    assert.match(app.base, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(realpathSync(dirname(app.work)), realpathSync(tmpdir()));
    const c = await bootstrapAdmin(app, 'quantstudy', randomBytes(20).toString('hex'));
    const check = async () => {
      const account = await c.get('/api/paper');
      assert.equal(account.status, 200);
      const state = await c.get('/api/admin/paper/quant');
      assert.equal(state.status, 200);
      assert.equal(state.body.enabled, false);
      const { cash, orders, trades, positions } = account.body;
      return { cash, orders, trades, positions };
    };
    const initial = await check();
    const names = new Map();
    for (const g of groups) {
      const quotes = await c.get('/api/quotes?secids=' + list(g).join(','));
      assert.equal(quotes.status, 200);
      for (const q of quotes.body.items) names.set(q.secid, q.name);
    }
    const candles = async (id, intraday) => {
      const query = intraday ? '&limit=600&klt=5' : '&limit=' + depth + '&klt=101';
      const { status, body } = await c.get('/api/kline?secid=' + id + '&fqt=0' + query);
      if (status !== 200 || body?.stale || body?.fqt !== 0 || !Array.isArray(body?.candles)
          || (intraday && body.source !== 'sina')) return { source:'', bars:[] };
      const bars = body.candles.filter(b => String(b.d).slice(0,10) <= end)
        .map(({ d, o, h, l, c, v, a, pct }) => ({ d, o, h, l, c, v, a, pct }));
      return { source:body.source, bars };
    };
    const queue = [M.INDEX, ...ids], feed = new Map();
    async function worker() {
      while (queue.length) {
        const secid = queue.shift();
        const data = await candles(secid, false);
        if (minutes) data.minutes = (await candles(secid, true)).bars;
        feed.set(secid, data);
      }
    }
    await Promise.all(Array.from({ length:4 }, worker));
    result.market = feed.get(M.INDEX);
    const index = result.market.bars;
    assert.ok(index.length >= 3 * 250 + M.HISTORY, '需要至少 990 根沪深 300 日线');
    assert.ok(index.every((b,i) => M.validBar(b) && (!i || b.d > index[i-1].d)));
    result.stocks = ids.map(secid => ({ secid, name: names.get(secid) || '', ratio: /^[01]\.(30|68)/.test(secid) ? .2 : .1, ...feed.get(secid) }));
    assert.deepEqual(await check(), initial);
  } finally { await app.stop(); }
  assert.ok(!existsSync(app.work));
  return result;
}
