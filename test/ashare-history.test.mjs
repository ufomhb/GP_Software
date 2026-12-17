import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDailyHistory, dailyPhase } from '../src/services/ashare-history.js';

const day = '2026-12-17';
const at = time => Date.parse(day + 'T' + time + '+08:00');
function fixture({ recent = 340, stale = false, fail = false } = {}) {
  const requests = [];
  const memory = new Map();
  const metrics = { concurrent: 0, max: 0 };
  let now = at('14:59:30');
  const fetch = createDailyHistory({
    today: () => day,
    clock: () => now,
    codeOf: id => id,
    async cached(key, ttl, loader) {
      assert.equal(ttl, 180000);
      if (!memory.has(key)) memory.set(key, loader());
      return { ...await memory.get(key), stale };
    },
    async request(url) {
      const query = new URL(url).searchParams;
      requests.push(query);
      metrics.max = Math.max(metrics.max, ++metrics.concurrent);
      await new Promise(resolve => setImmediate(resolve));
      metrics.concurrent--;
      if (fail && query.get('code') === 'bad') throw new Error('source unavailable');
      const count = query.get('start') === '20161217' ? 1800 : recent;
      return { ok: true, json: async () => [{ hq: Array.from({length:count}, (_, i) => [i, 0, 2100 - i]) }] };
    },
    build: (rows, fields) => rows.map((r, i) => ({ c: r[fields.c], prev: rows[i - 1]?.[fields.c] ?? null })),
  });
  return { fetch, requests, metrics, setClock: time => { now = at(time); } };
}

test('短周期评分共用日线，长图表独立加载，前收和真实采集时间均保留', async () => {
  const f = fixture();
  const short = await f.fetch('A', 120);
  f.setClock('14:59:50');
  const wider = await f.fetch('A', 240);
  assert.equal(f.requests.length, 1);
  assert.equal(wider.collectedAt, at('14:59:30'));
  assert.equal(f.requests[0].get('end'), '20261217');
  assert.equal(f.requests[0].get('start'), '20250715');
  const long = await f.fetch('A', 600);
  assert.equal(f.requests.length, 2);
  assert.equal(long.candles.length, 600);
  assert.deepEqual(short.candles, long.candles.slice(-120));
  f.setClock('15:00:01');
  const closed = await f.fetch('A', 120);
  assert.equal(f.requests.length, 3);
  assert.equal(closed.collectedAt, at('15:00:01'));
  assert.notEqual(dailyPhase(day, at('09:29:59')), dailyPhase(day, at('09:30:00')));
});

test('停牌或首根缺少前收时请求长历史，过期对象交给备用源处理', async () => {
  for (const recent of [20, 120]) {
    const f = fixture({ recent });
    const rows = await f.fetch('A', 120);
    assert.equal(f.requests.length, 2);
    assert.equal(rows.candles.length, 120);
    assert.equal(rows.candles[0].prev, 1980);
  }
  await assert.rejects(fixture({ stale: true }).fetch('A', 120), /过期/);
});

test('不同用户的日线请求统一限流，失败释放名额，不影响后续请求', async () => {
  const f = fixture({ fail: true });
  const result = await Promise.allSettled(Array.from({length:20}, (_, i) => f.fetch(i === 3 ? 'bad' : String(i), 120)));
  assert.equal(f.metrics.max, 6);
  assert.equal(f.metrics.concurrent, 0);
  assert.equal(result.filter(x => x.status === 'rejected').length, 1);
  assert.equal(result.at(-1).value.candles.length, 120);
});

test('收到限流后在重试间隔内不继续请求该源，超时后可恢复', async () => {
  let now = at('10:20:00'), sent = 0;
  const fetch = createDailyHistory({
    today: () => day, clock: () => now, codeOf: x => x,
    cached: (key, ttl, loader) => loader(),
    request: async () => {
      sent++;
      return { ok: false, status: 503, headers: { get: () => '120' } };
    },
  });
  await assert.rejects(fetch('A', 120), /503/);
  now += 119999;
  await assert.rejects(fetch('B', 120), /备用源/);
  assert.equal(sent, 1);
  now++;
  await assert.rejects(fetch('C', 120), /503/);
  assert.equal(sent, 2);
});
