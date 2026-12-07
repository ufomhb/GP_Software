// 复现：东方财富瞬时失败后是否会被“永久”降级（粘性回退）
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const source = require('../lib/source.js');

let emHealthy = false; // 模拟上游是否可用
let emCalls = 0;
let txCalls = 0;

source.register('quotes', {
  eastmoney: async () => {
    emCalls++;
    if (!emHealthy) { const e = new Error('socket hang up'); throw e; }
    return { ok: 'em' };
  },
  tencent: async () => { txCalls++; return { ok: 'tx' }; },
  ths: async () => { throw new Error('n/a'); },
  sina: async () => { throw new Error('n/a'); },
});

const show = (label) => {
  const st = source.status();
  const q = st.capabilities.find((c) => c.key === 'quotes');
  console.log(`${label.padEnd(34)} active=${q.active} degraded=${st.degraded} emCalls=${emCalls} txCalls=${txCalls}`);
};

// 1) 上游真挂了
try { await source.run('quotes'); } catch (e) { console.log('run1 ->', e.message.slice(0, 40)); }
show('东方财富失败后');

// 2) 立刻再跑一次（模拟页面轮询）
await source.run('quotes');
show('第二次请求（腾讯接管）');

// 3) 上游已经恢复了，但系统并不知道
emHealthy = true;
for (let i = 0; i < 5; i++) await source.run('quotes');
show('东财恢复后连续 5 次轮询');

// 4) 等冷却 + 健康度过期（模拟用户离开页面 6 分钟后再访问）
const realNow = Date.now;
Date.now = () => realNow() + 6 * 60 * 1000;
const st = source.status();
const q = st.capabilities.find((c) => c.key === 'quotes');
console.log(`6 分钟静默后 order=${JSON.stringify(q.order)} active=${q.active}`);
Date.now = realNow;
