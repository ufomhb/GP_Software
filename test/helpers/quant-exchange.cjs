'use strict';

// 仅由隔离测试实例预载。使用真实的报价解析器、预热、定时任务、工作线程及 SQLite。
// 缩短定时器间隔以验证并发和跨轮次幂等，模拟盘时钟固定在同一个有效交易时点。
if (require('node:worker_threads').isMainThread) {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = fs.realpathSync(__dirname);
  const temp = fs.realpathSync(require('node:os').tmpdir());
  if (path.dirname(root) !== temp || !path.basename(root).startsWith('gp-test-')
      || !process.argv.includes('--host=127.0.0.1')) throw new Error('行情夹具只允许临时回环服务');
  const { now, ticks, bySymbol } = require('./market-fixture.json');
  // 单独注入策略时钟，身份验证、数据库有效期仍然使用系统时钟。
  const runner = require('./src/services/paper-quant-runner');
  const create = runner.createQuantRunner;
  runner.createQuantRunner = deps => create({ ...deps, clock: () => now });
  const interval = global.setInterval;
  global.setInterval = (fn, ms, ...args) => interval(fn, ms === 60000 && String(fn).includes('paperQuant.tick()') ? 350 : ms, ...args);
  global.fetch = async target => {
    const url = new URL(target);
    if (url.pathname.includes('/api/qt/ulist.np/get')) {
      const diff = url.searchParams.get('secids').split(',').map(k => ticks[k]).filter(Boolean);
      return Response.json({ data: { diff } });
    }
    if (url.pathname.endsWith('MarketDataService.getKLineData')) {
      const rows = bySymbol[url.searchParams.get('symbol')];
      if (rows) return Response.json(rows.slice(-Number(url.searchParams.get('datalen'))));
    }
    throw new Error('禁用测试实例外网请求');
  };
}
