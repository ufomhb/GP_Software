import fs from 'node:fs';

const file = 'data/changelog.json';
const list = JSON.parse(fs.readFileSync(file, 'utf8'));

const entry = {
  version: '2.31.1',
  date: '2026-12-07',
  title: '数据源降级不再粘死：首选源半开重试 + 定时自愈 + 降级提示按实际能力生成',
  adminOnly: false,
  items: [
    '降级会「永久粘住」的根因（lib/source.js）：healthRank 里「最近成功」是 0 档、「未知」是 1 档，冷却到期后首选源只是回到「未知」，而刚成功过的备用源一直是「最近成功」，于是备用源永远排第一、首选源再也不被请求——一次瞬时故障等于永久降级，只有页面静默 5 分钟（成功记录过期）或管理员手动点「探测」才能恢复。现在首选源享受半开待遇：冷却结束后仍然排第一，被真实请求试一次，失败自动续更长的冷却。',
    '定时自愈（server.js）：启动 45 秒后首轮、之后每 5 分钟对「已降级能力」的首选源探测一次；冷却中的源直接跳过（不越打越紧），探测成功立刻切回首选源并在后台日志打印「数据源已恢复」。不再依赖管理员手动点「探测」。',
    'status().active 改成「最近一次真正返回过数据的源」（lib/source.js）：以前用 orderFor 的预测值，冷却刚到期时会假报首选源已恢复；现在只有真的拿到数据才翻回首选源，另加「首选源冷却中 → 按实际顶上的备用源报」的兜底。',
    '补位不再反复重打上游（server.js fetchQuoteList）：补缺失品种时跳过正在冷却的源，且补位调用带 silent，失败不记失败次数——以前补位每轮都会再打一次东财、把冷却顶到 10 分钟上限。',
    '连接被上游主动重置不再重试（server.js fetchJSON）：UND_ERR_SOCKET / socket hang up / closed abruptly 这类错误重试也没用，只会让每次轮询变成 4 连发、加重风控；现在只打一次就交给备用源，HTTP 错误与超时仍保留原有退避重试。',
    '降级提示按实际能力生成（public/js/app.js）：横幅不再写死「东方财富接口暂不可用」，改成「首选数据源受限，部分数据已由备用源提供」+ 逐个能力显示「首选源 → 实际源」+ 缺失字段说明（新增 capabilities[].fallbackLoss）；涨跌幅榜这类首选源本来就是新浪的能力不会再被误报成「东财不可用」。',
    '降级提示只提醒一次（public/js/app.js）：旧的「关闭后 1 小时内不弹」改成按降级组合签名去重——同一次降级关掉后不再每小时重弹，只有降级的能力/源发生变化才会再出现；恢复后自动清掉签名。',
    '回归测试：新增 test/source-fallback.test.mjs（半开重试 / active 真实性 / 自愈探测只打冷却到期的源 / silent 补位不记冷却 / 涨跌幅榜首选源是新浪），共 5 项。',
  ],
  clientItems: [
    '数据源降级提示不再写死「东方财富不可用」，改成按实际受影响的能力显示，并说明缺了哪些字段',
    '关掉一次后不再每小时重弹（同一次降级只提醒一次）',
    '东财恢复后系统会自动切回首选源，不用再手动点「探测」',
  ],
};

if (list.some((e) => e.version === entry.version)) {
  console.log('already exists');
} else {
  list.unshift(entry);
  fs.writeFileSync(file, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  console.log('inserted', entry.version, 'entries=', list.length);
}
