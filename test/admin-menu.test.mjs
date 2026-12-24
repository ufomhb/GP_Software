/**
 * v2.21.0：后台菜单合并（2026-12-05 功能优化）
 * ---------------------------------------------------------
 * 需求：菜单项多到显示不下（纵向滚动条也不生效），因此
 *   - 17 项压到 9 项；
 *   - 用户管理 / 系统状态 / 系统部署 / 持仓策略 四个菜单下各有多张子页，用 tab 切换；
 *   - 手机访问不再单独占菜单；
 *   - 更新履历改成「版本 / 更新日 / 主题」一览表，点「详细」看完整内容。
 *
 * 这里只做静态断言（读 admin.html / admin.js / admin.css，不启动后端、不跑浏览器），
 * 锁住的是「菜单结构 + 分组映射 + 侧栏滚动规则 + 履历表」，防止后续改版把合并结果改回去。
 * 末尾两例再用 jsdom 真跑一遍 admin.js：点菜单 / 点 tab / 跨页跳转 / 履历详细弹窗，
 * 断言类名与内容真的切过去了（纯渲染层，fetch 全程打桩，不发网络请求）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import Trial from '../src/services/stock-budget-trials.js';
import BT from '../src/services/paper-backtest.js';
import Q from '../src/services/paper-quant.js';
import Live from '../src/services/stock-trend-evidence.js';
import { at, sample, minuteBars, market, rules as adaptiveRules } from './helpers/adaptive-stock.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(ROOT, 'public', 'admin.html'), 'utf8');
const js = readFileSync(join(ROOT, 'public', 'js', 'admin.js'), 'utf8');
const css = readFileSync(join(ROOT, 'public', 'css', 'admin.css'), 'utf8');

/** 菜单按钮（按 DOM 顺序） */
function navKeys() {
  const nav = html.match(/<nav class="admin-nav" id="adminNav"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(nav, '后台侧栏导航 #adminNav 必须存在');
  return [...nav[1].matchAll(/data-sec="([^"]+)"/g)].map((m) => m[1]);
}

/** 各 section 的 data-group / data-tab */
function sections() {
  return [...html.matchAll(/<section class="admin-section[^"]*" id="sec-([^"]+)"([^>]*)>/g)]
    .map((m) => {
      const attrs = m[2] || '';
      return {
        id: m[1],
        group: (attrs.match(/data-group="([^"]+)"/) || [])[1] || null,
        tab: (attrs.match(/data-tab="([^"]+)"/) || [])[1] || null,
      };
    });
}

test('后台菜单正好 9 项，被合并的子页都不再单独占菜单', () => {
  const keys = navKeys();
  assert.deepEqual(keys, [
    'overview', 'users', 'system', 'deploy', 'strategy', 'paper', 'push', 'ui', 'changelog',
  ], '菜单应为：概览 / 用户管理 / 系统状态 / 系统部署 / 持仓策略 / 模拟交易 / 定时推送 / 界面管理 / 更新履历');

  for (const gone of ['logins', 'stats', 'logs', 'source', 'deployImac', 'switch', 'witness', 'dataops', 'net']) {
    assert.ok(!keys.includes(gone), `「${gone}」已经被合并进分组菜单，不应再单独出现`);
  }
  assert.ok(!html.includes('data-sec="net"'), '手机访问不应再占菜单项');
  assert.ok(!html.includes('id="sec-net"'), '手机访问的整块 UI 已移除');
});

test('五个分组菜单的子页 tab 与 section 一一对应', () => {
  const expected = {
    users: ['users', 'logins', 'stats'],
    system: ['system', 'logs', 'source'],
    deploy: ['deploy', 'deployImac', 'switch', 'witness'],
    strategy: ['strategy', 'dataops'],
    paper: ['paper', 'quant', 'quantLive'],
  };
  const found = {};
  for (const sec of sections()) {
    if (!sec.group) continue;
    (found[sec.group] = found[sec.group] || []).push(sec.tab);
    assert.equal(sec.tab, sec.id, `section 的 data-tab 应与 id 一致（${sec.id}）`);
  }
  assert.deepEqual(found, expected, '分组 → 子页清单必须与需求一致');
});

test('tab 容器存在，且由 admin.js 的 SEC_GROUPS 驱动渲染', () => {
  assert.ok(html.includes('id="adminTabs"'), '缺少分组子页 tab 容器 #adminTabs');
  assert.ok(html.includes('role="tablist"'), 'tab 容器需要 role="tablist"');
  assert.match(js, /const SEC_GROUPS = \{/, 'admin.js 需要声明分组配置 SEC_GROUPS');
  assert.match(js, /const TAB_GROUP = \{\};/, 'admin.js 需要由 SEC_GROUPS 生成「子页 → 菜单」映射');
  assert.match(js, /function renderTabs\(section\)/, 'admin.js 需要 renderTabs 渲染顶部 tab');
  assert.match(js, /state\.groupTab\[group\] = section/, '切换子页时要记住该分组上次停留的 tab');
  assert.match(js, /state\.groupTab\[key\] \|\| key/, '点菜单时要恢复到该分组上次停留的子页');
  // 子页仍是独立 section，菜单高亮按分组算
  assert.match(js, /btn\.dataset\.sec === \(group \|\| section\)/, '菜单高亮要按分组计算');
  assert.match(js, /sec\.id === `sec-\$\{section\}`/, '内容显隐仍按当前子页 key 计算');
});

test('侧栏导航可以纵向滚动，底部账号区不会被挤出屏幕', () => {
  const rule = css.match(/\.admin-nav \{[^}]*\}/s);
  assert.ok(rule, '缺少 .admin-nav 规则');
  assert.match(rule[0], /overflow-y:\s*auto/, '菜单多时要能纵向滚动');
  assert.match(rule[0], /flex:\s*1 1 auto/, '导航区要吃掉侧栏剩余高度，底部账号区才能钉住');
  assert.match(rule[0], /min-height:\s*0/, 'flex 子项必须 min-height:0 才会真正出现滚动条');
  // 移动端：导航横滑，不再纵向滚
  assert.match(css, /\.admin-nav \{[^}]*flex-direction:\s*row;[^}]*overflow-x:\s*auto/s, '移动端菜单要横向滑动');
});

test('更新履历：一览表显示版本 / 更新日 / 主题，详细内容进弹窗', () => {
  assert.ok(html.includes('id="changelogList"'), '缺少履历一览容器');
  assert.ok(html.includes('id="changelogMeta"'), '缺少版本数量统计');
  assert.ok(html.includes('id="clModal"'), '缺少履历详细弹窗');
  assert.ok(html.includes('id="clBody"'), '缺少弹窗正文容器');
  assert.match(js, /<th class="nowrap">版本<\/th><th class="nowrap">更新日<\/th><th>主题<\/th>/, '一览表要有版本 / 更新日 / 主题三列');
  assert.match(js, /data-cl-detail=/, '每行要有「详细」按钮');
  assert.match(js, /function openChangelogDetail\(index\)/, '点「详细」要能打开该版本全文');
  assert.match(js, /stModalOpen\('#clModal'\)/, '详细弹窗要真正打开');
  assert.match(js, /clientItems/, '弹窗里要同时给出客户端展示口径');
});

test('版本串保持一致（改版本时 8 处必须一起改）', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const server = readFileSync(join(ROOT, 'server.js'), 'utf8').match(/const VERSION = '([^']+)'/);
  const core = readFileSync(join(ROOT, 'public', 'js', 'core.js'), 'utf8').match(/const APP_VERSION = '([^']+)'/);
  assert.ok(server && core, '找不到 server.js VERSION 或 core.js APP_VERSION');
  assert.equal(server[1], pkg.version, 'server.js VERSION 与 package.json 不一致');
  assert.equal(core[1], pkg.version, 'core.js APP_VERSION 与 package.json 不一致');
  const seen = [...html.matchAll(/\?v=([\d.]+)/g)].map((m) => m[1]);
  assert.ok(seen.length >= 3, 'admin.html 的 app.css / admin.css / admin.js 都要带版本号');
  for (const v of seen) assert.equal(v, pkg.version, `admin.html 静态资源版本 ${v} 与 package.json 不一致`);
});

/* ---------------------------------------------------------
   下面两例用 jsdom 真跑 admin.js（fetch 打桩，不联网）
   --------------------------------------------------------- */

/** 载入后台页面并执行 admin.js；fetch 默认永远 pending，避免测试真发请求 */
function mountAdmin(initialFetch = () => new Promise(() => {})) {
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:8090/admin.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => errors.push(String((e.reason && e.reason.message) || e.reason)));
  window.fetch = initialFetch;
  window.eval(readFileSync(join(ROOT, 'public', 'js', 'admin-research.js'), 'utf8'));
  window.eval(readFileSync(join(ROOT, 'public', 'js', 'admin-witness.js'), 'utf8'));
  window.eval(readFileSync(join(ROOT, 'public', 'js', 'admin-quant-live.js'), 'utf8'));
  window.eval(js);
  const d = window.document;
  return {
    window,
    d,
    errors,
    nav: (sec) => d.querySelector(`#adminNav button[data-sec="${sec}"]`).click(),
    tab: (key) => d.querySelector(`#adminTabs .admin-tab[data-tab="${key}"]`).click(),
    title: () => d.querySelector('#adminTitle').textContent,
    activeNav: () => d.querySelector('#adminNav button.is-active')?.dataset.sec,
    activeSection: () => [...d.querySelectorAll('.admin-section')].filter((s) => s.classList.contains('is-active')).map((s) => s.id),
    tabs: () => [...d.querySelectorAll('#adminTabs .admin-tab')].map((b) => `${b.dataset.tab}${b.classList.contains('is-active') ? '*' : ''}`).join(','),
    tick: () => new Promise((r) => setTimeout(r, 20)),
  };
}

test('DOM：点菜单切到分组默认子页，点 tab 切子页，重进分组回到上次的子页', () => {
  const ui = mountAdmin();
  try {
    assert.equal(ui.title(), '概览');
    assert.equal(ui.activeNav(), 'overview');
    assert.equal(ui.d.querySelector('#adminTabs').hidden, true, '单页菜单不该出现 tab 条');

    ui.nav('users');
    assert.equal(ui.title(), '用户管理', '分组菜单标题显示菜单名');
    assert.deepEqual(ui.activeSection(), ['sec-users']);
    assert.equal(ui.tabs(), 'users*,logins,stats');

    ui.tab('logins');
    assert.equal(ui.title(), '用户管理', '切 tab 不换菜单标题');
    assert.deepEqual(ui.activeSection(), ['sec-logins'], '内容切换成登录记录');
    assert.equal(ui.tabs(), 'users,logins*,stats');
    assert.equal(ui.activeNav(), 'users', '菜单高亮保持在用户管理');

    ui.nav('overview');
    assert.equal(ui.d.querySelector('#adminTabs').hidden, true, '回到单页菜单要收起 tab 条');
    ui.nav('users');
    assert.equal(ui.tabs(), 'users,logins*,stats', '重进分组要回到上次停留的「登录记录」');

    // 概览里的「查看全部 →」跳到用户管理 · 登录记录
    ui.nav('overview');
    ui.d.querySelector('[data-goto-sec="logins"]').click();
    assert.deepEqual(ui.activeSection(), ['sec-logins']);
    assert.equal(ui.activeNav(), 'users');

    // 系统状态三页 + 系统部署三页
    ui.nav('system');
    assert.equal(ui.tabs(), 'system*,logs,source');
    ui.d.querySelector('[data-goto-sec="logs"]').click();
    assert.deepEqual(ui.activeSection(), ['sec-logs']);
    ui.nav('deploy');
    assert.equal(ui.tabs(), 'deploy*,deployImac,switch,witness');
    ui.tab('switch');
    assert.deepEqual(ui.activeSection(), ['sec-switch']);
    ui.nav('deploy');
    assert.equal(ui.tabs(), 'deploy,deployImac,switch*,witness', '系统部署也要记住上次停的「线上切换」');
    ui.d.querySelector('[data-goto-sec="witness"]').click();
    assert.deepEqual(ui.activeSection(), ['sec-witness']);
    ui.nav('overview');
    ui.nav('deploy');
    assert.equal(ui.tabs(), 'deploy,deployImac,switch,witness*');
    assert.equal(ui.errors.length, 0, `不应有脚本错误：${ui.errors.join(' / ')}`);
  } finally {
    ui.window.close();
  }
});

test('DOM：趋势版 100 只加 25 只自选，盘中、涨跌和历史曲线主数同步，跨日成本与停买线单列',async()=>{
  const ui=mountAdmin(), get=s=>ui.d.querySelector(s), data=liveFixture(), d=data.today.day;
  try {
    data.rules={...Q.DEFAULTS,engine:'trend',lossPct:2};
    data.exposureFloor={targetPct:20,currentPct:13.4,gap:66000,retained:1,reason:'自动卖出日亏损触线，暂停补仓'};
    data.principal=3000000;
    Object.assign(data.today,{realized:-6800.25,halted:true,buys:0,sells:4});
    data.equityChange={pnl:-950.8,previous:'2026-12-16',day:d,closed:true,flow:0};
    data.curve.points.at(-1).pnl=-450.4;
    data.pool={day:d,at:at(d,'05:31'),previous:'2026-12-16',phase:'ready',self:25,selected:100,carried:0,
      market:{scanned:5500,active:5425,verified:200,checked:200,up:2700,down:2700,indexPct:.1,
        external:[{name:'示例指数<img>',pct:.7,day:'2026-12-16'}]}};
    data.items=Array.from({length:125},(_,i)=>({...data.items[0],secid:'1.'+(600001+i),
      origin:i<25?'watch':'selected',selection:i<25?undefined:{rank:i-24,score:78,amountYi:6.2,pct:-2,r5:1,r20:2,r60:3,vol:2}}));
    data.eligible=125;
    get('#adminApp').hidden=false;
    ui.window.fetch=async url=>url==='/api/admin/paper/quant/live'
      ?{ok:true,json:async()=>structuredClone(data)}:new Promise(()=>{});
    ui.nav('paper');ui.tab('quantLive');await ui.tick();
    const same=value=>{
      assert.equal(get('#qlCurrentMetric b').textContent,value);
      assert.equal(get('#qlValue b').textContent,value);
    };
    same('-450.40 元');
    assert.equal(get('#qlFloorStatus').hidden,false);
    assert.match(get('#qlFloorStatus').textContent,/最低仓位 20%.*全户仓位 13.40%.*66,000.00.*保留 1 只.*暂停补仓/);
    assert.match(get('#qlAccounting').textContent,/-6,800\.25.*-950\.80.*-60,000\.00.*已触发/);
    assert.match(get('#qlPool').textContent,/新增 100 只.*自选 A 股 25 只.*5,500.*示例指数/);
    assert.equal(get('#qlPool img'),null);
    assert.equal(get('#qlRows img'),null);
    assert.equal(get('#qlCount').textContent,'125 / 125 只');
    const filter=value=>{
      get('#qlFilter').value=value;
      get('#qlFilter').dispatchEvent(new ui.window.Event('change'));
    };
    filter('selected');
    assert.equal(get('#qlCount').textContent,'100 / 125 只');
    assert.match(get('#qlRows').textContent,/盘前 #1/);
    assert.match(get('#qlRows').textContent,/盘前排序分 78\.00/);
    filter('watch');assert.equal(get('#qlCount').textContent,'25 / 125 只');
    data.pool.carried=5;data.eligible=130;
    for(let i=0;i<5;i++)data.items.push({...data.items[0],origin:'carry',secid:'1.'+(601101+i),
      held:100,cost:10,action:i?'hold':'skip',price:i?10:null,reason:i?'持有':'行情缺报',
      prediction:{ready:i>1}});
    get('#qlSync').click();await ui.tick();
    assert.match(get('#qlPool').textContent,/扫描范围 130 只.*新增 100 只.*自选 A 股 25 只.*落选在管 5 只.*有效报价 4\/5.*模型就绪 3\/5/);
    assert.match(get('#qlNotice').textContent,/1 只上轮无有效报价.*601101/);
    filter('carry');
    assert.equal(get('#qlCount').textContent,'5 / 130 只');
    assert.match(get('#qlRows').textContent,/落选在管/);
    data.items.at(-5).price=10;
    get('#qlSync').click();await ui.tick();
    assert.doesNotMatch(get('#qlNotice').textContent,/无有效报价/);
    assert.match(get('#qlPool').textContent,/有效报价 5\/5/);
    // 刚卖出的落选仓已经离开当前名单，但卖出时参与了当轮扫描。
    data.items.length=125;data.eligible=125;data.pool.carried=0;data.pool.valuationOnly=['1.603088'];
    Object.assign(data.scans[0],{count:130,skipped:125,modelReady:130,carried:5,carryQuoted:5,carryReady:5,
      signals:5,buys:0,sells:5});
    Object.assign(data.operations[0],{side:'sell',origin:'carry'});
    get('#qlSync').click();await ui.tick();
    assert.match(get('#qlMetrics').textContent,/本轮模拟成交.*买 0.*卖 5/);
    assert.match(get('#qlPool').textContent,/扫描范围 125 只/);
    assert.match(get('#qlNotice').textContent,/1 只沪深持仓仅参与估值.*603088/);
    assert.match(get('#qlFeed').textContent,/落选在管/);
    get('[data-feed="scans"]').click();
    assert.match(get('#qlFeed').textContent,/130.*落选在管 5 只.*有效报价 5.*模型就绪 5/);
    get('[data-series=history]').click();same('+852.00 元');
    get('[data-series=meanPct]').click();same('+0.40%');
    get('[data-series=pnl]').click();same('-450.40 元');
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：仲裁面板区分心跳、同名快照摘要不符、权限和失联，离开后不显示迟到的状态', async () => {
  const ui=mountAdmin();
  try {
    const now=Date.now();
    const info={at:now,configured:true,mode:'shadow',placement:'nas-docker',stable:true,holder:'nas',epoch:1,
      certUntil:now+365*86400000,canInspect:true,maxAge:1800000,
      container:{status:'running',actions:['stop'],revision:'3'.repeat(64)},
      check:{reachable:true,match:true,until:now+30000,registered:now-1000,fresh:true,holder:'nas',agents:{
        nas:{at:now,online:true,aligned:true,role:'active',epoch:1,offset:5},
        imac:{at:now,online:true,aligned:true,role:'standby',epoch:1,offset:4100,copyAt:now-1000,identical:false}
      }}};
    const body=ui.d.querySelector('#witnessView');
    ui.d.querySelector('#adminApp').hidden=false;
    ui.window.fetch=async url=>url==='/api/admin/switch/witness' ? {ok:true,json:async()=>info} : new Promise(()=>{});
    ui.nav('deploy');
    ui.tab('witness');
    await ui.tick();
    assert.match(body.textContent,/同机观察/);
    assert.match(body.textContent,/摘要不一致/);
    assert.match(body.textContent,/5 秒限制/);
    assert.equal(body.querySelector('[data-witness]'),null,'非超级管理员不能操作');
    info.check={reachable:false};
    ui.d.querySelector('#witnessRefresh').click();
    await ui.tick();
    assert.match(body.textContent,/无法连接/);
    assert.doesNotMatch(body.textContent,/签名通过|摘要一致/);
    info.check={reachable:true,match:true};
    ui.d.querySelector('#witnessRefresh').click();
    ui.nav('users');
    await ui.tick();
    assert.equal(body.textContent,'');
    assert.equal(ui.errors.length,0);
  } finally { ui.window.close(); }
});

test('DOM：模拟交易分组展示本人策略，启动需确认，暂停不需要二次确认，刷新保留草稿', async () => {
  const ui = mountAdmin();
  try {
    const rules = { buyScore: 75, sellScore: 40, budgetPct: 5, maxBuys: 3, lossPct: 2, takeProfit: 12, stopLoss: 5 };
    const data = { username: 'admin', enabled: false, rules, writable: true, eligible: 1, version: '',
      principal: 100000, available: 12345, session: { open: false, label: '休市' }, today: { buys: 0, sells: 1, realized: -20 },
      count: 1, realized: -20, trades: [{ side: 'sell', realized: -20, name: '样本', note: '止损' }],
      items: [{ secid: '1.600001', name: '样本<img src=x>', reason: '已交易', action: 'skip', held: 0 }] };
    const posts = [];
    const research = [];
    ui.d.querySelector('#adminApp').hidden = false;
    ui.window.fetch = async (url, { body } = {}) => {
      if (url === '/api/admin/paper/quant/backtest') {
        if (body) research.push(JSON.parse(body));
        return { ok: true, json: async () => ({ phase: 'idle' }) };
      }
      if (url !== '/api/admin/paper/quant') return new Promise(() => {});
      if (body) {
        const cmd = JSON.parse(body);
        posts.push(cmd);
        Object.assign(data, { enabled: cmd.enabled, rules: cmd.rules || data.rules, version: String(posts.length) });
      }
      return { ok: true, json: async () => structuredClone(data) };
    };
    ui.nav('paper');
    assert.equal(ui.tabs(), 'paper*,quant,quantLive');
    ui.tab('quant');
    await ui.tick();
    const button = ui.d.querySelector('#quantToggle');
    const input = ui.d.querySelector('#quantRules [name="buyScore"]');
    assert.match(ui.d.querySelector('#quantTrades').textContent, /-20\.00/);
    assert.equal(ui.d.querySelector('#quantRows img'), null);
    input.value = '80';
    ui.d.querySelector('#adminRefresh').click();
    await ui.tick();
    assert.equal(input.value, '80');
    ui.d.querySelector('#quantOptimize').click();
    await ui.tick();
    assert.deepEqual(research, [{ days: 120, optimize: true, rules: { ...rules, buyScore: 80, drawdownPct: 10, exposurePct: 100, industryPct: 100 } }]);
    assert.equal(posts.length, 0);
    ui.window.confirm = () => false;
    button.click();
    assert.equal(posts.length, 0);
    ui.window.confirm = () => true;
    button.click();
    await ui.tick();
    assert.equal(posts[0].rules.buyScore, 80);
    assert.equal(posts[0].autoTune, false);
    assert.equal(input.disabled, true);
    assert.match(button.textContent, /暂停/);
    assert.equal(ui.d.querySelector('#quantQuick').hidden, false);
    ui.window.confirm = () => false;
    ui.d.querySelector('#quantPauseQuick').click();
    await ui.tick();
    assert.equal(ui.d.querySelector('#quantQuick').hidden, true);
    assert.deepEqual(posts[1], { enabled: false });
    assert.equal(input.disabled, false);
    assert.deepEqual(ui.errors, []);
  } finally { ui.window.close(); }
});


function liveFixture() {
  const day = '2026-12-17', now = at(day, '10:04');
  const points = [0, -5, null, 40, 65].map((pnl, i) => ({
    at: now - (4 - i) * 60000, pnl, meanPct: i / 10, quoted: 2, buys: i === 1 ? 1 : 0, sells: 0,
  }));
  return {
    venue: 'paper', username: 'tester', version: 'first', writable: true, enabled: true,
    session: {open:true, label:'交易中'}, now, lastAt: now, rules: Q.DEFAULTS, model: {ready:0, passed:0},
    available: 123400, observeOnly: false, eligible: 2, scored: 2, today: {day, buys:1, sells:0, realized:0},
    items: [
      {secid:'1.600001', name:'甲<img src=x>', action:'skip', intent:'buy', held:0, quoteAt:now, score:84,
        price:10.02, changePct:1.1, reason:'余额不足<script>alert(1)</script>'},
      {secid:'1.600002', name:'乙', action:'hold', held:100, price:10.5, changePct:-.25, quoteAt:now,
        cost:10, score:56, floating:50, provider:'<svg onload=x>', reason:'继续持有'},
    ],
    operations:[{ts:points[1].at,secid:'1.600002',side:'buy',name:'乙',shares:100,price:10.45,fee:5,note:'达到买入线'}],
    scans:[{at:now, count:2, scored:2, skipped:1, signals:0, observation:false}],
    curve: {day, since:points[0].at, principal:100000, points},
    history: [{day, realized:0, cumulative:852, buys:1, sells:0}],
  };
}

test('DOM：最低仓位按扫描时刻显示四位精度，小额缺口不会显示已达标', async () => {
  const ui=mountAdmin(), get=s=>ui.d.querySelector(s), data=liveFixture();
  const refresh=async()=>{get('#qlSync').click();await ui.tick();};
  try {
    get('#adminApp').hidden=false;
    data.rules={...Q.DEFAULTS,engine:'trend',minExposurePct:20};
    data.exposureFloor={targetPct:20,currentPct:19.9974,gap:64.94,filled:0,topUpsToday:5,reason:'今日开仓次数已满'};
    ui.window.fetch=async url=>url==='/api/admin/paper/quant/live'
      ?{ok:true,json:async()=>structuredClone(data)}:new Promise(()=>{});
    ui.nav('paper');ui.tab('quantLive');await ui.tick();
    const text=()=>get('#qlFloorStatus').textContent;
    assert.match(text(),/最低仓位 20%.*10:04:00 扫描时全户仓位 19.9974%.*差 64.94 元.*5 笔.*次数已满/);
    assert.doesNotMatch(text(),/已达目标|20\.00%/);
    data.closeExposure={day:data.today.day,equity:5453033.35,value:1155275,currentPct:21.1859,flow:3000000};
    data.exposureFloor.targetPct=50;await refresh();
    assert.match(text(),/最低仓位 50%.*收盘价.*盘后入金 3,000,000.00 元.*全户仓位 21.1859%.*差 1,571,241.68 元.*10:04:00 扫描时 19.9974%/);
    assert.doesNotMatch(text(),/64\.94|已达目标/);
    delete data.closeExposure;data.exposureFloor.targetPct=20;
    Object.assign(data.exposureFloor,{currentPct:20,gap:.01});await refresh();
    assert.match(text(),/全户仓位 不足 20%.*差 0.01 元/);
    Object.assign(data.exposureFloor,{currentPct:20,gap:0,reason:''});await refresh();
    assert.match(text(),/全户仓位 20.00%.*已达目标/);
    data.exposureFloor={targetPct:20,currentPct:0,gap:20000,reason:'等待下一轮估值'};await refresh();
    assert.match(text(),/全户仓位 0.00%.*等待下一轮估值/);
    assert.doesNotMatch(text(),/10:04:00|扫描时/);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：收盘差额按两次全户权益算，保留策略曲线原值，入金或缺价时不推算', async () => {
  const ui=mountAdmin(), get=s=>ui.d.querySelector(s), data=liveFixture(), day=data.today.day;
  const refresh=async()=>{get('#qlSync').click();await ui.tick();};
  try {
    data.lastAt=Date.parse(day+'T14:56:58+08:00');
    const last=data.curve.points.at(-1);
    Object.assign(last,{at:data.lastAt,pnl:-8910.22,equity:2453443.72});
    Object.assign(data,{now:at(day,'15:05'),session:{open:false,label:'已收盘'},
      equityChange:{day,previous:'2026-12-16',closed:true,flow:0,opening:2462353.94,end:2453682.72,pnl:-8671.22}});
    get('#adminApp').hidden=false;
    ui.window.fetch=async url=>url==='/api/admin/paper/quant/live'
      ?{ok:true,json:async()=>structuredClone(data)}:new Promise(()=>{});
    ui.nav('paper');ui.tab('quantLive');await ui.tick();
    const text=()=>get('#qlAccounting').textContent;
    assert.match(text(),/今日全户盈亏.*-8,671.22 元.*末次扫描 14:56:58 至收盘全户变动 \+239.00 元/);
    assert.doesNotMatch(text(),/接管前及其他变动/);
    assert.equal(get('#qlCurrentMetric b').textContent,'-8,910.22 元');
    assert.equal(get('#qlValue b').textContent,'-8,910.22 元');
    assert.match(get('#qlBasis').textContent,/末次扫描后的价格变化不计入曲线/);
    // 曲线还可能受接管时间、手工仓位影响，不能把总差额都当成末轮后的变动。
    last.pnl=100;last.equity=2453682.73;await refresh();
    assert.match(text(),/至收盘全户变动 -0.01 元/);
    const eq=data.equityChange;
    for (const change of [{flow:50},{flow:0,closed:false},{closed:true,day:'2026-12-16'},{day,end:last.equity},{end:null}]) {
      Object.assign(eq,change);await refresh();assert.doesNotMatch(text(),/至收盘全户变动/);
    }
    eq.end=2453682.72;last.equity=null;await refresh();
    assert.doesNotMatch(text(),/至收盘全户变动|NaN|Infinity/);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：盘中重启前的全户变动和收盘差额分列，扣掉入金，缺价或错日不拆分', async () => {
  const ui=mountAdmin(), get=s=>ui.d.querySelector(s), data=liveFixture(), day=data.today.day;
  const refresh=async()=>{get('#qlSync').click();await ui.tick();};
  const text=()=>get('#qlAccounting').textContent;
  try {
    const eq={day,previous:'2026-12-16',closed:true,flow:0,opening:2453682.72,end:2453033.35,pnl:-649.37};
    const last={at:Date.parse(day+'T14:56:58+08:00'),equity:2453085.35,pnl:669.60,quoted:128};
    data.curve={day,since:at(day,'11:02'),principal:3000000,points:[last]};
    Object.assign(data,{lastAt:last.at,now:at(day,'15:25'),session:{open:false,label:'已收盘'},equityChange:eq});
    get('#adminApp').hidden=false;
    ui.window.fetch=async url=>url==='/api/admin/paper/quant/live'
      ?{ok:true,json:async()=>structuredClone(data)}:new Promise(()=>{});
    ui.nav('paper');ui.tab('quantLive');await ui.tick();
    assert.match(text(),/今日全户盈亏.*-649\.37 元.*接管前及其他变动 -1,266\.97 元.*至收盘全户变动 -52\.00 元/);
    for(const node of ['#qlCurrentMetric b','#qlValue b']) assert.equal(get(node).textContent,'+669.60 元');
    Object.assign(eq,{closed:false,end:last.equity,pnl:-597.37});await refresh();
    assert.match(text(),/接管前及其他变动 -1,266\.97 元/);
    assert.doesNotMatch(text(),/至收盘全户变动/);
    Object.assign(eq,{closed:true,flow:500,end:2453533.35,pnl:-649.37});await refresh();
    assert.match(text(),/已扣入金 500\.00 元.*全日未计入策略曲线的净变动 -1,318\.97 元/);
    assert.doesNotMatch(text(),/至收盘全户变动|接管前及其他变动/);
    Object.assign(eq,{flow:0,end:2453033.35});last.pnl=-597.38;await refresh();
    assert.match(text(),/接管前及其他变动 \+0\.01 元/);
    for(const change of [{pnl:null},{pnl:0,equity:null},{equity:2453085.35,at:at(eq.previous,'14:56')}]) {
      Object.assign(last,change);await refresh();
      assert.doesNotMatch(text(),/接管前及其他变动|全日未计入|NaN|Infinity/);
    }
    last.at=data.lastAt;data.curve.missing=1;await refresh();
    assert.doesNotMatch(text(),/接管前及其他变动/);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：量化盯盘独立只读，曲线缺价断开，键盘查点，刷新保留筛选和逐股判断', async () => {
  const ui = mountAdmin();
  const get = s => ui.d.querySelector(s), data = liveFixture(), requests = [];
  try {
    get('#adminApp').hidden = false;
    ui.window.fetch = async (url, opts) => {
      requests.push([url,opts.method || 'GET']);
      return url === '/api/admin/paper/quant/live'
        ? {ok:true,json:async()=>structuredClone(data)} : new Promise(()=>{});
    };
    ui.nav('paper');
    ui.tab('quantLive');
    await ui.tick();
    assert.deepEqual(ui.activeSection(), ['sec-quantLive']);
    assert.equal(ui.window.location.hash, '#quantLive');
    assert.equal(get('#qlStatus').textContent, '模拟运行中');
    assert.equal(get('#qlMode').textContent, '技术评分');
    get('#qlFocus').click();
    assert.equal(get('#qlFocus').getAttribute('aria-pressed'), 'true');
    assert.ok(get('#adminApp').classList.contains('ql-focused'));
    ui.d.dispatchEvent(new ui.window.KeyboardEvent('keydown',{key:'Escape'}));
    assert.equal(get('#qlFocus').getAttribute('aria-pressed'), 'false');
    assert.match(get('#qlValue').textContent, /\+65\.00 元/);
    assert.match(get('#qlBreadth').textContent, /涨 1.*平 0.*跌 1/);
    assert.equal(get('#qlChart').querySelectorAll('.ql-stroke').length, 2);
    assert.equal(get('#qlChart .ql-pin text').textContent, '买');
    const key = k => get('#qlChart').dispatchEvent(new ui.window.KeyboardEvent('keydown',{key:k}));
    key('Home'); key('ArrowRight');
    assert.match(get('.ql-tooltip').textContent, /10:01:00.*-5\.00 元.*买 1/);
    assert.match(get('.ql-tooltip').textContent, /买入 乙 · 100 股/);
    key('ArrowRight');
    assert.match(get('.ql-tooltip').textContent, /10:02:00.*—/);
    key('Escape');
    assert.ok(get('.ql-tooltip').hidden);
    get('[data-series=history]').click();
    assert.match(get('#qlValue').textContent, /\+852\.00 元.*全部模式/);
    assert.equal(get('.ql-pin'), null);
    get('[data-series=meanPct]').click();
    assert.match(get('#qlValue').textContent, /\+0\.40%/);
    assert.match(get('#qlFeed').textContent, /买入.*乙[\s\S]*100 股.*费用 5\.00/);
    get('#qlFeed .ql-locate time').click();
    assert.equal(ui.d.activeElement,get('#qlChart'));
    assert.equal(get('[data-series=pnl]').getAttribute('aria-pressed'),'true');
    assert.match(get('.ql-tooltip').textContent, /10:01:00.*买入 乙/);
    get('[data-feed=scans]').click();
    assert.match(get('#qlFeed').textContent, /扫描完成.*10:04:00/);
    get('#qlFeed .ql-locate').click();
    assert.match(get('.ql-tooltip').textContent, /10:04:00.*65\.00 元/);
    get('.ql-pin text').dispatchEvent(new ui.window.MouseEvent('pointermove',{bubbles:true,clientX:590}));
    assert.match(get('.ql-tooltip').textContent, /10:01:00.*买入 乙/);
    get('[data-series=meanPct]').click();
    assert.match(get('#qlRows').textContent, /买入受限.*余额不足/);
    assert.equal(get('#qlRows img,#qlRows script,#qlRows svg'),null);
    get('#qlSearch').value='600002';
    get('#qlSearch').dispatchEvent(new ui.window.Event('input'));
    assert.equal(ui.d.querySelectorAll('.ql-row').length,1);
    assert.match(get('#qlBreadth').textContent, /涨 0.*跌 1/);
    get('.ql-row summary').click();
    await ui.tick();
    data.lastAt += 60000;
    data.now += 60000;
    data.items[1].score=68;
    get('#adminRefresh').click();
    await ui.tick();
    assert.equal(get('#qlSearch').value, '600002');
    assert.ok(get('.ql-row').open);
    assert.match(get('.ql-row').textContent,/68/);
    assert.equal(get('[data-series=meanPct]').getAttribute('aria-pressed'), 'true');
    assert.doesNotMatch(get('#sec-quantLive').textContent, /NaN|Infinity|undefined/);
    assert.deepEqual(requests.filter(([url])=>url.includes('/quant')), Array(2).fill(['/api/admin/paper/quant/live','GET']));
    get('#sec-quantLive [data-goto-sec=quant]').click();
    assert.deepEqual(ui.activeSection(),['sec-quant']);
    assert.equal(get('#qlRows').textContent,'');
    assert.equal(get('#qlChart').getAttribute('aria-valuetext'),null);
    assert.equal(ui.window.location.hash,'');
    assert.deepEqual(ui.errors,[]);
  } finally { ui.window.close(); }
});

test('DOM：盯盘展示已保存的量化模式与观察信号，区分休市、同步失败和权限失效', async () => {
  const ui = mountAdmin();
  const get = s => ui.d.querySelector(s), data = liveFixture();
  try {
    get('#adminApp').hidden = false;
    let error = 0;
    ui.window.fetch = async url => url !== '/api/admin/paper/quant/live' ? new Promise(()=>{})
      : error ? {ok:false,status:error,json:async()=>({error:'暂时不可用'})}
      : {ok:true,json:async()=>structuredClone(data)};
    const refresh = async () => { get('#adminRefresh').click(); await ui.tick(); };
    data.observeOnly=true;
    data.curve.points.forEach(p=>{p.pnl=null;});
    data.operations=[{ts:data.now,name:'观察甲',secid:'1.600001',side:'sell',shares:100,price:10.05,note:'触发止损'}];
    data.items[0]={...data.items[0],action:'hold',planned:'sell',intent:'sell',reason:'拟卖出',
      prediction:{ready:true, up:.65,expected:.31,quality:{passed:true,n:30},market:{pct:.98},
        cycle:{room:2.75},breadth:{above:5,n:10},trend:{rising:true}}};
    data.model={ready:1,passed:1};
    data.rules={...adaptiveRules,engine:'adaptive'};
    ui.nav('paper');
    get('[data-goto-sec=quantLive]').click();
    await ui.tick();
    assert.equal(get('#qlMode').textContent,'自适应量化');
    assert.equal(get('#qlStatus').textContent,'只观察');
    assert.equal(get('[data-series=pnl]').hidden,true);
    assert.match(get('#qlValue').textContent, /有效报价/);
    assert.match(get('#qlFeed').textContent,/拟卖出.*观察甲/);
    assert.doesNotMatch(get('#qlFeed').textContent,/费用|已实现|已卖出/);
    get('[data-series=history]').click();
    get('#qlFeed .ql-locate').click();
    assert.equal(get('[data-series=meanPct]').getAttribute('aria-pressed'),'true');
    assert.match(get('.ql-tooltip').textContent, /10:04:00.*有效 2 只/);
    assert.match(get('#qlRows').textContent,/一日预期.*\+0\.31%/s);
    for (const [engine,label] of [['multi','多周期量化'],['breadth','多周期量化 · 增强版'],['trend','多周期量化 · 趋势版']]) {
      data.rules.engine=data.version=engine;
      await refresh();
      assert.equal(get('#qlMode').textContent,label);
      assert.match(get('#qlRows').textContent,/十日情景.*\+2\.75%/s);
    }
    assert.match(get('#qlAnalysis').textContent,/上升期.*站上 20 日线 5\/10/);
    data.now+=121000;
    await refresh();
    assert.equal(get('#qlStatus').textContent,'扫描延迟');
    data.session={open:false,label:'休市',next:'2026-12-18 09:30'};
    await refresh();
    assert.equal(get('#qlStatus').textContent,'休市待机');
    assert.match(get('#qlSession').textContent,/下次开盘/);
    error=500;
    await refresh();
    assert.match(get('#qlError').textContent,/保留上次快照/);
    assert.match(get('#qlFeed').textContent,/观察甲/);
    error=403;
    await refresh();
    assert.equal(get('#qlFeed').textContent,'');
    assert.equal(get('#qlBody').hidden,true);
    assert.deepEqual(ui.errors,[]);
  } finally { ui.window.close(); }
});

test('DOM：量化盯盘防止并发轮询，切到后台取消请求，返回立即刷新，离开后丢弃迟到结果',async()=>{
  const ui=mountAdmin();
  const get=s=>ui.d.querySelector(s);
  try {
    get('#adminApp').hidden=false;
    const pending=[];
    ui.window.fetch=(url,opts)=>new Promise(resolve=>{
      if (url.endsWith('/quant/live')) pending.push({resolve,signal:opts.signal});
    });
    const reply={ok:true,json:async()=>liveFixture()};
    ui.nav('paper');
    ui.tab('quantLive');
    get('#adminRefresh').click();
    assert.equal(pending.length,1);
    const visible = flag => {
      Object.defineProperty(ui.d,'hidden',{value:!flag,configurable:true});
      ui.d.dispatchEvent(new ui.window.Event('visibilitychange'));
    };
    visible(false);
    assert.equal(pending[0].signal.aborted,true);
    visible(true);
    assert.equal(pending.length,2);
    pending[0].resolve(reply);
    await ui.tick();
    assert.equal(get('#qlBody').hidden,true);
    ui.nav('users');
    assert.equal(pending[1].signal.aborted,true);
    pending[1].resolve(reply);
    await ui.tick();
    assert.equal(get('#qlRows').textContent,'');
    assert.deepEqual(ui.errors,[]);
  } finally { ui.window.close(); }
});

test('DOM：量化草稿、分时对比和解释、确认观察与快速暂停，切换账号不残留记录', async () => {
  let endSession;
  const ui = mountAdmin(() => new Promise(resolve => { endSession = resolve; }));
  const get = selector => ui.d.querySelector(selector);
  const count = selector => ui.d.querySelectorAll(selector).length;
  const change = (field, value, event = 'change') => {
    get(field).value = value;
    get(field).dispatchEvent(new ui.window.Event(event, { bubbles: true }));
  };
  try {
    const input = sample();
    input.stocks[0].minutes = minuteBars(input.stocks[0].bars);
    const report = BT.run({ ...input, days: 10, minutes: minuteBars(input.index), interval: '5m' });
    const now = at(input.end);
    const prediction = report.fills[0].prediction;
    prediction.drivers[0].name = '<img src=x>';
    report.model.preview[0].name = '<svg onload=alert()>';
    const items = [{ secid: '1.600001', name: '样本甲', held: 0, action: 'hold', reason: '拟买入', planned: 'buy',
      quoteAt: now, prediction }, { secid: '0.000002', name: '样本乙', held: 0, reason: '等待模型', action: 'skip' }];
    const data = { username: 'admin', enabled: false, rules: Q.DEFAULTS, writable: true, eligible: 2, version: '',
      principal: input.principal, available: 10, session: { open: true, label: '交易中' },
      today: { buys: 0, sells: 0, realized: 0 }, items, trades: [], count: 0, realized: 0,
      versions: [{ version: 'stock-v1', at: now, rules: { ...adaptiveRules, riskBps: 8 }, source: '历史' }] };
    const posts = [], queries = [], reply = body => ({ ok: true, json: async () => structuredClone(body) });
    get('#adminApp').hidden = false;
    ui.window.fetch = async (url, { body } = {}) => {
      if (url === '/api/admin/paper/quant/backtest') {
        if (body) queries.push(JSON.parse(body));
        return reply(queries.length ? { phase: 'done', at: now, runId: 'trial', report } : { phase: 'idle' });
      }
      if (url !== '/api/admin/paper/quant') return new Promise(() => {});
      if (body) {
        const cmd = JSON.parse(body);
        posts.push(cmd);
        Object.assign(data, cmd, { version: String(posts.length), lastAt: now,
          model: { ready: 1, passed: 1, evidence: { ...report.model, from: input.end, to: input.end, days: 1,
            recent: [{ secid: '1.600001', name: '甲<img src=x>', at: now, up: .55, expected: .2, ret: -.12,
              entry: '2026-12-17', end: '2026-12-18', referenceUp: false, fromPrice: 10, toPrice: 9.99 }] } } });
      }
      return reply(data);
    };
    ui.nav('paper');
    ui.tab('quant');
    await ui.tick();
    assert.equal(get('#quantAdaptivePanel').hidden, true);
    get('#quantAutoTune').click();
    get('#quantEngineAdaptive').click();
    assert.equal(get('#quantAdaptivePanel').hidden, false);
    assert.equal(get('#quantAutoTune').checked, false);
    assert.equal(get('#quantObserve').checked, true);
    assert.equal(get('#quantOptimize').hidden, true);
    assert.equal(get('#quantFive').disabled, false);
    change('#quantPeriod', '5m');
    assert.equal(get('#quantFiveNote').hidden, false);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries, [{ days: 10, interval: '5m', optimize: false, rules: adaptiveRules }]);
    assert.equal(posts.length, 0);
    assert.equal(get('#quantReport').hidden, false, get('#quantLabStatus').textContent);
    assert.equal(get('#quantDraftNotice').hidden, true);
    assert.equal(count('#quantChart polyline'), 4);
    assert.equal(count('#quantStress tbody tr'), 3);
    get('#quantPair').click();
    assert.equal(count('#quantChart polyline'), 2);
    assert.equal(get('#quantPair').getAttribute('aria-pressed'), 'true');
    assert.match(get('#quantModelScores').textContent, /基准命中/);
    assert.match(get('#quantModelScores').textContent, /命中率差.*95% 区间/);
    assert.match(get('#quantCompare').textContent, /日均仓位.*持仓 \d+ 日/);
    assert.doesNotMatch(get('#quantModelScores').textContent, /NaN|Infinity/);
    assert.match(get('#quantFills').textContent, /09:35.*09:40.*校准/);
    assert.equal(count('#quantFills img, #quantPreview svg'), 0);
    change('#quantModelInputs [name="edgeBps"]', '25', 'input');
    assert.equal(get('#quantDraftNotice').hidden, false);
    get('#quantEngineRules').click();
    assert.equal(get('#quantPeriod').value, '120');
    get('#quantRestore').click();
    assert.equal(get('#quantEngineAdaptive').checked, true);
    assert.equal(get('#quantModelInputs [name="riskBps"]').value, '8');
    assert.equal(get('#quantObserve').checked, true);
    ui.window.confirm = () => false;
    get('#quantToggle').click();
    assert.equal(posts.length, 0);
    ui.window.confirm = () => true;
    get('#quantToggle').click();
    await ui.tick();
    assert.equal(posts[0].observeOnly, true);
    assert.equal(posts[0].autoTune, false);
    assert.equal(posts[0].rules.engine, 'adaptive');
    assert.equal(get('#quantEngines').disabled, true);
    assert.equal(get('#quantForward').hidden, false);
    assert.equal(count('#quantEvidence tr'), 6);
    assert.match(get('#quantEvidence').textContent, /同股同时点.*评分命中/);
    assert.doesNotMatch(get('#quantEvidence').textContent, /NaN|Infinity/);
    assert.match(get('#quantEvidenceRows').textContent, /甲.*55.00%.*未涨.*2026-12-17.*方向未中/);
    assert.equal(count('#quantEvidenceRows img'), 0);
    for (const filter of ['qualified', 'planned']) {
      change('#quantFilter', filter);
      assert.equal(count('#quantRows tbody tr'), 1);
      assert.match(get('#quantRows').textContent, /样本甲.*上涨概率/);
      assert.equal(count('#quantRows img'), 0);
    }
    get('#quantPauseQuick').click();
    await ui.tick();
    assert.deepEqual(posts[1], { enabled: false });
    endSession(reply({ user: null }));
    await ui.tick();
    assert.equal(get('#adminApp').hidden, true);
    for (const selector of ['#quantRows', '#quantEvidence', '#quantEvidenceRows', '#quantModelScores', '#quantStress div', '#quantPreview div']) {
      assert.equal(get(selector).textContent, '');
    }
    assert.deepEqual(ui.errors, []);
  } finally { ui.window.close(); }
});

test('DOM：多周期默认观察，固定日期三方回测、预算敏感性和切换草稿均不写入模拟账本', async () => {
  let endSession;
  const ui = mountAdmin(() => new Promise(resolve => { endSession = resolve; }));
  const get = selector => ui.d.querySelector(selector);
  const count = selector => ui.d.querySelectorAll(selector).length;
  const change = (field, value) => {
    get(field).value = value;
    get(field).dispatchEvent(new ui.window.Event('change',{bubbles:true}));
  };
  try {
    const input = sample();
    input.rules = {...adaptiveRules,engine:'multi'};
    const report = BT.run(input);
    report.asOf = input.end;
    const now = at(input.end);
    const prediction = report.model.preview[0].prediction;
    prediction.drivers[0].name = '<img src=x>';
    const data = { username:'admin', enabled:false, rules:Q.DEFAULTS, writable:true, eligible:1, version:'',
      principal:input.principal, available:1, session:{open:true,label:'交易中'},
      today:{buys:0,sells:0,realized:0}, items:[{ secid:'1.600001', name:'样本甲', held:0, reason:'等待', action:'hold' }],
      trades:[], count:0, realized:0, model:{evidence:null,otherEvidence:{...report.model,days:1,from:input.end,to:input.end}} };
    const posts = [], queries = [], reply = body => ({ok:true,json:async()=>structuredClone(body)});
    get('#adminApp').hidden = false;
    ui.window.fetch = async (url, {body}={}) => {
      if (url === '/api/admin/paper/quant/backtest') {
        if (body) queries.push(JSON.parse(body));
        const additional = queries.at(-1)?.publicActions;
        const actions = {from:report.strategy.from,to:input.end,registered:1,overlap:0,
          added:[{secid:'1.600001',recordDate:'2026-09-11',exDate:'2026-09-14',cashPerShare:.28,shareRatio:0}]};
        return reply(queries.length ? {phase:'done',at:now,runId:'trial-multi'+queries.length,
          report:additional ? {...report,actions,attribution:null} : report} : {phase:'idle'});
      }
      if (url !== '/api/admin/paper/quant') return new Promise(()=>{});
      if (body) {
        const cmd = JSON.parse(body);
        posts.push(cmd);
        data.items[0].prediction = prediction;
        Object.assign(data,cmd,{version:'multi',lastAt:now,model:{
          ready:1,passed:0,evidence:data.model.otherEvidence,allocation:{factor:.4,cap:40,defensive:true} }});
      }
      return reply(data);
    };
    ui.nav('paper');
    ui.tab('quant');
    await ui.tick();
    assert.equal(get('#quantDateSetting').hidden,true);
    get('#quantEngineMulti').click();
    assert.equal(get('#quantObserve').checked,true);
    assert.equal(get('#quantOptimize').hidden,true);
    assert.equal(get('#quantMultiNotes').hidden,false);
    assert.match(get('#quantModelStatus').textContent,/验证未通过仍可能开仓/);
    assert.match(get('#quantEvidence').textContent,/三方共同/);
    assert.equal(get('#quantDateSetting').hidden,false);
    assert.equal(get('#quantPublicActions').checked,false);
    change('#quantAsOf',input.end);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries,[{rules:input.rules,asOf:input.end,days:120,optimize:false}]);
    assert.equal(get('#quantReport').hidden,false,get('#quantLabStatus').textContent);
    assert.equal(get('#quantDraftNotice').hidden,true);
    assert.equal(count('#quantChart polyline'),5);
    assert.match(get('#quantMetrics').textContent,/个百分点/);
    get('#quantPair').click();
    assert.equal(count('#quantChart polyline'),3);
    assert.doesNotMatch(get('#quantReadout').textContent,/等额|沪深 300/);
    assert.match(get('#quantCursor').getAttribute('aria-valuetext'),/多周期量化/);
    assert.equal(count('#quantAttribution tbody tr'),3);
    assert.match(get('#quantFunnel').textContent,/短期验证.*实际买入/);
    assert.match(get('#quantModelScores').textContent,/三方共同样本.*95% 区间/);
    assert.match(get('#quantModelScores').textContent,/始终判断未涨.*始终判断上涨/);
    assert.match(get('#quantCompare').textContent,/多周期量化.*自适应量化.*技术评分/);
    assert.match(get('#quantModelScores').textContent,/平衡准确率.*三方共同.*双模型/);
    assert.equal(count('#quantEntryCheck tbody tr'),6);
    assert.equal(count('#quantBudgetCheck tbody tr'),2);
    assert.match(get('#quantBudgetCheck').textContent,/降低预算.*5 基点.*50.00%/);
    assert.match(get('#quantStress').textContent,/多周期收益.*自适应收益.*技术评分收益/);
    assert.equal(count('#quantStress tbody tr'),4);
    assert.equal(get('#quantImpactNote').hidden,false);
    assert.match(get('#quantStress tbody tr:last-child').textContent,/含冲击及限量/);
    assert.equal(count('#quantPreview img'),0);
    assert.match(get('#quantPreview').textContent,/十日情景.*上涨概率的主要贡献/);
    assert.doesNotMatch(get('#quantReport').textContent,/NaN|Infinity|undefined/);
    get('#quantLatest').click();
    assert.equal(get('#quantAsOf').value,'');
    assert.equal(get('#quantDraftNotice').hidden,false);
    change('#quantAsOf',input.end);
    get('#quantEngineAdaptive').click();
    assert.equal(get('#quantDateSetting').hidden,true);
    assert.equal(get('#quantDraftNotice').hidden,false);
    assert.equal(get('#quantForward').hidden,true);
    assert.equal(get('#quantActionSetting').hidden,true);
    get('#quantEngineMulti').click();
    assert.equal(get('#quantDraftNotice').hidden,true);
    change('#quantPeriod','5m');
    assert.equal(get('#quantDateSetting').hidden,true);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries[1],{rules:input.rules,interval:'5m',days:10,optimize:false});
    change('#quantPeriod','120');
    get('#quantPublicActions').click();
    assert.equal(get('#quantDraftNotice').hidden,false);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries[2],{rules:input.rules,asOf:input.end,days:120,optimize:false,publicActions:true});
    assert.equal(get('#quantDraftNotice').hidden,true);
    assert.equal(get('#quantActionReport').hidden,false);
    assert.match(get('#quantActionReport p').textContent,/东方财富.*补充 1 笔/);
    assert.deepEqual(Array.from(get('#quantActionReport tbody').querySelectorAll('td'),cell=>cell.textContent),
      ['1.600001','2026-09-11','2026-09-14','0.2800','0']);
    assert.match(get('#quantAttributionNote').textContent,/省略/);
    assert.equal(posts.length,0);
    ui.window.confirm = msg => msg.includes('多周期量化观察');
    get('#quantToggle').click();
    await ui.tick();
    assert.equal(posts[0].observeOnly,true);
    assert.equal(posts[0].rules.engine,'multi');
    assert.equal(posts[0].autoTune,false);
    assert.match(get('#quantModelStatus').textContent,/40.00%.*防守/);
    assert.match(get('#quantRows').textContent,/多周期分析.*十日情景/);
    endSession(reply({ user:null }));
    await ui.tick();
    assert.equal(get('#quantEntryCheck div').textContent,'');
    assert.equal(get('#quantBudgetCheck div').textContent,'');
    assert.equal(get('#quantFunnel').textContent,'');
    assert.equal(get('#quantPublicActions').checked,false);
    assert.equal(get('#quantActionReport div').textContent,'');
    assert.equal(get('#quantCursor').getAttribute('aria-valuetext'),null);
    assert.equal(get('#quantAsOf').value,'');
    assert.deepEqual(ui.errors,[]);
  } finally { ui.window.close(); }
});

test('DOM：增强版区分原多周期、技术评分和费用，只在明确勾选后补充公开分派',async()=>{
  const ui=mountAdmin();
  const get=selector=>ui.d.querySelector(selector);
  try {
    const x=sample();
    x.rules={...adaptiveRules,engine:'breadth'};
    x.cfg.trading={volumeCap:true,volumeCapPct:1,slippageScale:true};
    const report=BT.run(x);
    const info={username:'tester',enabled:false,writable:true,rules:Q.DEFAULTS,eligible:1,
      version:'',principal:x.principal,available:1,session:{open:true,label:'交易中'},
      today:{buys:0,sells:0,realized:0},items:[{secid:'1.600001',name:'股票',held:0,reason:'等待',action:'hold'}],
      trades:[],count:0,realized:0,model:{thirdEvidence:{...report.model,days:1,pending:1,excluded:0,from:x.end,to:x.end}}};
    const queries=[],posts=[],reply=data=>({ok:true,json:async()=>structuredClone(data)});
    get('#adminApp').hidden=false;
    ui.window.fetch=async(url,{body}={})=>{
      if(url==='/api/admin/paper/quant/backtest'){
        if(body)queries.push(JSON.parse(body));
        if(!queries.length)return reply({phase:'idle'});
        const q=queries.at(-1);
        const actions=q.publicActions?{registered:0,overlap:0,added:[],from:report.strategy.from,to:x.end}:undefined;
        return reply({phase:'done',at:at(x.end),runId:'enhanced-'+queries.length,
          report:{...report,withImpact:q.withImpact,actions}});
      }
      if(url!=='/api/admin/paper/quant')return new Promise(()=>{});
      if(body)posts.push(JSON.parse(body));
      return reply(info);
    };
    ui.nav('paper');ui.tab('quant');
    await ui.tick();
    get('#quantEngineBreadth').click();
    assert.equal(get('#quantObserve').checked,true);
    assert.equal(get('#quantWithImpact').checked,true);
    assert.equal(get('#quantPublicActions').checked,false);
    assert.equal(get('#quantBreadthNotes').hidden,false);
    assert.equal(get('#quantMultiNotes').hidden,true);
    assert.match(get('#quantForwardStatus').textContent,/增强版/);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries,[{rules:x.rules,days:120,optimize:false,withImpact:true}]);
    assert.equal(get('#quantReport').hidden,false,get('#quantLabStatus').textContent);
    assert.equal(get('#quantDraftNotice').hidden,true);
    assert.match(get('#quantCompare').textContent,/多周期量化 · 增强版.*多周期量化.*技术评分/);
    assert.match(get('#quantCostReport').textContent,/基础滑点.*成交冲击.*持仓缺价/);
    assert.equal(get('#quantCostReport').querySelectorAll('tbody tr').length,4);
    assert.equal(get('#quantWindows').querySelectorAll('tbody tr').length,3);
    assert.match(get('#quantWindows').textContent,/原多周期.*整组.*结果与原因/);
    assert.match(get('#quantWindows').textContent,/三段全胜/);
    assert.match(get('#quantModelScores').textContent,/多周期量化 · 增强版/);
    assert.match(get('#quantModelScores').textContent,/看涨后上涨.*上涨识别率.*未涨识别率/);
    assert.doesNotMatch(get('#quantModelScores').textContent,/NaN|Infinity|undefined/);
    assert.match(get('#quantCoverage').textContent,/过户费率.*单边基础滑点 5 基点/);
    assert.doesNotMatch(get('#quantCompare').textContent,/自适应|undefined|NaN/);
    assert.equal(get('#quantFunnel').textContent,'');
    get('#quantPublicActions').click();
    assert.equal(get('#quantDraftNotice').hidden,false);
    get('#quantRun').click();
    await ui.tick();
    assert.deepEqual(queries.at(-1),{...queries[0],publicActions:true});
    assert.equal(get('#quantDraftNotice').hidden,true);
    get('#quantWithImpact').click();
    assert.equal(get('#quantDraftNotice').hidden,false);
    get('#quantEngineRules').click();
    assert.equal(get('#quantActionSetting').hidden,true);
    assert.equal(posts.length,0);
    assert.deepEqual(ui.errors,[]);
  } finally { ui.window.close(); }
});

test('DOM：趋势版四方同日对比，日线显式复核停牌，切换分时不提交停牌参数',async()=>{
  const ui=mountAdmin(),get=selector=>ui.d.querySelector(selector);
  try {
    const x=sample();
    x.rules={...adaptiveRules,engine:'trend',minExposurePct:20};
    x.cfg.trading={volumeCap:true,volumeCapPct:1,slippageScale:true};
    const report=BT.run({...x,suspensions:{source:'eastmoney',from:x.index[0].d,to:x.end,records:[]}});
    report.budgetTrials=Trial.run({...x,suspensions:report.suspensions},report);
    report.suspensions.calendar={gaps:1,checked:1,added:1,unavailable:false};
    report.suspensions.exchange={gaps:2,checked:1,added:0,unavailable:true};
    report.suspensions.records.push({secid:'0.000001',start:x.end,last:x.end,resume:x.end,source:'eastmoney-calendar'});
    report.validation.windows[0].baseline.review.details.push({secid:'0.000001',first:x.end,last:x.end,
      days:1,verified:true,resume:x.end,jump:-10});
    // 提示文本只以纯文本呈现，不执行证券代码、来源或缺报原因中的标记。
    report.validation.windows[0].baseline.review.details.push({secid:'1.<img src=x>',first:x.end,last:x.end,
      days:1,verified:false,reason:'<img src=x>错误'});
    const d=x.index.at(-4).d;
    const forward=day=>({day,rules:x.rules,histories:market(x,day).histories,corporate:[],holidays:[],
      rows:[{secid:x.stocks[0].secid,quoteAt:at(day),score:94,previousUp:.46,origin:'selected',selection:{rank:8},
        prediction:{ready:true,version:report.model.version,day,up:.54,base:.49,expected:.1,quality:{passed:true},trend:{rising:true}}}]});
    const book=Live.advance(Live.advance(null,forward(d)),forward(x.end));
    const info={username:'tester',enabled:false,writable:true,rules:Q.DEFAULTS,eligible:1,
      version:'',principal:x.principal,available:1,session:{open:true,label:'交易中'},
      today:{buys:0,sells:0,realized:0},items:[],trades:[],count:0,realized:0,
      model:{fourthEvidence:Live.summary(book)}};
    const queries=[],posts=[],reply=data=>({ok:true,json:async()=>structuredClone(data)});
    get('#adminApp').hidden=false;
    ui.window.fetch=async(url,{body}={})=>{
      if(url==='/api/admin/paper/quant/backtest'){
        if(body)queries.push(JSON.parse(body));
        if(!queries.length||queries.at(-1).interval)return reply({phase:'idle'});
        const actions={registered:0,overlap:0,added:[],from:report.strategy.from,to:x.end};
        return reply({phase:'done',at:at(x.end),runId:'trend-1',report:{...report,withImpact:true,actions}});
      }
      if(url!=='/api/admin/paper/quant')return new Promise(()=>{});
      if(body)posts.push(JSON.parse(body));
      return reply(info);
    };
    ui.nav('paper');ui.tab('quant');await ui.tick();
    get('#quantEngineTrend').click();
    assert.equal(get('#quantObserve').checked,true);
    assert.equal(get('#quantWithImpact').checked,true);
    assert.equal(get('#quantPublicSuspensions').checked,false);
    assert.equal(get('#quantPublicActions').checked,false);
    assert.equal(get('#quantTrendNotes').hidden,false);
    assert.equal(get('#quantBreadthNotes').hidden,true);
    assert.match(get('#quantForwardStatus').textContent,/趋势版.*上升期待核对 1 次/);
    assert.match(get('#quantEvidence').textContent,/三方共同样本.*上升期已核对 1 个信号日/);
    assert.doesNotMatch(get('#quantEvidence').textContent,/NaN|Infinity|undefined|四种策略/);
    assert.match(get('#quantEvidenceRows').textContent,/上升期/);
    assert.match(get('#quantEvidence').textContent,/趋势版按股票来源核对.*盘前入选/);
    assert.match(get('#quantEvidenceRows').textContent,/盘前入选 #8/);
    assert.equal(get('#quantTrialSetting').hidden,false);
    assert.equal(get('#quantTrial').checked,false);
    get('#quantTrial').click();
    get('#quantPublicSuspensions').click();
    get('#quantPublicActions').click();
    get('#quantRun').click();await ui.tick();
    assert.deepEqual(queries,[{rules:x.rules,days:120,optimize:false,withImpact:true,publicActions:true,publicSuspensions:true,budgetTrials:true}]);
    assert.equal(get('#quantDraftNotice').hidden,true);
    assert.equal(get('#quantReport').hidden,false,get('#quantLabStatus').textContent);
    assert.equal(get('#quantOriginalLegend').hidden,false);
    assert.match(get('#quantCoverage').textContent,/最低仓位 20%，主动补仓 \d+ 笔/);
    assert.match(get('#quantCompare').textContent,/趋势版.*增强版.*原多周期.*技术评分/);
    assert.match(get('#quantModelScores').textContent,/上升期.*看涨后上涨.*上涨识别率/);
    assert.match(get('#quantWindows').textContent,/严格滚动验证.*停牌复核.*压力回撤/);
    assert.equal(get('#quantTrialReport').hidden,false);
    assert.match(get('#quantTrialReport').textContent,/固定对照.*同档对照.*5 笔 \/ 4%.*8 基点 \/ 80%/s);
    assert.equal(get('#quantTrialReport').querySelectorAll('tbody tr').length,4);
    assert.equal(get('#quantTrialReport').textContent.match(/三窗平均超额/g)?.length,7);
    assert.match(get('#quantWindows').textContent,/增强版 .+平均超额.+原多周期 .+平均超额/);
    assert.match(css,/#sec-quant #quantTrialReport \.admin-table-wrap[^{]*\{ max-height: none;/);
    assert.equal(get('#quantWindows').querySelectorAll('img').length,0);
    assert.match(get('#quantWindows').textContent,/错误/);
    assert.match(get('#quantWindows').textContent,/深市个股日历复核 1\/1.*上交所数据未能完整读取/);
    assert.match(get('#quantWindows').textContent,/开盘跳空 -10.*东方财富个股日历/);
    assert.equal(get('#quantCostReport').querySelectorAll('tbody tr').length,5);
    assert.match(get('#quantStress').textContent,/趋势版收益.*增强版收益.*原多周期收益.*技术评分收益/);
    assert.doesNotMatch(get('#quantReport').textContent,/NaN|Infinity|undefined/);
    get('#quantPair').click();
    assert.equal(get('#quantEqualLegend').hidden,true);
    get('#quantPeriod').value='5m';
    get('#quantPeriod').dispatchEvent(new ui.window.Event('change',{bubbles:true}));
    assert.equal(get('#quantSuspensionSetting').hidden,true);
    assert.equal(get('#quantDraftNotice').hidden,false);
    get('#quantRun').click();await ui.tick();
    assert.equal(queries[1].interval,'5m');
    assert.equal(queries[1].publicSuspensions,undefined);
    assert.equal(queries[1].budgetTrials,undefined);
    assert.equal(get('#quantTrialSetting').hidden,true);
    assert.equal(posts.length,0);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：晚间修改最低仓位用盘后资金预览，旧扫描与盘后参考分开显示',async()=>{
  const ui=mountAdmin(), get=s=>ui.d.querySelector(s);
  try {
    const data={...liveFixture(),enabled:false,writable:true,scans:[],principal:6000000,session:{open:false,label:'盘后'},
      rules:{...adaptiveRules,engine:'trend',minExposurePct:50},trades:[],versions:[],count:0,realized:0,
      exposureFloor:{targetPct:50,equity:2453085.35,currentPct:47.0969,filled:0,gap:71215.68},
      closeExposure:{day:'2026-12-24',equity:5453033.35,value:1155275,currentPct:21.1859,flow:3000000}};
    get('#adminApp').hidden=false;
    ui.window.fetch=async url=>url==='/api/admin/paper/quant'
      ?{ok:true,json:async()=>structuredClone(data)}:new Promise(()=>{});
    ui.nav('paper');ui.tab('quant');await ui.tick();
    const preview=()=>get('#quantFloorPreview').textContent, field=get('#quantMinExposure');
    assert.match(preview(),/50%.*2026-12-24 收盘价及盘后入金.*2,726,516.68 元/);
    assert.match(get('#quantFloorStatus').textContent,/21.1859%.*1,571,241.68.*扫描时 47.0969%/);
    field.value='20';field.dispatchEvent(new ui.window.Event('input',{bubbles:true}));
    assert.match(preview(),/20%.*1,090,606.67 元/);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：趋势版可修改、关闭最低仓位，校验总仓位上限，旧记录可恢复，其他引擎不携带此参数',async()=>{
  const ui=mountAdmin(),get=s=>ui.d.querySelector(s);
  try {
    const old={...adaptiveRules,engine:'trend'},posts=[],confirms=[];
    const data={username:'tester',enabled:false,writable:true,rules:old,eligible:1,version:'old',
      principal:1000000,available:1000000,session:{open:true,label:'交易中'},items:[],trades:[],count:0,realized:0,
      versions:[{rules:{...old,exposurePct:12},version:'pre',at:Date.now(),source:'启动'}],
      exposureFloor:{targetPct:20,equity:900000,currentPct:0,gap:180000,reason:'策略已暂停'},
      today:{buys:0,sells:0,realized:0}};
    const field=get('#quantMinExposure'),max=get('[name="exposurePct"]');
    const set=(f,v)=>{f.value=v;f.dispatchEvent(new ui.window.Event('input',{bubbles:true}));};
    const toggle=async()=>{get('#quantToggle').click();await ui.tick();};
    get('#adminApp').hidden=false;
    ui.window.confirm=msg=>{confirms.push(msg);return true;};
    ui.window.fetch=async(url,{body}={})=>{
      if(url!=='/api/admin/paper/quant')return new Promise(()=>{});
      if(body){
        const cmd=JSON.parse(body);posts.push(cmd);
        Object.assign(data,cmd,{version:String(posts.length)});
        const pct=data.rules.minExposurePct;
        data.exposureFloor=pct?{targetPct:pct,equity:900000,currentPct:0,gap:pct*9000,simulated:!!data.observeOnly,plannedPct:pct,filled:2}:null;
      }
      return {ok:true,json:async()=>structuredClone(data)};
    };
    ui.nav('paper');ui.tab('quant');await ui.tick();
    assert.equal(get('#quantMinField').hidden,false);
    assert.equal(field.value,'20');
    assert.match(get('#quantFloorPreview').textContent,/20%.*180,000.00/);
    assert.match(get('#quantFloorStatus').textContent,/仓位 0.00%.*180,000.00.*已暂停/);
    set(max,'25');
    for(const v of ['', '-1','21.5','26','101']){
      set(field,v);assert.equal(field.checkValidity(),false);
      await toggle();assert.equal(posts.length,0);
    }
    assert.match(get('#quantFloorPreview').textContent,/不能超过/);
    get('#quantRestore').click();
    assert.equal(field.value,'12');
    assert.equal(max.value,'12');
    set(field,'9');await toggle();
    assert.equal(posts[0].rules.minExposurePct,9);
    assert.equal(posts[0].observeOnly,true);
    assert.match(confirms[0],/最低仓位 9%.*弱市/);
    assert.equal(field.disabled,true);
    assert.match(get('#quantFloorStatus').textContent,/本轮拟补仓 2 笔.*拟成交后 9.00%/);
    await toggle();assert.equal(field.disabled,false);
    set(field,'0');get('#quantObserve').click();await toggle();
    assert.equal(posts[2].rules.minExposurePct,0);assert.equal(posts[2].observeOnly,false);
    assert.match(get('#quantFloorStatus').textContent,/已关闭/);
    await toggle();get('#quantEngineBreadth').click();
    assert.equal(field.disabled,true);assert.equal(get('#quantMinField').hidden,true);
    await toggle();assert.equal(Object.hasOwn(posts[4].rules,'minExposurePct'),false);
    assert.equal(get('#quantFloorStatus').hidden,true);
    assert.deepEqual(ui.errors,[]);
  } finally {ui.window.close();}
});

test('DOM：更新履历渲染成一览表，点「详细」在弹窗里展开全文', async () => {
  const ui = mountAdmin();
  try {
    ui.window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        versions: [
          { version: '2.21.0', date: '2026-12-05', title: '后台菜单合并', items: ['合并菜单', 'tab 切换'], adminOnly: true, clientItems: [] },
          { version: '2.20.0', date: '2026-12-05', title: '线上切换', items: ['双向切换'], adminOnly: false, clientItems: ['新增线上切换'] },
        ],
      }),
    });
    ui.nav('changelog');
    await ui.tick();

    const rows = [...ui.d.querySelectorAll('#changelogList tbody tr')];
    assert.equal(rows.length, 2, '一览表每个版本一行');
    assert.equal(rows[0].querySelector('.admin-cl-ver').textContent, 'v2.21.0', '第一列是版本');
    assert.equal(rows[0].children[1].textContent.trim(), '2026-12-05', '第二列是更新日');
    assert.equal(rows[0].children[2].textContent.trim(), '后台菜单合并', '第三列是主题');
    assert.match(ui.d.querySelector('#changelogMeta').textContent, /共 2 个版本/);

    rows[0].querySelector('[data-cl-detail]').click();
    const modal = ui.d.querySelector('#clModal');
    assert.equal(modal.hidden, false, '点「详细」要打开弹窗');
    assert.match(ui.d.querySelector('#clTitle').textContent, /v2\.21\.0/);
    assert.match(ui.d.querySelector('#clBody').textContent, /合并菜单/, '弹窗里要有完整明细');
    assert.match(ui.d.querySelector('#clBody').textContent, /客户端更新履历里不显示/, '后台专属版本要说明客户端不显示');

    modal.querySelector('[data-cl-close]').click();
    assert.equal(modal.hidden, true, '× / 遮罩要能关闭弹窗');
    assert.equal(ui.errors.length, 0, `不应有脚本错误：${ui.errors.join(' / ')}`);
  } finally {
    ui.window.close();
  }
});

test('DOM：系统状态显示当前线上侧（NAS）的服务 / 定时任务 / 备份 / 统计存储', async () => {
  const ui = mountAdmin();
  try {
    const systemPayload = {
      ok: true,
      activeSide: 'nas',
      activeLabel: 'NAS',
      activeHost: '192.168.31.175',
      shownSide: 'nas',
      sideLabel: 'NAS',
      sideHost: '192.168.31.175',
      selfSide: 'dev',
      selfRole: 'unknown',
      activeSource: 'public-health',
      fetchMode: 'ssh',
      version: '2.22.0',
      platform: 'linux（NAS systemd）',
      host: '192.168.31.175',
      reachable: true,
      deployedAt: '2026-12-05T02:39:07.000Z',
      disk: '/dev/mapper/data_sec 9.7G 1.1G 8.2G 12% /data',
      services: { 'gp-terminal（systemd 服务）': 'active', 'cloudflared 隧道（gp-tunnel）': 'active' },
      serviceDetail: { 'gp-terminal（systemd 服务）': 'SubState=running' },
      timers: { 'gp-failover.timer（容错代理 · 每 60 秒）': 'active' },
      backups: ['gp-20261205.sqlite', 'gp-20261201.sqlite'],
      stats: { mode: 'sqlite', fileBytes: 1572864, days: null, keepDays: 120, loginLimit: 2000, onlineWindowMin: 5 },
      note: '线上在 NAS（192.168.31.175）；本机后台通过部署私钥 SSH 读取该侧状态，15 秒内复用缓存。',
      repo: 'https://github.com/ufomhb/GP_Software',
    };
    ui.window.fetch = async (url) => {
      if (String(url).includes('/api/admin/system')) {
        return { ok: true, status: 200, json: async () => systemPayload };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    ui.nav('system');
    await ui.tick();

    assert.equal(ui.title(), '系统状态');
    assert.equal(ui.d.querySelector('#sysSideLabel').textContent, 'NAS', '卡片标题带当前线上侧');
    assert.match(ui.d.querySelector('#sysSource').textContent, /数据来源：NAS/, '数据来源也要标出线上侧');
    const sysInfo = ui.d.querySelector('#sysInfo').textContent;
    assert.match(sysInfo, /线上侧/);
    assert.match(sysInfo, /本页显示/);
    assert.match(sysInfo, /NAS · 192\.168\.31\.175/);
    assert.match(sysInfo, /SSH 读取对端/);
    assert.match(sysInfo, /开发机（本机）/);

    const stats = ui.d.querySelector('#sysStats').textContent;
    assert.match(stats, /SQLite/);
    assert.match(stats, /120 天/);
    assert.match(stats, /2000 条/);

    const services = ui.d.querySelector('#sysServices').textContent;
    assert.match(services, /gp-terminal（systemd 服务）/);
    assert.match(services, /gp-failover\.timer/);
    assert.match(services, /gp-20261205\.sqlite/);
    assert.match(services, /线上在 NAS/, '说明文案要写清为什么显示的是 NAS');
    assert.equal(ui.errors.length, 0, `不应有脚本错误：${ui.errors.join(' / ')}`);
  } finally {
    ui.window.close();
  }
});

/* ---------------------------------------------------------
   v2.23.0：量化增强卡片（DOM 真跑）
   --------------------------------------------------------- */

/** 策略快照的最小可用载荷（含量化段），字段与 /api/admin/strategy 对齐 */
function strategyPayload(overrides = {}) {
  return {
    ok: true,
    today: '2026-12-05',
    isWeekday: true,
    clockMinutes: 900,
    rules: { addScore: 65, quantWeight: 0.35, quantAddProb: 0.55, quantCutProb: 0.55, quantVeto: 'soft' },
    bands: { addBand: 0.3, cutBand: 0.3, holdBand: 1.5, evalWindow: 3 },
    autoTune: { enabled: true, minSamples: 20 },
    tunes: [],
    stats: { days: 0, items: 0, overall: {}, byAction: {}, byScore: {}, byMarket: {} },
    statsLive: { days: 0 },
    statsBackfill: { days: 0 },
    backfill: null,
    suggestions: [],
    records: [],
    todayRecord: null,
    quant: {
      enabled: true,
      usable: true,
      autoTrain: true,
      days: 120,
      vetoMode: 'soft',
      weight: 0.35,
      addProb: 0.55,
      cutProb: 0.55,
      trainedAt: Date.now(),
      reason: '',
      gate: { minAuc: 0.55, maxEce: 0.12, minSamples: 60 },
      sample: { from: '2026-06-10', to: '2026-12-04', rows: 512, codes: 5, days: 118 },
      metrics: { auc: 0.582, brier: 0.241, ece: 0.061, directionAccuracy: 0.41, predictions: 300, folds: 4 },
      compare: {
        baseline: { hitRate: 0.52, coverageRate: 0.61 },
        quant: { hitRate: 0.57, coverageRate: 0.55 },
        hitRateDelta: 0.05,
        windows:[{from:'2026-11-01',to:'2026-12-04',baseline:{decided:50,hitRate:0.66,coverageRate:0.185},
          quant:{decided:7,hitRate:5/7,coverageRate:0.026},objectiveDelta:null}],
        from: '2026-06-10',
        to: '2026-12-04',
      },
      factors: [
        { key: 'ret1Atr', label: '当日涨跌(ATR)', desc: '波动倍数下的超跌', ic: 0.052, icir: 0.31, days: 110, selected: true },
        { key: 'volRatio', label: '量比', desc: '场外基金无量', ic: 0.001, icir: 0.01, days: 12, selected: false },
      ],
      live: null,
      training: false,
      modelVersion: 'q1',
      ...overrides,
    },
  };
}

test('DOM：量化增强卡片显示状态 / 指标 / 与规则基线对比，因子表按 |IC| 排序', async () => {
  const ui = mountAdmin();
  try {
    ui.window.fetch = async (url) => {
      if (String(url).includes('/api/admin/strategy')) {
        return { ok: true, status: 200, json: async () => strategyPayload() };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    ui.nav('strategy');
    await ui.tick();

    const meta = ui.d.querySelector('#stQuantMeta').textContent;
    assert.match(meta, /可用/, '已达标时状态标签应为「可用」');
    assert.match(meta, /512 行/, '要显示样本行数');
    const summary = ui.d.querySelector('#stQuantSummary');
    assert.match(summary.textContent, /量化可参与持仓判断/);
    assert.match(summary.textContent, /300 条/);
    assert.equal(summary.querySelectorAll('.st-validation-stats b').length, 4);
    assert.equal(ui.d.querySelector('#stQuantMetrics').open, false);

    const body = ui.d.querySelector('#stQuantBody').textContent;
    assert.match(body, /0\.582/, '要显示样本外 AUC');
    assert.match(body, /6\.1%/, '要显示校准误差');
    assert.match(body, /\+5\.0 pp/, '要显示相对规则基线的提升');
    assert.match(body, /52\.0% → 57\.0%/, '要显示规则→量化的命中率');

    const decisions=ui.d.querySelector('#stQuantBody .st-decisions tbody tr');
    assert.match(decisions.textContent,/50 → 7/);
    assert.match(decisions.textContent,/66\.0% → 71\.4%/);
    assert.match(decisions.textContent,/18\.5% → 2\.6%/);
    assert.match(decisions.textContent,/样本不足/);
    assert.equal(decisions.cells[1].dataset.label,'可判定建议');

    // 表单回填
    assert.equal(ui.d.querySelector('#stQuantEnabled').checked, true);
    assert.equal(ui.d.querySelector('#stQuantDays').value, '120');
    assert.equal(ui.d.querySelector('#ruleQuantVeto').value, 'soft');
    assert.equal(ui.d.querySelector('#ruleQuantWeight').value, '0.35');

    // 因子表：|IC| 大的排前面，偏弱的标记为「偏弱」
    const rows = [...ui.d.querySelectorAll('#stFactorBody tbody tr')];
    assert.equal(rows.length, 2);
    assert.match(rows[0].textContent, /ret1Atr/);
    assert.match(rows[0].textContent, /\|IC\| ≥ 0\.01/);
    assert.match(rows[1].textContent, /volRatio/);
    assert.match(rows[1].textContent, /偏弱/);
    assert.equal(ui.errors.length, 0, `不应有脚本错误：${ui.errors.join(' / ')}`);
  } finally {
    ui.window.close();
  }
});

test('DOM：量化未训练 / 不达标时如实说明，不假装可用', async () => {
  const ui = mountAdmin();
  try {
    ui.window.fetch = async (url) => {
      if (String(url).includes('/api/admin/strategy')) {
        return {
          ok: true,
          status: 200,
          json: async () => strategyPayload({
            usable: false,
            trainedAt: 0,
            sample: null,
            metrics: null,
            compare: null,
            factors: [],
            reason: '',
          }),
        };
      }
      return { ok: false, status: 500, json: async () => ({}) };
    };
    ui.nav('strategy');
    await ui.tick();
    assert.match(ui.d.querySelector('#stQuantMeta').textContent, /未训练/);
    assert.match(ui.d.querySelector('#stQuantBody').textContent, /还没有训练过/);
    assert.match(ui.d.querySelector('#stFactorBody').textContent, /还没有因子诊断/);
    assert.equal(ui.errors.length, 0, `不应有脚本错误：${ui.errors.join(' / ')}`);
  } finally {
    ui.window.close();
  }
});
