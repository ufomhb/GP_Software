'use strict';
// 仅由 trace-watch-session.mjs 复制到临时应用后启用。被动计时，无请求重写、无正文或请求头记录。
const dc = require('node:diagnostics_channel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

function sourceOf(origin, pathname, index) {
  const u = new URL(pathname, origin);
  if (u.protocol !== 'https:' || u.origin !== String(origin)) return;
  const arg = name => u.searchParams.get(name) || '';
  let source, code;
  if (u.hostname === 'q.stock.sohu.com' && u.pathname === '/hisHq') {
    source = 'sohu';
    code = /^cn_(\d{6})$/.exec(arg('code'))?.[1];
  } else if (u.hostname === 'quotes.sina.cn' && u.pathname.endsWith('/CN_MarketDataService.getKLineData')
      && arg('scale') === '240' && arg('datalen') === '121') {
    source = 'sina';
    code = /^(?:sh|sz)(\d{6})$/.exec(arg('symbol'))?.[1];
  } else if (u.hostname === 'push2his.eastmoney.com' && u.pathname === '/api/qt/stock/kline/get'
      && arg('klt') === '101' && arg('fqt') === '0' && arg('lmt') === '120') {
    source = 'eastmoney';
    code = /^[01]\.(\d{6})$/.exec(arg('secid'))?.[1];
  }
  if (code && index.has(code)) return { source, position:index.get(code) };
}

function listen() {
  const cwd = fs.realpathSync(process.cwd());
  if (path.dirname(cwd) !== fs.realpathSync(os.tmpdir()) || !/^gp-test-[a-zA-Z0-9]{6}$/.test(path.basename(cwd))
    || fs.realpathSync(__dirname) !== cwd || !process.argv.includes('--host=127.0.0.1')
    || process.env.GP_SWITCH_DISABLE !== '1' || process.env.STORE !== 'sqlite') throw Error('仅用于临时回环实例');
  const sample = require('./scripts/fixtures/session-universe.json');
  const index = new Map(sample.map((id,i) => [id.slice(2),i+1]));
  if (index.size !== 200) throw Error('样本不符');
  const active = new WeakMap();
  dc.subscribe('undici:request:create', ({request}) => {
    try {
      const data = sourceOf(request.origin, request.path, index);
      if (data) active.set(request, {...data,start:performance.now()});
    } catch { /* 忽略不符合格式的外部请求 */ }
  });
  dc.subscribe('undici:request:headers', ({request,response}) => {
    const v = active.get(request);
    if (v) v.status = response.statusCode;
  });
  function end(request, error) {
    const row = active.get(request);
    if (!row) return;
    active.delete(request);
    const {source,position,start,status} = row;
    // 内容仅含固定样本内序号、来源枚举、耗时及响应状态。
    const outcome = error ? 'interrupted' : Number.isInteger(status) ? String(status) : 'unknown';
    console.log('GP_DAILY_LATENCY ' + JSON.stringify([position,source,Math.round(performance.now()-start),outcome]));
  }
  dc.subscribe('undici:request:trailers', ({request}) => end(request, false));
  dc.subscribe('undici:request:error', ({request}) => end(request, true));
}

if (process.env.GP_TRACE_TEMP_DAILY === '1') listen();
module.exports = { sourceOf };
