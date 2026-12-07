/**
 * 数据源降级 / 自愈回归（v2.31.1）
 *
 * 背景：东财 push2 的行情（ulist.np）/ 板块（clist）等接口被上游风控时会直接掐断连接，
 * 备用源接管是预期行为。但旧实现有两个坑，导致提示「一直报」且不会自愈：
 *   1) 冷却到期后首选源只是回到「未知」档，而刚成功的备用源是「最近成功」档，
 *      于是备用源永远排在最前，首选源再也不会被请求 —— 一次瞬时故障 = 永久降级；
 *   2) 没有任何定时探测，只能等页面静默 5 分钟（成功记录过期）或管理员手动点「探测」。
 *
 * 这里锁住四件事：
 *   - 冷却到期后首选源会被重新尝试（半开重试）；
 *   - status().active 用「最近一次真正返回数据的源」，冷却刚到期时不假报已恢复；
 *   - recover() 只在「已降级且首选源冷却已到期」时探测一次；
 *   - 行情补齐用的 silent 调用失败不记冷却（不借补位把源反复重打）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const source = require('../lib/source.js');

const capStatus = (key) => source.status().capabilities.find((c) => c.key === key);

/** 把 Date.now 前移 offset 毫秒执行（冷却 / 成功记录都是有时间窗的，必须能模拟时间流逝）。 */
function withFakeNow(offset, fn) {
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base + offset;
  return Promise.resolve().then(fn).finally(() => {
    Date.now = realNow;
  });
}

test('半开重试：首选源冷却到期后会被重新尝试，而不是永久粘在备用源', async () => {
  let em = 0;
  source.register('quotes', {
    eastmoney: async () => {
      em += 1;
      throw new Error('UND_ERR_SOCKET');
    },
    tencent: async () => [{ secid: '1.000001' }],
    sina: async () => [{ secid: '1.000001' }],
  });

  const first = await source.run('quotes', [[], 'cn']);
  assert.equal(first.source, 'tencent', '首选源失败后应切到备用源');
  assert.equal(capStatus('quotes').active, 'tencent');
  assert.ok(source.status().degraded >= 1, '降级应被 status 统计到');

  await source.run('quotes', [[], 'cn']);
  assert.equal(em, 1, '冷却期内不应该反复打首选源');

  await withFakeNow(91_000, async () => {
    const third = await source.run('quotes', [[], 'cn']);
    assert.equal(third.source, 'tencent');
    assert.equal(em, 2, '冷却到期后必须重新试一次首选源（半开）');
  });
});

test('active 取「最近真正服务的源」：没收到数据前不能声称首选源已恢复', async () => {
  const st = capStatus('quotes');
  assert.equal(st.active, 'tencent');
  await withFakeNow(30 * 60 * 1000, async () => {
    assert.equal(capStatus('quotes').active, 'tencent', '冷却过了但没探测成功，仍应如实显示备用源');
  });
});

test('自愈探测：首选源恢复后 active 回到首选源，degraded 归零', async () => {
  let emOk = false;
  source.register('sectors', {
    eastmoney: async () => {
      if (!emOk) throw new Error('UND_ERR_SOCKET');
      return [{ code: 'BK1036' }];
    },
    sina: async () => [{ code: 'BK_SINA' }],
  });

  const first = await source.run('sectors', ['industry']);
  assert.equal(first.source, 'sina');
  assert.equal(capStatus('sectors').active, 'sina');

  const early = await source.recover();
  assert.equal(
    early.some((r) => r.capability === 'sectors'),
    false,
    '首选源还在冷却时不应该探测上游',
  );

  emOk = true;
  await withFakeNow(91_000, async () => {
    const rows = await source.recover();
    const hit = rows.find((r) => r.capability === 'sectors');
    assert.ok(hit, '冷却到期后应该探测一次首选源');
    assert.equal(hit.ok, true);
    assert.equal(capStatus('sectors').active, 'eastmoney', '探测成功后应立即切回首选源');
  });
});

test('silent 补位失败不记冷却，正常调用失败仍然记', async () => {
  source.register('stockFlow', {
    eastmoney: async () => {
      throw new Error('UND_ERR_SOCKET');
    },
    sina: async () => [{ secid: '1.000001' }],
  });

  await assert.rejects(source.runProvider('stockFlow', 'eastmoney', ['1.000001'], { silent: true }));
  assert.equal(source.isCoolingDown('stockFlow', 'eastmoney'), false, 'silent 补位失败不能把源打进冷却');

  await assert.rejects(source.runProvider('stockFlow', 'eastmoney', ['1.000001']));
  assert.equal(source.isCoolingDown('stockFlow', 'eastmoney'), true, '正常调用失败仍要记冷却');
});

test('补齐 / 手动探测成功不会把主源错报成备用源', async () => {
  // 承接第一个用例：quotes 当前由腾讯服务
  assert.equal(capStatus('quotes').active, 'tencent');
  await source.runProvider('quotes', 'sina', [[], 'cn']);
  assert.equal(capStatus('quotes').active, 'tencent', '补位成功不改变「当前服务的源」');

  await source.probe('quotes');
  assert.equal(capStatus('quotes').active, 'tencent', '手动探测也不会改写「当前服务的源」');
});

test('首选源就是新浪的能力（涨跌幅榜）不会因为切到东财就误报「东财不可用」', () => {
  const st = source.status();
  const rank = st.capabilities.find((c) => c.key === 'rank');
  assert.equal(rank.primary, 'sina', '涨跌幅榜的首选源是新浪');
  assert.equal(rank.fallbackLoss, '');
});
