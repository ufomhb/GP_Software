'use strict';

/* =========================================================
   寰球智投 · 后台管理脚本（2026-11-15）
   仅通过 /api/admin/* 读取数据；权限由服务端校验。
   ========================================================= */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const VIEW_LABELS = {
  dashboard: '全景', china: 'A股', global: '全球', us: '美股', commodities: '期货·金银',
  sectors: '板块资金', funds: '基金', strategy: '智能策略', watchlist: '自选·预警',
};
const ROLE_LABELS = { super: '超级管理员', admin: '管理员', user: '普通用户' };
const ACTION_LABELS = {
  login: '登录', register: '注册', password: '修改密码', reset: '重置密码',
  role: '角色变更', kick: '强制下线', clear: '清空日志', deploy: '推送部署', strategy: '策略记录',
  paper: '模拟交易', portfolio: '持仓数据', switch: '线上切换', witness: '主备仲裁',
};

const state = {
  me: null,
  section: 'overview', // 当前子页 key（分组菜单里是某个 tab，例如 users / logins / switch）
  groupTab: { users: 'users', system: 'system', deploy: 'deploy', strategy: 'strategy' }, // 每个分组记住上次停留的子页
  changelog: [], // 12/05：更新履历一览的数据源，点「详细」从这里取全文
  statsDays: 14,
  loginsLoaded: false,
  users: [],
  chartSeries: [],
  deploy: null,
  deployTimer: null,
  deployImac: null,
  deployImacTimer: null,
  switch: null, // v2.19.0：后台「线上切换」快照（两侧角色 / 守卫 / 切换任务）
  switchTimer: null,
  strategy: null,
  strategyTips: new Map(), // tooltip key -> HTML，每次渲染 strategy 时重建
  strategySource: 'all', // v2.9.0：历史记录来源过滤（实盘 / 回测 / 全部）
  paper: null, // v2.9.0：后台「模拟交易」快照
  systemStale: false, // 切换完成后置位：下次进「系统状态」强制绕过缓存重新取数
  lastSwitchStatus: '', // 上一次看到的切换任务状态（用来识别「刚刚切完」）
};

/* ---------------------------------------------------------
   后台菜单分组（2026-12-05 菜单合并）
   ---------------------------------------------------------
   菜单从 17 项压到 9 项：用户管理 / 系统状态 / 系统部署 / 持仓策略
   四个菜单下各有多张子页，用顶部 tab 切换。
   - 每个子页仍是独立的 <section id="sec-<key>">，只是多打了 data-group / data-tab；
   - state.section 一直表示「当前子页 key」，所以各 loader / 轮询 / 自动刷新
     的 state.section === 'xxx' 判断全部保持原样（不用再区分菜单和子页）；
   - 手机访问 12/05 起不再单独占菜单（/api/net 接口保留）。
   --------------------------------------------------------- */
const SEC_GROUPS = {
  paper: {
    title: '模拟交易',
    tabs: [
      { key: 'paper', label: '账户与设置' },
      { key: 'quant', label: '量化自动交易' },
      { key: 'quantLive', label: '量化盯盘' },
    ],
  },
  users: {
    title: '用户管理',
    tabs: [
      { key: 'users', label: '账号与权限' },
      { key: 'logins', label: '登录记录' },
      { key: 'stats', label: '使用统计' },
    ],
  },
  system: {
    title: '系统状态',
    tabs: [
      { key: 'system', label: '运行状态' },
      { key: 'logs', label: '系统日志' },
      { key: 'source', label: '数据源' },
    ],
  },
  deploy: {
    title: '系统部署',
    tabs: [
      { key: 'deploy', label: '部署到 NAS' },
      { key: 'deployImac', label: '部署到 iMac' },
      { key: 'switch', label: '线上切换' },
      { key: 'witness', label: '主备仲裁' },
    ],
  },
  strategy: {
    title: '持仓策略',
    tabs: [
      { key: 'strategy', label: '策略与回测' },
      { key: 'dataops', label: '持仓数据' },
    ],
  },
};
// 子页 key → 所属菜单
const TAB_GROUP = {};
for (const [group, cfg] of Object.entries(SEC_GROUPS)) {
  for (const tab of cfg.tabs) TAB_GROUP[tab.key] = group;
}

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** 属性里的 URL 清洗：只放行 http(s) 与相对路径（esc 挡不住 javascript: 协议） */
function safeUrl(value, fallback = '#') {
  const raw = String(value == null ? '' : value).replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!raw) return fallback;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return raw;
  if (/^https?:/i.test(raw)) return raw;
  return fallback;
}

function n(v) { return Number(v) || 0; }

function fmtBytes(bytes) {
  const v = n(bytes);
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtDuration(ms) {
  const sec = Math.round(n(ms) / 1000);
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} 分`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

function fmtDateTime(ts) {
  if (!ts) return '-';
  try {
    return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Hong_Kong' });
  } catch { return String(ts); }
}

function fmtClock(ts) {
  if (!ts) return '-';
  try {
    return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Hong_Kong' }).replace(/^\d+\//, '');
  } catch { return String(ts); }
}

function ago(ts) {
  if (!ts) return '-';
  const diff = Date.now() - n(ts);
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
  return `${Math.floor(diff / 86400000)} 天前`;
}

/* =========================================================
   设备信息（v2.8.0）
   ---------------------------------------------------------
   登录事件里已经存了原始 User-Agent，这里只做展示层解析：
   系统 · 浏览器 · 设备类型，原始 UA 放进 title 便于排查。
   ========================================================= */
function parseUa(raw) {
  const ua = String(raw || '');
  if (!ua) return { os: '', browser: '', type: '', text: '未知设备' };
  let os = '其他系统';
  if (/Windows NT/.test(ua)) os = 'Windows';
  else if (/iPhone|iPod/.test(ua)) os = 'iOS';
  else if (/iPad/.test(ua)) os = 'iPadOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Macintosh|Mac OS X/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  let browser = '未知浏览器';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/MicroMessenger/.test(ua)) browser = '微信';
  else if (/QQBrowser/.test(ua)) browser = 'QQ 浏览器';
  else if (/CriOS\//.test(ua)) browser = 'Chrome';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  const ver = (ua.match(/(?:Edg|CriOS|Chrome|Firefox|QQBrowser|Version)\/(\d+)/) || [])[1];
  const type = /iPad|Tablet/.test(ua) ? '平板' : (/Mobile|iPhone|Android/.test(ua) ? '手机' : '桌面');
  const text = `${os} · ${browser}${ver ? ` ${ver}` : ''} · ${type}`;
  return { os, browser, type, text };
}

function deviceCell(ua) {
  if (!ua) return '<span class="muted">未知设备</span>';
  const d = parseUa(ua);
  return `<span title="${esc(ua)}">${esc(d.text)}</span>`;
}

function topView(views) {
  const entries = Object.entries(views || {});
  if (!entries.length) return '<span class="muted">-</span>';
  entries.sort((a, b) => n(b[1]) - n(a[1]));
  return entries.slice(0, 3).map(([view, count]) => `${esc(VIEW_LABELS[view] || view)} ${n(count)}`).join(' · ');
}

function toast(message, type = 'info', ms = 3600) {
  let box = $('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = '<span class="t-dot"></span><div></div>';
  el.lastElementChild.textContent = message;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, ms);
}

function redirectToAdminLogin() {
  livePanel?.stop();
  $('#adminApp').hidden = true;
  $('#adminLogin').hidden = false;
}

async function api(path, timeout = 20000, signal) {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(path, { cache: 'no-store', signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (signal?.aborted) throw new Error('已取消刷新');
    if (res.status === 401) {
      redirectToAdminLogin();
      throw new Error('登录已失效，请重新登录');
    }
    if (!res.ok) throw Object.assign(new Error(data.error || `请求失败 (${res.status})`), { status: res.status });
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function apiPost(path, body, timeout = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      redirectToAdminLogin();
      throw new Error('登录已失效，请重新登录');
    }
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('请求超时，请稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 登录 / 框架 ---------------- */

function isAdmin(role) { return role === 'admin' || role === 'super'; }

function showApp() {
  livePanel?.stop();
  quantData = null;
  quantSeq++;
  $('#adminLogin').hidden = true;
  $('#adminApp').hidden = false;
  $('#adminUser').textContent = state.me.username;
  $('#adminRole').textContent = ROLE_LABELS[state.me.role] || state.me.role;
  $('#loginClear').hidden = state.me.role !== 'super';
  switchSection(location.hash === '#quantLive' ? 'quantLive' : 'overview');
}

function showLogin(message = '', ok = false) {
  witnessPanel?.stop();
  livePanel?.stop();
  quantLab?.clear();
  $('#opsDialog')?.close?.();
  $('#opsContent')?.replaceChildren();
  $('#opsTasks')?.replaceChildren();
  for (const id of ['opsQuality','opsMeta','opsEvents','opsPush']) $('#'+id).replaceChildren();
  state.paperPage=0;
  $('#paperSearch').value='';
  paperCapitalPendingId='';
  quantData = null;
  quantSeq++;
  $('#quantToggle').disabled = true;
  $('#quantQuick').hidden = true;
  $('#quantQuickState').textContent = '';
  for (const id of ['quantScope', 'quantStatus', 'quantRows', 'quantTrades', 'quantDays', 'quantCards', 'quantWarning', 'quantBudget', 'quantRisk', 'quantLastTune', 'quantTuneNote', 'quantVersion', 'quantRuns', 'quantSources']) {
    $('#' + id).textContent = '';
  }
  $('#quantRules').reset();
  $('#quantFloorStatus').textContent = $('#quantFloorPreview').textContent = '';
  $('#quantFloorStatus').hidden = $('#quantFloorHelp').hidden = $('#quantMinField').hidden = true;
  $('#quantModelInputs').reset();
  $('#quantFilter').value = 'all';
  $('#quantObserve').checked = $('#quantAutoTune').checked = $('#quantHistoryOnly').checked = false;
  $('#quantEngineRules').checked = true;
  $('#quantEngines').disabled = true;
  $('#quantAdaptivePanel').hidden = $('#quantForward').hidden = true;
  $('#quantEvidenceDetails').open = false;
  for (const id of ['quantModelStatus', 'quantEvidence', 'quantEvidenceRows', 'quantForwardStatus', 'quantSizing']) $('#' + id).replaceChildren();
  $('#adminApp').hidden = true;
  $('#adminLogin').hidden = false;
  const msg = $('#adminLoginMsg');
  msg.textContent = message;
  msg.classList.toggle('ok', !!ok);
}

async function checkSession() {
  try {
    const data = await api('/api/auth/me', 8000);
    const user = data && data.user;
    if (!user) {
      showLogin();
      return;
    }
    if (!isAdmin(user.role)) {
      showLogin(`当前账号「${user.username}」是${ROLE_LABELS[user.role] || '普通用户'}，没有后台权限。请退出后使用管理员账号登录。`);
      return;
    }
    state.me = user;
    showApp();
  } catch {
    showLogin();
  }
}

async function doLogin(ev) {
  ev.preventDefault();
  const username = $('#adminUsername').value.trim();
  const password = $('#adminPassword').value;
  const btn = $('#adminLoginBtn');
  const msg = $('#adminLoginMsg');
  if (!username || !password) { msg.textContent = '请填写用户名和密码'; return; }
  btn.disabled = true;
  msg.textContent = '登录中…';
  msg.classList.remove('ok');
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        password,
        remember: !!($('#adminRemember') && $('#adminRemember').checked),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `登录失败 (${res.status})`);
    const me = await api('/api/auth/me', 8000);
    if (!me.user || !isAdmin(me.user.role)) {
      await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      throw new Error('该账号没有后台权限，请使用超级管理员或管理员账号');
    }
    state.me = me.user;
    $('#adminPassword').value = '';
    showApp();
    toast(`欢迎，${me.user.username}`, 'ok');
  } catch (err) {
    msg.textContent = err.message;
    btn.disabled = false;
  }
}

/**
 * 切到某个子页。参数是「子页 key」（不是菜单 key）：
 *   switchSection('logins')  → 高亮「用户管理」菜单 + 选中「登录记录」tab
 *   switchSection('overview') → 单页菜单，隐藏 tab 条
 * 分组菜单点进来时由 bindChrome 先换成该分组上次停留的子页（state.groupTab）。
 */
function switchSection(section) {
  const group = TAB_GROUP[section];
  if (group) state.groupTab[group] = section;
  state.section = section;
  if (section !== 'quantLive') livePanel?.stop();
  if (section === 'quantLive' || location.hash === '#quantLive') {
    history.replaceState(null, '', location.pathname + location.search + (section === 'quantLive' ? '#quantLive' : ''));
  }
  if (section !== 'quant') quantLab?.stop();
  // 两个部署板块 + 线上切换各自的进度轮询：离开就停，避免后台空转
  if (section !== 'deploy') clearTimeout(state.deployTimer);
  if (section !== 'deployImac') clearTimeout(state.deployImacTimer);
  if (section !== 'switch') clearTimeout(state.switchTimer);
  if (section !== 'witness') witnessPanel?.stop();
  // 菜单高亮按「分组」算，段高亮按子页算
  $$('#adminNav button').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.sec === (group || section)));
  const nav = $('#adminNav');
  const active = $('.is-active', nav);
  if (active && nav.scrollWidth > nav.clientWidth) {
    const left = active.getBoundingClientRect().left - nav.getBoundingClientRect().left;
    if (left < 0 || left + active.offsetWidth > nav.clientWidth) nav.scrollLeft += left - (nav.clientWidth - active.offsetWidth) / 2;
  }
  $$('.admin-section').forEach((sec) => sec.classList.toggle('is-active', sec.id === `sec-${section}`));
  renderTabs(section);
  const titles = {
    overview: '概览', users: '用户管理', logins: '登录记录', stats: '使用统计',
    system: '系统状态', logs: '系统日志', deploy: '部署到 NAS', deployImac: '部署到 iMac', strategy: '持仓策略',
    switch: '线上切换', witness: '主备仲裁',
    dataops: '持仓数据',
    paper: '模拟交易', push: '定时推送', source: '数据源', ui: '界面管理', changelog: '更新履历',
  };
  // 分组菜单统一显示菜单名（子页看 tab），单页菜单还是显示自己的名字
  $('#adminTitle').textContent = (group && SEC_GROUPS[group].title) || titles[section] || '后台管理';
  $('#adminRefreshAt').textContent = '';
  loadSection(section);
}

/** 渲染分组菜单顶部那排 tab；单页菜单就整条隐藏 */
function renderTabs(section) {
  const box = $('#adminTabs');
  if (!box) return;
  const group = TAB_GROUP[section];
  if (!group) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const cfg = SEC_GROUPS[group];
  box.hidden = false;
  box.setAttribute('aria-label', cfg.title);
  box.innerHTML = cfg.tabs.map((tab) => {
    const active = tab.key === section;
    return `<button type="button" class="admin-tab${active ? ' is-active' : ''}" role="tab" aria-selected="${active}" data-tab="${esc(tab.key)}">${esc(tab.label)}</button>`;
  }).join('');
  const tab=box.querySelector('.is-active');
  if (tab && box.scrollWidth>box.clientWidth) {
    const offset=tab.getBoundingClientRect().left-box.getBoundingClientRect().left;
    if (offset<0 || offset+tab.offsetWidth>box.clientWidth) box.scrollLeft+=offset-(box.clientWidth-tab.offsetWidth)/2;
  }
}

let witnessPanel=null;
let livePanel=null;
function loadSection(section) {
  const loaders = {
    overview: loadOverview,
    users: loadUsers,
    logins: loadLogins,
    stats: loadStats,
    system: () => loadSystem(true),
    logs: loadLogs,
    deploy: loadDeployNas,
    deployImac: loadDeployImac,
    switch: loadSwitch,
    witness: () => witnessPanel?.load(),
    strategy: loadStrategy,
    dataops: loadDataOps,
    paper: loadPaper,
    quant: loadQuant,
    quantLive: () => livePanel?.load(),
    push: loadPush,
    source: loadSource,
    ui: loadUi,
    changelog: loadChangelog,
  };
  if (loaders[section]) loaders[section]();
}

/* ---------------- 概览 ---------------- */

function renderCards(box, cards) {
  if (!box) return;
  box.innerHTML = cards.map((card) => `
    <div class="admin-stat ${card.tone || ''}">
      <span>${esc(card.label)}</span>
      <b>${card.value == null ? '-' : card.value}</b>
      <small>${card.sub == null ? '' : card.sub}</small>
    </div>`).join('');
}

function renderBars(box, series, key, format, extraClass = '') {
  if (!box) return;
  if (!series || !series.length) { box.innerHTML = '<div class="admin-empty">暂无数据</div>'; return; }
  const values = series.map((item) => n(item[key]));
  const max = Math.max(...values, 1);
  box.innerHTML = `<div class="admin-bars ${extraClass}">${series.map((item, i) => {
    const value = n(item[key]);
    const h = Math.max(value > 0 ? 3 : 1, Math.round((value / max) * 100));
    return `<div class="admin-bar-col" title="${esc(item.date)} · ${esc(format(value))}"><span style="height:${h}%"></span><i>${esc(String(item.date).slice(5))}</i></div>`;
  }).join('')}</div>`;
}

function loginRows(logins) {
  if (!logins || !logins.length) return '<div class="admin-empty">暂无记录</div>';
  return `<table class="admin-table"><thead><tr>
      <th>时间</th><th>用户</th><th>动作</th><th>结果</th><th>IP</th><th>设备</th><th>说明</th>
    </tr></thead><tbody>${logins.map((item) => `
      <tr>
        <td class="nowrap">${esc(fmtClock(item.at))}</td>
        <td>${esc(item.username || '-')}</td>
        <td>${esc(ACTION_LABELS[item.action] || item.action || '-')}</td>
        <td>${item.ok ? '<span class="admin-badge ok">成功</span>' : '<span class="admin-badge fail">失败</span>'}</td>
        <td class="num">${esc(item.ip || '-')}</td>
        <td class="nowrap">${deviceCell(item.ua)}</td>
        <td class="muted">${esc(item.reason || '')}</td>
      </tr>`).join('')}</tbody></table>`;
}

async function loadOverview() {
  loadTaskStatus();
  try {
    const data = await api('/api/admin/overview?days=14');
    const today = data.today || {};
    const users = data.users || {};
    renderCards($('#ovCards'), [
      { label: '用户总数', value: users.total || 0, sub: `管理员 ${users.admins || 0} · 超级管理员 ${users.supers || 0}` },
      { label: '今日请求', value: n(today.requests).toLocaleString('zh-CN'), sub: `活跃账号 ${today.users || 0} 个`, tone: 'accent' },
      { label: '今日流量', value: fmtBytes(today.bytes), sub: `API + 静态资源`, tone: 'gold' },
      { label: '今日登录', value: n(today.logins), sub: `使用时长 ${fmtDuration(today.activeMs)}`, tone: 'green' },
      { label: '当前在线', value: (data.online || []).length, sub: `${Math.round(n(data.onlineWindowSec) / 60)} 分钟内活跃` },
      { label: '统计存储', value: fmtBytes(data.statsFileBytes), sub: `已保留 ${data.statsDays || 0} 天` },
    ]);
    const series = data.series || [];
    renderBars($('#ovChart'), series, 'bytes', fmtBytes);
    const totalBytes = series.reduce((sum, item) => sum + n(item.bytes), 0);
    $('#ovChartNote').textContent = `合计 ${fmtBytes(totalBytes)} · 每根柱子是一天`;
    const online = data.online || [];
    $('#ovOnlineNote').textContent = online.length ? `${online.length} 人在线` : '当前无活跃用户';
    $('#ovOnline').innerHTML = online.length
      ? online.map((item) => `
        <div class="admin-list-item">
          <div><b>${esc(item.username)}</b><br><small>${esc(item.ip || '')} · ${deviceCell(item.ua)}</small></div>
          <small>${esc(ago(item.lastSeen))}</small>
        </div>`).join('')
      : '<div class="admin-empty">最近 5 分钟没有用户活动</div>';
    const box = $('#ovLogins');
    box.innerHTML = loginRows((data.recentLogins || []).slice(0, 8));
  } catch (err) {
    toast(`读取概览失败：${err.message}`, 'err');
  }
  $('#adminRefreshAt').textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
}

/* ---------------- 用户管理 ---------------- */

function roleOptions(current, actorRole) {
  const roles = ['user', 'admin'];
  if (actorRole === 'super') roles.push('super');
  return roles.map((role) => `<option value="${role}" ${current === role ? 'selected' : ''}>${ROLE_LABELS[role]}</option>`).join('');
}

async function loadUsers() {
  try {
    const data = await api('/api/admin/users');
    state.users = data.users || [];
    const rows = state.users.map((u) => {
      const self = state.me && u.id === state.me.id;
      const canEdit = !self && !(u.role === 'super' && state.me.role !== 'super');
      return `<tr>
        <td><b>${esc(u.username)}</b> ${u.primary ? '<span class="admin-badge admin">主账号</span>' : ''} ${u.online ? '<span class="admin-badge online">在线</span>' : ''}</td>
        <td>${esc(ROLE_LABELS[u.role] || u.role)}</td>
        <td class="nowrap muted">${esc((u.createdAt || '').slice(0, 10))}</td>
        <td class="nowrap">${u.lastLoginAt ? esc(fmtClock(new Date(u.lastLoginAt).getTime())) : '<span class="muted">从未登录</span>'}${u.lastLoginIp ? `<br><small class="muted">${esc(u.lastLoginIp)}</small>` : ''}</td>
        <td class="num">${n(u.today && u.today.requests).toLocaleString('zh-CN')}<br><small class="muted">${fmtBytes(u.today && u.today.bytes)}</small></td>
        <td class="num">${fmtDuration(u.week && u.week.activeMs)}<br><small class="muted">${n(u.week && u.week.requests)} 次请求</small></td>
        <td><select data-user-role="${esc(u.id)}" ${canEdit ? '' : 'disabled'}>${roleOptions(u.role, state.me.role)}</select></td>
        <td class="ops">
          ${u.role==='admin' && state.me.role==='super' ? '<button type="button" class="admin-btn" data-scopes="'+esc(u.id)+'">业务权限</button>' : ''}
          <button type="button" class="admin-btn" data-reset="${esc(u.id)}" data-name="${esc(u.username)}">重置密码</button>
          <button type="button" class="admin-btn danger" data-kick="${esc(u.id)}" data-name="${esc(u.username)}">强制下线</button>
        </td>
      </tr>`;
    }).join('');
    $('#usersTable').innerHTML = `<table class="admin-table"><thead><tr>
      <th>用户</th><th>角色</th><th>创建</th><th>最近登录</th><th>今日请求 / 流量</th><th>近 7 天使用</th><th>权限</th><th>操作</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
    $$('[data-user-role]').forEach((sel) => {
      sel.addEventListener('change', async () => {
        const id = sel.getAttribute('data-user-role');
        try {
          await apiPost('/api/admin/users/role', { id, role: sel.value });
          toast('权限已更新', 'ok');
          loadUsers();
        } catch (err) {
          toast(`修改失败：${err.message}`, 'err');
          loadUsers();
        }
      });
    });
    $$('[data-reset]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-name');
        const password = window.prompt(`为「${name}」设置新密码（6-64 位）：`);
        if (password == null) return;
        if (password.length < 6 || password.length > 64) { toast('密码长度需为 6-64 位', 'warn'); return; }
        try {
          await apiPost('/api/admin/users/password', { id: btn.getAttribute('data-reset'), password });
          toast(`已重置「${name}」的密码，并强制其重新登录`, 'ok');
        } catch (err) {
          toast(`重置失败：${err.message}`, 'err');
        }
      });
    });
    $$('[data-kick]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.getAttribute('data-name');
        if (!window.confirm(`确认让「${name}」所有登录会话立即失效？`)) return;
        try {
          const res = await apiPost('/api/admin/users/kick', { id: btn.getAttribute('data-kick') });
          toast(`已强制「${name}」下线（清理 ${res.sessions || 0} 个会话）`, 'ok');
          loadUsers();
        } catch (err) {
          toast(`操作失败：${err.message}`, 'err');
        }
      });
    });
  } catch (err) {
    $('#usersTable').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

/* ---------------- 登录记录 ---------------- */

function userFilterOptions(users, selected) {
  return '<option value="">全部用户</option>' + users.map((u) => (
    `<option value="${esc(u.id)}" ${selected === u.id ? 'selected' : ''}>${esc(u.username)}</option>`
  )).join('');
}

async function ensureUserOptions() {
  if (state.users && state.users.length) return state.users;
  try {
    const data = await api('/api/admin/users');
    state.users = data.users || [];
  } catch { state.users = []; }
  return state.users;
}

async function loadLogins() {
  const users = await ensureUserOptions();
  const userSel = $('#loginUserFilter');
  if (userSel && userSel.options.length <= 1) userSel.innerHTML = userFilterOptions(users);
  const userId = userSel ? userSel.value : '';
  const action = $('#loginActionFilter') ? $('#loginActionFilter').value : '';
  const query = new URLSearchParams({ limit: '120' });
  if (userId) query.set('userId', userId);
  if (action) query.set('action', action);
  try {
    const data = await api(`/api/admin/logins?${query.toString()}`);
    $('#loginsTable').innerHTML = loginRows(data.logins);
    if (!state.loginsLoaded) {
      state.loginsLoaded = true;
      $('#loginRefresh').addEventListener('click', loadLogins);
      userSel.addEventListener('change', loadLogins);
      $('#loginActionFilter').addEventListener('change', loadLogins);
      $('#loginClear').addEventListener('click', async () => {
        if (!window.confirm('确认清空全部登录日志？此操作不可撤销。')) return;
        try {
          const res = await apiPost('/api/admin/logins/clear', {});
          toast(`已清空 ${res.cleared || 0} 条登录日志`, 'ok');
          loadLogins();
        } catch (err) {
          toast(`清空失败：${err.message}`, 'err');
        }
      });
    }
  } catch (err) {
    $('#loginsTable').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

/* ---------------- 使用统计 ---------------- */

async function loadStats() {
  const days = Number($('#statsDays').value || 14);
  state.statsDays = days;
  const userSel = $('#statsUser');
  const users = await ensureUserOptions();
  if (userSel && userSel.options.length <= 1) userSel.innerHTML = userFilterOptions(users);
  const userId = userSel ? userSel.value : '';
  const query = new URLSearchParams({ days: String(days) });
  if (userId) query.set('userId', userId);
  try {
    const data = await api(`/api/admin/stats?${query.toString()}`, 30000);
    const totals = data.totals || {};
    renderCards($('#statsCards'), [
      { label: '请求总数', value: n(totals.requests).toLocaleString('zh-CN'), sub: `近 ${days} 天`, tone: 'accent' },
      { label: '传输流量', value: fmtBytes(totals.bytes), sub: 'API 返回值 + 页面资源' },
      { label: '使用时长', value: fmtDuration(totals.activeMs), sub: '按页面可见时的 60 秒心跳累计', tone: 'green' },
      { label: '登录次数', value: n(totals.logins), sub: `${(data.series || []).filter((s) => n(s.users) > 0).length} 天有使用记录`, tone: 'gold' },
    ]);
    const series = data.series || [];
    $('#statsChart').innerHTML = '<div class="admin-chart-title">每日请求数</div><div id="statsChartReq"></div><div class="admin-chart-title">每日流量</div><div id="statsChartBytes"></div>';
    renderBars($('#statsChartReq'), series, 'requests', (v) => `${n(v).toLocaleString('zh-CN')} 次`);
    renderBars($('#statsChartBytes'), series, 'bytes', fmtBytes, 'bytes');
    const rows = (data.rows || []).map((row) => `<tr>
      <td class="nowrap">${esc(row.date)}</td>
      <td><b>${esc(row.username)}</b></td>
      <td class="num">${n(row.logins)}</td>
      <td class="num">${n(row.requests).toLocaleString('zh-CN')}</td>
      <td class="num">${fmtBytes(row.bytes)}</td>
      <td class="num">${fmtDuration(row.activeMs)}</td>
      <td class="nowrap muted">${esc(fmtClock(row.lastSeen))}</td>
      <td class="muted">${topView(row.views)}</td>
    </tr>`).join('');
    $('#statsTable').innerHTML = rows
      ? `<table class="admin-table"><thead><tr>
          <th>日期</th><th>用户</th><th>登录</th><th>请求</th><th>流量</th><th>使用时长</th><th>最后活动</th><th>访问页面</th>
        </tr></thead><tbody>${rows}</tbody></table>`
      : '<div class="admin-empty">这段时间还没有统计数据</div>';
    if (!state.statsBound) {
      state.statsBound = true;
      $('#statsRefresh').addEventListener('click', loadStats);
      $('#statsDays').addEventListener('change', loadStats);
      userSel.addEventListener('change', loadStats);
    }
  } catch (err) {
    $('#statsTable').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

/* ---------------- 系统状态 ---------------- */

const SYS_SELF_LABELS = { dev: '开发机（本机）', nas: 'NAS', imac: 'iMac', unknown: '本机' };

/**
 * 系统状态 · 运行状态（v2.22.0：跟随当前线上侧 NAS / iMac）
 * fresh=true 时带 ?fresh=1 跳过服务端 10/15 秒缓存（进入页面、切换完成后用）。
 */
async function loadSystem(fresh = false) {
  try {
    const sys = await api(`/api/admin/system${fresh ? '?fresh=1' : ''}`, 30000);
    state.systemStale = false;
    const side = sys.activeSide || '';
    const sideText = sys.sideLabel || '本机';
    const selfSide = sys.selfSide || 'unknown';
    const onSelf = Boolean(side && side === selfSide);
    if ($('#sysSideLabel')) $('#sysSideLabel').textContent = sideText;
    const fetchModeText = {
      ssh: 'SSH 读取对端（15 秒缓存）',
      'self-command': '本机命令（宿主机直读）',
      'status-file': '宿主机状态文件（60 秒写入）',
      local: '本机进程自述',
    }[sys.fetchMode] || '—';
    const roleText = sys.selfRole === 'active' ? '主机 active' : sys.selfRole === 'standby' ? '备机 standby' : '未知';
    const judgedBy = {
      'public-health': '公网健康检查',
      'local-role': '本机角色文件',
      'last-switch': '最近一次切换记录',
      explicit: '指定状态文件',
      self: '本机',
    }[sys.activeSource] || '未知';
    // 线上侧 = 现在真正在接公网的那一侧；本页显示侧 = 这一页的数据实际来自哪侧。
    // 开发机后台两者相同；线上备机（例如 iMac 待命）看后台时，本页显示的是本机备机状态，
    // 标题也必须标成「iMac」而不是「NAS」，否则又是拿别的机器冒充。
    const shownSide = sys.shownSide || '';
    const activeLabelText = sys.activeLabel || '';
    const shownInfo = shownSide ? `${sideText}${onSelf ? '（本机）' : ` · ${sys.sideHost || ''}`}` : '判断不出（公网不可达）';
    const activeInfo = activeLabelText ? `${activeLabelText}${sys.activeSide === selfSide ? '（本机）' : ` · ${sys.activeHost || ''}`}` : '判断不出';
    if ($('#sysSource')) $('#sysSource').textContent = `数据来源：${shownInfo} · ${fetchModeText} · 线上：${activeInfo} · 判定依据：${judgedBy}`;

    const info = [
      ['服务版本', `v${sys.version || '-'}`],
      ['线上侧', activeInfo],
      ['本页显示', shownInfo],
      ['本机角色', `${SYS_SELF_LABELS[selfSide] || '本机'} · ${roleText}`],
      ['数据方式', fetchModeText],
      ['容器 / 服务', sys.container && sys.container.status ? `${sys.container.status}${sys.container.image ? ` · ${sys.container.image}` : ''}` : '-'],
      ['最近部署', sys.deployedAt ? fmtDateTime(new Date(sys.deployedAt).getTime()) : '-'],
      ['系统平台', sys.platform || '-'],
      ['磁盘', sys.disk || '未读取'],
    ];
    if (sys.uptime) info.push(['进程运行时长', fmtDuration(n(sys.uptime) * 1000)]);
    if (sys.stale) info.push(['注意', `宿主机状态文件 ${n(sys.statusAgeSec)}s 前更新，可能已停止刷新`]);
    $('#sysInfo').innerHTML = `<div class="admin-kv-list">${info.map(([k, v]) => `<div class="admin-kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>`;

    // 统计存储：按线上侧报（SQLite 库 / stats.json 的字节数），不拿开发机文件冒充
    const stats = sys.stats || {};
    const statsInfo = [
      ['存储方式', stats.mode === 'sqlite' ? 'SQLite（gp.sqlite）' : stats.mode === 'json' ? 'JSON（stats.json）' : '-'],
      ['统计文件', fmtBytes(stats.fileBytes)],
      ['统计天数', stats.days == null ? '—（对端进程内部统计）' : `${n(stats.days)} 天`],
      ['保留上限', stats.keepDays ? `${n(stats.keepDays)} 天` : '-'],
      ['登录日志上限', stats.loginLimit ? `${n(stats.loginLimit)} 条` : '-'],
      ['在线判定窗口', stats.onlineWindowMin ? `${n(stats.onlineWindowMin)} 分钟` : '-'],
    ];
    $('#sysStats').innerHTML = `<div class="admin-kv-list">${statsInfo.map(([k, v]) => `<div class="admin-kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('')}</div>`;

    const services = Object.entries(sys.services || {});
    const timers = Object.entries(sys.timers || {});
    const backups = sys.backups || [];
    const detail = sys.serviceDetail || {};
    const svcHtml = services.map(([k, v]) => `<div class="admin-kv"><span>${esc(k)}${detail[k] ? `<small class="muted"> · ${esc(detail[k])}</small>` : ''}</span><b class="${v === 'active' ? 'ok' : 'bad'}">${esc(v)}</b></div>`).join('');
    const timerHtml = timers.map(([k, v]) => `<div class="admin-kv"><span>${esc(k)}</span><b class="${v === 'active' ? 'ok' : 'bad'}">${esc(v)}</b></div>`).join('');
    const backupHtml = backups.length
      ? backups.map((b) => `<div class="admin-kv"><span>备份</span><b>${esc(b)}</b></div>`).join('')
      : '<div class="admin-empty">暂无备份记录</div>';
    const notes = [];
    if (sys.message) notes.push(sys.message);
    if (sys.note) notes.push(sys.note);
    const noteHtml = notes.map((t) => `<div class="admin-empty">${esc(t)}</div>`).join('');
    $('#sysServices').innerHTML = `${noteHtml}
      ${services.length ? `<div class="admin-sub">服务</div>${svcHtml}` : '<div class="admin-empty">没有读到服务状态</div>'}
      ${timers.length ? `<div class="admin-sub">定时任务</div>${timerHtml}` : ''}
      <div class="admin-sub">最近备份${backups.length ? `（${backups.length}）` : ''}</div>${backupHtml}`;
    $('#sysRepo').textContent = sys.repo || '';
    const box = $('#sysCommits');
    try {
      const res = await fetch('https://api.github.com/repos/ufomhb/GP_Software/commits?per_page=5', { cache: 'no-store' });
      if (!res.ok) throw new Error('GitHub API 不可达');
      const list = await res.json();
      box.innerHTML = list.map((c) => `<div class="admin-list-item"><div><code>${esc(String(c.sha).slice(0, 7))}</code> ${esc(String((c.commit && c.commit.message) || '').split('\n')[0])}</div><small>${esc((c.commit && c.commit.author && c.commit.author.date) || '')}</small></div>`).join('');
    } catch {
      box.innerHTML = `<div class="admin-empty">GitHub API 不可达（网络限制）。<a href="${esc(safeUrl(sys.repo || 'https://github.com/ufomhb/GP_Software'))}" target="_blank" rel="noreferrer">直接打开仓库 →</a></div>`;
    }
  } catch (err) {
    $('#sysInfo').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}


/* ---------------- 定时推送 ---------------- */

function collectPushBody() {
  const channel = $('#pushChannel').value;
  const token = String($('#pushToken').value || '').trim();
  const body = {
    enabled: $('#pushEnabled').checked,
    channel,
    weekdaysOnly: true,
    // v2.24.0：模拟盘委托成交 / 到期、自动交易成交推送
    paperNotify: Boolean($('#pushPaperNotify') && $('#pushPaperNotify').checked),
    slots: [
      { key: 'strategy', label: '持仓策略（加仓/减仓/不变）', time: String($('#slotStrategyTime').value || '14:30').slice(0, 5), enabled: $('#slotStrategyEnabled').checked },
      { key: 'valuation', label: '当日基金估值', time: String($('#slotValuationTime').value || '19:30').slice(0, 5), enabled: $('#slotValuationEnabled').checked },
    ],
  };
  if (token && !token.includes('****')) {
    if (channel === 'wecom' || channel === 'custom') body.webhook = token;
    else body.token = token;
  }
  return body;
}

function bindPushOnce() {
  if (state.pushBound) return;
  state.pushBound = true;
  $('#pushChannel').addEventListener('change', () => {
    $('#pushTokenHint').textContent = {
      serverchan: 'Server酱 SendKey（SCT 开头）',
      pushplus: 'PushPlus token',
      wecom: '企业微信群机器人 webhook 地址',
      custom: '自定义 POST webhook 地址（JSON: {title, content}）',
    }[$('#pushChannel').value] || '';
  });
  $('#pushSave').addEventListener('click', async () => {
    try {
      await apiPost('/api/push/config', collectPushBody());
      toast('推送设置已保存', 'ok');
      loadPush();
    } catch (err) { toast(`保存失败：${err.message}`, 'err'); }
  });
  $$('[data-push-preview]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slot = btn.dataset.pushPreview;
      try {
        btn.disabled = true;
        const data = await api(`/api/push/preview?slot=${encodeURIComponent(slot)}`, 60000);
        const pre = $('#pushPreview');
        pre.hidden = false;
        pre.textContent = `${data.title || ''}\n\n${data.content || ''}`;
      } catch (err) { toast(`预览失败：${err.message}`, 'err'); }
      finally { btn.disabled = false; }
    });
  });
  $$('[data-push-test]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slot = btn.dataset.pushTest;
      const label = slot === 'valuation' ? '当日估值' : '持仓策略';
      try {
        btn.disabled = true;
        btn.textContent = '发送中…';
        const body = collectPushBody();
        body.slot = slot;
        const data = await apiPost('/api/push/test', body, 90000);
        const sent = data.sent || {};
        const extra = sent.pushid ? `，受理单号 ${sent.pushid}` : '';
        toast(`「${label}」已提交（${sent.endpoint || sent.channel || 'ok'}${extra}）`, 'ok', 6000);
        $('#pushStatus').textContent = data.hint
          ? `「${label}」已受理${extra}。${data.hint}`
          : `「${label}」已受理${extra}。若微信未收到，请检查 Server酱控制台的消息通道与免费额度。`;
        loadPush();
      } catch (err) {
        toast(`${label} 测试失败：${err.message}`, 'err', 8000);
      } finally {
        btn.disabled = false;
        btn.textContent = '测试';
      }
    });
  });
}

async function loadPush() {
  bindPushOnce();
  try {
    const data = await api('/api/push/config', 20000);
    const cfg = data.config || {};
    $('#pushEnabled').checked = Boolean(cfg.enabled);
    $('#pushChannel').value = cfg.channel || 'serverchan';
    $('#pushToken').value = cfg.token || cfg.webhook || '';
    const slotOf = (key) => (Array.isArray(cfg.slots) ? cfg.slots.find((s) => s.key === key) : null) || {};
    const st = slotOf('strategy');
    const va = slotOf('valuation');
    $('#slotStrategyEnabled').checked = st.enabled !== false;
    $('#slotStrategyTime').value = st.time || '14:30';
    $('#slotValuationEnabled').checked = va.enabled !== false;
    $('#slotValuationTime').value = va.time || '19:30';
    // v2.24.0：模拟盘成交 / 到期推送开关
    const pn = $('#pushPaperNotify');
    if (pn) pn.checked = cfg.paperNotify === true;
    $('#pushStatus').textContent = cfg.lastResult
      ? `最近发送：${fmtDateTime(cfg.lastResult.at)} · ${cfg.lastResult.label || cfg.lastResult.slot || ''} · ${cfg.lastResult.summary || ''}`
      : '还没有发送记录';
    $('#pushChannel').dispatchEvent(new Event('change'));
  } catch (err) {
    $('#pushStatus').textContent = `读取推送配置失败：${err.message}`;
  }
}

/* ---------------- 数据源 ---------------- */

async function loadSource() {
  try {
    const status = await api('/api/source/status', 15000);
    state.source = status;
    $$('#srcMode button').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.mode === status.mode));
    $('#srcStrict').checked = Boolean(status.strict);
    $('#sourceModeNote').textContent = status.mode === 'auto'
      ? (status.strict ? '严格模式已关闭自动回退' : '按数据类型自动切换，AKShare 仅作备用')
      : `优先使用 ${status.mode}${status.strict ? '（已关闭回退）' : ''}`;
    const labels = { eastmoney: '东方财富', tencent: '腾讯行情', ths: '同花顺', sina: '新浪财经', akshare: 'AKShare' };
    $('#srcList').innerHTML = (status.capabilities || []).map((cap) => {
      const active = (cap.providers || []).find((p) => p.key === cap.active) || {};
      const primary = cap.providers?.find((p) => p.key === cap.primary);
      const tone = cap.unavailable ? 'fail' : cap.fallback ? 'warn' : active.state === 'ok' ? 'ok' : '';
      const detail = cap.builtin || cap.disabled ? cap.note : [
        cap.unavailable ? '全部来源暂不可用' : cap.active ? '上次返回 ' + labels[cap.active] : '尚未取数',
        primary && '首选 ' + primary.label,
        primary?.error,
        primary?.cooldownUntil > Date.now() && '冷却至 ' + fmtClock(primary.cooldownUntil),
        cap.fallback && cap.fallbackLoss, cap.desc,
      ].filter(Boolean).join(' · ');
      const select = cap.disabled ? '<span class="admin-badge user">已停用</span>' : cap.builtin
        ? '<span class="admin-badge user">内置</span>'
        : `<select data-source-cap="${esc(cap.key)}">
            <option value="auto" ${!cap.override ? 'selected' : ''}>自动</option>
            ${(cap.providers || []).filter((p) => p.registered && !p.fallbackOnly).map((p) => `<option value="${esc(p.key)}" ${cap.override === p.key ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}
          </select>`;
      return `<div class="admin-source-row">
        <div class="sr-main"><div class="sr-label"><i class="admin-dot ${tone}"></i>${esc(cap.label)}</div><div class="sr-sub">${esc([detail, cap.backupNote].filter(Boolean).join(' · '))}</div></div>
        ${select}
      </div>`;
    }).join('');
    $$('[data-source-cap]').forEach((sel) => {
      sel.addEventListener('change', () => updateSource({ cap: sel.dataset.sourceCap, provider: sel.value }));
    });
    if (!state.sourceBound) {
      state.sourceBound = true;
      $('#srcMode').addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-mode]');
        if (btn) updateSource({ mode: btn.dataset.mode });
      });
      $('#srcStrict').addEventListener('change', () => updateSource({ strict: $('#srcStrict').checked }));
      $('#srcProbe').addEventListener('click', async () => {
        const btn = $('#srcProbe');
        btn.disabled = true;
        btn.textContent = '检测中…';
        try {
          const data = await api('/api/source/probe', 120000);
          state.source = data.status;
          toast('数据源检测完成', 'ok');
          loadSource();
        } catch (err) { toast(`检测失败：${err.message}`, 'err'); }
        finally { btn.disabled = false; btn.textContent = '重新检测'; }
      });
    }
  } catch (err) {
    $('#srcList').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

async function updateSource(patch) {
  try {
    const data = await apiPost('/api/source/config', patch, 30000);
    state.source = data.status;
    toast('数据源已更新', 'ok');
    loadSource();
  } catch (err) {
    toast(`切换失败：${err.message}`, 'err');
  }
}

/* ---------------- 手机访问 ----------------
   12/05：不再单独占后台菜单，这段 UI 已移除（/api/net 接口保留，
   需要查局域网地址时仍可直接请求）。 */

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      toast(`已复制：${text}`, 'ok', 2600);
      return;
    }
  } catch { /* 退回 toast */ }
  toast(text, 'ok', 5000);
}

/* ---------------- 更新履历 ----------------
   v2.12.0：客户端只显示「用户能感知」的功能点，后台保留完整明细。
   12/05：列表改成一栏表（版本 / 更新日 / 主题），明细收进「详细」弹窗——
   版本多了以后整页铺开展会很长，先看清有哪些版本，再按需展开。 */

async function loadChangelog() {
  const box = $('#changelogList');
  if (box) box.innerHTML = '<div class="admin-empty">加载中…</div>';
  try {
    const data = await api('/api/changelog', 15000);
    const versions = Array.isArray(data.versions) ? data.versions : [];
    state.changelog = versions;
    if ($('#changelogMeta')) {
      $('#changelogMeta').textContent = versions.length
        ? `共 ${versions.length} 个版本 · 最新 v${versions[0].version || '-'}`
        : '';
    }
    if (!box) return;
    box.innerHTML = versions.length
      ? `<table class="admin-table admin-changelog-table"><thead><tr>
          <th class="nowrap">版本</th><th class="nowrap">更新日</th><th>主题</th><th class="nowrap"></th>
        </tr></thead><tbody>${versions.map((v, i) => `
          <tr>
            <td class="nowrap"><b class="admin-cl-ver">v${esc(v.version || '-')}</b>${v.adminOnly ? '<span class="admin-badge">后台</span>' : ''}</td>
            <td class="nowrap muted">${esc(v.date || '-')}</td>
            <td>${esc(v.title || '')}</td>
            <td class="nowrap"><button type="button" class="admin-link" data-cl-detail="${i}">详细</button></td>
          </tr>`).join('')}</tbody></table>`
      : '<div class="admin-empty">暂无记录</div>';
  } catch (err) {
    if (box) box.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

/** 点「详细」：在弹窗里完整显示该版本的后台明细与客户端展示 */
function openChangelogDetail(index) {
  const v = (state.changelog || [])[Number(index)];
  if (!v) return;
  const title = $('#clTitle');
  if (title) title.innerHTML = `v${esc(v.version || '-')} <span class="muted small">${esc(v.date || '')}</span>`;
  const body = $('#clBody');
  if (body) {
    body.innerHTML = `
      <div class="admin-version-head"><strong>${esc(v.title || '')}</strong>${v.adminOnly ? '<span class="admin-badge">后台专用 · 客户端不显示</span>' : ''}</div>
      <div class="admin-version-tag">完整明细（后台）</div>
      <ul>${(v.items || []).map((item) => `<li>${esc(item)}</li>`).join('') || '<li class="muted">（这个版本没有明细）</li>'}</ul>
      <div class="admin-version-tag">客户端展示（用户看到的版本）</div>
      ${v.adminOnly
        ? '<ul class="admin-version-client"><li class="muted">这条是后台 / 部署类更新，客户端更新履历里不显示。</li></ul>'
        : `<ul class="admin-version-client">${(v.clientItems || []).map((item) => `<li>${esc(item)}</li>`).join('') || '<li class="muted">（这条版本没有可展示的功能点）</li>'}</ul>`}
    `;
  }
  stModalOpen('#clModal');
}

/** 一览表的「详细」按钮 + 弹窗关闭（遮罩 / × 用 data-cl-close；Esc 走 stModalBind 的通用处理） */
function bindChangelog() {
  const list = $('#changelogList');
  if (list) {
    list.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-cl-detail]');
      if (btn) openChangelogDetail(btn.dataset.clDetail);
    });
  }
  document.addEventListener('click', (ev) => {
    const closer = ev && ev.target && ev.target.closest ? ev.target.closest('[data-cl-close]') : null;
    if (closer) stModalClose('#clModal');
  });
}

/* ---------------- 系统日志 ---------------- */

/**
 * 一行日志的样式：错误红色、警告金色，其余常规色。
 * 日志里可能带用户名 / URL / UA 等外部输入，所以一律 textContent 写入，绝不拼 innerHTML。
 */
function logLineClass(line) {
  if (/\[ERROR\]|uncaughtException|unhandledRejection|\berror\b|失败|异常|不可用/i.test(line)) return 'log-err';
  if (/\[WARN\]|\bwarn(ing)?\b|超时|回退|降级/i.test(line)) return 'log-warn';
  return '';
}

function fillLogSelect(select, files) {
  const prev = select.value;
  if (!files.length) {
    select.innerHTML = '<option value="">（暂无日志文件）</option>';
    return;
  }
  select.innerHTML = files
    .map((f) => `<option value="${esc(f.id)}">${esc(f.label)}${f.size ? ` · ${esc(fmtBytes(f.size))}` : ''}</option>`)
    .join('');
  if (prev && files.some((f) => f.id === prev)) select.value = prev;
  else select.value = files[0].id;
}

async function loadLogs() {
  const body = $('#logsBody');
  if (!body) return;
  const params = new URLSearchParams({ lines: String($('#logsLines').value || '200') });
  const id = $('#logsFile').value;
  const query = String($('#logsQuery').value || '').trim();
  if (id) params.set('file', id);
  if (query) params.set('q', query);
  try {
    // 切换完成后第一次进日志页要绕开 8 秒缓存，避免还显示切换前那一侧的日志
    if (state.systemStale) params.set('fresh', '1');
    const data = await api(`/api/admin/logs?${params.toString()}`, 15000);
    const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
    if ($('#logsSideLabel') && data.sideLabel) $('#logsSideLabel').textContent = data.sideLabel;
    fillLogSelect($('#logsFile'), data.files || []);
    body.textContent = '';
    const rows = Array.isArray(data.lines) ? data.lines : [];
    if (!rows.length) {
      const empty = document.createElement('span');
      empty.className = 'log-empty';
      empty.textContent = data.size
        ? '没有匹配的行（换个关键词，或把行数调大）'
        : '日志为空：服务刚启动，或已关闭落盘（LOG_TO_FILE=0）';
      body.appendChild(empty);
    } else {
      const frag = document.createDocumentFragment();
      for (const line of rows) {
        const el = document.createElement('span');
        const cls = logLineClass(line);
        el.className = cls ? `log-line ${cls}` : 'log-line';
        el.textContent = line;
        frag.appendChild(el);
      }
      body.appendChild(frag);
    }
    $('#logsMeta').textContent = [
      data.note || '',
      data.sideLabel ? `${data.sideLabel} · ${data.fetchMode === 'ssh' ? 'SSH 读取' : data.fetchMode === 'self-command' ? '本机命令' : '本机'}` : '',
      data.label || '',
      data.size ? fmtBytes(data.size) : '',
      data.mtime ? `更新于 ${ago(data.mtime)}` : '',
      query ? `命中 ${n(data.matched)} / 扫描 ${n(data.total)} 行` : `${n(data.total)} 行`,
      data.truncated ? `只显示最后 ${$('#logsLines').value} 行` : '',
    ].filter(Boolean).join(' · ');
    if (atBottom) body.scrollTop = body.scrollHeight;
  } catch (err) {
    body.innerHTML = `<span class="log-empty">读取失败：${esc(err.message)}</span>`;
    $('#logsMeta').textContent = '读取失败';
  }
}

function bindLogs() {
  $('#logsRefresh').addEventListener('click', () => loadLogs());
  $('#logsFile').addEventListener('change', () => loadLogs());
  $('#logsLines').addEventListener('change', () => loadLogs());
  let typing = 0;
  $('#logsQuery').addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => loadLogs(), 320);
  });
  $('#logsCopy').addEventListener('click', () => copyText($('#logsBody').textContent || ''));
  setInterval(() => {
    if (state.section === 'logs' && $('#logsAuto').checked) loadLogs();
  }, 5000);
}

/* ---------------- 部署：一套渲染逻辑，两个推送目标（NAS / iMac） ---------------- */

const DEP_ICON = { pending: '○', running: '◐', done: '●', failed: '✕' };

function depStatusClass(status) {
  return ['pending', 'running', 'done', 'failed'].includes(status) ? status : 'pending';
}

/**
 * 两个推送目标的差异全部收在这张表里，渲染 / 轮询 / 启动共用一份逻辑。
 * 之所以共用：两边步骤面板的交互必须完全一致，分开写两套迟早会走样。
 * 差异只有四处 —— 接口地址、远端信息字段名、文案、历史记录里的版本字段名。
 */
const DEP_TARGETS = {
  deploy: {
    section: 'deploy',
    prefix: 'dep',
    url: '/api/admin/deploy',
    remoteKey: 'nas',
    remoteLabel: 'NAS',
    buttonText: '推送到 NAS',
    stateKey: 'deploy',
    timerKey: 'deployTimer',
    lastVersionKey: 'nasVersion',
    // 二次确认：把不可逆的部分（停机、动数据库）说清楚
    confirm(data) {
      const version = data.localVersion ? `v${data.localVersion}` : '最新';
      return `确认把本机 ${version} 的代码推送到 NAS 吗？\n\n`
        + '推送流程：备份 NAS 现有代码 → 备份数据库快照 → 上传 → 覆盖 /data/gp → 执行数据库迁移 → 重启 gp-terminal → 核对结构 → 健康检查。\n'
        + '期间线上站点会短暂不可用（约 10–30 秒）。';
    },
  },
  deployImac: {
    section: 'deployImac',
    prefix: 'depi',
    url: '/api/admin/deploy/imac',
    remoteKey: 'imac',
    remoteLabel: 'iMac',
    buttonText: '推送到 iMac',
    stateKey: 'deployImac',
    timerKey: 'deployImacTimer',
    lastVersionKey: 'imacVersion',
    // iMac 上多两步（构建镜像 / 切换容器），停机窗口比 NAS 短但要等构建
    confirm(data) {
      const version = data.localVersion ? `v${data.localVersion}` : '最新';
      return `确认把本机 ${version} 的代码推送到 iMac 吗？\n\n`
        + '推送流程：备份 iMac 现有代码 → 备份数据库快照 → 上传 → 覆盖 ~/gp → 执行数据库迁移 → 构建 Docker 镜像 → 切换容器 → 核对结构 → 健康检查。\n'
        + '镜像构建在切换前完成（不算停机），只有切换容器的那几秒站点不可用；新版本起不来会自动切回原镜像。';
    },
  },
};

const DEP_ALL = Object.values(DEP_TARGETS);

/** 目标专属的 DOM 取用（两边 id 前缀不同：dep / depi） */
function depEl(t, name) {
  return document.querySelector(`#${t.prefix}${name}`);
}

function renderDeploySteps(t, steps) {
  const box = depEl(t, 'Steps');
  if (!box) return;
  if (!steps || !steps.length) {
    box.innerHTML = '<li class="admin-empty">尚未推送</li>';
    return;
  }
  box.innerHTML = steps.map((s) => `
    <li class="dep-step ${depStatusClass(s.status)}">
      <i>${DEP_ICON[depStatusClass(s.status)]}</i>
      <span>${esc(s.label)}</span>
      ${s.detail ? `<small>${esc(s.detail)}</small>` : ''}
    </li>`).join('');
}

function renderDeployLog(t, log) {
  const box = depEl(t, 'Log');
  if (!box) return;
  if (!log || !log.length) {
    box.textContent = '等待推送…';
    return;
  }
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
  box.textContent = log.map((e) => {
    const mark = e.level === 'error' ? '✗' : e.level === 'warn' ? '!' : '·';
    const time = fmtClock(e.at);
    return `${mark} ${time}  ${e.text}`;
  }).join('\n');
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderDeploy(t, data) {
  const isSuper = state.me && state.me.role === 'super';
  const supported = Boolean(data && data.supported);
  const job = data && data.job;
  const running = Boolean(job && job.status === 'running');
  const remote = (data && data[t.remoteKey]) || {};
  const pending = (data && data.pending) || {};
  const last = (data && data.last) || null;

  const targetBox = depEl(t, 'Target');
  if (targetBox) {
    targetBox.textContent = supported
      ? `${data.host} · ${data.target}`
      : `${data.platform} 上运行`;
  }

  const versionHtml = remote.version
    ? `v${esc(remote.version)}`
    : remote.reachable === false
      ? `<span class="muted">${esc(remote.message || '无法连接')}</span>`
      : '-';

  const rows = [
    ['本机版本', `v${esc((data && data.localVersion) || '-')}`],
    [`${t.remoteLabel} 线上版本`, versionHtml],
    [`${t.remoteLabel} 服务状态`, remote.service
      ? esc(remote.service)
      : remote.message
        ? `<span class="muted">${esc(remote.message)}</span>`
        : '-'],
  ];
  // iMac 上「线上跑的是哪个镜像」是关键信息（回滚依据），NAS 没有这个字段
  if (remote.image) rows.push([`${t.remoteLabel} 当前镜像`, esc(remote.image)]);
  rows.push(['未推送改动', pending.changedCount
    ? `<b>${n(pending.changedCount)}</b> 个文件比上次推送更新`
    : '无（本地与线上一致）']);
  const lastVersion = last ? last[t.lastVersionKey] : '';
  rows.push(['上次推送', last
    ? `${esc(fmtDateTime(last.at))} · ${last.ok ? '成功' : '失败'}${lastVersion ? ` · 线上 v${esc(lastVersion)}` : ''}`
    : '从未推送']);
  const info = depEl(t, 'Info');
  if (info) {
    info.innerHTML = rows.map(([label, value]) => `
      <div class="admin-kv"><span>${label}</span><b>${value}</b></div>`).join('');
  }

  // 进度条
  const wrap = depEl(t, 'ProgressWrap');
  if (wrap) {
    if (job) {
      wrap.hidden = false;
      const pct = Math.max(2, Math.min(100, n(job.percent)));
      const fill = depEl(t, 'ProgressFill');
      fill.style.width = `${pct}%`;
      fill.classList.toggle('is-failed', job.status === 'failed');
      fill.classList.toggle('is-done', job.status === 'success');
      depEl(t, 'ProgressNum').textContent = `${n(job.percent)}%`;
      const statusText = job.status === 'running' ? '推送中…' : job.status === 'success' ? '已完成' : '推送失败';
      const used = job.finishedAt || (job.status === 'running' ? Date.now() : job.startedAt);
      depEl(t, 'JobMeta').textContent = `${statusText}${job.startedAt ? ` · 用时 ${fmtDuration(used - job.startedAt)}` : ''}`;
      renderDeploySteps(t, job.steps);
      renderDeployLog(t, job.log);
    } else {
      wrap.hidden = true;
      depEl(t, 'JobMeta').textContent = '—';
      renderDeploySteps(t, null);
      renderDeployLog(t, null);
    }
  }

  // 按钮与提示
  const btn = depEl(t, 'Start');
  if (btn) {
    btn.disabled = running || !supported || !isSuper;
    btn.textContent = running ? '推送中…' : t.buttonText;
  }

  let hint = '';
  if (!supported) {
    hint = '当前服务跑在生产服务器上，源文件只在本机开发机；请在本机后台点推送。';
  } else if (!isSuper) {
    hint = '只有超级管理员能发起推送（当前账号可以查看进度）。';
  } else if (running) {
    hint = '正在推送，请勿关闭页面；完成后会自动刷新状态。';
  } else if (pending.changedCount) {
    const names = (pending.changedFiles || []).join('、');
    hint = `检测到 <b>${n(pending.changedCount)}</b> 个本地文件比上次推送更新：${esc(names)}${pending.changedCount > (pending.changedFiles || []).length ? ' 等' : ''}`;
  } else {
    hint = `本地代码与 ${t.remoteLabel} 一致，没有需要推送的改动。`;
  }
  const note = depEl(t, 'Note');
  if (note) note.innerHTML = hint;

  // 正在跑就继续轮询
  if (running && state.section === t.section) scheduleDeployPoll(t, 900);
}

function scheduleDeployPoll(t, delay = 900) {
  clearTimeout(state[t.timerKey]);
  state[t.timerKey] = setTimeout(() => {
    if (state.section === t.section) loadDeploy(t);
  }, delay);
}

async function loadDeploy(t) {
  try {
    const data = await api(`${t.url}/status`, 30000);
    state[t.stateKey] = data;
    renderDeploy(t, data);
  } catch (err) {
    const info = depEl(t, 'Info');
    if (info) info.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
    const note = depEl(t, 'Note');
    if (note) note.textContent = err.message;
  }
}

async function startDeploy(t) {
  const data = state[t.stateKey] || {};
  if (!data.supported) {
    toast('本机才能推送：源文件只在开发机上', 'err');
    return;
  }
  if (!window.confirm(t.confirm(data))) return;

  const btn = depEl(t, 'Start');
  if (btn) btn.disabled = true;
  try {
    await apiPost(`${t.url}/start`, { confirm: true }, 30000);
    toast(`推送已开始，正在上传到 ${t.remoteLabel}…`, 'ok');
    await loadDeploy(t);
  } catch (err) {
    toast(`推送启动失败：${err.message}`, 'err');
    if (btn) btn.disabled = false;
    await loadDeploy(t);
  }
}

function bindDeploy() {
  for (const t of DEP_ALL) {
    const refresh = depEl(t, 'Refresh');
    if (refresh) refresh.addEventListener('click', () => loadDeploy(t));
    const start = depEl(t, 'Start');
    if (start) start.addEventListener('click', () => startDeploy(t));
  }
}

// 板块切换是按名字取 loader 的，这里给出两个目标各自的入口
function loadDeployNas() { return loadDeploy(DEP_TARGETS.deploy); }
function loadDeployImac() { return loadDeploy(DEP_TARGETS.deployImac); }

/* ---------------- 线上切换（v2.20.0） ----------------
   线上在 iMac / NAS 两侧之间切换：同一时刻只有一侧连隧道。
   前端只负责展示两侧角色 / 守卫 / 数据新鲜度，并发起切换、修复与容错配置；
   代码对齐、数据库覆盖、隧道收敛都由服务端编排。
   ========================================================= */

const SW_SIDES = ['imac', 'nas'];
const SW_SIDE_LABELS = { imac: 'iMac', nas: 'NAS' };
const SW_MODE_LABELS = { off: '关闭 off', advise: '观察 advise', auto: '自动 auto' };
// 切换 / 修复类按钮：任务进行中、平台不支持、非超级管理员时统一 disabled
const SW_ACTION_BTNS = ['Dry', 'StartNas', 'StartImac', 'RepairBackup', 'Install', 'CollapseImac', 'CollapseNas'];

function swEl(name) {
  return document.querySelector(`#sw${name}`);
}

function swIsSuper() { return Boolean(state.me && state.me.role === 'super'); }

function swNum(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/** ageSec → 「N 分钟前」 */
function swAgo(sec) {
  const v = Number(sec);
  if (!Number.isFinite(v) || v < 0) return '-';
  if (v < 60) return `${Math.round(v)} 秒前`;
  if (v < 3600) return `${Math.floor(v / 60)} 分钟前`;
  if (v < 86400) return `${Math.floor(v / 3600)} 小时前`;
  return `${Math.floor(v / 86400)} 天前`;
}

/** 角色字符串 → active / standby / unknown（兼容 'iMac active' 这类写法） */
function swRoleKind(role) {
  const text = String(role || '').toLowerCase();
  if (text.includes('inactive')) return 'unknown';
  if (text.includes('active')) return 'active';
  if (text.includes('standby')) return 'standby';
  return 'unknown';
}

function swSide(data, side) {
  const sides = (data && data.sides) || {};
  return sides[side] || null;
}

/** 当前承接公网的一侧（优先 sides.role，其次用 public.instance 对齐） */
function swActiveSide(data) {
  for (const side of SW_SIDES) {
    const item = swSide(data, side);
    if (item && swRoleKind(item.role) === 'active') return side;
  }
  const pub = (data && data.public) || {};
  if (pub.instance) {
    for (const side of SW_SIDES) {
      const item = swSide(data, side);
      if (item && item.instance && item.instance === pub.instance) return side;
    }
  }
  return '';
}

/** 预检目标：当前 active 的另一侧（读不到 active 时默认 iMac） */
function swPreflightTarget() {
  return swActiveSide(state.switch) === 'imac' ? 'nas' : 'imac';
}

function swFlags(data) {
  const job = data && data.job;
  const running = Boolean(job && job.status === 'running');
  const supported = Boolean(data && data.supported);
  const isSuper = swIsSuper();
  return { isSuper, supported, running, can: isSuper && supported && !running };
}

function swBoolBadge(value, onText = '已装', offText = '缺失') {
  return value
    ? `<span class="admin-badge ok">${esc(onText)}</span>`
    : `<span class="admin-badge fail">${esc(offText)}</span>`;
}

function renderSwitchBadge(data) {
  const box = swEl('Badge');
  if (!box) return;
  const side = swActiveSide(data);
  const item = side ? swSide(data, side) : null;
  const role = (item && item.role) || ((data && data.public) || {}).role || 'unknown';
  box.className = `admin-badge sw-role-badge sw-role-${swRoleKind(role)}`;
  box.textContent = `线上 = ${side ? SW_SIDE_LABELS[side] : '未知'}（${role}）`;
}

function renderSwitchPublic(data) {
  const box = swEl('Public');
  if (!box) return;
  const pub = (data && data.public) || {};
  const rows = [
    ['公网健康', pub.ok ? '<b class="ok">正常</b>' : '<b class="bad">异常</b>'],
    ['线上版本', pub.version ? `v${esc(pub.version)}` : '<span class="muted">-</span>'],
    ['实例 instance', pub.instance ? esc(pub.instance) : '<span class="muted">-</span>'],
    ['健康检查延迟', pub.latencyMs == null ? '-' : `${n(pub.latencyMs)} ms`],
    ['最近检查时间', pub.checkedAt ? esc(fmtDateTime(pub.checkedAt)) : '-'],
  ];
  box.innerHTML = rows.map(([label, value]) => `
    <div class="admin-kv"><span>${label}</span><b>${value}</b></div>`).join('');
}

function renderSwitchSides(data) {
  const box = swEl('Sides');
  if (!box) return;
  const appCell = (section) => (s) => {
    const value = s[section] || {};
    if (!value.state && !value.detail) return '<span class="muted">-</span>';
    return `${esc(value.state || '-')}${value.detail ? `<br><small class="muted">${esc(value.detail)}</small>` : ''}`;
  };
  const defs = [
    ['角色', (s) => `<span class="sw-role-${swRoleKind(s.role)}">${esc(s.role || 'unknown')}</span>`],
    ['版本', (s) => (s.version ? `v${esc(s.version)}` : '<span class="muted">-</span>')],
    ['可达', (s) => (s.reachable === false ? '<b class="bad">不可达</b>' : '<b class="ok">可达</b>')],
    ['应用状态', appCell('app')],
    ['隧道状态', appCell('tunnel')],
    ['数据库新鲜度', (s) => {
      const db = s.db || {};
      return `${db.ageSec == null ? '-' : esc(swAgo(db.ageSec))}${db.at ? `<br><small class="muted">${esc(fmtDateTime(db.at))}</small>` : ''}`;
    }],
    ['最新快照', (s) => {
      const snap = s.snapshot || {};
      if (!snap.name) return '<span class="muted">无</span>';
      return `${esc(snap.name)}${snap.ageSec == null ? '' : `<br><small class="muted">${esc(swAgo(snap.ageSec))}</small>`}`;
    }],
    ['写入许可', s => s.writer?.valid
      ? '<b class="'+(s.writer.owns?'ok':'muted')+'">'+(s.writer.owns?'持有':'只读待命')+'</b> · 第 '+esc(s.writer.epoch)+' 代'
      : '<b class="bad">未核实</b>'],
    ['独立仲裁', s => {
      const w=s.writer?.witness;
      if (!w) return s.writer?.valid ? '未接入 · 仅签名交接' : '无法核实';
      const mode=w.mode==='enforce' ? '强制' : w.placement==='nas-docker' ? 'NAS 同机观察' : '观察';
      if (!w.reachable || !w.match) return mode+' · <b class="bad">'+(w.reachable ? '代次不一致' : '未连通')+'</b>';
      if (w.fenced) return mode+' · 已隔离原主'+(w.eligible ? '，等待核对快照' : '');
      const detail=w.mode==='shadow' ? '只核验，不自动接管' : w.leased ? '本机许可至 '+fmtClock(w.deadline) : (w.auto ? '须独立隔离' : '仅计划交接');
      return mode+' · '+esc(detail);
    }],
    ['局域网互检', s => !s.writer?.peerUrl ? '未配置' : s.writer.peerHealth==null ? '等待探测'
      : s.writer.peerHealth ? '<b class="ok">对端可达</b>' : s.role==='active' ? '对端未响应（冷备可停机）' : '<b class="bad">主机未响应</b>'],
    ['隧道守卫', (s) => swBoolBadge((s.guards || {}).tunnel)],
    ['看门狗守卫', (s) => swBoolBadge((s.guards || {}).watchdog)],
    ['容错代理', (s) => swBoolBadge((s.guards || {}).agent)],
    ['每日备份定时器', (s) => esc(((s.backupTimer || {}).state) || '-')],
  ];
  const head = `<tr><th>项目</th>${SW_SIDES.map((side) => `<th>${SW_SIDE_LABELS[side]}</th>`).join('')}</tr>`;
  const body = defs.map(([label, fn]) => `<tr><td class="muted">${label}</td>${SW_SIDES.map((side) => {
    const item = swSide(data, side);
    return `<td>${item ? fn(item) : '<span class="muted">-</span>'}</td>`;
  }).join('')}</tr>`).join('');
  box.innerHTML = `<table class="admin-table sw-sides-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

function renderSwitchConflicts(data) {
  const box = swEl('Conflicts');
  const conflicts = (data && data.conflicts) || [];
  if (box) {
    box.innerHTML = conflicts.length
      ? conflicts.map((item) => {
        const level = item.level === 'error' ? 'error' : 'warn';
        return `<div class="sw-conflict ${level}"><b>${level === 'error' ? '错误' : '警告'}</b><span>${esc(item.text || item.code || '')}</span></div>`;
      }).join('')
      : '<div class="admin-empty">没有冲突，两侧状态正常</div>';
  }
  // 两侧同时连隧道 / 都没连隧道时，给出人工收敛入口
  const codes = new Set(conflicts.map((item) => String(item.code || '')));
  const collapse = swEl('CollapseWrap');
  if (collapse) collapse.hidden = !(codes.has('BOTH_TUNNELS') || codes.has('NO_TUNNEL'));
}

function renderSwitchLast(data) {
  const box = swEl('Last');
  if (!box) return;
  const last = data && data.last;
  if (!last) {
    box.innerHTML = '<div class="admin-empty">还没有切换记录</div>';
    return;
  }
  const target = SW_SIDE_LABELS[last.target] || last.target || '-';
  const rows = [
    ['上次切换', `${esc(fmtDateTime(last.at))} · 目标 ${esc(target)} · ${last.ok ? '<b class="ok">成功</b>' : '<b class="bad">失败</b>'}`],
    ['版本变化', `${last.fromVersion ? `v${esc(last.fromVersion)}` : '-'} → ${last.toVersion ? `v${esc(last.toVersion)}` : '-'}`],
    ['数据库快照', last.dbSnapshot ? esc(last.dbSnapshot) : '-'],
    ['方式 / 原因', `${esc(last.mode || '-')}${last.reason ? ` · ${esc(last.reason)}` : ''}`],
  ];
  if (last.error) rows.push(['失败原因', `<b class="bad">${esc(last.error)}</b>`]);
  box.innerHTML = rows.map(([label, value]) => `
    <div class="admin-kv"><span>${label}</span><b>${value}</b></div>`).join('');
}

function renderSwitchSteps(steps) {
  const box = swEl('Steps');
  if (!box) return;
  if (!steps || !steps.length) {
    box.innerHTML = '<li class="admin-empty">尚未切换</li>';
    return;
  }
  box.innerHTML = steps.map((step) => `
    <li class="dep-step ${depStatusClass(step.status)}">
      <i>${DEP_ICON[depStatusClass(step.status)]}</i>
      <span>${esc(step.label)}</span>
      ${step.detail ? `<small>${esc(step.detail)}</small>` : ''}
    </li>`).join('');
}

function renderSwitchLog(log) {
  const box = swEl('Log');
  if (!box) return;
  if (!log || !log.length) {
    box.textContent = '等待切换…';
    return;
  }
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
  box.textContent = log.map((entry) => {
    const mark = entry.level === 'error' ? '✗' : entry.level === 'warn' ? '!' : '·';
    return `${mark} ${fmtClock(entry.at)}  ${entry.text}`;
  }).join('\n');
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function renderSwitchProgress(job) {
  const wrap = swEl('ProgressWrap');
  if (!wrap) return;
  if (!job) {
    wrap.hidden = true;
    if (swEl('JobMeta')) swEl('JobMeta').textContent = '—';
    renderSwitchSteps(null);
    renderSwitchLog(null);
    return;
  }
  wrap.hidden = false;
  const pct = Math.max(2, Math.min(100, n(job.percent)));
  const fill = swEl('ProgressFill');
  if (fill) {
    fill.style.width = `${pct}%`;
    fill.classList.toggle('is-failed', job.status === 'failed');
    fill.classList.toggle('is-done', job.status === 'success');
  }
  if (swEl('ProgressNum')) swEl('ProgressNum').textContent = `${n(job.percent)}%`;
  const statusText = job.status === 'running' ? '切换中…' : job.status === 'success' ? '已完成' : '切换失败';
  const used = job.finishedAt || (job.status === 'running' ? Date.now() : job.startedAt);
  if (swEl('JobMeta')) {
    swEl('JobMeta').textContent = `${statusText}${job.current ? ` · ${job.current}` : ''}`
      + `${job.startedAt ? ` · 用时 ${fmtDuration(used - job.startedAt)}` : ''}`;
  }
  renderSwitchSteps(job.steps);
  renderSwitchLog(job.log);
}

function renderSwitchAgent(side, data) {
  const box = swEl(side === 'imac' ? 'AgentImac' : 'AgentNas');
  if (!box) return;
  const item = swSide(data, side);
  if (!item) {
    box.innerHTML = `<div class="admin-sub">${SW_SIDE_LABELS[side]}</div><div class="admin-empty">未读取到该侧状态</div>`;
    return;
  }
  const events = (item.events || []).slice().sort((a, b) => n(b.at) - n(a.at));
  const latest = events[0];
  const guards = item.guards || {};
  const rows = [
    ['代理守卫', guards.agent ? '<b class="ok">已安装</b>' : '<b class="bad">未安装</b>'],
    ['最近 tick', latest ? esc(fmtClock(latest.at)) : '<span class="muted">无</span>'],
    ['最近决策', latest ? `${esc(latest.kind || '-')}${latest.reason ? ` · ${esc(latest.reason)}` : ''}` : '<span class="muted">无</span>'],
  ];
  box.innerHTML = `<div class="admin-sub">${SW_SIDE_LABELS[side]}</div>` + rows.map(([label, value]) => `
    <div class="admin-kv"><span>${label}</span><b>${value}</b></div>`).join('');
}

function renderSwitchEvents(data) {
  const box = swEl('Events');
  if (!box) return;
  const merged = [];
  for (const side of SW_SIDES) {
    const item = swSide(data, side);
    for (const event of ((item && item.events) || [])) merged.push({ ...event, side });
  }
  merged.sort((a, b) => n(b.at) - n(a.at));
  const rows = merged.slice(0, 12);
  if (!rows.length) {
    box.innerHTML = '<div class="admin-empty">暂无事件</div>';
    return;
  }
  box.innerHTML = `<table class="admin-table"><thead><tr>
      <th>时间</th><th>侧</th><th>kind</th><th>reason</th><th>detail</th>
    </tr></thead><tbody>${rows.map((event) => `
      <tr>
        <td class="nowrap">${esc(fmtClock(event.at))}</td>
        <td class="nowrap">${esc(SW_SIDE_LABELS[event.side] || event.side)}</td>
        <td>${esc(event.kind || '-')}</td>
        <td>${esc(event.reason || '-')}</td>
        <td class="muted">${esc(event.detail || '')}</td>
      </tr>`).join('')}</tbody></table>`;
}

function fillSwitchConfig(config) {
  const failover = (config && config.failover) || {};
  const setValue = (name, value) => {
    const el = swEl(name);
    if (el) el.value = value;
  };
  const setChecked = (name, value) => {
    const el = swEl(name);
    if (el) el.checked = Boolean(value);
  };
  if (failover.mode) setValue('CfgMode', failover.mode);
  setChecked('CfgEnabled', failover.enabled);
  setValue('CfgThreshold', String(swNum(failover.failureThreshold, 3)));
  setValue('CfgCooldown', String(swNum(failover.cooldownSec, 300)));
  // requireFreshData 取反显示：勾选 = 允许旧数据接管
  setChecked('CfgFresh', !failover.requireFreshData);
  setChecked('CfgPreempt', failover.preempt);
}

function renderSwitchConfigMeta(config) {
  const box = swEl('CfgMeta');
  if (!box) return;
  const failover = (config && config.failover) || {};
  const sync = (config && config.sync) || {};
  if (!failover.mode) {
    box.textContent = '—';
    return;
  }
  box.textContent = `${SW_MODE_LABELS[failover.mode] || failover.mode} · 间隔 ${n(failover.intervalSec)}s`
    + ` · 阈值 ${n(failover.failureThreshold)} · 冷却 ${n(failover.cooldownSec)}s`
    + ` · 快照每 ${n(sync.snapshotEverySec)}s 保留 ${n(sync.keep)} 份`;
}

function renderSwitch(data) {
  const flags = swFlags(data);
  renderSwitchBadge(data);
  renderSwitchPublic(data);
  renderSwitchSides(data);
  renderSwitchConflicts(data);
  renderSwitchLast(data);
  renderSwitchProgress(data && data.job);
  renderSwitchAgent('imac', data);
  renderSwitchAgent('nas', data);
  renderSwitchEvents(data);

  // 轮询时不覆盖正在编辑的表单（也避免任务跑动时把用户改的值刷掉）
  const cfgForm = swEl('CfgForm');
  const editing = Boolean(cfgForm && cfgForm.contains(document.activeElement));
  if (data && data.config && !flags.running && !editing) fillSwitchConfig(data.config);
  renderSwitchConfigMeta(data && data.config);

  for (const name of SW_ACTION_BTNS) {
    const btn = swEl(name);
    if (btn) btn.disabled = !flags.can;
  }
  const save = swEl('CfgSave');
  if (save) save.disabled = !flags.isSuper;

  let hint = '';
  if (!data) {
    hint = '正在读取两侧状态…';
  } else if (!flags.supported) {
    hint = `当前平台（${data.platform || '未知'}）不支持线上切换：需要同时具备 iMac 与 NAS 的编排脚本。`;
  } else if (!flags.isSuper) {
    hint = '只有超级管理员能发起切换或修改容错配置（当前账号可以查看状态与进度）。';
  } else if (flags.running) {
    hint = '切换进行中，请勿关闭页面；完成后会自动刷新状态。';
  } else if (data.public && data.public.ok === false) {
    hint = '公网健康检查当前失败：建议先点「预检（不动线上）」看清楚卡在哪一步，再决定是否切换。';
  } else {
    hint = '切换前建议先点「预检（不动线上）」：会逐项做只读检查（版本、隧道、快照完整性+行数、目标侧空间/权限、迁移脚本、schema 方向、守卫可装性），其中「取快照并校验」是真跑一遍（源侧只写 /tmp 临时文件，校验完即删），不会停任何服务、不改数据库。';
  }
  const hintBox = swEl('Hint');
  if (hintBox) hintBox.textContent = hint;

  // 有任务在跑就继续轮询（离开板块时 switchSection 会清掉）
  if (flags.running && state.section === 'switch') scheduleSwitchPoll(900);

  // 切换成功：系统状态 / 系统日志里的「线上侧」要跟着换。
  // 这里只置位 + 如果正好停在系统状态页就立刻重取；否则下次进页面时 loadSystem(true) 强制刷新。
  const jobStatus = data && data.job ? String(data.job.status || '') : '';
  if (jobStatus === 'success' && state.lastSwitchStatus !== 'success') {
    state.systemStale = true;
    if (state.section === 'system') loadSystem(true);
  }
  if (jobStatus) state.lastSwitchStatus = jobStatus;
}

function scheduleSwitchPoll(delay = 900) {
  clearTimeout(state.switchTimer);
  state.switchTimer = setTimeout(() => {
    if (state.section === 'switch') loadSwitch();
  }, delay);
}

async function loadSwitch() {
  try {
    const data = await api('/api/admin/switch/status?probe=1', 30000);
    state.switch = data;
    renderSwitch(data);
  } catch (err) {
    const sides = swEl('Sides');
    if (sides) sides.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
    const hint = swEl('Hint');
    if (hint) hint.textContent = err.message;
  }
}

function setSwitchBusy(busy) {
  for (const name of ['Dry', 'StartNas', 'StartImac']) {
    const btn = swEl(name);
    if (btn) btn.disabled = busy;
  }
}

/** 二次确认文案：把「对齐代码 / 覆盖数据库 / 停机窗口 / 只连一侧」说清楚 */
function swConfirmText(target) {
  const to = SW_SIDE_LABELS[target] || target;
  const from = SW_SIDE_LABELS[target === 'nas' ? 'imac' : 'nas'];
  return `确认把线上角色从 ${from} 切到 ${to} 吗？\n\n`
    + `① 会先对齐目标代码版本（版本不一致时自动把 ${from} 的代码推送一次到 ${to}）；\n`
    + `② 会用源侧（${from}）最新数据库快照覆盖 ${to} 现有库，${to} 上的旧库备份为 gp.sqlite.bak-switch-*；\n`
    + `③ 会先停 ${from} 的隧道、看门狗与容器，再起 ${to} 隧道，期间公网不可用约 20–40 秒；\n`
    + '④ 两侧永远不会同时连隧道。';
}

async function startSwitch(target, opts = {}) {
  const data = state.switch || {};
  const dryRun = Boolean(opts.dryRun);
  const flags = swFlags(data);
  if (!flags.supported) {
    toast('当前平台不支持线上切换', 'err');
    return;
  }
  if (!flags.isSuper) {
    toast('只有超级管理员能发起切换', 'err');
    return;
  }
  if (flags.running) {
    toast('已有切换或部署任务在跑，请等它结束', 'err');
    return;
  }
  if (!dryRun && !window.confirm(swConfirmText(target))) return;
  const body = { target, confirm: true };
  if (dryRun) body.dryRun = true;
  setSwitchBusy(true);
  try {
    await apiPost('/api/admin/switch/start', body, 30000);
    toast(dryRun ? '预检已开始（不会改动线上）' : `已开始切换到 ${SW_SIDE_LABELS[target] || target}，请勿关闭页面`, 'ok');
    await loadSwitch();
  } catch (err) {
    toast(`切换启动失败：${err.message}`, 'err');
    await loadSwitch();
  }
}

async function installSwitchGuards() {
  const data = state.switch || {};
  const flags = swFlags(data);
  if (!flags.supported) {
    toast('当前平台不支持线上切换', 'err');
    return;
  }
  if (!flags.isSuper) {
    toast('只有超级管理员能安装/修复守卫', 'err');
    return;
  }
  if (flags.running) {
    toast('已有切换或部署任务在跑，请等它结束', 'err');
    return;
  }
  const ok = window.confirm('确认在 iMac 与 NAS 两侧安装/修复守卫吗？\n\n'
    + '会补齐隧道守卫、看门狗守卫与容错代理，不改动线上角色与数据库；安装过程会重启两侧守护进程，通常 10–30 秒。');
  if (!ok) return;
  const btn = swEl('Install');
  if (btn) btn.disabled = true;
  try {
    await apiPost('/api/admin/switch/install', { confirm: true }, 30000);
    toast('守卫安装已开始，完成后会自动刷新状态', 'ok');
    await loadSwitch();
  } catch (err) {
    toast(`守卫安装失败：${err.message}`, 'err');
    await loadSwitch();
  }
}

async function repairSwitch(action, target) {
  const data = state.switch || {};
  const flags = swFlags(data);
  if (!flags.supported) {
    toast('当前平台不支持线上切换', 'err');
    return;
  }
  if (!flags.isSuper) {
    toast('只有超级管理员能执行修复', 'err');
    return;
  }
  if (flags.running) {
    toast('已有切换或部署任务在跑，请等它结束', 'err');
    return;
  }
  const to = SW_SIDE_LABELS[target] || target || '';
  const text = action === 'nas-backup'
    ? '确认修复 NAS 的每日备份定时器吗？\n\n只重建 NAS 上的备份定时任务并跑一次校验，不动线上角色、代码与数据库。'
    : `确认把隧道收敛到 ${to} 吗？\n\n会停掉另一侧的隧道与看门狗，只保留 ${to} 侧连公网，期间公网可能短暂不可用（约 5–15 秒）。`;
  if (!window.confirm(text)) return;
  const body = { action, confirm: true };
  if (target) body.target = target;
  try {
    const res = await apiPost('/api/admin/switch/repair', body, 30000);
    toast(res.message || '修复指令已提交', 'ok');
    await loadSwitch();
  } catch (err) {
    toast(`修复失败：${err.message}`, 'err');
    await loadSwitch();
  }
}

async function saveSwitchConfig() {
  const data = state.switch || {};
  const flags = swFlags(data);
  if (!flags.supported) {
    toast('当前平台不支持线上切换', 'err');
    return;
  }
  if (!flags.isSuper) {
    toast('只有超级管理员能修改容错配置', 'err');
    return;
  }
  const base = (data.config && data.config.failover) || {};
  const readNumber = (name, fallback, min, max) => {
    const el = swEl(name);
    const value = Math.round(swNum(el && el.value, fallback));
    return Math.min(max, Math.max(min, value));
  };
  const failover = {
    ...base,
    enabled: Boolean(swEl('CfgEnabled') && swEl('CfgEnabled').checked),
    mode: (swEl('CfgMode') && swEl('CfgMode').value) || base.mode || 'advise',
    failureThreshold: readNumber('CfgThreshold', 3, 1, 10),
    cooldownSec: readNumber('CfgCooldown', 300, 60, 86400),
    preempt: Boolean(swEl('CfgPreempt') && swEl('CfgPreempt').checked),
    requireFreshData: !(swEl('CfgFresh') && swEl('CfgFresh').checked),
  };
  const save = swEl('CfgSave');
  if (save) save.disabled = true;
  try {
    const res = await apiPost('/api/admin/switch/config', {
      failover,
      sync: (data.config && data.config.sync) || {},
    }, 30000);
    const applied = res.applied || {};
    const failed = SW_SIDES.filter((side) => applied[side] && applied[side].ok === false);
    if (failed.length) {
      toast(`配置已保存，但 ${failed.map((side) => `${SW_SIDE_LABELS[side]}：${applied[side].message || '应用失败'}`).join('；')}`, 'warn');
    } else {
      toast('容错配置已保存，两侧已生效', 'ok');
    }
    await loadSwitch();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
    if (save) save.disabled = false;
  }
}

function bindSwitch() {
  const bind = (name, fn) => {
    const el = swEl(name);
    if (el) el.addEventListener('click', fn);
  };
  bind('Dry', () => startSwitch(swPreflightTarget(), { dryRun: true }));
  bind('StartNas', () => startSwitch('nas'));
  bind('StartImac', () => startSwitch('imac'));
  bind('Refresh', () => loadSwitch());
  bind('Install', () => installSwitchGuards());
  bind('RepairBackup', () => repairSwitch('nas-backup'));
  bind('CollapseImac', () => repairSwitch('collapse', 'imac'));
  bind('CollapseNas', () => repairSwitch('collapse', 'nas'));
  bind('CfgSave', () => saveSwitchConfig());
}

/* ---------------- 持仓策略 ---------------- */

// 页面输入框 → 规则 / 评价口径字段的映射（顺序即页面顺序）
const ST_RULE_FIELDS = [
  ['ruleAddScore', 'addScore'], ['ruleAddDip', 'addDip'],
  ['ruleStrongScore', 'strongScore'], ['ruleStrongDip', 'strongDip'],
  ['ruleCutScore', 'cutScore'], ['ruleCutRise', 'cutRise'], ['ruleCutDip', 'cutDip'],
  ['ruleWeakScore', 'weakScore'],
  ['ruleConcPct', 'concentrationPct'], ['ruleConcTarget', 'concentrationTargetPct'],
  ['ruleBaseRatio', 'baseRatio'], ['ruleStrongRatio', 'strongRatio'], ['ruleMarketWeight', 'marketWeight'],
  // v2.23.0：量化融合参数（输入框在「量化增强」卡片里，保存走同一套参数接口）
  ['ruleQuantWeight', 'quantWeight'], ['ruleQuantAddProb', 'quantAddProb'], ['ruleQuantCutProb', 'quantCutProb'],
];
const ST_BAND_FIELDS = [
  ['bandAdd', 'addBand'], ['bandCut', 'cutBand'], ['bandHold', 'holdBand'],
];
const ST_DEFAULT_RULES = {
  addScore: 65, addDip: 1.2, strongScore: 80, strongDip: 2,
  cutScore: 45, cutRise: 0.8, cutDip: 1.2, weakScore: 35,
  concentrationPct: 40, concentrationTargetPct: 30,
  baseRatio: 10, strongRatio: 20, marketWeight: 1,
  quantWeight: 0.35, quantAddProb: 0.55, quantCutProb: 0.55,
};
const ST_QUANT_VETO_LABEL = { off: '只标注', soft: '进观察', hard: '直接剔除' };
const ST_CONFIDENCE_LABEL = { high: '高', medium: '中', low: '低' };
const ST_DEFAULT_BANDS = { addBand: 0.3, cutBand: 0.3, holdBand: 0.8, evalWindow: 3 };

const ST_ACTION_LABEL = { add: '加仓', cut: '减仓', hold: '不变' };
const ST_ACTION_ORDER = ['add', 'cut', 'hold'];
const ST_SCORE_ORDER = ['<35', '35-45', '45-65', '65-80', '>=80', '无评分'];
const ST_MARKET_ORDER = ['偏多', '震荡', '偏空', '未知'];
const ST_MARKET_CLS = { '偏多': 'st-up', '偏空': 'st-down', '震荡': 'st-flat', '未知': 'st-flat' };
const ST_BASIS_LABEL = {
  estimate: '当日估值',
  'estimate-repaired': '估值（已修正）',
  'estimate-replay': '15:00 估值（回测重建）',
};
const ST_MIN_SAMPLES = 3; // 可判定样本少于 3 条时不给百分比，避免小样本误导
const ST_VERDICT = {
  right: { icon: '✓', label: '合理', cls: 'ok' },
  wrong: { icon: '✗', label: '不合理', cls: 'bad' },
  flat: { icon: '~', label: '中性', cls: 'flat' },
  skipped: { icon: '?', label: '未评价', cls: 'skip' },
};

/** 数字或 null：区分「字段缺失」和「值就是 0」 */
function stNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

/** A 股习惯：>0 红（--up）、<0 绿（--down）、0 灰（--flat） */
function stPctCls(v) {
  const p = stNum(v);
  if (p === null) return '';
  return p > 0 ? 'st-up' : p < 0 ? 'st-down' : 'st-flat';
}

function stPctText(v) {
  const p = stNum(v);
  return p === null ? '—' : `${p > 0 ? '+' : ''}${p.toFixed(2)}%`;
}

function stPctHtml(v) {
  return stNum(v) === null
    ? '<span class="muted">—</span>'
    : `<span class="${stPctCls(v)}">${stPctText(v)}</span>`;
}

/** 把统计对象统一成 { right, wrong, flat, skipped, total, decided }，缺字段时自算 */
function stTotals(entry) {
  const e = entry || {};
  const right = n(e.right);
  const wrong = n(e.wrong);
  const flat = n(e.flat);
  const skipped = n(e.skipped);
  let decided = stNum(e.decided);
  if (decided === null) decided = right + wrong;
  let total = stNum(e.total);
  if (total === null) {
    const coverage = stNum(e.coverageRate);
    if (coverage !== null && coverage > 0 && decided > 0) total = Math.round(decided / coverage);
    else total = Math.max(n(e.n), right + wrong + flat + skipped);
  }
  return { right, wrong, flat, skipped, total, decided };
}

/** 含中性命中率 = 对/总条数（中性、未评都算进分母，不算对） */
function stCoverRate(right, total) {
  return total ? `${Math.round((right / total) * 100)}%` : '—';
}

/** 分组表用：可判定样本不足时给「样本不足」，避免小样本 100% 误导 */
function stCoverRateValue(right, total, decided, minSamples = 0) {
  if (minSamples && decided < minSamples) return '样本不足';
  return stCoverRate(right, total);
}

/** 评分区间：与后端 bucketOfScore 保持一致（只用于把明细映射回区间表） */
function stBucketOfScore(score) {
  const s = stNum(score);
  if (s === null) return '无评分';
  if (s < 35) return '<35';
  if (s < 45) return '35-45';
  if (s < 65) return '45-65';
  if (s < 80) return '65-80';
  return '>=80';
}

function stVerdictText(it) {
  const v = ST_VERDICT[it && it.verdict];
  return v ? v.label : '待评价';
}

/** 评价阈值：优先用接口给的 data.bands，缺字段时退回默认口径 */
function stBandVal(bands, key) {
  const v = stNum(bands && bands[key]);
  return v === null ? ST_DEFAULT_BANDS[key] : v;
}

/** 历史记录口径文字（决策日用什么涨跌口径）；没有可识别口径时返回空串 */
function stBasisLabel(rec) {
  if (!rec) return '';
  if (rec.source === 'push') return '已推送 · ' + (rec.sentAt ? fmtClock(rec.sentAt) : rec.slotTime);
  if (rec.source === 'backfill') {
    if (rec.reconstructed) return '事后推算 · 仅回放';
    if (rec.excludedFromValidation) return '缺少留存 · 仅回放';
    if (rec.excludedFromValidation === false) return '当日留存 · 回测';
    return '历史回放 · 来源未核验';
  }
  if (rec.decisionFrozen === false) return '盘中估值';
  if (rec.decisionFrozen === true) return '收盘冻结';
  let basis = rec.decisionBasis;
  if (!basis && Array.isArray(rec.items)) {
    const hit = rec.items.find((it) => it && it.decisionBasis);
    if (hit) basis = hit.decisionBasis;
  }
  let label = ST_BASIS_LABEL[basis] || '';
  if (!label && (basis === 'nav' || basis === undefined) && rec.late) label = '真实净值（旧口径）';
  return label;
}

/** 历史记录口径徽标 */
function stBasisBadge(rec) {
  const label = stBasisLabel(rec);
  return label ? ` <span class="st-basis">${esc(label)}</span>` : '';
}

/** 市场氛围：当天记录里的 market 优先（旧记录可能没有），否则用实时行情 liveMarket */
function stMarketOf(data, rec) {
  if (rec && rec.market) return rec.market;
  if (data && data.liveMarket) return data.liveMarket;
  const snap = data && data.snapshot;
  return (snap && snap.liveMarket) || null;
}

function stMarketBadge(mkt) {
  const verdict = (mkt && mkt.verdict) || '未知';
  const cls = ST_MARKET_CLS[verdict] || 'st-flat';
  return `<span class="st-mkt ${cls}">${esc(verdict)}</span>`;
}

/** 今日建议卡片里的「市场氛围」一行 */
function stMarketRowHtml(data, rec) {
  const mkt = stMarketOf(data, rec);
  if (!mkt) {
    return '<div class="admin-kv st-mkt-row"><span>市场氛围</span><div class="st-mkt-cell muted">今天没有市场氛围数据</div></div>';
  }
  const score = stNum(mkt.score);
  const cnScore = stNum(mkt.cnScore);
  const extScore = stNum(mkt.extScore);
  const head = [stMarketBadge(mkt)];
  if (score !== null) head.push(`综合 <b>${score > 0 ? '+' : ''}${score.toFixed(1)}</b> 分`);
  const sub = [];
  if (cnScore !== null) sub.push(`A股 ${cnScore > 0 ? '+' : ''}${cnScore.toFixed(1)}`);
  if (extScore !== null) sub.push(`外围 ${extScore > 0 ? '+' : ''}${extScore.toFixed(1)}`);
  if (sub.length) head.push(`<span class="muted small">${sub.join(' · ')}</span>`);
  return `<div class="admin-kv st-mkt-row">
    <span>市场氛围</span>
    <div class="st-mkt-cell">
      <div>${head.join(' ')}</div>
      <div class="st-mkt-line">${esc(mkt.summary || 'A股盘面数据暂缺')}</div>
      <div class="st-mkt-line muted">外围：${esc(mkt.ext || '外围数据暂缺')}</div>
      <div class="muted small">加减仓评分已按市场氛围调整（权重见「策略参数」）</div>
    </div>
  </div>`;
}

/* ---------------- 悬停明细 tooltip ---------------- */

function stTipLine(html) { return `<div class="st-tip-line">${html}</div>`; }

/** 注册一条 tooltip，返回可直接拼进标签的 data-st-tip 属性 */
function stTipRegister(key, html) {
  if (!state.strategyTips) state.strategyTips = new Map();
  state.strategyTips.set(String(key), html || '');
  return ` data-st-tip="${esc(key)}"`;
}

/** 所有已评价的条目（records 的 eval.items） */
function stTipEvalRows(data) {
  const rows = [];
  for (const rec of (data.records || [])) {
    if (data.statsLive?.predictive && (rec?.source === 'backfill' || rec?.backfill)) continue;
    const ev = rec && rec.eval;
    for (const it of ((ev && ev.items) || [])) rows.push({ rec, it });
  }
  return rows;
}

/** 列表行 tooltip：日期 名称（代码） 评分 · 建议 → 判定（次日%） */
function stTipItemLine(rec, it) {
  const score = stNum(it.score);
  const scoreText = score === null ? '评分 —' : `评分 ${score}`;
  const next = stNum(it.evalPct) === null ? '次日 —' : `次日 ${stPctHtml(it.evalPct)}`;
  return stTipLine(`${esc(rec.date)} ${esc(it.name)}（${esc(it.code)}） ${esc(scoreText)} · ${ST_ACTION_LABEL[it.action] || esc(it.action)} → ${esc(stVerdictText(it))}（${next}）`);
}

function stTipGroupHtml(title, rows, limit = 20) {
  const parts = [`<b>${esc(title)}（共 ${rows.length} 条）</b>`];
  rows.slice(0, limit).forEach(({ rec, it }) => parts.push(stTipItemLine(rec, it)));
  if (rows.length > limit) parts.push(stTipLine(`…共 ${rows.length} 条`));
  return parts.join('');
}

/** 按动作表某一行：展示这一行的全部建议明细 */
function stActionTipHtml(data, action) {
  const rows = stTipEvalRows(data).filter(({ it }) => it.action === action);
  return stTipGroupHtml(`${ST_ACTION_LABEL[action]}建议明细`, rows);
}

/** 评分区间某一行：展示该区间里的加仓/减仓建议 */
function stScoreTipHtml(data, bucket) {
  const rows = stTipEvalRows(data)
    .filter(({ it }) => it.rule !== 'concentration' && (it.action === 'add' || it.action === 'cut') && stBucketOfScore(it.score) === bucket);
  return stTipGroupHtml(`评分区间 ${bucket} 的加仓/减仓建议`, rows);
}

/** 按市场氛围某一行：展示该氛围下记录的建议 */
function stMarketTipHtml(data, verdict) {
  const rows = stTipEvalRows(data)
    .filter(({ rec, it }) => String(rec?.market?.verdict || '未记录') === String(verdict)
      && (!data.statsLive?.predictive || (it.rule !== 'concentration' && ['add','cut'].includes(it.action))));
  return stTipGroupHtml(`市场氛围「${verdict}」下的建议`, rows);
}

/** 历史记录头部 tooltip：日期/来源/口径/分布/命中率/市场氛围/每条明细 */
function stHistoryTipHtml(rec) {
  const c = (rec.snapshot && rec.snapshot.counts) || {};
  const ev = rec.eval;
  const sum = ev && ev.summary;
  const s = stTotals(sum);
  const basis = stBasisLabel(rec);
  const source = rec.source === 'auto' ? '自动' : '手动';
  const parts = [];
  parts.push(`<b>${esc(rec.date)}</b> <span class="muted">${esc(source)}${rec.late ? ' · 收盘后补记' : ''} · ${esc(basis || '口径未标注')}</span>`);
  parts.push(stTipLine(`建议分布：加 ${n(c.add)} · 减 ${n(c.cut)} · 不变 ${n(c.hold)}${c.pending ? ` · 未更新 ${n(c.pending)}` : ''}`));
  if (sum) {
    parts.push(stTipLine(`含中性命中率：<b>${stCoverRate(s.right, s.total)}</b>（对 ${s.right}/${s.total}）`));
    parts.push(stTipLine(`对 ${s.right} · 错 ${s.wrong} · 中性 ${s.flat} · 未评 ${s.skipped} · 共 ${s.total}`));
  } else {
    parts.push(stTipLine('含中性命中率：次日待评价'));
  }
  const mkt = rec.market;
  if (mkt) {
    const score = stNum(mkt.score);
    parts.push(stTipLine(`市场氛围：${stMarketBadge(mkt)}${score === null ? '' : ` 分值 ${score}`}`));
    if (mkt.summary) parts.push(stTipLine(`A股：${esc(mkt.summary)}`));
    if (mkt.ext) parts.push(stTipLine(`外围：${esc(mkt.ext)}`));
  } else {
    parts.push(stTipLine('市场氛围：无（旧记录未采集）'));
  }
  const items = (ev && ev.items) || rec.items || [];
  const limit = 12;
  items.slice(0, limit).forEach((it) => parts.push(stHistoryTipItemLine(it)));
  if (items.length > limit) parts.push(stTipLine(`…共 ${items.length} 条`));
  return parts.join('');
}

function stHistoryTipItemLine(it) {
  const shares = n(it.shares).toLocaleString('zh-CN');
  const target = n(it.targetShares).toLocaleString('zh-CN');
  const next = stNum(it.evalPct) === null ? '次日 —' : `次日 ${stPctHtml(it.evalPct)}`;
  return stTipLine(`${esc(it.name)}（${esc(it.code)}） ${ST_ACTION_LABEL[it.action] || esc(it.action)} ${shares}→${target} ｜ ${esc(stVerdictText(it))} ｜ ${next}`);
}

function stTipMove(ev) {
  const tip = $('#stTip');
  if (!tip || tip.hidden) return;
  const pad = 14;
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0;
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 0;
  tip.style.left = `${ev.clientX + pad}px`;
  tip.style.top = `${ev.clientY + pad}px`;
  const rect = tip.getBoundingClientRect ? tip.getBoundingClientRect() : { width: 0, height: 0 };
  if (vw && ev.clientX + pad + rect.width > vw - 8) {
    tip.style.left = `${Math.max(8, ev.clientX - rect.width - pad)}px`;
  }
  if (vh && ev.clientY + pad + rect.height > vh - 8) {
    tip.style.top = `${Math.max(8, ev.clientY - rect.height - pad)}px`;
  }
}

function stTipShow(html, ev) {
  const tip = $('#stTip');
  if (!tip) return;
  tip.innerHTML = html == null ? '' : String(html);
  tip.hidden = false;
  stTipMove(ev || { clientX: 0, clientY: 0 });
}

function stTipHide() {
  const tip = $('#stTip');
  if (!tip) return;
  tip.hidden = true;
  tip.innerHTML = '';
}

/** 全局只绑一次：mouseover 找最近的 [data-st-tip]，mousemove 跟随，mouseout 收起 */
function stTipBind() {
  const hostOf = (ev) => (ev && ev.target && ev.target.closest ? ev.target.closest('[data-st-tip]') : null);
  document.addEventListener('mouseover', (ev) => {
    const host = hostOf(ev);
    if (!host) return;
    const key = host.getAttribute('data-st-tip');
    const html = state.strategyTips && state.strategyTips.get(key);
    if (html) stTipShow(html, ev);
  });
  document.addEventListener('mousemove', (ev) => {
    const tip = $('#stTip');
    if (tip && !tip.hidden) stTipMove(ev);
  });
  document.addEventListener('mouseout', (ev) => {
    const host = hostOf(ev);
    if (!host) return;
    const to = ev.relatedTarget;
    if (to && host.contains && host.contains(to)) return;
    stTipHide();
  });
}

/* ---------------- 策略参数 / 自动调参弹窗 ---------------- */

function stModalOpen(modal) {
  const el = typeof modal === 'string' ? $(modal) : modal;
  if (!el) return;
  el.hidden = false;
  if (document.body) document.body.classList.add('admin-modal-open');
}

function stModalClose(modal) {
  const el = typeof modal === 'string' ? $(modal) : modal;
  if (!el) return;
  el.hidden = true;
  if (document.body) document.body.classList.remove('admin-modal-open');
  // 兜底：还有别的弹窗开着就保持滚动锁
  const stillOpen = $$('.admin-modal').some((m) => m && !m.hidden);
  if (stillOpen && document.body) document.body.classList.add('admin-modal-open');
}

/** 全局只绑一次：两个入口按钮 + 遮罩/× + Esc */
function stModalBind() {
  const openParams = $('#stOpenParams');
  if (openParams) openParams.addEventListener('click', () => stModalOpen('#stParamsModal'));
  const openTune = $('#stOpenTune');
  if (openTune) openTune.addEventListener('click', () => stModalOpen('#stTuneModal'));
  document.addEventListener('click', (ev) => {
    const closer = ev && ev.target && ev.target.closest ? ev.target.closest('[data-st-close]') : null;
    if (!closer) return;
    stModalClose(closer.closest('.admin-modal'));
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const open = $$('.admin-modal').find((m) => m && !m.hidden);
    if (open) stModalClose(open);
  });
}

/** 展开/收起「评分区间 / 按市场氛围」明细 */
function stToggleMore() {
  const body = $('#stMoreBody');
  const btn = $('#stMoreToggle');
  if (!body || !btn) return;
  const expand = body.hidden;
  body.hidden = !expand;
  btn.textContent = expand ? '收起评分区间 / 按市场氛围明细' : '展开评分区间 / 按市场氛围明细';
  btn.setAttribute('aria-expanded', expand ? 'true' : 'false');
}

function stPaperReviewLine(review) {
  if (!review) return '';
  const coverage = review.held != null ? `覆盖 ${n(review.covered)} / ${n(review.held)} 只基金` : '';
  const used = review.used != null ? `转观察 ${n(review.used)} 条` : '';
  return [coverage, used, review.reason].filter(Boolean).join(' · ');
}

function stPaperComparison(group, label) {
  if (!group.base || !group.filtered || !n(group.days)) return '';
  const row = (name, sample) => `<tr>
    <td data-label="对照组">${name}</td>
    <td data-label="命中 / 可判定">${n(sample.right)} / ${n(sample.decided)}</td>
    <td data-label="方向命中率">${stPctText2(sample.hitRate)}</td>
    <td data-label="方向覆盖率">${stPctText2(sample.coverageRate)}</td>
  </tr>`;
  return `<table class="admin-table st-windows" aria-label="${esc(label)}">
    <thead><tr><th>对照组</th><th>命中 / 可判定</th><th>方向命中率</th><th>方向覆盖率</th></tr></thead>
    <tbody>${row('原建议', group.base)}${row('筛选后（试算）', group.filtered)}</tbody>
  </table>`;
}

function stPaperAddHistory(history) {
  if (!history?.all) return '';
  const row = (name, sample) => !sample ? '' : `<tr>
    <td data-label="实盘记录">${name}</td>
    <td data-label="可判定日">${n(sample.days)} 天</td>
    <td data-label="命中 / 可判定">${n(sample.right)} / ${n(sample.decided)}</td>
    <td data-label="命中率">${n(sample.decided) < ST_MIN_SAMPLES ? '样本不足' : stPctText2(sample.hitRate)}</td>
  </tr>`;
  return `<h3 class="st-window-title">当前持仓 · 回调加仓历史</h3>
    <table class="admin-table st-windows" aria-label="当前持仓基金的回调加仓实盘记录">
      <thead><tr><th>实盘记录</th><th>可判定日</th><th>命中 / 可判定</th><th>命中率</th></tr></thead>
      <tbody>${row('全部时段', history.all)}${row('其中午后记录', history.afternoon)}${row('其中连续两天加仓', history.repeat)}</tbody>
    </table>
    <p class="admin-note">取最近 90 个已评价的实盘记录日。午后记录限 14:30 至 14:57 前保存且未经重记的建议，连续加仓按同一只基金相邻两个交易日统计。旧记录可能与发送内容有差异，仅供评估风险，不计入推送对照。</p>`;
}

function stAddTrial(trial, active, expanded) {
  if (!trial) return '';
  const labels = {rules:'技术评分',adaptive:'自适应',multi:'多周期',breadth:'增强',trend:'趋势'};
  const rows = Object.entries(labels).map(([name,label])=>{
    const e=trial.engines?.find(v=>v.name===name);
    if (!e || !n(e.total)) return '';
    return `<tr><td data-label="策略">${label}</td>
      <td data-label="覆盖达标">${n(e.covered)} / ${n(e.total)}</td>
      <td data-label="有方向">${n(e.directed)}</td><td data-label="看弱">${n(e.negative)}</td>
      <td data-label="可避错">${n(e.avoided)}</td><td data-label="会误拦">${n(e.missed)}</td></tr>`;
  }).join('');
  const t=trial.training, c=trial.calibration, risk=trial.risk;
  const enabled=active && trial.source==='live' && trial.passed;
  const status=trial.source==='off'?'暂停概率对照' : enabled ? '已通过增量验证'
    : trial.source==='research'?'历史分时模型仅作对照' : trial.source==='live'?'实推模型仅作对照':'积累实推样本';
  const training=trial.source==='off' || !t ? '' : `<p>已核实当日回调 ${n(t.days)} 天、${n(t.rows)} 条，其中上涨 ${n(t.counts?.up)}、震荡 ${n(t.counts?.flat)}、下跌 ${n(t.counts?.down)}。实推模型训练至少需 32 天、60 条且每类不少于 10 条。</p>`;
  const fit=trial.model?`<p>本次使用${trial.source==='research'?'历史重建':'实推留存'}的 ${n(trial.model.days)} 天、${n(trial.model.rows)} 条数据拟合，决策日截至 ${esc(trial.model.through || '--')}。</p>`:'';
  const validation=!n(c?.rows)?'':`<p>实推模型样本外核对 ${n(c.days)} 天、${n(c.rows)} 条。三分类 Brier 误差越低越好，五策略 ${stNumText2(c.brier,4)}，只用行情 ${stNumText2(c.base,4)}，历史频率 ${stNumText2(c.prior,4)}。分段改善 ${n(c.improved)} / 4。</p>`;
  const hits=x=>n(x?.decided)?`${n(x.right)}/${n(x.decided)}`:'--';
  const comparison=!n(risk?.base?.decided)?'<p>暂无同批可判定的加仓。缺少预测时不计为触发。</p>'
    : `<p>同批加仓 ${n(risk.base.decided)} 条，获得预测 ${n(trial.predicted)} 条，${n(trial.predicted)?'最高下跌概率 '+stPctText2(trial.maxDown,2)+'，':''}达到 55% 的有 ${n(risk.conflicts)} 条。单独试算可避错 ${n(risk.avoided)} 条、会误拦 ${n(risk.missed)} 条。</p>
       <p>原加仓命中 ${hits(risk.base)}，只按概率筛选 ${hits(risk.filtered)}，原五策略共识筛选 ${hits(trial.baseline?.filtered)}，加上回调复核 ${hits(trial.selective?.filtered)}。</p>`;
  return `<h3 class="st-window-title">五策略当日回调复核 · ${status}</h3>
    <p class="admin-note">${esc(trial.reason || '')}</p>
    <details id="stAddTrial" ${expanded?'open':''}><summary>查看五种策略的覆盖、触发和误拦</summary>
      ${rows?`<table class="admin-table st-windows" aria-label="五策略同批加仓覆盖和误拦试算">
        <thead><tr><th>策略</th><th>覆盖达标</th><th>有方向</th><th>看弱</th><th>可避错</th><th>会误拦</th></tr></thead>
        <tbody>${rows}</tbody></table><p>仅统计可判定的准点实推加仓。各策略单独试算，可能重复指向同一条加仓。</p>`
        :'<p>尚无可判定的实推加仓，五种策略暂时没有可对照的结果。</p>'}
      ${fit}${training}${validation}${comparison}
      <p class="admin-note">披露重仓股当日回落达到加仓阈值才进入学习。历史重建不计入实推成绩。联合复核需原基金模型、原五策略总体和加仓验证、实推概率及额外增益全部达标。届时仅当上涨概率达到 55% 时可保留原本会转观察的加仓，缺预测时沿用原判断。</p>
    </details>`;
}

function renderStrategyPaperReview(review) {
  const card = $('#stPaperReviewCard');
  if (!card) return;
  card.hidden = !review;
  if (!review) return;
  const mode = ['off', 'shadow'].includes(review.mode) ? review.mode : 'auto';
  $('#stPaperMode').value = mode;
  const active = mode === 'auto' && review.passed === true;
  const add = review.add;
  const status = mode === 'off' ? '复核已关闭' : mode === 'shadow' ? '仅作对照，保留原建议'
    : !active ? '推送对照尚未达标，保留原建议'
      : add ? '总体对照已达标，方向冲突的减仓建议可转为观察' : '推送对照已达标，可将方向冲突的建议转为观察';
  $('#stPaperReviewMeta').textContent = `可判定的推送日 ${n(review.days)} 天 · 有共识 ${n(review.coveredDays)} 天 · 方向冲突 ${n(review.conflicts)} 条`;
  const addActive = active && add?.passed === true;
  const addStatus = addActive ? '方向冲突的加仓建议可转为观察'
    : !n(add?.days) ? '样本不足，保留原建议' : add.passed ? '单项达标，当前保留原建议' : '尚未达标，保留原建议';
  const addSummary = !add ? '' : `<h3 class="st-window-title">加仓独立对照 · ${addStatus}</h3>
    <p class="admin-note">可判定 ${n(add.days)} 天 · 冲突 ${n(add.conflicts)} 条 · 试算拦下错误加仓 ${n(add.avoided)} 条 · 误拦正确加仓 ${n(add.missed)} 条</p>
    ${add.reason && mode !== 'off' ? `<div class="st-quant-reason">${esc(add.reason)}</div>` : ''}
    ${stPaperComparison(add, '同批定时推送的次日加仓对照')}`;
  $('#stPaperReviewSummary').innerHTML = `<div class="st-model-result${active ? ' active' : ''}"><b>${status}</b>
    ${review.reason && mode !== 'off' ? `<div class="st-quant-reason">${esc(review.reason)}</div>` : ''}</div>
    ${stPaperComparison(review, '同批定时推送的次日方向对照')}${addSummary}
    ${stAddTrial(review.trial,addActive,$('#stAddTrial')?.open)}${stPaperAddHistory(review.history)}`;
}

async function stPaperSave() {
  const btn = $('#stPaperSave');
  const select = $('#stPaperMode');
  btn.disabled = select.disabled = true;
  try {
    const result = await apiPost('/api/admin/strategy/config', { paperMode: select.value });
    if (result.ok === false) throw new Error(result.reason || '服务器未保存设置');
    // 只更新复核卡片，保留用户在其它策略表单里尚未保存的修改。
    const review = result.paperReview || (await api('/api/admin/strategy?limit=1')).paperReview;
    if (!review) throw new Error('请刷新页面核对当前模式');
    state.strategy.paperReview = review;
    renderStrategyPaperReview(review);
    toast('重仓股复核设置已保存', 'ok');
  } catch (err) {
    toast('无法确认复核设置，' + err.message, 'err');
  } finally {
    btn.disabled = select.disabled = false;
  }
}

function renderStrategyToday(data) {
  const rec = data.todayRecord;
  const rows = [];
  rows.push(['记录状态', rec
    ? `已记录 · ${esc(fmtClock(rec.createdAt))}${rec.source === 'push' ? '（推送原件）' : rec.source === 'auto' ? '（自动）' : '（手动）'}${rec.late ? ' · 收盘后补记' : ''}`
    : '今天还没记录']);
  if (rec) {
    const c = (rec.snapshot && rec.snapshot.counts) || {};
    rows.push(['建议分布', `<span class="st-tag add">加 ${n(c.add)}</span> <span class="st-tag cut">减 ${n(c.cut)}</span> <span class="st-tag hold">不变 ${n(c.hold)}</span>${c.observe ? ` <span class="st-tag skip">观察 ${n(c.observe)}</span>` : ''}${c.pending ? ` <span class="st-tag skip">未更新 ${n(c.pending)}</span>` : ''}`]);
    const review = stPaperReviewLine(rec.paperReview);
    if (review) rows.push(['重仓股复核', esc(review)]);
    const mv = rec.snapshot && rec.snapshot.marketValue;
    if (mv) rows.push(['当时市值', `${n(mv).toLocaleString('zh-CN')} 元 · 当日 ${rec.snapshot.portfolioPct === null ? '—' : `${Number(rec.snapshot.portfolioPct).toFixed(2)}%`}`]);
  }
  // v2.23.0：量化状态与当天被否决的条数（没有训练/关闭时只显示状态）
  const q = data.quant || {};
  if (q.trainedAt || q.enabled) {
    const items = (rec && rec.items) || [];
    const observes = (rec && rec.observe) || [];
    const withQ = items.filter((it) => it && it.quant).length;
    const vetoed = observes.filter((it) => it && it.rule === 'quant-veto').length;
    const reviewed = observes.filter(it => it?.rule === 'pretrain-risk').length;
    rows.push(['量化', `${stQuantStatusTag(q)}${q.usable ? ` · 模型 ${esc(q.modelVersion || '--')}` : ''}`
      + `${withQ ? ` · 带概率建议 ${withQ} 条` : ''}${vetoed ? ` · 量化否决 ${vetoed} 条` : ''}`
      + (reviewed ? ` · 预训练复核转观察 ${reviewed} 条加仓` : '')
      + `<span class="muted small"> · ${esc(ST_QUANT_VETO_LABEL[q.vetoMode] || '进观察')}</span>`]);
  }
  // 「市场氛围」放最上面：先看大环境，再看当天动作
  $('#stToday').innerHTML = stMarketRowHtml(data, rec) + rows.map(([label, value]) => `
    <div class="admin-kv"><span>${label}</span><b>${value}</b></div>`).join('');

  const time = fmtClock(Date.now());
  const sent = rec?.source === 'push';
  $('#stReRecord').disabled = sent;
  $('#stRecord').disabled = Boolean(rec);
  $('#stNote').textContent = sent
    ? '已保存定时推送时的建议。次日按当时的阈值评价，收盘后不覆盖。'
    : data.isWeekday ? `工作日 14:35 后自动补记缺失的建议。当前 ${time}。` : '非工作日可手动记录。';
}

function renderStrategyStats(data) {
  const stats = data.statsLive?.predictive ? data.statsLive : (data.stats || {});
  const overall = stats.overall || {};
  const byAction = stats.byAction || {};
  const ov = stTotals(overall);
  const liveDays = n((data.statsLive || {}).days);
  const bfDays = n((data.statsBackfill || {}).days);
  $('#stHitMeta').textContent = stats.days
    ? `实际记录 ${liveDays} 天 · ${n(stats.items)} 条建议 · 另有 ${bfDays} 天回放`
    : `还没有实际建议完成评价 · 历史回放 ${bfDays} 天`;

  const directional = stats.directional || {};
  const signal = stats.predictive || directional;
  const summary = (s) => `${stPctText2(s?.hitRate)}（${n(s?.right)}/${n(s?.decided)}）`;
  const detail = (group) => {
    return summary(group?.predictive || group?.directional);
  };
  const kpiTip = stTipRegister('kpi', '按下一次公布的净值评价加减仓方向。集中度减仓属于风险控制，不计入预测。');
  $('#stStats').innerHTML = `<div class="st-kpi"${kpiTip}>
    <span class="st-kpi-label">实际记录 · 方向预测命中率</span><b class="st-kpi-value">${stPctText2(signal.hitRate)}</b>
    </div>
    ${stats.predictive ? `<div class="st-kpi-sub">加仓 ${summary(signal.add)} · 减仓 ${summary(signal.cut)}</div>
    <div class="st-kpi-sub">最近 20 个评价日 ${summary(signal.recent)} · 再前 20 日 ${summary(signal.previous)}</div>
    <div class="st-kpi-sub">剔除 ${n(signal.riskCount)} 次集中度减仓 · 含风控的加减仓命中率 ${summary(directional)}</div>` : ''}
    <div class="st-kpi-sub">已推送并评价 ${n(data.statsPushed?.days)} 天 · 方向命中 ${detail(data.statsPushed)}</div>
    <div class="st-kpi-sub">按日等权 ${stPctText2(signal.dailyHitRate)} · 历史回放（单独统计）${detail(data.statsBackfill)}</div>
    <div class="st-kpi-sub">方向覆盖率 ${stPctText2(signal.coverageRate)} · 可判定 ${n(signal.decided)} / ${n(signal.total)} 条${signal.decidedDays != null ? ' · 涉及 ' + n(signal.decidedDays) + ' 天' : ''}</div>
    <div class="st-kpi-sub">全部动作（含不变和风控） · 对 ${ov.right} / 错 ${ov.wrong} / 中性 ${ov.flat} / 未评 ${ov.skipped}</div>`;

  // 按动作表：最后一列 = 对/条数（含中性口径）
  const actionRows = ST_ACTION_ORDER.map((action) => {
    const s = stTotals(byAction[action]);
    return `<tr${stTipRegister(`row:${action}`, stActionTipHtml(data, action))}>
      <td><span class="st-tag ${action}">${ST_ACTION_LABEL[action]}</span></td>
      <td>${s.total}</td>
      <td class="ok">${s.right}</td>
      <td class="bad">${s.wrong}</td>
      <td>${s.flat}</td>
      <td>${s.skipped}</td>
      <td>${stCoverRate(s.right, s.total)} <span class="st-hit-frac">${s.right}/${s.total}</span></td>
    </tr>`;
  }).join('');
  $('#stActionTable').innerHTML = `<table class="admin-table st-table">
    <thead><tr><th>动作（含风控）</th><th>条数</th><th>对</th><th>错</th><th>中性</th><th>未评</th><th>含中性命中率</th></tr></thead>
    <tbody>${actionRows}</tbody></table>`;

  // 公式说明：以含中性口径为主，阈值跟着 data.bands 走
  const addBand = stBandVal(data.bands, 'addBand');
  const cutBand = stBandVal(data.bands, 'cutBand');
  const holdBand = stBandVal(data.bands, 'holdBand');
  $('#stHitNote').innerHTML = '本卡按实际建议记录统计，历史回放单列。按日等权先算每日命中率，再取有可判定信号各日的平均数。<br>方向预测只统计可判定的加减仓，按<b>对 / (对 + 错)</b>计算。覆盖率分母含观察与被否决标的，两项均剔除集中度风控。<br>'
    + `判定：加仓 次日涨过 <b>+${addBand}%</b> 算对、跌过 <b>-${addBand}%</b> 算错；`
    + `减仓反之（次日跌过 <b>-${cutBand}%</b> 算对）；`
    + `不变 次日 |涨跌| ≤ <b>按基金自身波动自适应</b>（ATR14% × 0.55，夹在 1.2%~3.0%，没有 ATR 时用 ${holdBand}%）算对，超出记中性。<br>`
    + `调参逐段向前验证，同一调整须在末段和至少一个早期窗口均通过。<br>`
    + `可判定样本不足 ${ST_MIN_SAMPLES} 条的评分区间 / 市场氛围行显示「样本不足」；鼠标停在任意一行可看具体明细。`;

  // 按评分区间（折叠区，仅统计加仓/减仓建议）
  const byScore = stats.byScore || {};
  const scoreKeys = ST_SCORE_ORDER.filter((k) => byScore[k])
    .concat(Object.keys(byScore).filter((k) => !ST_SCORE_ORDER.includes(k)));
  const scoreRows = scoreKeys.map((k) => {
    const s = stTotals(byScore[k]);
    return `<tr${stTipRegister(`score:${k}`, stScoreTipHtml(data, k))}><td>${esc(k)}</td><td>${s.total}</td><td class="ok">${s.right}</td><td class="bad">${s.wrong}</td><td>${s.flat}</td><td>${s.skipped}</td><td>${stCoverRateValue(s.right, s.total, s.decided, ST_MIN_SAMPLES)} <span class="st-hit-frac">${s.right}/${s.total}</span></td></tr>`;
  }).join('');
  const scoreHasData = scoreKeys.some((k) => stTotals(byScore[k]).total > 0);
  $('#stScoreTable').innerHTML = scoreHasData
    ? `<table class="admin-table st-table">
      <thead><tr><th>评分区间</th><th>条数</th><th>对</th><th>错</th><th>中性</th><th>未评</th><th>含中性命中率</th></tr></thead>
      <tbody>${scoreRows}</tbody></table>`
    : '<div class="admin-empty">还没有加仓/减仓建议的评价数据</div>';

  // 按市场氛围（折叠区，没有数据就整块不渲染）
  const byMarket = stats.predictive?.byMarket || stats.byMarket || {};
  const marketBlock = $('#stMarketBlock');
  if (marketBlock) {
    const marketKeys = ST_MARKET_ORDER.filter((k) => byMarket[k])
      .concat(Object.keys(byMarket).filter((k) => !ST_MARKET_ORDER.includes(k)));
    const marketKeysWithData = marketKeys.filter((k) => stTotals(byMarket[k]).total > 0);
    marketBlock.hidden = marketKeysWithData.length === 0;
    if (marketKeysWithData.length) {
      const marketRows = marketKeysWithData.map((k) => {
        const s = stTotals(byMarket[k]);
        return `<tr${stTipRegister(`market:${k}`, stMarketTipHtml(data, k))}><td>${stMarketBadge({ verdict: k })}</td><td>${s.total}</td><td class="ok">${s.right}</td><td class="bad">${s.wrong}</td><td>${s.flat}</td><td>${s.skipped}</td><td>${stCoverRateValue(s.right, s.total, s.decided, ST_MIN_SAMPLES)} <span class="st-hit-frac">${s.right}/${s.total}</span></td></tr>`;
      }).join('');
      $('#stMarketTable').innerHTML = `<table class="admin-table st-table">
        <thead><tr><th>市场氛围</th><th>条数</th><th>对</th><th>错</th><th>中性</th><th>未评</th><th>含中性命中率</th></tr></thead>
        <tbody>${marketRows}</tbody></table>`;
    }
  }
}

function renderStrategySuggestions(data) {
  const list = data.suggestions || [];
  $('#stSuggestions').innerHTML = list.length
    ? list.map((s) => `<li class="st-sug ${esc(s.level || 'info')}">${esc(s.text)}</li>`).join('')
    : '<li class="admin-empty">样本还不够，先积累几天记录再看建议</li>';
}

function renderStrategyParams(data) {
  const rules = data.rules || {};
  const bands = data.bands || {};
  for (const [id, key] of ST_RULE_FIELDS) {
    const el = $(`#${id}`);
    if (el) el.value = rules[key] === undefined ? '' : rules[key];
  }
  for (const [id, key] of ST_BAND_FIELDS) {
    const el = $(`#${id}`);
    if (el) el.value = bands[key] === undefined ? '' : bands[key];
  }
}

function renderStrategyHistory(data) {
  const records = data.records || [];
  const srcLabel = state.strategySource === 'live' ? '实盘' : state.strategySource === 'backfill' ? '回测' : '全部';
  $('#stHistoryMeta').textContent = records.length
    ? `最近 ${records.length} 天（${srcLabel}，最多保留 300 天）`
    : '还没有记录';
  if (!records.length) {
    $('#stHistory').innerHTML = '<div class="admin-empty">还没有记录。点上面的「记录今日建议」开始积累，第二天会自动用已公布净值评价。</div>';
    return;
  }
  $('#stHistory').innerHTML = records.map((rec) => {
    const c = (rec.snapshot && rec.snapshot.counts) || {};
    const ev = rec.eval;
    const sum = ev && ev.summary;
    let hitText = '次日待评价';
    if (sum) {
      const s = stTotals(sum);
      hitText = `含中性 ${s.right}/${s.total}(${stCoverRate(s.right, s.total)})${s.flat ? ` · 中性 ${s.flat}` : ''}${s.skipped ? ` · 未评 ${s.skipped}` : ''}`;
    }
    const items = (ev && ev.items) || rec.items || [];
    const detail = items.map((it) => {
      const v = ST_VERDICT[it.verdict] || null;
      // 决策日涨跌：有真实净值（navPct）且与展示口径不同时，用小字补一行「净值 X%」
      const pctVal = stNum(it.pct);
      const navPct = stNum(it.navPct);
      const navHint = navPct !== null && (pctVal === null || Math.abs(navPct - pctVal) >= 0.005)
        ? `<div class="muted small">净值 ${stPctText(navPct)}</div>`
        : '';
      const share = it.action === 'hold' || it.delta === 0
        ? `${n(it.shares).toLocaleString('zh-CN')} 份（不变）`
        : `${n(it.shares).toLocaleString('zh-CN')} → ${n(it.targetShares).toLocaleString('zh-CN')}`;
      return `<tr>
        <td>${esc(it.name)}<div class="t-sub muted">${esc(it.code)}</div></td>
        <td><span class="st-tag ${esc(it.action)}">${ST_ACTION_LABEL[it.action] || esc(it.action)}</span></td>
        <td>${share}</td>
        <td>${stPctHtml(it.pct)}${navHint}</td>
        <td>${stPctHtml(it.evalPct)}</td>
        <td>${v ? `<span class="st-verdict ${v.cls}">${v.icon} ${v.label}</span>` : '<span class="muted">待评价</span>'}</td>
        <td class="st-reason">${esc(it.note || it.reason || '')}</td>
      </tr>`;
    }).join('');

    const review = stPaperReviewLine(rec.paperReview);
    const tipAttr = stTipRegister(`hist:${rec.date}`, stHistoryTipHtml(rec));
    const observeRows = (rec.observe || []).map((it) => `<tr>
        <td>${esc(it.name)}<div class="t-sub muted">${esc(it.code)}</div></td>
        <td><span class="st-tag ${esc(it.action)}">${ST_ACTION_LABEL[it.action] || esc(it.action)}</span></td>
        <td class="st-reason">${esc(it.reason || '')}</td>
      </tr>`).join('');
    return `<article class="st-day">
      <header class="st-day-head"${tipAttr}>
        <b>${esc(rec.date)}</b>${rec.backfill ? ' <span class="st-tag skip">回测</span>' : ''}${stBasisBadge(rec)}
        <span class="st-tag add">加 ${n(c.add)}</span>
        <span class="st-tag cut">减 ${n(c.cut)}</span>
        <span class="st-tag hold">不变 ${n(c.hold)}</span>
        ${c.observe ? `<span class="st-tag skip">观察 ${n(c.observe)}</span>` : ''}
        ${c.pending ? `<span class="st-tag skip">未更新 ${n(c.pending)}</span>` : ''}
        <span class="st-day-hit">${hitText}</span>
        <button type="button" class="admin-link" data-st-toggle="${esc(rec.date)}">明细</button>
      </header>
      <div class="st-day-body" data-st-body="${esc(rec.date)}" hidden>
        ${review ? `<p class="admin-note"><b>重仓股复核</b> · ${esc(review)}</p>` : ''}
        <table class="admin-table st-table">
          <thead><tr><th>基金</th><th>建议</th><th>份额</th><th>决策日涨跌</th><th>次日净值</th><th>判定</th><th>说明</th></tr></thead>
          <tbody>${detail || '<tr><td colspan="7" class="muted">当天没有可给出动作的持仓</td></tr>'}</tbody>
        </table>
        ${observeRows ? `<div class="st-block-head" style="margin-top:8px">观察（有信号但被过滤，未计入命中率）</div>
        <table class="admin-table st-table">
          <thead><tr><th>基金</th><th>原信号</th><th>过滤器说明</th></tr></thead>
          <tbody>${observeRows}</tbody>
        </table>` : ''}
      </div>
    </article>`;
  }).join('');
}

function stEstimateCoverage(quality) {
  if (!quality?.openFunds) return '';
  const estimated = quality.reconstructed ? ' · 事后推算 ' + n(quality.reconstructed) + ' 条' : '';
  return ' · 场外当日留存 ' + n(quality.observed) + ' 条' + estimated
    + ' · 因留存不足排除 ' + n(quality.excludedDays) + ' 天'
    + (quality.actionDays != null ? ' · 训练候选 ' : ' · 可验证 ') + n(quality.usableDays) + ' 天'
    + (quality.unknownNavDate ? ' · ' + n(quality.unknownNavDate) + ' 条旧估值缺少当时的净值披露日期' : '');
}

/** 近半年回测卡：上次结果 + 回测命中率 + 按动作表 */
function renderStrategyBackfill(data) {
  const bf = data.backfill || null;
  const st = data.statsBackfill || {};
  const signal = st.predictive || st.directional || {};
  const meta = $('#stBfMeta');
  if (meta) {
    meta.textContent = bf
      ? `上次：${bf.from || '--'} → ${bf.to || '--'} · ${n(bf.records)} 天记录 · 请求 ${n(bf.days)} 个交易日` + stEstimateCoverage(bf.quality)
      : '还没有跑过回测';
  }
  const note = $('#stBfNote');
  if (note) {
    note.innerHTML = '按<b>当前持仓</b>回放，优先采用当日留存的收盘估值。缺少留存时可按当前披露明细推算，存在前视偏差。'
      + '<b>缺少留存的整天仅供查看，训练和调参会排除。</b>收盘回放与 14:30 推送时点不同，次日优先使用已公布涨幅。';
  }
  const ov = stTotals(st.overall || {});
  const box = $('#stBfStats');
  if (box) {
    box.innerHTML = st.days
      ? `<div class="st-kpi"><span class="st-kpi-label">回测加减仓方向命中率</span><b class="st-kpi-value">${stPctText2(signal.hitRate)}</b></div>
         <div class="st-kpi-sub">命中 ${n(signal.right)} / 可判定 ${n(signal.decided)} 条 · 方向覆盖率 ${stPctText2(signal.coverageRate)}</div>
         <div class="st-kpi-sub">对 ${ov.right} · 错 ${ov.wrong} · 中性 ${ov.flat} · 未评 ${ov.skipped} · 共 ${ov.total} · 可判定 ${ov.decided} 条</div>`
      : '<div class="admin-empty">还没有回测记录，点上面的「回测最近半年」生成</div>';
  }
  const byAction = st.byAction || {};
  const rows = ST_ACTION_ORDER.map((action) => {
    const s = stTotals(byAction[action]);
    return `<tr><td><span class="st-tag ${action}">${ST_ACTION_LABEL[action]}</span></td><td>${s.total}</td><td class="ok">${s.right}</td><td class="bad">${s.wrong}</td><td>${s.flat}</td><td>${s.skipped}</td><td>${stCoverRate(s.right, s.total)} <span class="st-hit-frac">${s.right}/${s.total}</span></td></tr>`;
  }).join('');
  const table = $('#stBfAction');
  if (table) {
    table.innerHTML = st.days
      ? `<table class="admin-table st-table"><thead><tr><th>动作</th><th>条数</th><th>对</th><th>错</th><th>中性</th><th>未评</th><th>含中性命中率</th></tr></thead><tbody>${rows}</tbody></table>`
      : '';
  }
}

async function stBackfill() {
  const btn = $('#stBackfillRun');
  if (!btn) return;
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '回测中（首次可能要 20~40 秒）…';
  try {
    const res = await apiPost('/api/admin/strategy/backfill', { days: 130 }, 180000);
    const tune = res.tune;
    const tuneText = tune && tune.tuned
      ? `；已按新样本调参：${tune.tune.changes.map((c) => `${c.field} ${c.from}→${c.to}`).join('，')}`
      : '';
    const skipText = res.skipped ? `，${n(res.skipped)} 个标的日缺行情已跳过` : '';
    toast(`回测完成：${n(res.records)} 天记录（${res.from || '--'} → ${res.to || '--'}）${skipText}${tuneText}`, 'ok', 8000);
    await loadStrategy();
  } catch (err) {
    toast(`回测失败：${err.message}`, 'err', 8000);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

/* ---- 参数体检（v2.9.1）：历史重放 + 坐标搜索 + 前后验证 ---- */

function stCheckRow(c) {
  const fmt = (v) => (v === null || v === undefined ? '--' : `${(Number(v) * 100).toFixed(1)}%`);
  const obj = (v) => (v === null || v === undefined ? '--' : Number(v).toFixed(2));
  return `<tr class="${c.isBest ? 'st-check-best' : ''}">
    <td><code>${esc(c.field)}</code> ${esc(String(c.from))} → <b>${esc(String(c.to))}</b></td>
    <td class="num">${obj(c.train.objective)}</td>
    <td class="num">${fmt(c.train.hitRate)}<div class="t-sub">${n(c.train.decided)} 条</div></td>
    <td class="num">${obj(c.validate.objective)}</td>
    <td class="num">${fmt(c.validate.hitRate)}<div class="t-sub">${n(c.validate.decided)} 条</div></td>
  </tr>`;
}

function labelValidationRows(container) {
  for (const table of container.querySelectorAll('table.st-windows')) {
    const labels = [...table.tHead.rows[0].cells].map(c => c.textContent);
    for (const row of table.tBodies[0].rows) {
      [...row.cells].forEach((cell, i) => { cell.dataset.label = labels[i]; });
    }
  }
}

function renderStrategyCheck(data) {
  const box = $('#stCheckBody');
  if (!box) return;
  if (!data) {
    box.innerHTML = '<div class="admin-empty">点「体检一次」用历史数据对比参数，不会改任何设置</div>';
    const applyBtn = $('#stCheckApply');
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  const base = data.baseline || {};
  const best = data.best || null;
  const candidates = (data.candidates || []).slice(0, 6).map((c) => ({
    ...c,
    isBest: best && c.field === best.field && String(c.to) === String(best.to),
  }));
  const meta = $('#stCheckMeta');
  if (meta) {
    const s = data.sample || {};
    meta.textContent = `${s.from || '--'} → ${s.to || '--'} · ${n(s.records)} 天记录 · ${n(s.codes)} 只 · 目标 = 方向性命中率 × √覆盖率` + stEstimateCoverage(s.quality);
  }
  const baseObj = (v) => (v === null || v === undefined ? '--' : Number(v).toFixed(2));
  const windows = data.windows || [];
  const validation = windows.length ? `<h3 class="st-window-title">分段验证 · 同一调整通过 ${n(data.support)} / ${windows.length} 段</h3>
    <table class="admin-table st-table st-windows"><thead><tr><th>验证区间</th><th>训练选出的调整</th><th>当前 → 候选</th><th>可判定</th><th>结果</th></tr></thead>
    <tbody>${windows.map(w => `<tr><td>${esc(w.from)} 至 ${esc(w.to)}</td>
    <td>${w.candidate ? esc(w.candidate.field) + ' → ' + esc(String(w.candidate.to)) : '—'}</td>
    <td>${stNumText2(w.baseline)} → ${stNumText2(w.objective)}</td><td>${n(w.decided)} 条 / ${n(w.decidedDays)} 天</td>
    <td class="${w.passed ? 'ok' : ''}">${esc(w.reason || '未通过')}</td></tr>`).join('')}</tbody></table>` : '';
  box.innerHTML = `<div class="admin-kv-list">
      <div class="admin-kv"><span>末段当前参数（训练 / 验证）</span><b>${baseObj(base.train && base.train.objective)} / ${baseObj(base.validate && base.validate.objective)}</b></div>
      <div class="admin-kv"><span>训练段</span><b>${n(base.train && base.train.decided)} 条可判定 · 方向性命中率 ${base.train && base.train.hitRate !== null ? `${(base.train.hitRate * 100).toFixed(0)}%` : '--'}</b></div>
      <div class="admin-kv"><span>验证段</span><b>${n(base.validate && base.validate.decided)} 条可判定 · 方向性命中率 ${base.validate && base.validate.hitRate !== null ? `${(base.validate.hitRate * 100).toFixed(0)}%` : '--'}</b></div>
    </div>
    ${validation}
    ${candidates.length
      ? `<table class="admin-table st-table mt10"><thead><tr><th>候选参数</th><th>训练目标</th><th>训练命中率</th><th>验证目标</th><th>验证命中率</th></tr></thead><tbody>${candidates.map(stCheckRow).join('')}</tbody></table>`
      : '<div class="admin-empty">没有可比较的候选参数</div>'}
    <p class="admin-note">${best
      ? `建议：<b>${esc(best.field)} ${esc(String(best.from))} → ${esc(String(best.to))}</b>（验证段目标 ${baseObj(base.validate && base.validate.objective)} → ${baseObj(best.validate.objective)}，验证命中率 ${best.validate.hitRate !== null ? `${(best.validate.hitRate * 100).toFixed(0)}%` : '--'}）。采纳后会自动记入调参历史，可回滚。`
      : `没有调整通过全部条件，保留当前参数。每段要求目标至少提高 ${stNumText2(data.minDelta ?? 0.03)}，且方向命中率不下降。`}</p>`;
  labelValidationRows(box);
  const applyBtn = $('#stCheckApply');
  if (applyBtn) applyBtn.disabled = !best;
}

async function stCheckRun() {
  const btn = $('#stCheckRun');
  if (!btn) return;
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '体检中（重放历史，约 20~40 秒）…';
  try {
    const data = await apiPost('/api/admin/strategy/tune/search', { days: 130 }, 180000);
    state.strategyCheck = data;
    renderStrategyCheck(data);
    toast(data.best
      ? `体检完成：建议 ${data.best.field} ${data.best.from} → ${data.best.to}`
      : '体检完成：暂未找到持续改善的参数，沿用原设置', data.best ? 'ok' : 'info', 8000);
  } catch (err) {
    toast(`体检失败：${err.message}`, 'err', 8000);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

async function stCheckApply() {
  const data = state.strategyCheck;
  if (!data || !data.best) { toast('先体检，拿到建议再采纳', 'warn'); return; }
  const best = data.best;
  if (!window.confirm(`采纳参数体检建议：${best.field} 从 ${best.from} 改为 ${best.to}？\n采纳后会记入调参历史，可一键回滚。`)) return;
  const btn = $('#stCheckApply');
  btn.disabled = true;
  try {
    await apiPost('/api/admin/strategy/tune/apply', { field: best.field, to: best.to }, 30000);
    toast(`已采纳建议：${best.field} → ${best.to}`, 'ok');
    state.strategyCheck = null;
    renderStrategyCheck(null);
    await loadStrategy();
  } catch (err) {
    toast(`采纳失败：${err.message}`, 'err');
    btn.disabled = false;
  }
}

/* ---- 量化增强（v2.23.0）：开关 / 训练 / 指标 / 因子诊断 ---- */

function stQuantStatusTag(q) {
  if (!q) return '<span class="st-tag skip">未训练</span>';
  if (q.training) return '<span class="st-tag hold">训练中</span>';
  if (!q.trainedAt) return '<span class="st-tag skip">未训练</span>';
  if (!q.enabled) return '<span class="st-tag skip">已关闭</span>';
  if (q.usable) return '<span class="st-tag ok">可用</span>';
  return '<span class="st-tag warn">不达标</span>';
}

function stPctText2(v, digits = 1) {
  const x = stNum(v);
  return x === null ? '--' : `${(x * 100).toFixed(digits)}%`;
}

function stNumText2(v, digits = 3) {
  const x = stNum(v);
  return x === null ? '--' : Number(x).toFixed(digits);
}

function renderQuantSummary(cfg) {
  const el = $('#stQuantSummary');
  if (!el) return;
  el.hidden = !cfg.trainedAt;
  if (el.hidden) { el.replaceChildren(); return; }
  const m = cfg.metrics || {};
  const annotated = cfg.enabled && cfg.usable && (cfg.weight === 0 || cfg.vetoMode === 'off');
  const active = cfg.enabled && cfg.usable && !annotated;
  const title = active ? '量化可参与持仓判断' : annotated ? '仅标注概率，调仓由规则决定' : '当前使用持仓规则';
  const note = !cfg.enabled ? '量化开关已关闭' : cfg.weight === 0 ? '量化权重为零' : '';
  const last = cfg.reason && cfg.readiness?.checkedAt > cfg.trainedAt ? '上次训练 · ' + cfg.reason : cfg.reason;
  const reason = [note, last].filter(Boolean).join('。');
  const metric = (label, value, comparison) => `<div><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(comparison)}</small></div>`;
  const cards = !m.predictions ? '' : `<div class="st-validation-stats">
    ${metric('样本外预测', n(m.predictions) + ' 条', n(m.days) + ' 天 · ' + n(m.folds) + ' 折')}
    ${metric('涨平跌准确率', stPctText2(m.directionAccuracy), '15 因子 ' + stPctText2(m.reference?.accuracy))}
    ${metric('概率误差 ↓', stNumText2(m.multiBrier, 4), '单基金频率 ' + stNumText2(m.fundPrior?.multiBrier, 4))}
    ${metric('涨 / 跌 AUC', stNumText2(m.auc, 3) + ' / ' + stNumText2(m.downAuc, 3), '均需 ≥ ' + (cfg.gate?.minAuc ?? 0.55))}
  </div>`;
  el.innerHTML = `<div class="st-model-result ${active ? 'active' : ''}"><b>${title}</b>
    ${reason ? '<div class="st-quant-reason">'+esc(reason)+'</div>' : ''}</div>${cards}`;
}

function quantReadiness(cfg) {
  const check = cfg.readiness;
  if (!check) return '';
  const minClass = stNum(cfg.gate?.minPerClass) ?? 10;
  const count = (name, value, threshold, unit) => {
    const current = stNum(value);
    const gap = current === null ? '待核对' : current >= threshold ? '已满足' : `还差 ${threshold - current} ${unit}`;
    return `<div><span>${name}</span><b>${current ?? '--'} / ${threshold}</b><small>${gap}</small></div>`;
  };
  const checked = check.checkedAt ? fmtDateTime(check.checkedAt) : check.checkedDay;
  const schedule = !cfg.enabled ? '量化已关闭，自动检查与重训暂停' : cfg.autoTrain === false ? '自动检查与重训已关闭' : '每日检查与每周重训已开启';
  const status = !check.ready ? '尚缺样本' : check.attempted ? '已触发正式验证' : '样本已达标，待正式验证';
  const counts = check.counts || {};
  return `<section id="stQuantReadiness" class="quant-coverage" aria-labelledby="stQuantReadyTitle">
    <h3 class="st-window-title" id="stQuantReadyTitle">正式样本 · ${status}</h3>
    <p>${schedule}${checked ? ' · 最近检查 ' + esc(checked) : ''}</p>
    <div class="st-validation-stats">
      ${count('有效决策日', check.days, stNum(check.minDays) ?? 32, '天')}
      ${count('震荡样本', counts.flat, minClass, '条')}
      ${count('上涨样本', counts.up, minClass, '条')}
      ${count('下跌样本', counts.down, minClass, '条')}
    </div>
    <p>共 ${stNum(check.rows) ?? '--'} 条，至少需 ${stNum(cfg.gate?.minSamples) ?? 60} 条。同日多只基金只算一个决策日。历史预训练不计入正式样本。</p>
  </section>`;
}

function quantDipRisk(d, h) {
  const r = d?.risk;
  if (!r) return '';
  if (!n(d.decided)) return '<p>留出段没有可判定的回调样本，无法评估触发情况。</p>';
  const threshold = stPctText2(r.threshold, 0);
  const count = n(r.triggered);
  const gap = stNum(r.threshold) - stNum(r.max);
  const effect = !count && gap > 0
    ? `最高值离门槛还差 ${gap < 0.0001 ? '不到 0.01' : (gap * 100).toFixed(2)} 个百分点，全部保留。`
    : `拦下错误 ${n(d.avoided)} 条，误拦正确 ${n(d.missed)} 条。`;
  const means = stNum(r.meanWrong) !== null && stNum(r.meanRight) !== null
    ? `<p>次日下跌组的平均预测下跌概率为 ${stPctText2(r.meanWrong,2)}，上涨组为 ${stPctText2(r.meanRight,2)}。${r.meanWrong <= r.meanRight ? '这组预测未给实际下跌的样本更高的平均风险。' : ''}</p>` : '';
  const all = h && stNum(h.triggered) !== null
    ? `全部 ${n(h.total)} 条留出预测中有 ${n(h.triggered)} 条达到门槛。` : '';
  const drops = n(d.decided)-n(d.right);
  const drift = n(r.trainDecided)>0
    ? `<p>可判定回调中，训练期次日下跌 ${n(r.trainDown)}/${n(r.trainDecided)}（${stPctText2(r.trainDown/r.trainDecided,2)}），留出期下跌 ${drops}/${n(d.decided)}（${stPctText2(drops/d.decided,2)}）。${stNum(r.downAuc)===null?'':'下跌风险区分度 AUC 为 '+stNumText2(r.downAuc,3)+'，0.5 为随机排序水平。'}</p>` : '';
  return `<p><b>回调过滤触发 ${count} / ${n(d.decided)} 条</b>，下跌概率门槛 ${threshold}。${effect}</p>
    <p>可判定回调的预测下跌概率为 ${stPctText2(r.min,2)} 至 ${stPctText2(r.max,2)}，中位数 ${stPctText2(r.median,2)}。另有 ${n(r.neutral)} 条次日波动未达到判定阈值。${all}</p>
    ${drift}${means}`;
}

function quantPretraining(cfg) {
  const p = cfg.pretrain;
  if (!p) return '';
  const v = p.validation;
  const active = p.ready && p.active && v?.passed && cfg.enabled && cfg.usable && cfg.weight > 0 && cfg.vetoMode !== 'off';
  const status = active ? '可参与加仓复核' : !p.ready ? '尚未完成' : '仅作研究，未参与推送';
  const stamp = p.trainedAt ? ' · ' + esc(fmtDateTime(p.trainedAt)) : '';
  const hits = (right, decided) => n(decided) > 0 && stNum(right) !== null
    ? `${n(right)}/${n(decided)}（${stPctText2(n(right)/n(decided))}）` : '暂无可判定结果';
  const action = v?.base && v.filtered
    ? `<p>原基金模型命中 ${hits(v.base.right,v.base.decided)}，加上预训练复核后 ${hits(v.filtered.right,v.filtered.decided)}。</p>
       <p>拦下错误加仓 ${n(v.avoided)} 条，误拦正确加仓 ${n(v.missed)} 条。</p>` : '';
  const h = p.holdout, d = p.dip;
  const dipBand = n(p.addDip) > 0 ? `（决策日前第 2 个交易日跌幅至少 ${n(p.addDip)}%）` : '';
  const details = !p.rows ? '' : `<details id="stQuantPretrainResearch">
    <summary>历史预训练 · ${n(p.days)} 个决策日，${n(p.rows)} 条样本</summary>
    <p>${esc(p.from || '--')} 至 ${esc(p.to || '--')}，上涨 ${n(p.counts?.up)}、震荡 ${n(p.counts?.flat)}、下跌 ${n(p.counts?.down)}。预测只使用截至决策日前第 2 个交易日的基金净值和指数行情。</p>
    ${p.labelThrough && p.before ? `<p>次日结果截至 ${esc(p.labelThrough)}，与 ${esc(p.before)} 起的正式样本分开。</p>` : ''}
    ${h ? `<p>历史末段留出 ${n(h.days)} 天，涨平跌分类命中 ${hits(h.right,h.total)}。三分类 Brier 误差越低越好，频率基准 ${stNumText2(h.baselineBrier,4)}，模型 ${stNumText2(h.brier,4)}。</p>` : ''}
    ${d ? `<p>历史回调${dipBand} · ${n(d.days)} 天，原命中 ${hits(d.right,d.decided)}，筛选后 ${hits(d.filteredRight,d.filteredDecided)}。该组只用于研究，不计入正式加仓对照或实际推送成绩。</p>` : ''}
    ${quantDipRisk(d,h)}
  </details>`;
  return `<section id="stQuantPretraining" class="quant-coverage" aria-labelledby="stQuantPretrainTitle">
    <h3 class="st-window-title" id="stQuantPretrainTitle">独立历史预训练 · ${status}${stamp}</h3>
    ${p.reason ? `<p>${esc(p.reason)}</p>` : ''}
    ${!p.ready && !v ? '' : `<p><b>正式样本外加仓对照</b> · ${!v ? '待验证' : v.passed ? '已通过' : '未通过'}${v?.reason ? ' · ' + esc(v.reason) : ''}</p>${action}`}
    ${p.ready ? '<p>通过验证并启用复核后，历史模型预测次日下跌概率达到 55% 的加仓建议可转为观察。减仓建议不受这项复核影响。</p>' : ''}
    ${details}
  </section>`;
}

function renderQuantProgress(cfg) {
  const section = $('#stQuantProgress');
  if (!section) return;
  const expanded = $('#stQuantPretrainResearch')?.open;
  section.hidden = !cfg.readiness && !cfg.pretrain;
  section.innerHTML = quantReadiness(cfg) + quantPretraining(cfg);
  const research = $('#stQuantPretrainResearch');
  if (research) research.open = Boolean(expanded);
}

function quantCoverageNote(cfg) {
  const s=cfg.sample, c=s?.coverage;
  const q=s?.quality || {}, funds=Array.isArray(c?.funds) ? c.funds : [];
  const separated = q.actionDays != null;
  if (!funds.length && !separated) return '';
  const rows=funds.map(f=>`<div class="admin-kv st-long">
    <span>${esc(f.code)} · 最近留存 ${esc(f.last || '暂无')}</span>
    <b>留存 ${n(f.observed)} 天 · 可配对 ${n(f.paired)} 条${f.unknownNavDate?' · 无披露日期 '+n(f.unknownNavDate)+' 条':''}</b>
  </div>`).join('');
  const scope = separated
    ? `<p>${n(q.separateQdii) ? `已单列 ${n(q.separateQdii)} 只 QDII，缺估值时不影响其他基金训练。` : ''}全组合加减仓对照最多可用 ${n(q.actionDays)} 天。
        ${n(q.boundedNavDate) ? `有 ${n(q.boundedNavDate)} 条旧估值按实盘留存的净值日期限制可用数据。` : ''}</p>`
    : q.excludedDays ? `<p>留存最少的场外基金为 <b>${esc(funds[0].code)}</b>，共 ${n(funds[0].observed)} 天。缺少当日估值的日期不参与训练和调参。</p>` : '';
  return `<div class="quant-coverage">
    <h3 class="st-window-title">${cfg.readiness ? '上次训练' : '样本检查'} · ${separated ? '训练候选' : '全组合可验证'} ${n(q.usableDays)} / ${n(q.totalDays)} 天</h3>
    ${scope}
    <p>训练样本 ${n(s.rows)} 条，上涨 ${n(s.counts?.up)}、震荡 ${n(s.counts?.flat)}、下跌 ${n(s.counts?.down)}。
      训练至少需要 ${n(cfg.gate?.minSamples)} 条，每类至少 ${n(cfg.gate?.minPerClass)} 条。</p>
    ${!rows ? '' : `<details id="stEstimateCoverage"><summary>逐只看估值留存 · ${n(funds.length)} 只场外基金</summary>
    <p>逐只对照后续净值，共 ${n(c.days)} 个日期、${n(c.paired)} 条配对。上涨 ${n(c.counts?.up)}、震荡 ${n(c.counts?.flat)}、下跌 ${n(c.counts?.down)}。这里只检查资料是否齐全，配对数不能当成预测次数。</p>
    <div class="admin-kv-list">${rows}</div></details>`}
  </div>`;
}

function renderStrategyQuant(q) {
  const cfg = q || {};
  const en = $('#stQuantEnabled');
  if (en) en.checked = cfg.enabled === true;
  const at = $('#stQuantAutoTrain');
  if (at) at.checked = cfg.autoTrain !== false;
  if ($('#stQuantDays')) $('#stQuantDays').value = cfg.days || 120;
  const veto = $('#ruleQuantVeto');
  if (veto) veto.value = ['off', 'soft', 'hard'].includes(cfg.vetoMode) ? cfg.vetoMode : 'soft';
  if ($('#ruleQuantWeight')) $('#ruleQuantWeight').value = cfg.weight === undefined ? 0.35 : cfg.weight;
  if ($('#ruleQuantAddProb')) $('#ruleQuantAddProb').value = cfg.addProb === undefined ? 0.55 : cfg.addProb;
  if ($('#ruleQuantCutProb')) $('#ruleQuantCutProb').value = cfg.cutProb === undefined ? 0.55 : cfg.cutProb;

  const meta = $('#stQuantMeta');
  if (meta) {
    const s = cfg.sample || {};
    meta.innerHTML = `${stQuantStatusTag(cfg)}${cfg.trainedAt ? ` · 训练于 ${esc(fmtDateTime(cfg.trainedAt))}` : ''}`
      + (s.rows ? ` · ${n(s.rows)} 行 / ${n(s.codes)} 只 / ${esc(s.from || '--')} → ${esc(s.to || '--')}` : '')
      + esc(stEstimateCoverage(s.quality));
  }

  renderQuantSummary(cfg);
  renderQuantProgress(cfg);
  const body = $('#stQuantBody');
  if (!body) return;
  if (!cfg.trainedAt) {
    body.innerHTML = '<div class="admin-empty">' + esc(cfg.reason || '还没有训练过。点击「训练模型」，按所选窗口进行样本外验证。') + '</div>';
    return;
  }
  const m = cfg.metrics || {};
  const cmp = cfg.compare || null;
  const live = cfg.live || null;
  const kv = (label, value) => `<div class="admin-kv${String(value).replace(/<[^>]*>/g,'').length>20?' st-long':''}"><span>${label}</span><b>${value}</b></div>`;
  const rows = [];
  rows.push(kv('上涨 AUC', `${stNumText2(m.auc)} <span class="muted small">（门槛 ≥ ${cfg.gate ? cfg.gate.minAuc : 0.55}）</span>`));
  rows.push(kv('Brier / 校准误差', `${stNumText2(m.brier)} / ${stPctText2(m.ece)}`));
  rows.push(kv('下跌 AUC / 校准误差', stNumText2(m.downAuc) + ' / ' + stPctText2(m.downEce)));
  rows.push(kv('验证日 / 剔除跨段标签', `${n(m.days)} 天 / ${n(m.purged)} 条`));
  rows.push(kv('涨 / 平 / 跌样本', ['up', 'flat', 'down'].map((k) => n(cfg.sample?.counts?.[k])).join(' / ')));
  rows.push(kv('三分类准确率', stPctText2(m.directionAccuracy)));
  rows.push(kv('样本外预测 / 折数', `${n(m.predictions)} 条 / ${n(m.folds)} 折`));
  if (m.reference && m.baseline) {
    rows.push(kv('准确率 · 15 因子 → 新版', `${stPctText2(m.reference.accuracy)} → ${stPctText2(m.directionAccuracy)}`));
    rows.push(kv('三分类 Brier · 频率 / 15 因子 / 新版',
      [m.baseline.multiBrier, m.reference.multiBrier, m.multiBrier].map(x => stNumText2(x, 4)).join(' / ')));
    rows.push(kv('相对频率基准的误差降幅', `${stPctText2(m.skill)} · ${n(m.improved)} / ${n(m.folds)} 段改善`));
  }
  if (m.fundPrior) {
    rows.push(kv('单基金频率基准 · Brier / 准确率',
      stNumText2(m.fundPrior.multiBrier, 4) + ' / ' + stPctText2(m.fundPrior.accuracy)));
  }
  if (m.q4) {
    rows.push(kv('上一版 → 本版 · 三分类准确率', stPctText2(m.q4.accuracy)+' → '+stPctText2(m.directionAccuracy)));
    rows.push(kv('上一版 → 本版 · Brier 越小越好', stNumText2(m.q4.multiBrier,4)+' → '+stNumText2(m.multiBrier,4)));
    const ci=m.accuracyInterval;
    if (ci) {
      const points=x=>(x*100).toFixed(2);
      rows.push(kv('准确率差值 · 按交易日配对',points(ci.delta)+' 个百分点，95% 区间 ['+points(ci.low)+', '+points(ci.high)+']'
        +(ci.low<=0 && ci.high>=0?'，改善尚不确定':'')));
    }
    rows.push(kv('波动校正覆盖',n(m.adjusted)+' / '+n(m.predictions)+' 条样本外预测'));
  }
  for (const [key,label] of [['q4','上一版'],['reference','15 因子'],['baseline','组合频率'],['fundPrior','单基金频率']]) {
    const v=m.paired?.[key];
    if (!v) continue;
    const note=v.low>0 ? '区间内均有改善' : v.high<0 ? '区间内误差更高' : '区间包含零，改善尚不确定';
    rows.push(kv('按日平均 Brier 降低量 · 对比'+label,
      stNumText2(v.delta,4)+' · 95% 区间 ['+stNumText2(v.low,4)+', '+stNumText2(v.high,4)+'] · '+note));
  }
  if (m.paired?.reference) {
    const v=m.paired.reference;
    rows.push(kv('区间计算',n(v.days)+' 个样本外交易日，每 '+n(v.block)+' 天一组，重复抽样 '+n(v.draws)+' 次'));
  }
  if (m.blend?.weights) {
    const weights = m.blend.weights.map(w => stPctText2(w, 0)).join(' / ');
    if (m.blend.conditionalWeight) {
      rows.push(kv('预测组合', '波动与方向分开估计 '+stPctText2(m.blend.conditionalWeight,0)+' · 基础模型 '+stPctText2(1-m.blend.conditionalWeight,0)));
      rows.push(kv('适用范围', '场内与场外分开校准，缺失波动数据或涨跌阈值不对称时仅用基础模型'));
    }
    rows.push(kv('基础权重 · 20 因子 / 15 因子 / 频率', weights));
    if (m.blend.priorMode==='pooled') {
      rows.push(kv('频率分量', '各基金单独估计，加入相当于 '+n(m.blend.priorWeight)+' 条样本的组合频率，减小小样本波动'));
    }
    rows.push(kv('权重选择', m.blend.method === 'nested' ? '训练内部前推验证 ' + n(m.blend.days) + ' 天' : '样本有限，使用频率基准'));
    if (m.blend.selection === 'paired-one-se') {
      rows.push(kv('内部验证误差 · 单基金频率 → 入选组合',
        stNumText2(m.blend.baseline, 4) + ' → ' + stNumText2(m.blend.selected, 4)));
      rows.push(kv('技术权重', m.blend.weights[2] === 1 ? (m.blend.conditionalWeight?'基础模型采用频率，另做波动校正':'本轮仅保留频率分量，持仓判断沿用原规则')
        : '与最低误差相差一个标准误以内时，选择技术权重更低的方案'));
    }
  }
  if (cmp) {
    const base = cmp.baseline || {};
    const qt = cmp.quant || {};
    const delta = (v) => (v === null || v === undefined ? '--' : `${v > 0 ? '+' : ''}${(Number(v) * 100).toFixed(1)} pp`);
    rows.push(kv('样本外对比区间', `${esc(cmp.from)} 至 ${esc(cmp.to)}`));
    rows.push(kv('可判定加减仓数', `${n(base.decided)} → ${n(qt.decided)}`));
    const thin=base.decided == null || qt.decided == null || base.decided<10 || qt.decided<10;
    const highlight=thin || cmp.hitRateDelta==null ? 'muted' : cmp.hitRateDelta>=0 ? 'ok' : 'bad';
    rows.push(kv('规则 → 量化（方向）', `${stPctText2(base.hitRate)} → ${stPctText2(qt.hitRate)} <span class="${highlight}">${delta(cmp.hitRateDelta)}${thin?' · 样本不足':''}</span>`));
    rows.push(kv('覆盖率（剔除集中度减仓）', `${stPctText2(base.coverageRate)} → ${stPctText2(qt.coverageRate)}`));
    rows.push(kv('方向命中率 × √覆盖率', `${stNumText2(base.objective)} → ${stNumText2(qt.objective)}`));
  }
  if (live && live.n) {
    rows.push(kv('本次训练后已验证的预测', `${n(live.n)} 条 · ${n(live.days)} 个交易日 · 缺净值 ${n(live.missing)} 条`));
    rows.push(kv('跟踪校准 · 上涨 / 下跌 ECE', `${stPctText2(live.ece)} / ${stPctText2(live.downEce)}`));
    rows.push(kv('跟踪误差 · 上涨 / 下跌 Brier', `${stNumText2(live.brier)} / ${stNumText2(live.downBrier)}`));
  }
  const windows = m.windows || [];
  const detail = !windows.length ? '' : `<h3 class="st-window-title">样本外验证 · 概率误差越小越好</h3>
    <table class="admin-table st-table st-windows st-probability"><thead><tr><th>验证区间</th><th>预测数</th><th>涨 / 跌 AUC</th><th>准确率</th><th>三分类 Brier · <br>频率 / 15 因子 / 新版</th></tr></thead>
    <tbody>${windows.map(w => `<tr>
      <td>${esc(w.from)} 至 ${esc(w.to)}<div class="t-sub">训练结果已知至 ${esc(w.knownBy || w.trainEnd || '--')}</div></td>
      <td>${n(w.n)}</td><td>${stNumText2(w.auc)} / ${stNumText2(w.downAuc)}</td>
      <td>${stPctText2(w.accuracy)}</td><td>${stNumText2(w.baseline?.multiBrier)} / ${stNumText2(w.reference?.multiBrier)} /
      <b class="${w.improved ? 'ok' : 'bad'}">${stNumText2(w.multiBrier)}</b></td></tr>`).join('')}</tbody></table>`;
  const funds = !m.funds?.length ? '' : `<details id="stFundValidation" class="quant-notes"><summary>逐只基金验证 · 共 ${n(m.funds.length)} 只</summary>
    <p class="admin-note">只看样本外预测。误差降幅为负表示该基金的模型误差更高，少量样本可能有较大波动。</p>
    <table class="admin-table st-table st-windows st-fund-results"><thead><tr><th>基金代码 / 验证区间</th><th>预测数</th><th>准确率</th><th>三分类 Brier · 单基金频率 → 新版</th><th>误差降幅</th></tr></thead>
    <tbody>${m.funds.map(f=>`<tr><td>${esc(f.code)}<div class="t-sub">${esc(f.from)} 至 ${esc(f.to)}</div></td>
      <td>${n(f.n)}</td><td>${stPctText2(f.accuracy)}</td><td>${stNumText2(f.prior,4)} → ${stNumText2(f.multiBrier,4)}</td>
      <td class="${f.skill>0?'ok':f.skill<0?'bad':''}">${stPctText2(f.skill)}</td></tr>`).join('')}</tbody></table></details>`;
  const actionDetail = !cmp?.windows?.length ? '' : `<h3 class="st-window-title">加减仓对照 · 纯规则 → 量化</h3>
    <p class="admin-note">仅统计有结果的方向建议。任一组不足 10 条时，不比较综合表现。集中度减仓单独计入风控。</p>
    ${cmp.quant?.decided === 0 && cmp.baseline?.decided > 0 ? '<p class="st-quant-reason">加入量化后没有可判定的加减仓建议，无法证明改善。请结合下方各段的覆盖率查看。</p>' : ''}
    <table class="admin-table st-table st-windows st-decisions"><thead><tr><th>验证区间</th><th>可判定建议</th><th>命中率</th><th>覆盖率</th><th>命中率 × √覆盖率</th></tr></thead>
    <tbody>${cmp.windows.map(w=>{
      const a=w.baseline,b=w.quant;
      return `<tr><td>${esc(w.from)} 至 ${esc(w.to)}</td>
      <td>${n(a.decided)} → ${n(b.decided)}</td><td>${stPctText2(a.hitRate)} → ${stPctText2(b.hitRate)}</td>
      <td>${stPctText2(a.coverageRate)} → ${stPctText2(b.coverageRate)}</td>
      <td>${Number.isFinite(w.objectiveDelta) ? stNumText2(a.objective)+' → '+stNumText2(b.objective) : '样本不足'}</td></tr>`;
    }).join('')}</tbody></table>`;
  const opened = new Set([...body.querySelectorAll('details[open]')].map(el => el.id));
  const metrics = m.predictions ? `<details class="quant-notes" id="stQuantMetrics">
      <summary>校准误差、权重与规则对照</summary><div class="admin-kv-list">${rows.join('')}</div>
    </details>` : '';
  body.innerHTML = `${quantCoverageNote(cfg)}${detail}${funds}${metrics}${actionDetail}`;
  for (const el of body.querySelectorAll('details')) el.open = opened.has(el.id);
  labelValidationRows(body);
}

function renderStrategyFactors(q) {
  const box = $('#stFactorBody');
  const meta = $('#stFactorMeta');
  if (!box) return;
  const list = (q && q.factors) || [];
  if (!list.length) {
    if (meta) meta.textContent = '训练后展示';
    box.innerHTML = '<div class="admin-empty">还没有因子诊断：训练一次后给出每个因子的 RankIC / ICIR</div>';
    return;
  }
  if (meta) meta.textContent = `${list.length} 个因子 · 按 |RankIC| 排序`;
  const sorted = list.slice().sort((a, b) => Math.abs(Number(b.ic) || 0) - Math.abs(Number(a.ic) || 0));
  const rows = sorted.map((f) => {
    const ic = stNum(f.ic);
    const cls = ic === null ? '' : ic > 0 ? 'st-up' : ic < 0 ? 'st-down' : '';
    return `<tr class="${f.selected ? '' : 'st-quant-off'}">
      <td><code>${esc(f.key)}</code><div class="t-sub">${esc(f.label || '')}</div></td>
      <td class="st-reason">${esc(f.desc || '')}</td>
      <td class="num ${cls}">${stNumText2(f.ic)}</td>
      <td class="num">${stNumText2(f.icir, 2)}</td>
      <td class="num">${n(f.days)}</td>
      <td>${f.selected ? '<span class="st-tag ok">|IC| ≥ 0.01</span>' : '<span class="st-tag skip">偏弱</span>'}</td>
    </tr>`;
  }).join('');
  box.innerHTML = `<table class="admin-table st-table">
    <thead><tr><th>因子</th><th>口径</th><th>RankIC</th><th>ICIR</th><th>有效天数</th><th>全期相关性</th></tr></thead>
    <tbody>${rows}</tbody></table>`;
  return undefined;
}

function renderStrategyQdii(q = {}) {
  const root = $('#stQdiiBody');
  if (!root) return;
  const status = $('#stQdiiMeta');
  status.textContent = q.running ? '采集中' : q.changed ? '持仓或阈值已变' : q.at ? fmtDateTime(q.at) : '等待首次验证';
  const facts = (name, value) => '<div><dt>' + esc(name) + '</dt><dd>' + esc(value) + '</dd></div>';
  const panel = (run, forward) => {
    if (!run) return '';
    const { history:h, actual:a, current:c } = run;
    const target = forward ? '下一交易日预测' : '待披露净值估算';
    const description = forward ? '预测决策日之后首个境内交易日的净值涨跌' : '估算上一交易日已收盘、尚未披露的净值涨跌';
    const intervals = h.windows.filter(w => w.n).map(w =>
      '<li>' + esc(w.from + ' 至 ' + w.to + ' · ' + w.n + ' 次') + '<br>命中 ' + stPctText2(w.accuracy) +
      '，基准 ' + stPctText2(w.baseline) + ' · Brier ' + stNumText2(w.brier) + '</li>').join('');
    const recent = (a.recent || []).map(e => {
      const direction = ['跌','平','涨'][e.predicted];
      const mark = e.predicted === e.label ? '命中' : '未命中';
      return '<li>' + esc(fmtDateTime(e.at) + ' 留存 · ' + (e.qualified ? '' : '观察 ') + direction) +
        '<br>' + esc(e.target) + ' 正式 ' + stPctHtml(e.y) + ' · ' + mark +
        '<br>首次取得 ' + esc(fmtDateTime(e.firstSeen)) + '</li>';
    }).join('');
    const range = c?.errorBand ? '<small>历史误差带 ' + stPctHtml(c.expected-c.errorBand.radius) +
      ' 至 ' + stPctHtml(c.expected+c.errorBand.radius) + ' · 参考 ' + c.errorBand.n + ' 次</small>' : '';
    const current = c ? '<div class="qdii-current"><span>' + esc(c.target || (c.date + ' 之后首个交易日')) +
      '</span><b>' + stPctHtml(c.expected) + '</b><span>涨 ' + stPctText2(c.probs[2]) +
      ' · 平 ' + stPctText2(c.probs[1]) + ' · 跌 ' + stPctText2(c.probs[0]) + '</span>' + range + '<small>' +
      esc(fmtDateTime(c.at) + ' 留存 · 参考行情截至 ' + c.through) + '</small></div>' :
      '<p class="qdii-empty">' + esc(run.note) + '</p>';
    return '<section><h4>' + target + ' <span class="st-tag ' + (h.passed ? 'ok' : 'skip') + '">' +
      (h.passed ? '通过历史对照' : '仅观察') + '</span></h4><p class="muted">' + description + '</p>' +
      current + '<dl>' + facts('历史回放', h.n + ' 次') +
      facts('命中率 / 频率基准', stPctText2(h.accuracy) + ' / ' + stPctText2(h.baseline)) +
      facts('留存实测', a.n ? a.n + ' 次 · 命中 ' + stPctText2(a.accuracy) : '暂无已核对记录') +
      facts('待核对 / 排除', a.open + ' / ' + a.excluded) +
      (a.lastExcluded ? facts('最近排除原因', a.lastExcluded) : '') + '</dl>' +
      '<details class="quant-notes"><summary>分段验证与误差</summary>' +
      (h.reasons.length ? '<p>' + esc(h.reasons.join('，')) + '</p>' : '') + '<dl>' +
      facts('Brier / 频率基准', stNumText2(h.brier) + ' / ' + stNumText2(h.baselineBrier)) +
      (forward ? facts('平均绝对误差', stNumText2(h.mae) + ' 个百分点') :
        facts('绝对误差 / 指数代理', stNumText2(h.mae) + ' / ' + stNumText2(h.proxyMae)) +
        facts('指数代理命中率', stPctText2(h.proxyAccuracy))) +
      (h.errorBand ? facts('历史误差带覆盖', stPctText2(h.errorBand.coverage) + ' · ' + h.errorBand.n + ' 次') +
        facts('误差带平均宽度', stNumText2(h.errorBand.meanWidth) + ' 个百分点') : '') +
      (a.errorBand ? facts('实测误差带覆盖', stPctText2(a.errorBand.coverage) + ' · ' + a.errorBand.n + ' 次') : '') +
      facts('行情不齐 / 缺净值', h.skipped.quote + ' / ' + h.skipped.nav) +
      facts('过早披露 / 训练起步', h.skipped.early + ' / ' + h.skipped.cold) +
      (a.n ? facts('实测 Brier / 频率基准', stNumText2(a.brier) + ' / ' + stNumText2(a.baselineBrier)) : '') +
      '</dl><ol>' + intervals + '</ol></details>' + (recent ? '<details class="quant-notes"><summary>最近实测明细</summary><ol>' + recent + '</ol></details>' : '') + '</section>';
  };
  const items = (q.items || []).map(item => {
    const heading = '<h3>' + esc(item.name || item.code) + ' <small>' + esc(item.code) + '</small></h3>';
    if (item.reason) return '<div class="qdii-item">' + heading + '<p>' + esc(item.reason) + '</p></div>';
    const hint = [item.group, item.currency + (item.hedged ? ' · 对冲' : ''), '最新净值日 ' + (item.navDate || '未知')];
    if (item.sessionProof?.day===item.session && item.sessionProof?.quoteAt)
      hint.push('备用上证日线与实时报价核对 ' + fmtDateTime(item.sessionProof.quoteAt));
    if (item.at && item.at!==q.at) hint.push('上批验证 ' + fmtDateTime(item.at));
    if (item.bands) hint.push('涨跌阈值 +' + item.bands.addBand + '% / −' + item.bands.cutBand + '%');
    return '<div class="qdii-item">' + heading + '<p class="muted">' + esc(hint.join(' · ')) +
      '</p><p class="muted">参考 ' + esc(item.markets.join('、')) +
      '</p><div class="qdii-runs">' + panel(item.pendingNav,false) + panel(item.nextNav,true) + '</div></div>';
  });
  if (q.missing) items.push('<p>有 ' + esc(String(q.missing)) + ' 只场外基金资料缺失，暂无法完整识别。</p>');
  if (q.limited) items.push('<p>本轮另有 ' + esc(String(q.limited)) + ' 只场外持仓待核对，再次验证将从下一批继续。</p>');
  const empty = q.changed ? '请按当前持仓和涨跌阈值重新验证。' : q.at ? '当前未识别到场外 QDII 持仓。' : '运行验证后可查看主账号持有的场外 QDII。';
  root.innerHTML = items.join('') || '<div class="admin-empty">' + empty + '</div>';
}

async function trainStrategyQdii() {
  const button = $('#stQdiiTrain');
  button.disabled = true;
  button.textContent = '正在验证…';
  try {
    const data = await apiPost('/api/admin/strategy/qdii/train', { confirm:true }, 180000);
    if (!data.ok) throw new Error(data.reason || '验证未完成');
    renderStrategyQdii(data.qdii);
    toast(data.qdii.limited ? '本批完成，可继续验证下一批' : data.qdii.partial ? '部分基金数据不齐，已标出缺口' : 'QDII 验证完成', data.qdii.partial ? 'warn' : 'ok');
  } catch (err) {
    toast('QDII 验证失败，' + err.message, 'err', 8000);
  } finally { button.disabled = false; button.textContent = '验证 QDII'; }
}

async function stQuantTrain() {
  const btn = $('#stQuantTrain');
  if (!btn) return;
  const days = Math.max(60, Math.min(180, Math.trunc(Number($('#stQuantDays').value) || 120)));
  if (!window.confirm(`将用最近 ${days} 个交易日训练，约需 20~60 秒。新模型验证不达标时，后续推送将只使用规则。开始训练吗？`)) return;
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '训练中（约 20~60 秒）…';
  try {
    const data = await apiPost('/api/admin/strategy/quant/train', { confirm: true, days, refresh: true }, 180000);
    if (data.ok === false) throw new Error(data.message || data.reason || '训练未完成');
    if (data.usable) {
      toast(`训练完成：样本外 AUC ${stNumText2(data.metrics && data.metrics.auc)}，可以打开量化开关试用`, 'ok', 8000);
    } else {
      toast(`训练完成但未达标：${data.reason || '样本外指标不足'}`, 'warn', 9000);
    }
    await loadStrategy();
  } catch (err) {
    toast(`训练失败：${err.message}`, 'err', 8000);
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
}

async function stQuantSave() {
  const btn = $('#stQuantSave');
  if (!btn) return;
  btn.disabled = true;
  try {
    const rules = {
      quantWeight: Number($('#ruleQuantWeight').value),
      quantAddProb: Number($('#ruleQuantAddProb').value),
      quantCutProb: Number($('#ruleQuantCutProb').value),
      quantVeto: String($('#ruleQuantVeto').value || 'soft'),
    };
    const enabled = $('#stQuantEnabled').checked;
    const autoTrain = $('#stQuantAutoTrain').checked;
    const days = Number($('#stQuantDays').value) || 120;
    await apiPost('/api/admin/strategy/config', { rules }, 30000);
    const res = await apiPost('/api/admin/strategy/quant/config', { enabled, autoTrain, days }, 30000);
    const q = (res && res.quant) || {};
    if (enabled && !q.usable) {
      toast('已保存。模型尚未达标，继续使用规则。' + (autoTrain ? '系统将自动检查正式样本。' : '可手动训练。'), 'warn', 9000);
    } else {
      toast(`量化已${enabled ? '开启' : '关闭'}${enabled && autoTrain ? '，每日检查样本并保留每周重训' : ''}${enabled ? `（β ${rules.quantWeight}）` : ''}`, 'ok', 6000);
    }
    await loadStrategy();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err', 8000);
  } finally {
    btn.disabled = false;
  }
}

function renderStrategyTune(data) {  const cfg = data.autoTune || {};
  const enabled = $('#stTuneEnabled');
  if (enabled) enabled.value = cfg.enabled === false ? '0' : '1';
  if ($('#stTuneMinSamples')) $('#stTuneMinSamples').value = cfg.minSamples === undefined ? 5 : cfg.minSamples;
  if ($('#stTuneMinHit')) $('#stTuneMinHit').value = cfg.minHitRate === undefined ? 0.5 : cfg.minHitRate;
  if ($('#stTuneStep')) $('#stTuneStep').value = cfg.step === undefined ? 5 : cfg.step;

  const tunes = data.tunes || [];
  const last = tunes[0];
  $('#stTuneMeta').textContent = cfg.enabled === false
    ? '已关闭，只给建议'
    : last
      ? `最近一次：${esc(last.date)}${last.trigger === 'manual' ? '（手动运行）' : '（自动）'}${last.rolledBackAt ? ' · 已回滚' : ''}`
      : '开启，等样本凑够就开始自动调';

  $('#stTuneHistory').innerHTML = tunes.length
    ? tunes.map((t) => {
      const changes = (t.changes || []).map((c) => `${esc(c.field)} ${esc(c.from)} → ${esc(c.to)}（命中 ${(Number(c.hitRate) * 100).toFixed(0)}%，${n(c.samples)} 条样本）`).join('；');
      const rolled = t.rolledBackAt ? ' <span class="st-tag skip">已回滚</span>' : '';
      return `<li class="st-sug ${t.trigger === 'manual' ? 'info' : 'ok'}">${esc(fmtDateTime(t.at))}${t.trigger === 'manual' ? '（手动）' : ''}${rolled} · ${changes || '无变更'}</li>`;
    }).join('')
    : '<li class="admin-empty">还没有自动调参记录</li>';
}

function renderStrategy(data) {
  state.strategy = data;
  state.strategyTips = new Map(); // 每次重渲染都重建 tooltip 索引，避免旧 key 残留
  renderStrategyToday(data);
  renderStrategyStats(data);
  renderStrategyPaperReview(data.paperReview);
  renderStrategySuggestions(data);
  renderStrategyParams(data);
  renderStrategyTune(data);
  renderStrategyBackfill(data);
  renderStrategyCheck(state.strategyCheck);
  renderStrategyQuant(data.quant);
  renderStrategyQdii(data.qdii || {});
  renderStrategyFactors(data.quant);
  renderStrategyHistory(data);
}

async function loadStrategy() {
  try {
    const query = new URLSearchParams({
      limit: '150',
      source: state.strategySource || 'all',
    });
    const data = await api(`/api/admin/strategy?${query.toString()}`, 40000);
    renderStrategy(data);
  } catch (err) {
    $('#stToday').innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
    $('#stNote').textContent = err.message;
  }
}

async function stRecord(force) {
  const btn = force ? $('#stReRecord') : $('#stRecord');
  btn.disabled = true;
  try {
    const res = await apiPost('/api/admin/strategy/record', { force }, 60000);
    if (res.recorded) {
      const c = res.counts || {};
      toast(`已记录 ${res.date}：加 ${n(c.add)} 减 ${n(c.cut)} 不变 ${n(c.hold)}`, 'ok');
    } else {
      toast('今天已经记录过了，需要更新请点「覆盖重记」', 'warn');
    }
    await loadStrategy();
  } catch (err) {
    toast(`记录失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function stEvaluate() {
  const btn = $('#stEvaluate');
  btn.disabled = true;
  try {
    const res = await apiPost('/api/admin/strategy/evaluate', {}, 60000);
    toast(res.evaluated > 0 ? `补评价完成，新评价 ${res.evaluated} 天` : '暂时没有可评价的记录（次日净值还没出）', res.evaluated > 0 ? 'ok' : 'info');
    await loadStrategy();
  } catch (err) {
    toast(`评价失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function stCollectParams() {
  const rules = {};
  const bands = {};
  for (const [id, key] of ST_RULE_FIELDS) {
    const el = $(`#${id}`);
    if (el) rules[key] = Number(el.value);
  }
  // 否决模式是枚举字符串，不能走 Number()
  const veto = $('#ruleQuantVeto');
  if (veto) rules.quantVeto = String(veto.value || 'soft');
  for (const [id, key] of ST_BAND_FIELDS) {
    const el = $(`#${id}`);
    if (el) bands[key] = Number(el.value);
  }
  return { rules, bands };
}

async function stSave() {
  const btn = $('#stSave');
  btn.disabled = true;
  try {
    const res = await apiPost('/api/admin/strategy/config', stCollectParams(), 30000);
    renderStrategyParams({ rules: res.rules, bands: res.bands });
    toast('参数已保存，推送与记录立即生效', 'ok');
    await loadStrategy();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function stReset() {
  for (const [id, key] of ST_RULE_FIELDS) {
    const el = $(`#${id}`);
    if (el) el.value = ST_DEFAULT_RULES[key];
  }
  for (const [id, key] of ST_BAND_FIELDS) {
    const el = $(`#${id}`);
    if (el) el.value = ST_DEFAULT_BANDS[key];
  }
  toast('已填入默认值，记得点「保存参数」', 'info');
}

async function stTuneSave() {
  const btn = $('#stTuneSave');
  btn.disabled = true;
  try {
    const autoTune = {
      enabled: $('#stTuneEnabled').value === '1',
      minSamples: Number($('#stTuneMinSamples').value),
      minHitRate: Number($('#stTuneMinHit').value),
      step: Number($('#stTuneStep').value),
    };
    const res = await apiPost('/api/admin/strategy/auto-tune', { autoTune }, 30000);
    toast(`自动调参已${res.autoTune.enabled ? '开启' : '关闭'}`, 'ok');
    await loadStrategy();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function stTuneRun() {
  const btn = $('#stTuneRun');
  btn.disabled = true;
  try {
    const res = await apiPost('/api/admin/strategy/auto-tune', { run: true, force: true }, 60000);
    if (res.tuned) {
      const list = res.tune.changes.map((c) => `${c.field} ${c.from}→${c.to}`).join('，');
      toast(`已自动调参：${list}`, 'ok');
    } else {
      const reason = res.message || ({ 'holdings-changed': '持仓发生变化，请重新验证', 'settings-changed': '策略参数发生变化，请重新验证',
        'no-improvement': '没有候选通过分段验证' })[res.reason];
      toast('本次没有调整，' + (reason || '样本不足或暂时无法验证') + stEstimateCoverage(res.search?.sample?.quality), 'info');
    }
    await loadStrategy();
  } catch (err) {
    toast(`运行失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function stTuneRollback() {
  if (!window.confirm('把上一次自动调参改掉的评分门槛改回去？')) return;
  const btn = $('#stTuneRollback');
  btn.disabled = true;
  try {
    const res = await apiPost('/api/admin/strategy/rollback', {}, 30000);
    if (res.ok) toast('已回滚上一次自动调参', 'ok');
    else toast(res.reason === 'no-tune-history' ? '没有可回滚的调参记录' : '回滚失败', 'warn');
    await loadStrategy();
  } catch (err) {
    toast(`回滚失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function bindStrategy() {
  $('#stRefresh').addEventListener('click', () => loadStrategy());
  $('#stPaperSave')?.addEventListener('click', stPaperSave);
  $('#stRecord').addEventListener('click', () => stRecord(false));
  $('#stReRecord').addEventListener('click', () => {
    if (window.confirm('用今天各持仓基金的 15:00 当日估值重新评估并覆盖今天的记录？不会使用已公布的真实净值。已经做过的次日评价不受影响。')) stRecord(true);
  });
  $('#stEvaluate').addEventListener('click', stEvaluate);
  $('#stSave').addEventListener('click', stSave);
  $('#stReset').addEventListener('click', stReset);
  $('#stTuneSave').addEventListener('click', stTuneSave);
  $('#stTuneRun').addEventListener('click', stTuneRun);
  $('#stTuneRollback').addEventListener('click', stTuneRollback);
  const bfBtn = $('#stBackfillRun');
  if (bfBtn) bfBtn.addEventListener('click', stBackfill);
  const checkBtn = $('#stCheckRun');
  if (checkBtn) checkBtn.addEventListener('click', stCheckRun);
  const checkApply = $('#stCheckApply');
  if (checkApply) checkApply.addEventListener('click', stCheckApply);
  // 历史记录来源切换：实盘 / 回测 / 全部（回测记录多，方便对照）
  $$('#stHistorySource [data-st-source]').forEach((btn) => btn.addEventListener('click', () => {
    state.strategySource = btn.dataset.stSource || 'all';
    $$('#stHistorySource [data-st-source]').forEach((b) => b.classList.toggle('is-active', b === btn));
    loadStrategy();
  }));
  const moreToggle = $('#stMoreToggle');
  if (moreToggle) moreToggle.addEventListener('click', stToggleMore);
  // v2.23.0 量化增强
  $('#stQdiiTrain')?.addEventListener('click', trainStrategyQdii);
  const qTrain = $('#stQuantTrain');
  if (qTrain) qTrain.addEventListener('click', stQuantTrain);
  const qSave = $('#stQuantSave');
  if (qSave) qSave.addEventListener('click', stQuantSave);
  // 明细展开/收起（列表是动态渲染的，用事件委托）
  $('#stHistory').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-st-toggle]');
    if (!btn) return;
    const date = btn.getAttribute('data-st-toggle');
    const body = $('[data-st-body="' + date + '"]');
    if (body) body.hidden = !body.hidden;
  });
}

/* ---------------- 模拟交易（v2.9.0） ----------------
   管理员可以：改全局初始资金、把用户排除出排行榜（黑名单）、
   查看任意用户的模拟持仓、按指定初始资金重置某个账户。
   --------------------------------------------------- */

// 自动交易只操作当前管理员。轮询结果不得覆盖表单草稿，也不得覆盖刚刚完成的暂停操作。
const quantPath = '/api/admin/paper/quant';
let quantData = null;
let quantSeq = 0;
let quantChanging = false;
const quantMoney = v => v == null ? '—' : Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const quantPnl = v => '<strong class="' + (v > 0 ? 'tone-up' : v < 0 ? 'tone-down' : '') + '">' + (v > 0 ? '+' : '') + quantMoney(v) + '</strong>';

function quantTable(headers, rows, empty) {
  if (!rows.length) return '<div class="admin-empty">' + empty + '</div>';
  return '<table class="admin-table"><thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('')
    + '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map((cell, i) =>
      '<td data-label="' + headers[i] + '">' + cell + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
}

const quantEngine = () => $('#quantEngineTrend').checked ? 'trend' : $('#quantEngineBreadth').checked ? 'breadth' : $('#quantEngineMulti').checked ? 'multi' : $('#quantEngineAdaptive').checked ? 'adaptive' : 'rules';
const quantMulti = key => ['multi','breadth','trend'].includes(key);
const quantAdaptive = () => quantEngine() !== 'rules';
const quantEngineName = key => key === 'trend' ? '多周期量化 · 趋势版' : key === 'breadth' ? '多周期量化 · 增强版' : key === 'multi' ? '多周期量化' : key === 'adaptive' ? '自适应量化' : '技术评分';
const quantVersionEngine = m => m?.version === 'stock-trend-4' ? 'trend' : m?.version === 'stock-breadth-3' ? 'breadth' : m?.panel ? 'multi' : 'adaptive';
const quantPct = value => Number.isFinite(value) ? Number(value).toFixed(2) + '%' : '—';
const quantRate = value => Number.isFinite(value) ? quantPct(100 * value) : '—';

function quantPrediction(p, item = {}) {
  if (!p?.ready) return esc(p?.reason || '—');
  const q = p.quality;
  const c = p.cycle;
  const b = p.breadth;
  const details = [
    q.passed ? '近期验证通过' : q.reason,
    b && '近 10 日指数上涨 ' + b.rising + ' 天，' + b.above + '/' + b.n + ' 只高于 20 日均线，有效信号 ' + b.n + '/' + b.size + ' 只',
    b && (b.sufficient ? '广度对上涨概率的修正 ' + (100*b.effect).toFixed(2) + ' 个百分点' : '广度样本不足，暂停广度修正和完整预算开仓'),
    b && !p.trend && '谨慎档要求上涨概率至少为 47.5%，验证通过才微调谨慎档排序',
    p.trend && (p.trend.rising ? '上升期' : '其他行情') + '，指数 20 日涨跌 ' + quantPct(p.trend.r20)
      + '，个股近 5 日 / 60 日平均量比 ' + Number(p.trend.relative).toFixed(2),
    p.trend && '增强版看涨概率 ' + quantRate(p.trend.anchor) + '，趋势修正 ' + (100*p.trend.effect).toFixed(2)
      + ' 个百分点。修正值在概率截断前计算，实际开仓另受广度及风险预算约束。',
    c && !b && (q.passed ? '短期信号参与排序，修正 ' + c.tilt + ' 分' : '短期信号未参与排序，中期条件仍可触发交易'),
    c && '指数偏离 20 / 60 日均线 ' + quantPct(p.market.ma20) + ' / ' + quantPct(p.market.ma60)
      + (b ? '' : p.market.active ? '，趋势允许' : '，暂停开仓'),
    c && '个股 20 / 60 / 120 日涨跌 ' + [c.r20, c.r60, c.r120].map(quantPct).join(' / '),
    c && '十日情景空间 ' + quantPct(c.room) + '，趋势项 ' + quantPct(c.trend) + '，相对落后项 ' + quantPct(c.catchUp)
      + '。按波动封顶，仅供成本筛选。',
    c && '一日预期涨跌 ' + quantPct(p.expected) + '，不用于判断十日收益',
    '训练 ' + p.samples + ' 次，结果截至 ' + p.through,
    p.calibration && '校准 ' + p.calibration.n + ' 次，方向权重 ' + quantRate(p.calibration.direction)
      + '，收益权重 ' + quantRate(p.calibration.returns),
    '验证 ' + q.n + ' 次，命中 ' + quantRate(q.accuracy) + '，基准 ' + quantRate(q.baseline),
    q.n && 'Brier ' + Number(q.brier).toFixed(4) + '，基准 ' + Number(q.baseBrier).toFixed(4),
    '日波动 ' + quantPct(p.volPct) + (item.budgetPct != null ? '，预算上限 ' + quantPct(item.budgetPct) : ''),
    item.costPct != null && '往返成本 ' + quantPct(item.costPct) + (c ? '，扣费后情景空间 ' + quantPct(c.room - item.costPct)
      : '，净预期 ' + quantPct(p.expected - item.costPct)),
    '沪深 300 ' + quantPct(p.market.pct) + (p.market.stress ? '，急跌限制开仓' : ''),
    p.marketAt && '指数报价 ' + fmtClock(p.marketAt) + ' · ' + p.marketSource,
    ...(p.calibration?.returns === 0 ? ['校准后收益权重为零，本次不采用因子收益预测。']
      : [c ? '上涨概率的主要贡献（百分点）' : '预期涨跌幅的主要贡献（百分点）',
        ...(p.drivers || []).map(d => d.name + ' ' + (d.effect > 0 ? '+' : '') + Number(d.effect).toFixed(3))]),
  ];
  return '<details class="quant-prediction"><summary>上涨概率 ' + quantRate(p.up)
    + (c ? ' · 十日情景 ' + quantPct(c.room) : ' · 预期 ' + quantPct(p.expected))
    + '<small class="' + (q.passed ? 'quant-pass' : 'quant-block') + '">' + (c ? '短期' : '') + (q.passed ? '验证通过' : '验证未通过')
    + ' · 查看依据</small></summary>' + details.filter(Boolean).map(x => '<div>' + esc(x) + '</div>').join('') + '</details>';
}

function quantAccuracyTable(m) {
  const number = value => Number.isFinite(value) ? value.toFixed(4) : '—';
  const frequency = quantTable(['预测范围', '核对次数', '方向命中', '基准命中', 'Brier', '基准 Brier', '平均绝对误差（百分点）'],
    [['全部预测', m.all], ['当时验证通过', m.passed]].map(([label, x]) =>
      [label, Number(x.n), quantRate(x.accuracy), quantRate(x.baseline), number(x.brier), number(x.baseBrier), number(x.mae)]));
  if (!m.comparison) return frequency;
  const uncertainty = m.uncertainty;
  const points = v => (v > 0 ? '+' : '') + (100 * v).toFixed(2);
  const interval = v => {
    if (!Number.isFinite(v?.delta)) return '—';
    const range = Number.isFinite(v.low) && Number.isFinite(v.high)
      ? points(v.low) + ' 至 ' + points(v.high) : '样本不足';
    return points(v.delta) + '<small>' + range + ' · ' + Number(v.days) + ' 日</small>';
  };
  const matched = quantTable(['同股同时点', '共同样本', '模型命中', '评分命中', '只模型正确', '只评分正确',
    ...(uncertainty ? ['命中率差（百分点）'] : [])],
    [['全部预测', 'all'], ['当时验证通过', 'passed']].map(([label, key]) => {
      const x = m.comparison[key];
      return [label, Number(x.n), quantRate(x.modelHits / x.n), quantRate(x.ruleHits / x.n), Number(x.modelOnly),
        Number(x.ruleOnly), ...(uncertainty ? [interval(uncertainty[key])] : [])];
    }));
  const note = uncertainty ? '<p class="admin-note">命中率差为模型减去技术评分。有共同判断的日期至少 '
    + Number(uncertainty.minDays) + ' 天时，按连续 ' + Number(uncertainty.block)
    + ' 个核对日成组抽样，估计 95% 区间。区间包含零时，尚难判断哪种方法更准。</p>' : '';
  const p = m.panel;
  const current = quantVersionEngine(m);
  const before = current === 'trend' ? 'breadth' : current === 'breadth' ? 'multi' : 'adaptive';
  const commonModel = p?.commonModel;
  const flat = commonModel?.n ? (commonModel.n - commonModel.up) / commonModel.n : null;
  const common = !p ? '' : '<h4>同一股票、同一时点的方向命中率</h4>'
    + '<p class="admin-note">三方共同判断只统计技术评分也给出方向的样本。双模型对照包含技术评分观望的样本。平衡准确率对上涨和未涨两类的命中率取平均，减少行情单边偏向的影响。</p>'
    + (flat == null ? '' : '<p class="quant-scope">在三方共同样本中，始终判断未涨的命中率为 ' + quantRate(flat)
      + '，始终判断上涨为 ' + quantRate(1-flat) + '。' + (commonModel.accuracy <= Math.max(flat,1-flat)
        ? '多周期方向命中率未超过样本中的多数方向。' : '') + '这是事后统计，不能作为事前预测。</p>')
    + quantTable(['样本范围', '决策方式', '核对次数', '方向命中', '平衡准确率', '看涨后上涨', '上涨识别率', '未涨识别率', 'Brier'],
      [['三方共同', current, p.commonModel], ['三方共同', before, p.commonPrevious], ['三方共同', 'rules', p.commonScore],
        ['双模型', current, p.model], ['双模型', before, p.previous]].map(([type,key,x]) =>
        [type, quantEngineName(key), Number(x.n), quantRate(x.accuracy), quantRate(x.balanced),
          quantRate(x.hitUp / x.predictedUp) + '<small>看涨 ' + Number(x.predictedUp) + ' 次</small>',
          quantRate(x.hitUp / x.up), quantRate(x.hitOther / (x.n - x.up)), number(x.brier)]))
    + '<p class="admin-note">看涨后上涨表示看涨判断中实际上涨的比例。上涨识别率表示实际上涨的样本中提前看涨的比例，未涨识别率同理，平盘计入未涨。看涨次数减少可能提高命中率，也可能漏掉更多上涨。</p>';
  const paired = !m.panelIntervals ? '' : '<p class="admin-note">以下只用三方共同样本。按连续 5 个核对日分组重采样，命中率差的 95% 区间包含零时，无法确认方向优势。</p>'
    + quantTable(['三方共同样本','命中率差（百分点）','结论'], [[quantEngineName(before),m.panelIntervals.previous],['技术评分',m.panelIntervals.control]]
      .map(([name,x]) => [quantEngineName(current) + ' − ' + name, interval(x), !Number.isFinite(x?.low) ? '核对日数不足'
        : x.low > 0 ? '本期多周期较高' : x.high < 0 ? '本期多周期较低' : '区间包含零']));
  const forwardPhase = Number.isInteger(m.regimes?.unclassified);
  const regimes = !m.regimes ? '' : '<h4>上升期能判断对多少次</h4>'
    + '<p class="admin-note">信号时沪深 300 同时高于 20 日均线和 20 个交易日前的收盘价，记作上升期。'
    + (forwardPhase ? '按每股当天首次有效预测，核对趋势版、增强版与技术评分三方共同样本。' : '只核对四种策略同时给出方向的样本。')
    + '预测目标是次日开盘至再下一日开盘。技术评分观望时不计入。</p>'
    + quantTable(['信号环境','决策方式','共同样本','方向命中','看涨后上涨','上涨识别率','平衡准确率','概率误差 Brier'],
      [['上升期',m.regimes.rising],['其他行情',m.regimes.other]].flatMap(([label,v]) =>
        [['trend',v.commonModel],['breadth',v.commonPrevious],...(forwardPhase ? [] : [['multi',v.commonOriginal]]),['rules',v.commonScore]]
          .map(([key,x]) => [label,quantEngineName(key),Number(x.n),quantRate(x.accuracy),
            quantRate(x.hitUp / x.predictedUp) + '<small>命中 ' + Number(x.hitUp) + ' / 看涨 ' + Number(x.predictedUp) + '</small>',
            quantRate(x.hitUp / x.up) + '<small>实际上涨 ' + Number(x.up) + ' 次</small>',quantRate(x.balanced),number(x.brier)])))
    + (forwardPhase ? '<p class="admin-note">按首次信号分组。'
      + [['上升期',m.regimes.rising],['其他行情',m.regimes.other]].map(([name,v]) =>
        name+'已核对 '+Number(v.days)+' 个信号日，待核对 '+Number(v.pending)+' 次，无法核对 '+Number(v.excluded)+' 次。').join('')
      + (m.regimes.unclassified ? '另有 '+Number(m.regimes.unclassified)+' 条共同样本缺少当时的环境标签，仅计入总体。' : '')
      + '样本较少时，命中率可能大幅波动。</p>'
      : '<p class="admin-note">上升期方向命中率差的 95% 区间（趋势版减增强版，百分点）为 '
      + interval(m.regimes.rising.intervals.previous) + '。区间包含零时，不能确认优势。</p>');
  return regimes + common + paired + (p ? '<h4>本模型全部预测与验证通过的样本</h4>' : '') + frequency
    + '<p class="admin-note">与技术评分对比时，达到买入线视为看涨，低于或等于卖出线视为未涨。两线之间的观望不计入共同样本。这里仅比较方向，实际交易还受持仓和风控影响。</p>' + matched + note;
}

function quantReadRules() {
  const form = $('#quantRules');
  const adaptive = quantAdaptive();
  quantFloorPreview();
  if (!form.reportValidity() || (adaptive && !$('#quantModelInputs').reportValidity())) return null;
  const values = node => Object.fromEntries([...node.elements].filter(f => f.name !== 'minExposurePct' || quantEngine() === 'trend')
    .map(f => [f.name, f.valueAsNumber]));
  return { ...values(form), ...(adaptive ? { engine: quantEngine(), ...values($('#quantModelInputs')) } : {}) };
}

function quantSelectEngine(rules, observe = false) {
  const adaptive = rules.engine === 'adaptive' || quantMulti(rules.engine);
  $(rules.engine === 'trend' ? '#quantEngineTrend' : rules.engine === 'breadth' ? '#quantEngineBreadth' : rules.engine === 'multi' ? '#quantEngineMulti' : adaptive ? '#quantEngineAdaptive' : '#quantEngineRules').checked = true;
  $('#quantWithImpact').checked = ['breadth','trend'].includes(rules.engine);
  for (const field of $('#quantModelInputs').elements) {
    field.value = rules[field.name] ?? quantData.adaptiveDefaults?.[field.name] ?? 10;
  }
  if (observe && adaptive) $('#quantObserve').checked = true;
}

function quantModelView() {
  if (!quantData) return;
  const d = quantData, m = d.model, adaptive = quantAdaptive();
  const multi = quantMulti(quantEngine()), enhanced = quantEngine() === 'breadth', trend = quantEngine() === 'trend';
  const expanded = trend && d.trendUniverse;
  $('#quantScope').textContent = d.username + ' 的模拟盘 · ' + (expanded
    ? '盘前入选 100 只与自选沪深 A 股一起参与模拟交易。落选后仍跟踪入选时自动买入的仓位。'
    : '仅管理本账号自选中的沪深 A 股，包含已有和手动买入的持仓。') + '不会触发跟单或实盘委托。';
  $('#quantToggle').disabled=!d.writable||(!d.enabled&&!d.eligible&&!expanded);
  $('#quantEngines').disabled = d.enabled || !d.writable;
  $('#quantAdaptivePanel').hidden = !adaptive;
  $('#quantModelTitle').textContent = quantEngineName(quantEngine());
  $('#quantAdaptiveNotes').hidden = multi;
  $('#quantMultiNotes').hidden = !multi || enhanced || trend;
  $('#quantTrendNotes').hidden = !trend;
  $('#quantBreadthNotes').hidden = !enhanced;
  for (const f of $('#quantModelInputs').elements) f.disabled = d.enabled || !d.writable || !adaptive;
  $('#quantBuyLabel').textContent = adaptive ? '对照组买入评分 ≥' : '买入评分 ≥';
  $('#quantSellLabel').textContent = adaptive ? '对照组卖出评分 ≤' : '卖出评分 ≤';
  $('#quantTuneSetting').hidden = adaptive;
  $('#quantLastTune').hidden = adaptive;
  $('#quantRuleLabNote').hidden = adaptive;
  $('#quantModelLabNote').hidden = !adaptive;
  $('#quantOptimize').hidden = adaptive;
  $('#quantFive').hidden = $('#quantFive').disabled = !adaptive;
  if (!adaptive && $('#quantPeriod').value === '5m') $('#quantPeriod').value = '120';
  $('#quantLabTitle').textContent = trend ? '四种策略同区间回测' : multi ? '三种策略同区间回测' : adaptive ? '历史回测与规则对比' : '历史回测与自动调参';
  $('#quantRun').textContent = adaptive ? '回测并对比' : '回测当前参数';
  $('#quantRun').classList.toggle('primary', adaptive);
  const observe = $('#quantObserve').checked;
  $('#quantAutoTune').disabled = d.enabled || !d.writable || observe || adaptive;
  if (adaptive || observe) $('#quantAutoTune').checked = false;
  $('#quantRebase').hidden = d.enabled || !d.risk?.haltedAt || observe;
  if (observe) $('#quantResetRisk').checked = false;
  if (!d.enabled) $('#quantToggle').textContent = observe ? '启动观察' : '启动模拟交易';
  updateTuneScope();
  if (adaptive) {
    const intro = trend ? '对比增强版、原多周期和技术评分。普通开仓可依中期信号，最低仓位补仓必须通过短期检验。'
      : enhanced ? '对比原多周期与技术评分。按指数与自选股走势分档，短期验证未通过仍可能开仓。'
      : multi ? '中期信号决定买卖，短期验证只影响排序。验证未通过仍可能开仓。' : '';
    const cap = multi && d.enabled && m?.allocation ? ' 当前单股预算按 ' + quantRate(m.allocation.factor)
      + ' 折算，买入后总仓位上限 ' + quantPct(m.allocation.cap) + (m.allocation.defensive ? '，已进入防守状态。' : '。') : '';
    $('#quantModelStatus').textContent = intro + (!d.enabled ? (trend ? '可先对比四种策略，或启动观察。' : multi ? '可先对比三种策略，或启动观察。' : '可先回测对比，或启动观察。每只股票独立验证，未通过时只保留止损、止盈。')
      : !d.lastAt ? '等待盘中扫描，模型将用已收盘的日线训练。'
      : '上次扫描 · 已预测 ' + (m?.ready || 0) + ' / ' + d.eligible + ' 只 · 近期验证通过 ' + (m?.passed || 0) + ' 只。') + cap;
  }
  const e = adaptive ? [m?.evidence, m?.otherEvidence, m?.thirdEvidence, m?.fourthEvidence].find(v=>v && quantVersionEngine(v)===quantEngine()) : m?.evidence;
  $('#quantForward').hidden = !e || (!adaptive && !e.days && !e.pending);
  $('#quantForwardStatus').textContent = e ? quantEngineName(quantVersionEngine(e)) + ' · ' + (e.days ? e.from + ' 至 ' + e.to + ' · ' + e.days + ' 日' : '等待首批结果')
    + ' · 待核对 ' + e.pending + ' 次 · 无法核对 ' + e.excluded + ' 次'
    + (Number.isInteger(e.regimes?.rising?.pending) ? ' · 其中上升期待核对 '+e.regimes.rising.pending+' 次' : '') : '';
  const sources={watch:'我的自选',selected:'盘前入选',carry:'落选在管'};
  const grouped=e?.origins?Object.entries(sources).filter(([key])=>{
    const g=e.origins[key];
    return g&&(g.pending||g.days);
  }):[];
  const byOrigin=grouped.length?'<h4>趋势版按股票来源核对</h4>'
    +'<p class="admin-note">按当天首次有效预测归类。各组股票和行情可能不同，命中率差异不能直接说明选股改善了收益。缺少来源的旧记录仅计入总体。</p>'
    +quantTable(['股票来源','核对日','已核对','方向命中','看涨后上涨','待核对','无法核对'],grouped.map(([key,label])=>{
      const g=e.origins[key], m=g.model;
      return [label,Number(g.days),Number(m.n),m.n?quantRate(m.accuracy):'—',
        m.predictedUp?quantRate(m.hitUp/m.predictedUp)+'<small>看涨 '+Number(m.predictedUp)+' 次</small>':'—',
        Number(g.pending),Number(g.excluded)];
    })):'';
  $('#quantEvidence').innerHTML = byOrigin + (e?.days ? quantAccuracyTable(e) : '');
  const recent = e?.recent || [];
  $('#quantEvidenceDetails').hidden = !recent.length;
  $('#quantEvidenceRows').innerHTML = recent.length ? quantTable(
    ['预测时间', '股票', '上涨概率', '当时评分方向', '预期涨跌', '起始开盘', '结束开盘', '实际涨跌', '核对'],
    recent.map(r => [
      esc(fmtClock(r.at)) + (typeof r.rising === 'boolean' ? '<small>' + (r.rising ? '上升期' : '其他行情') + '</small>' : ''),
      esc(r.name || r.secid) + '<small>' + esc(r.secid) + '</small>'
        + (Object.hasOwn(sources,r.origin)?'<small>'+sources[r.origin]+(r.selectionRank?' #'+Number(r.selectionRank):'')+'</small>':''),
      quantRate(r.up) + '<small>' + (r.passed ? '验证通过' : '验证未通过') + '</small>',
      r.referenceUp == null ? '观望' : r.referenceUp ? '看涨' : '未涨', quantPct(r.expected),
      quantMoney(r.fromPrice) + '<small>' + esc(r.entry || '') + '</small>',
      quantMoney(r.toPrice) + '<small>' + esc(r.end || '') + '</small>', quantPct(r.ret),
      r.reason ? esc(r.reason) : (r.up > 0.5) === (r.ret > 0) ? '方向命中' : '方向未中',
    ])) : '';
}

function quantRows() {
  if (!quantData) return;
  const filter = $('#quantFilter').value;
  const labels = { buy: '买入', sell: '卖出', skip: '跳过', hold: '观察' };
  const adaptive = ['adaptive','multi','breadth','trend'].includes(quantData.rules.engine);
  const items = quantData.items.filter(i => filter === 'all' || (filter === 'held' && i.held)
    || (filter === 'planned' && i.planned) || (filter === 'qualified' && i.prediction?.quality?.passed)
    || (filter === 'filled' && ['buy', 'sell'].includes(i.action)) || (filter === 'skip' && i.action === 'skip'));
  const box = $('#quantRows');
  const open = new Set($$('tr:has(details[open]) td:first-child small', box).map(e => e.textContent));
  const headers = ['股票', '扫描价', '技术分', '持股', '浮动盈亏', '本轮决策', ...(adaptive ? [quantMulti(quantData.rules.engine) ? '多周期分析' : '自适应分析'] : []), '报价时间'];
  box.innerHTML = quantTable(headers, items.map(i => [
    esc(i.name || i.secid) + '<small>' + esc(i.secid) + '</small>' +
      (i.origin==='selected'?'<small>盘前 #'+esc(i.selection?.rank)+'</small>':i.origin==='carry'?'<small>落选在管</small>':''), quantMoney(i.price), esc(i.score ?? '—'),
    esc(i.held), quantPnl(i.floating), '<b>' + (i.quoteAt || quantData.lastAt ? labels[i.action] || '' : '') + '</b> ' + esc(i.reason),
    ...(adaptive ? [quantPrediction(i.prediction, i)] : []),
    esc(fmtClock(i.quoteAt)) + '<small>' + esc(i.provider) + '</small>',
  ]), quantData.items.length ? '没有符合筛选条件的股票' : quantData.pool?'等待盘前名单或添加自选股票。':'请在终端「自选股票」里添加沪深 A 股。');
  if (open.size) for (const el of $$('details', box)) el.open = open.has(el.closest('tr').querySelector('small').textContent);
}

function quantCloseReference(d) {
  const c = d.closeExposure;
  return c && /^\d{4}-\d{2}-\d{2}$/.test(c.day)
    && [c.equity,c.value,c.currentPct,c.flow].every(Number.isFinite)
    && c.equity > 0 && c.value >= 0 && c.value <= c.equity ? c : null;
}

// 先用分计算目标，避免大额权益乘百分比后在半分钱处出现舍入误差。
const quantTargetCents = (equity, pct) => Math.round(Math.round(equity * 100) * pct / 100);

function quantFloorSummary(d) {
  const f = d.exposureFloor;
  if (d.rules.engine !== 'trend') return '';
  if (!f) return d.rules.minExposurePct === 0 ? '最低仓位已关闭' : '';
  // 扫描保留四位小数。19.9974% 若显示为 20.00%，会与尚有缺口的提示矛盾。
  const pct = v => v.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 }) + '%';
  const ref = quantCloseReference(d);
  if (ref) {
    const gap = quantTargetCents(ref.equity, f.targetPct) - Math.round(ref.value * 100);
    const position = gap > 0 && ref.currentPct === f.targetPct ? '不足 ' + f.targetPct + '%' : pct(ref.currentPct);
    return [
      '最低仓位 ' + f.targetPct + '%',
      '按 ' + ref.day + ' 收盘价',
      ref.flow > 0 && '已计入盘后入金 ' + quantMoney(ref.flow) + ' 元',
      '全户仓位 ' + position,
      gap > 0 ? '距目标差 ' + quantMoney(gap / 100) + ' 元' : '已达目标',
      d.lastAt && Number.isFinite(f.filled) && Number.isFinite(f.currentPct)
        && fmtClock(d.lastAt) + ' 扫描时 ' + pct(f.currentPct),
      f.simulated && Number.isFinite(f.plannedPct) && '当时拟成交后 ' + pct(f.plannedPct),
      f.topUpsToday > 0 && '今日已补仓 ' + f.topUpsToday + ' 笔',
      f.reason,
    ].filter(Boolean).join(' · ');
  }
  const position = f.gap > 0 && f.currentPct === f.targetPct ? '不足 ' + f.targetPct + '%'
    : Number.isFinite(f.currentPct) ? pct(f.currentPct) : '待估值';
  // 尚未扫描时也可能有空仓估值，不能把上一个交易日的时间套在它上面。
  const when = d.lastAt && Number.isFinite(f.filled) ? fmtClock(d.lastAt) + ' 扫描时' : '';
  return [
    '最低仓位 ' + f.targetPct + '%',
    when + '全户仓位 ' + position,
    Number.isFinite(f.gap) && (f.gap > 0 ? '距目标差 ' + quantMoney(f.gap) + ' 元' : '已达目标'),
    f.retained > 0 && '本轮保留 ' + f.retained + ' 只',
    f.topUpsToday > 0 && '今日已补仓 ' + f.topUpsToday + ' 笔',
    f.filled > 0 && (f.simulated ? '本轮拟补仓 ' : '本轮补仓 ') + f.filled + ' 笔',
    f.simulated && Number.isFinite(f.plannedPct) && '拟成交后 ' + pct(f.plannedPct),
    f.reason,
  ].filter(Boolean).join(' · ');
}

function quantFloorPreview() {
  const field = $('#quantMinExposure'), show = quantEngine() === 'trend';
  field.disabled = !show || quantData.enabled || !quantData.writable;
  $('#quantMinField').hidden = $('#quantFloorHelp').hidden = !show;
  const max = $('#quantRules').elements.namedItem('exposurePct').valueAsNumber;
  const value = field.valueAsNumber;
  const error = show && value > max ? '最低仓位不能超过总仓位上限。' : '';
  field.setCustomValidity(error);
  if (!show) return;
  const ref = quantCloseReference(quantData);
  const equity = ref?.equity ?? quantData.exposureFloor?.equity;
  const basis = ref ? '按 ' + ref.day + ' 收盘价' + (ref.flow ? '及盘后入金' : '')
    : Number.isFinite(quantData.exposureFloor?.filled) ? '按末次扫描权益' : '按最近全户权益';
  $('#quantFloorPreview').textContent = error || (!Number.isInteger(value) || value < 0 || value > 100
    ? '请填写 0 到 100 的整数。' : value === 0 ? '最低仓位已关闭，按普通信号交易。'
    : '最低仓位目标 ' + value + '%' + (Number.isFinite(equity)
      ? ' · ' + basis + '折算约 ' + quantMoney(quantTargetCents(equity, value) / 100) + ' 元' : ''));
}

function quantRuleValue(rules, field) {
  if (field === 'minExposurePct') return rules.minExposurePct ?? Math.min(20, rules.exposurePct ?? 100);
  return rules[field] ?? (field === 'drawdownPct' ? 10 : ['exposurePct','industryPct'].includes(field) ? 100 : '');
}

function quantBudget() {
  if (!quantData) return;
  quantFloorPreview();
  const fields = $('#quantRules').elements;
  const amount = name => quantMoney(quantData.principal * fields.namedItem(name).valueAsNumber / 100);
  const modelFields = $('#quantModelInputs').elements;
  const risk = modelFields.namedItem('riskBps').valueAsNumber;
  const edge = modelFields.namedItem('edgeBps').valueAsNumber;
  $('#quantSizing').textContent = '1 基点为 0.01%。扣除估算往返成本后，' + (quantMulti(quantEngine()) ? '十日情景空间' : '预期收益') + '还须超过 ' + quantPct(edge / 100)
    + '。按近期日波动折算单股预算，目标波动金额 ' + quantMoney(risk * quantData.principal / 10000)
    + ' 元，投入不超过 ' + amount('budgetPct') + ' 元。波动预算不限制最大损失。';
  $('#quantBudget').textContent = '以模拟本金 ' + quantMoney(quantData.principal) + ' 元计算，单股最多投入 '
    + amount('budgetPct') + ' 元，当日自动卖出净亏达到 ' + amount('lossPct') + ' 元时停止新开仓。';
}

function quantWarning(msg) {
  $('#quantWarning').hidden = !msg;
  $('#quantWarning').textContent = msg || '';
}

function updateTuneScope() {
  const tune=$('#quantAutoTune');
  const strict=$('#quantHistoryOnly');
  $('#quantTuneScope').hidden=!tune.checked;
  strict.disabled=tune.disabled || !tune.checked;
  $('#quantTuneNote').textContent=strict.checked
    ? '历史不足时保留原参数。可单独使用当前自选手动回测。'
    : '优先使用历史自选。历史不足时将用当前名单回测并可能自动应用参数，结果可能有选股偏差。';
}

function renderQuant(d) {
  if (!Array.isArray(d?.items) || !d.rules || !d.today) throw new Error('策略状态返回异常，请刷新核实');
  const reset = !quantData || quantData.version !== d.version || quantData.username !== d.username;
  quantData = d;
  const button = $('#quantToggle');
  button.textContent = d.enabled ? '立即暂停' : ((reset ? d.observeOnly : $('#quantObserve').checked)?'启动观察':'启动模拟交易');
  button.className = 'admin-btn ' + (d.enabled ? 'danger' : 'primary');
  button.disabled = !d.writable || (!d.enabled && !d.eligible);
  $('#quantState').textContent = !d.enabled ? '未启用' : !d.writable ? '本机不执行' : d.observeOnly ? '只观察' : d.today.halted || d.risk?.haltedAt || d.incomplete ? '仅卖出' : d.session.open ? '已启用' : '休市待机';
  $('#quantState').classList.toggle('on', d.enabled && d.writable);
  $('#quantQuick').hidden = !d.enabled || !d.writable;
  $('#quantQuickState').textContent = $('#quantState').textContent
    + (['adaptive','multi','breadth','trend'].includes(d.rules.engine) ? ' · 已预测 ' + (d.model?.ready || 0) : ' · 已评分 ' + d.scored) + '/' + d.eligible;
  $('#quantStatus').textContent = [d.session.label, d.session.next && '下次开盘 ' + d.session.next,
    d.pool ? '自选 A 股 '+d.pool.self+' 只 · 盘前入选 '+d.pool.selected+' 只 · 落选在管 '+d.pool.carried+' 只'
      : '自选 ' + d.items.length + ' 只，支持 ' + d.eligible + ' 只',
    d.lastAt ? '最近扫描 ' + fmtDateTime(d.lastAt) + ' · 已评分 ' + d.scored + ' 只' : '暂无扫描记录'].filter(Boolean).join('  /  ');
  $('#quantRisk').textContent = d.risk ? '全户回撤 ' + quantMoney(d.risk.current) + '% · 历史最大 ' + quantMoney(d.risk.max)
    + '% · 高点净值 ' + Number(d.risk.peak).toFixed(4) + ' · 起算 ' + fmtDateTime(d.risk.since) : '全户回撤将在启用后首次完整估值时起算。';
  $('#quantLastTune').textContent = d.lastTune ? '上次自动优化 ' + fmtDateTime(d.lastTune.at) + (d.lastTune.mode==='history'?' · 历史自选':d.lastTune.mode==='current'?' · 固定当前自选':'') + ' · ' + d.lastTune.reason
    + '（原买入 / 卖出 / 止盈 ' + [d.lastTune.previous.buyScore, d.lastTune.previous.sellScore, d.lastTune.previous.takeProfit].join(' / ') + '%）' : '';
  $('#quantObserve').disabled = d.enabled || !d.writable;
  if (reset) {
    $('#quantObserve').checked = !!d.observeOnly;
    quantSelectEngine(d.rules);
  }
  const sources={manual:'手动',batch:'批量',quant:'量化自动交易',grid:'网格',condition:'条件',follow:'跟单',dca:'定投'};
  $('#quantSources').innerHTML=quantTable(['来源','成交笔数','成交额','费用','卖出实现盈亏'],(d.attribution || []).map(r=>[
    esc(sources[r.source] || r.source),n(r.count),quantMoney(r.amount),quantMoney(r.fees),quantPnl(r.realized)
  ]),'暂无成交');
  const versions=d.versions || [];
  const sel=$('#quantVersion');
  const selected=sel.value;
  sel.innerHTML=versions.map((v,i)=>'<option value="'+i+'">'+esc(fmtDateTime(v.at)+' · '+v.source+' · '
    +quantEngineName(v.rules?.engine)+' · '+v.version.slice(0,8))+'</option>').reverse().join('');
  if (!reset && selected) sel.value=selected;
  $('#quantRestore').disabled=d.enabled || !d.writable || !versions.length;
  $('#quantRuns').innerHTML=quantTable(['时间','版本','标的','已评分','跳过','拟成交 / 成交'],[...(d.scans||[])].reverse().map(r=>[
    esc(fmtDateTime(r.at)),esc(r.version.slice(0,8)),n(r.count),n(r.scored),n(r.skipped),(r.observation?'拟成交 ':'成交 ')+n(r.signals)
  ]),'暂无扫描记录');
  if (reset) {
    $('#quantResetRisk').checked = false;
    $('#quantAutoTune').checked = d.autoTune === true;
    $('#quantHistoryOnly').checked = d.tuneHistoryOnly === true;
  }
  quantModelView();
  quantWarning([!d.writable && '请到活动主机管理策略。', d.error, d.risk?.haltedAt && '回撤已于 ' + fmtDateTime(d.risk.haltedAt) + ' 触线，自动停买。',
    d.incomplete && '持仓估值不完整或除权待入账，已停买。', d.today.halted && '日亏触线，暂停开仓。', !d.eligible && !d.pool && '请先添加支持的沪深股票。'].filter(Boolean).join(' '));
  renderCards($('#quantCards'), [
    { label: '可用现金（元）', value: quantMoney(d.available), sub: '已扣冻结资金', tone: 'accent' },
    { label: '自动卖出累计盈亏', value: quantPnl(d.realized), sub: '共 ' + n(d.count) + ' 笔自动买卖' },
    { label: '今日自动卖出已实现', value: quantPnl(d.today.realized), sub: '按原成本含跨日损益 · 买 ' + n(d.today.buys) + ' 笔 · 卖 ' + n(d.today.sells) + ' 笔' },
    { label: '在管持仓浮盈亏', value: quantPnl(d.floating), sub: n(d.held) + ' 只持仓 · 含手动建仓' },
  ]);
  for (const field of $('#quantRules').elements) {
    if (reset) field.value = quantRuleValue(d.rules,field.name);
    field.disabled = d.enabled || !d.writable;
  }
  const floorText = quantFloorSummary(d);
  $('#quantFloorStatus').textContent = floorText;
  $('#quantFloorStatus').hidden = !floorText;
  $('#quantEditHint').textContent = d.enabled ? '暂停后可修改参数' : '启动时保存参数';
  quantBudget();
  quantRows();
  $('#quantTrades').innerHTML = quantTable(['时间', '股票', '方向', '股数', '成交价', '费用', '已实现盈亏', '原因'], d.trades.map(t => [
    esc(fmtClock(t.ts)), esc(t.name || t.code) + '<small>' + esc(t.code) + '</small>', t.side === 'sell' ? '卖出' : '买入',
    esc(t.shares), quantMoney(t.price), quantMoney(t.fee), quantPnl(t.realized), esc(t.note)
      + (t.signal?.prediction ? quantPrediction(t.signal.prediction, t.signal) : ''),
  ]), '暂无自动成交。成交后可在这里核对交易原因、费用和已实现盈亏。');
  $('#quantDays').innerHTML = quantTable(['交易日', '买入笔数', '卖出笔数', '费用合计', '卖出已实现盈亏', '日亏停买'], (d.days || []).map(r => [
    esc(r.day), n(r.buys), n(r.sells), quantMoney(r.fees), quantPnl(r.realized), r.halted ? '已触发' : '未触发',
  ]), '还没有自动成交日记录');
}

async function loadQuant() {
  if (quantChanging) return;
  const seq = ++quantSeq;
  try {
    const d = await api(quantPath);
    if (seq === quantSeq) {
      renderQuant(d);
      if (state.section === 'quant') quantLab?.load();
    }
  } catch (err) {
    if (seq === quantSeq) quantWarning('状态未更新，' + err.message);
  }
}

const quantLab = window.mountPaperResearch?.({
  $, esc, api, apiPost, toast, fmtDateTime, fmtClock, quantTable, quantMoney, quantPnl, quantBudget,
  quantReadRules, quantAdaptive, quantEngine, quantEngineName, quantAccuracyTable, quantPrediction,
  data: () => quantData, active: () => state.section === 'quant' && !document.hidden && !$('#adminApp').hidden,
});

function bindQuant() {
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !$('#adminApp').hidden && state.section === 'quant') loadQuant();
  });
  $('#quantPauseQuick').onclick = () => {
    if (quantData?.enabled && !quantChanging) $('#quantToggle').click();
  };
  $('#quantAutoTune').onchange = updateTuneScope;
  $('#quantHistoryOnly').onchange = updateTuneScope;
  $('#quantObserve').onchange = quantModelView;
  $('#quantEngines').onchange = () => {
    if (quantAdaptive()) $('#quantObserve').checked = true;
    $('#quantWithImpact').checked = ['breadth','trend'].includes(quantEngine());
    quantModelView();
    quantLab?.refreshButtons();
    quantBudget();
  };
  $('#quantModelInputs').oninput = quantBudget;
  $('#quantModelInputs').onsubmit = e => e.preventDefault();
  $('#quantRestore').onclick=()=>{
    const version=quantData?.versions?.[$('#quantVersion').value];
    if (!version || quantData.enabled || !quantData.writable) return;
    for (const field of $('#quantRules').elements) field.value=quantRuleValue(version.rules,field.name);
    quantSelectEngine(version.rules, true);
    quantModelView();
    quantLab?.refreshButtons();
    quantBudget();
    toast('已恢复参数草稿，尚未启动');
  };
  $('#quantFilter').addEventListener('change', quantRows);
  $('#quantRules').addEventListener('input', quantBudget);
  $('#quantRules').addEventListener('submit', e => e.preventDefault());
  $('#quantToggle').addEventListener('click', async () => {
    if (!quantData || quantChanging) return;
    const body = { enabled: !quantData.enabled };
    if (body.enabled) {
      body.rules = quantReadRules();
      if (!body.rules) return;
      if (body.rules.sellScore >= body.rules.buyScore) return quantWarning('卖出分数必须低于买入分数。');
      body.observeOnly = $('#quantObserve').checked;
      body.autoTune = !quantAdaptive() && !body.observeOnly && $('#quantAutoTune').checked;
      if (body.autoTune) body.tuneHistoryOnly = $('#quantHistoryOnly').checked;
      body.resetRisk = !body.observeOnly && !$('#quantRebase').hidden && $('#quantResetRisk').checked;
      const method = quantEngineName(body.rules.engine)+(quantData.trendUniverse && body.rules.engine==='trend'?'，含盘前入选的 100 只及自选股':'')
        + (body.rules.minExposurePct > 0 ? '，最低仓位 ' + body.rules.minExposurePct + '%，弱市可主动补仓' : '');
      if (!window.confirm(body.observeOnly ? '启动' + method + '观察？只记录信号，不会买卖或应用调参。' : '启动「' + quantData.username + '」的模拟盘自动交易（' + method + '）？\n会使用现有现金，也可能卖出自选中的已有持仓。以后新增的自选股也会参与。关闭页面后仍自动运行，可能产生亏损。'
        + (body.autoTune ? '\n将每周自动应用通过验证的参数。'+(body.tuneHistoryOnly?'历史自选不足时跳过。':'历史自选不足时使用当前名单。') : '') + (body.resetRisk ? '\n将重设回撤基准并解除回撤停买。' : ''))) return;
      body.confirm = true;
      body.version = quantData.version;
    }
    const seq = ++quantSeq;
    quantChanging = true;
    $('#quantPauseQuick').disabled = true;
    $('#quantToggle').disabled = true;
    try {
      const d = await apiPost(quantPath, body);
      if (seq === quantSeq) { renderQuant(d); quantLab?.load(); }
    } catch (err) {
      if (seq === quantSeq) {
        $('#quantToggle').disabled = false;
        quantWarning('变更未确认，请刷新核实。' + err.message);
      }
    } finally { quantChanging = false; $('#quantPauseQuick').disabled = false; }
  });
}

async function loadPaper() {
  try {
    const data = await api('/api/admin/paper', 30000);
    state.paper = data;
    renderPaperAdmin(data);
    // v2.24.0：休市日清单单独接口，异步补上（失败不影响模拟盘主体）
    loadPaperHolidaysAdmin();
  } catch (err) {
    const box = $('#paperUsers');
    if (box) box.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

function renderPaperAdmin(data) {
  const s = data.sweep;
  $('#paperSweepInfo').textContent = !s ? '首次撮合将在服务启动后约一分钟执行。'
    : s.error ? '撮合任务失败，请检查服务日志。' : s.standby ? '备用实例不参与撮合。'
    : [fmtDateTime(s.at), s.running ? '执行中' : '用时 ' + n(s.ms) + ' ms',
      '账户已检查 ' + n(s.checked) + '/' + n(s.owners), '跳过 ' + n(s.skipped), '失败 ' + n(s.failed),
      '报价 ' + n(s.received) + '/' + n(s.requested), '批次失败 ' + n(s.errors), '成交 ' + n(s.trades) + ' 笔'].join(' · ');
  const cfg = data.config || {};
  const users = data.users || [];
  const totals = data.totals || {};
  const cards = $('#paperCards');
  if (cards) {
    renderCards(cards, [
      { label: '模拟账户', value: n(totals.users), sub: `已交易 ${n(totals.traded)} 个` },
      { label: '排行榜隐藏', value: n(totals.hidden), sub: '黑名单（仍可自己交易）' },
      { label: '全局初始资金', value: n(cfg.initial).toLocaleString('zh-CN'), sub: '新账号 / 重置用', tone: 'accent' },
      { label: '累计增量资金', value: n(totals.injected || 0).toLocaleString('zh-CN'), sub: '本金 = 初始 + 追加' },
      { label: '未结委托', value: n(totals.activeOrders || 0), sub: '限价单等待成交' },
      { label: '条件单 / 计划', value: `${n(totals.conditions || 0)} / ${n(totals.plans || 0)}`, sub: '止盈止损 + 网格定投' },
      { label: '跟单关系', value: n(totals.followers || 0), sub: '被跟单人收到的订阅' },
      { label: '除权事件', value: n(totals.corporate || 0), sub: '分红除权记账' },
    ]);
  }
  const initialInput = $('#paperInitial');
  if (initialInput && document.activeElement !== initialInput) initialInput.value = String(n(cfg.initial));
  // v2.12.0：费率 / 规则 / 委托有效期回填（正在编辑的输入框不覆盖）
  const fees = cfg.fees || {};
  const feeFields = [
    ['#paperFeeRate', Number(fees.rate || 0) * 10000, 2],
    ['#paperFeeMin', Number(fees.min || 0), 0],
    ['#paperTaxRate', Number(fees.taxRate || 0) * 10000, 2],
    ['#paperTransferRate', Number(fees.transferRate || 0) * 10000, 3],
    ['#paperSlippage', Number(fees.slippageBps || 0), 0],
  ];
  for (const [sel, val, digits] of feeFields) {
    const el = $(sel);
    if (el && document.activeElement !== el) el.value = String(Number(val.toFixed(digits)));
  }
  const trading = cfg.trading || {};
  for (const [sel, val] of [['#paperTradingT1', trading.t1], ['#paperTradingLimit', trading.limitCheck], ['#paperTradingSuspend', trading.suspend], ['#paperTradingHours', trading.hoursCheck]]) {
    const el = $(sel);
    if (el) el.checked = val !== false;
  }
  const validDays = $('#paperOrderValidDays');
  if (validDays && document.activeElement !== validDays) validDays.value = String(n((cfg.order || {}).validDays || 1));
  const tradingHint = $('#paperTradingHint');
  if (tradingHint) {
    tradingHint.textContent = `当前：T+1 ${trading.t1 === false ? '关' : '开'} · 涨跌停校验 ${trading.limitCheck === false ? '关' : '开'} · 停牌拦截 ${trading.suspend === false ? '关' : '开'} · 交易时段 ${trading.hoursCheck === false ? '关（休市也能成交）' : '开（休市只能挂限价单）'} · 限价单默认 ${n((cfg.order || {}).validDays || 1)} 个交易日内有效`;
  }
  // v2.27.0：仿真度开关回填 + 摘要
  for (const [sel, val] of [
    ['#paperTradingCage', trading.priceCage],
    ['#paperTradingAuction', trading.auction],
    ['#paperTradingQueue', trading.limitQueue],
    ['#paperTradingVolume', trading.volumeCap],
    ['#paperTradingSlipScale', trading.slippageScale],
    ['#paperTradingOrderLimit', trading.orderLimit],
  ]) {
    const el = $(sel);
    if (el) el.checked = val === true;
  }
  const volumePct = $('#paperTradingVolumePct');
  if (volumePct && document.activeElement !== volumePct) volumePct.value = String(n(trading.volumeCapPct || 10));
  const simHint = $('#paperSimulationHint');
  if (simHint) {
    const on = [];
    if (trading.priceCage === true) on.push('价格笼子');
    if (trading.auction === true) on.push('集合竞价');
    if (trading.limitQueue === true) on.push('涨停排队');
    if (trading.volumeCap === true) on.push(`成交量上限 ${n(trading.volumeCapPct || 10)}%`);
    if (trading.slippageScale === true) on.push('规模感知滑点');
    if (trading.orderLimit !== false) on.push('单笔申报上限');
    simHint.textContent = on.length
      ? `当前开启：${on.join(' · ')}。成交会更接近实盘，也可能出现「挂了但没成交」，属于正常现象。`
      : '当前：全部关闭（和上一版口径完全一致）。建议先开「价格笼子 + 单笔申报上限」，再考虑集合竞价与涨停排队。';
  }
  const feeHint = $('#paperFeesHint');
  if (feeHint) {
    feeHint.textContent = `当前：佣金 ${(Number(fees.rate || 0) * 10000).toFixed(2)} 万（最低 ${n(fees.min || 0)} 元）· 卖出印花税 ${(Number(fees.taxRate || 0) * 10000).toFixed(2)} 万 · 过户费 ${(Number(fees.transferRate || 0) * 10000).toFixed(3)} 万（双边）· 滑点 ${n(fees.slippageBps || 0)} bp（只影响市价单）`;
  }
  renderPaperCapitalBatches(cfg.capitalBatches || []);
  renderPaperDividendList(data.corporateEvents || []);
  // v2.24.0：幽灵成交修复用的用户下拉
  const repairSel = $('#paperRepairUser');
  if (repairSel) {
    const prev = repairSel.value;
    repairSel.innerHTML = users.map((u) => `<option value="${esc(u.id)}">${esc(u.username)}${u.primary ? '（主账号）' : ''}</option>`).join('');
    if (prev && users.some((u) => u.id === prev)) repairSel.value = prev;
  }
  const meta = $('#paperMeta');
  if (meta) {
    meta.textContent = `${users.length} 个用户 · 隐藏 ${n(totals.hidden)} 个 · 初始资金 ${n(cfg.initial).toLocaleString('zh-CN')} 元 · 未结委托 ${n(totals.activeOrders || 0)} 笔 · 持仓取价：${data.estimated ? '部分按成本估算' : '实时'}`;
  }
  renderPaperPage(users, cfg);
}

function renderPaperPage(users, cfg) {
  const query = $('#paperSearch').value.trim().toLowerCase();
  const matched = users.filter(u=>String(u.username).toLowerCase().includes(query));
  const pages = Math.max(1,Math.ceil(matched.length/25));
  const page = state.paperPage = Math.max(0,Math.min(pages-1,state.paperPage || 0));
  $('#paperPage').textContent = (page+1)+' / '+pages+' · '+matched.length+' 户';
  $('#paperPrev').disabled=!page;
  $('#paperNext').disabled=page+1===pages;
  const rows = matched.slice(page*25,page*25+25).map((u) => {
    const profit = Number(u.profit) || 0;
    const tone = profit > 0 ? 'ok' : profit < 0 ? 'bad' : '';
    return `<tr>
      <td><b>${esc(u.username)}</b>${u.primary ? ' <span class="admin-badge admin">主账号</span>' : ''}</td>
      <td><button type="button" class="admin-btn ${u.hidden ? '' : 'primary'}" data-paper-hide="${esc(u.id)}" data-hidden="${u.hidden ? '1' : '0'}">${u.hidden ? '已隐藏' : '进排行榜'}</button></td>
      <td class="num">${n(u.initial).toLocaleString('zh-CN')}</td>
      <td class="num">${n(u.injected || 0).toLocaleString('zh-CN')}</td>
      <td class="num">${n(u.principal || u.initial).toLocaleString('zh-CN')}</td>
      <td class="num">${n(u.cash).toLocaleString('zh-CN')}</td>
      <td class="num">${n(u.marketValue).toLocaleString('zh-CN')}</td>
      <td class="num">${n(u.total).toLocaleString('zh-CN')}</td>
      <td class="num ${tone}">${profit > 0 ? '+' : ''}${n(profit).toLocaleString('zh-CN')}<br><small class="muted">${n(u.profitPct).toFixed(2)}%</small></td>
      <td class="num">${n(u.positionCount)}</td>
      <td class="num muted">${n(u.orderCount || 0)} / ${(u.conditions || []).filter((c) => c.status === 'active').length} / ${(u.plans || []).filter((p) => p.status === 'active').length}<br><small class="muted">挂单 / 条件 / 计划${u.followers ? ` · 跟 ${n(u.followers)}` : ''}</small></td>
      <td class="nowrap muted">${u.updatedAt ? esc(fmtClock(u.updatedAt)) : '未交易'}</td>
      <td class="ops">
        <button type="button" class="admin-btn" data-paper-view="${esc(u.id)}">查看持仓</button>
        <button type="button" class="admin-btn danger" data-paper-reset="${esc(u.id)}" data-name="${esc(u.username)}" data-initial="${n(u.initial)}">重置</button>
      </td>
    </tr>`;
  }).join('');
  const box = $('#paperUsers');
  if (box) {
    box.innerHTML = `<table class="admin-table"><thead><tr>
      <th>用户</th><th>排行榜</th><th>初始资金</th><th>累计追加</th><th>本金</th><th>可用资金</th><th>持仓市值</th><th>总资产</th><th>累计盈亏</th><th>持仓数</th><th>自动化</th><th>最近操作</th><th>操作</th>
    </tr></thead><tbody>${rows || '<tr><td colspan="13"><div class="admin-empty">还没有用户</div></td></tr>'}</tbody></table>`;
  }
  $$('[data-paper-hide]').forEach((btn) => btn.addEventListener('click', () => togglePaperHidden(btn.getAttribute('data-paper-hide'))));
  $$('[data-paper-view]').forEach((btn) => btn.addEventListener('click', () => showPaperDetail(btn.getAttribute('data-paper-view'))));
  $$('[data-paper-reset]').forEach((btn) => btn.addEventListener('click', () => resetPaperUser(
    btn.getAttribute('data-paper-reset'),
    btn.getAttribute('data-name'),
    Number(btn.getAttribute('data-initial')) || n(cfg.initial),
  )));
}

/** 切换某用户是否进入排行榜（黑名单 = 不显示） */
async function togglePaperHidden(id) {
  const data = state.paper || {};
  const cfg = data.config || {};
  const hidden = new Set(cfg.hiddenUserIds || []);
  const user = (data.users || []).find((u) => u.id === id);
  if (!user) return;
  if (hidden.has(id)) {
    hidden.delete(id);
  } else {
    if (!window.confirm(`把「${user.username}」从排行榜隐藏？他仍然可以正常模拟交易，只是别人看不到他的账户。`)) return;
    hidden.add(id);
  }
  try {
    await apiPost('/api/admin/paper/config', { hiddenUserIds: [...hidden] }, 20000);
    toast(hidden.has(id) ? `已把「${user.username}」从排行榜隐藏` : `已让「${user.username}」重新进入排行榜`, 'ok');
    await loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  }
}

async function savePaperInitial() {
  const input = $('#paperInitial');
  if (!input) return;
  const initial = Number(input.value);
  if (!Number.isFinite(initial) || initial < 10000 || initial > 100000000) {
    toast('初始资金需在 10,000 ~ 100,000,000 元之间', 'warn');
    return;
  }
  const btn = $('#paperSaveInitial');
  btn.disabled = true;
  try {
    await apiPost('/api/admin/paper/config', { initial }, 20000);
    toast(`全局初始资金已改为 ${initial.toLocaleString('zh-CN')} 元（只影响新账号与后续重置）`, 'ok');
    await loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

/* ---------------- v2.12.0：费率 / 交易规则 / 分红除权 ---------------- */

async function savePaperFees() {
  const rate = Number($('#paperFeeRate') ? $('#paperFeeRate').value : 0) / 10000;
  const min = Number($('#paperFeeMin') ? $('#paperFeeMin').value : 0);
  const taxRate = Number($('#paperTaxRate') ? $('#paperTaxRate').value : 0) / 10000;
  const transferRate = Number($('#paperTransferRate') ? $('#paperTransferRate').value : 0) / 10000;
  const slippageBps = Number($('#paperSlippage') ? $('#paperSlippage').value : 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 0.01) { toast('佣金率需在 0 ~ 100（万分）之间', 'warn'); return; }
  if (!Number.isFinite(min) || min < 0 || min > 100) { toast('最低佣金需在 0 ~ 100 元之间', 'warn'); return; }
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 0.02) { toast('印花税需在 0 ~ 200（万分）之间', 'warn'); return; }
  if (!Number.isFinite(transferRate) || transferRate < 0 || transferRate > 0.01) { toast('过户费需在 0 ~ 100（万分）之间', 'warn'); return; }
  if (!Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 100) { toast('滑点需在 0 ~ 100 bp 之间', 'warn'); return; }
  const btn = $('#paperSaveFees');
  if (btn) btn.disabled = true;
  try {
    await apiPost('/api/admin/paper/config', { fees: { rate, min, taxRate, transferRate, slippageBps } }, 20000);
    toast('费率已保存（对新的成交生效）', 'ok');
    await loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function savePaperTrading() {
  const t1 = $('#paperTradingT1') ? $('#paperTradingT1').checked : true;
  const limitCheck = $('#paperTradingLimit') ? $('#paperTradingLimit').checked : true;
  const suspend = $('#paperTradingSuspend') ? $('#paperTradingSuspend').checked : true;
  const hoursCheck = $('#paperTradingHours') ? $('#paperTradingHours').checked : true;
  const validDays = Number($('#paperOrderValidDays') ? $('#paperOrderValidDays').value : 1);
  if (!Number.isFinite(validDays) || validDays < 1 || validDays > 30) { toast('有效期需在 1 ~ 30 个交易日之间', 'warn'); return; }
  const btn = $('#paperSaveTrading');
  if (btn) btn.disabled = true;
  try {
    await apiPost('/api/admin/paper/config', { trading: { t1, limitCheck, suspend, hoursCheck }, order: { validDays } }, 20000);
    toast(`交易规则已保存：T+1 ${t1 ? '开' : '关'} · 涨跌停 ${limitCheck ? '开' : '关'} · 停牌 ${suspend ? '开' : '关'} · 交易时段 ${hoursCheck ? '开' : '关'}`, 'ok');
    await loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderPaperDividendList(events) {  const box = $('#paperDivList');
  if (!box) return;
  const list = Array.isArray(events) ? events : [];
  if (!list.length) {
    box.innerHTML = '<div class="admin-empty">还没有分红除权事件</div>';
    return;
  }
  const rows = list.slice().reverse().map((e) => `<tr>
    <td><b>${esc(e.name || e.code || e.secid)}</b><br><small class="muted">${esc(e.secid)}</small></td>
    <td class="nowrap">${esc(e.exDate || '')}</td>
    <td class="num">${n(e.cashPerShare).toFixed(4)}</td>
    <td class="num">${n(e.shareRatio).toFixed(2)}</td>
    <td class="muted">${esc(e.note || '')}</td>
    <td class="ops"><button type="button" class="admin-btn danger" data-paper-div-del="${esc(e.id)}">删除</button></td>
  </tr>`).join('');
  box.innerHTML = `<table class="admin-table"><thead><tr><th>标的</th><th>除权日</th><th>每股现金分红</th><th>每 10 股送转</th><th>备注</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table>`;
  $$('[data-paper-div-del]').forEach((btn) => btn.addEventListener('click', async () => {
    if (!window.confirm('删除这条分红除权事件？已经入账的历史记录不会回滚。')) return;
    btn.disabled = true;
    try {
      await apiPost('/api/admin/paper/dividends/remove', { id: btn.getAttribute('data-paper-div-del') }, 20000);
      toast('已删除', 'ok');
      await loadPaper();
    } catch (err) {
      toast(`删除失败：${err.message}`, 'err');
      btn.disabled = false;
    }
  }));
}

async function addPaperDividend() {
  const rawCode = String($('#paperDivCode') ? $('#paperDivCode').value : '').trim();
  if (!rawCode) { toast('填标的代码（600519 或 1.600519）', 'warn'); return; }
  // 只给 6 位代码时按沪深规则补 secid：6 开头沪市，其余深市
  const secid = /^\d+\.[0-9A-Za-z]+$/.test(rawCode)
    ? rawCode
    : (/^[0-9]{6}$/.test(rawCode) ? `${/^(6|9|5)/.test(rawCode) ? '1' : '0'}.${rawCode}` : '');
  if (!secid) { toast('标的不合法：填 6 位代码或带市场的 secid（如 1.600519）', 'warn'); return; }
  const exDate = String($('#paperDivExDate') ? $('#paperDivExDate').value : '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(exDate)) { toast('选除权除息日', 'warn'); return; }
  // v2.27.0：股权登记日（可选，留空 = 除权日前一个交易日）
  const recordDate = String($('#paperDivRecordDate') ? $('#paperDivRecordDate').value : '').trim();
  if (recordDate && !/^\d{4}-\d{2}-\d{2}$/.test(recordDate)) { toast('股权登记日格式不对（YYYY-MM-DD）', 'warn'); return; }
  if (recordDate && recordDate >= exDate) { toast('股权登记日必须早于除权除息日', 'warn'); return; }
  const cashPerShare = Number($('#paperDivCash') ? $('#paperDivCash').value : 0);
  const shareRatio = Number($('#paperDivRatio') ? $('#paperDivRatio').value : 0);
  if (!(cashPerShare >= 0) || !(shareRatio >= 0) || (cashPerShare === 0 && shareRatio === 0)) {
    toast('每股现金分红和送转股至少填一项（可填 0）', 'warn');
    return;
  }
  const btn = $('#paperDivAdd');
  if (btn) btn.disabled = true;
  try {
    await apiPost('/api/admin/paper/dividends', {
      secid,
      code: secid.split('.')[1] || '',
      name: String($('#paperDivName') ? $('#paperDivName').value : '').trim(),
      exDate,
      recordDate,
      cashPerShare,
      shareRatio,
      note: `每 10 股送转 ${shareRatio} 股 / 每股派 ${cashPerShare} 元`,
    }, 20000);
    toast('已新增分红除权事件，除权日会按股权登记日持股自动入账', 'ok');
    if ($('#paperDivCode')) $('#paperDivCode').value = '';
    if ($('#paperDivName')) $('#paperDivName').value = '';
    if ($('#paperDivRecordDate')) $('#paperDivRecordDate').value = '';
    if ($('#paperDivCash')) $('#paperDivCash').value = '';
    if ($('#paperDivRatio')) $('#paperDivRatio').value = '';
    await loadPaper();
  } catch (err) {
    toast(`新增失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

/* ---------------- 增量资金（v2.11.0） ----------------
   给全部账户各加等额资金：现金 +amount、本金 = 初始 + 累计追加；
   累计盈亏不被抬高，收益率分母同步变大。批次重复提交幂等。
   --------------------------------------------------- */

let paperCapitalPendingId = '';

function renderPaperCapitalBatches(batches) {
  const box = $('#paperCapitalBatches');
  if (!box) return;
  const list = Array.isArray(batches) ? batches : [];
  if (!list.length) {
    box.innerHTML = '<div class="admin-empty">还没有增量资金记录</div>';
    return;
  }
  const rows = list.slice().reverse().map((b) => `<tr>
    <td class="nowrap muted">${esc(fmtClock(b.at))}</td>
    <td class="num">+${n(b.amount).toLocaleString('zh-CN')}</td>
    <td class="num">${n(b.users)} 个</td>
    <td class="num">${n(b.total).toLocaleString('zh-CN')}</td>
    <td>${b.onlyTraded ? '仅已有模拟记录' : '全部账户'} <button type="button" class="admin-btn" data-batch="${esc(b.batchId)}">${b.pending ? '中断待核对' : b.failed ? b.failed+' 户待处理' : '逐户结果'}</button></td>
    <td class="muted">${esc(b.note || '—')}${b.by ? ` · ${esc(b.by)}` : ''}</td>
  </tr>`).join('');
  box.innerHTML = `<table class="admin-table"><thead><tr><th>时间</th><th>每户增加</th><th>账户数</th><th>合计</th><th>范围</th><th>备注 / 操作者</th></tr></thead><tbody>${rows}</tbody></table>`;
}

async function submitPaperCapital() {
  const amountInput = $('#paperCapitalAmount');
  const noteInput = $('#paperCapitalNote');
  const onlyTraded = $('#paperCapitalOnlyTraded') ? $('#paperCapitalOnlyTraded').checked : false;
  const amount = Number(amountInput ? amountInput.value : 0);
  if (!Number.isFinite(amount) || amount < 1000 || amount > 100000000) {
    toast('每个账户增加的金额需在 1,000 ~ 100,000,000 元之间', 'warn');
    return;
  }
  const note = String(noteInput ? noteInput.value : '').slice(0, 60);
  const cmd = $('#paperCapitalBtn');
  const hint = $('#paperCapitalHint');
  cmd.disabled = true;
  let preview;
  try {
    preview = await apiPost('/api/admin/paper/inject', { amount, note, onlyTraded, preview:true, batchId:paperCapitalPendingId || undefined });
    if (preview.duplicate) { paperCapitalPendingId=''; hint.textContent='原批次已经完成，无需重复提交。'; await loadPaper(); return; }
    const text = (onlyTraded?'仅已有模拟记录':'全部账户')+' · '+preview.users+' 户，每户 '+amount.toLocaleString()+' 元，合计 '+preview.total.toLocaleString()+' 元。'
      +(preview.skipped?' 排除未交易 '+preview.skipped+' 户。':'')+(preview.resumed?' 将续跑原批次。':'');
    hint.textContent = text;
    if (!preview.users || !window.confirm(text+'\\n确认执行模拟盘加资？')) return;
  } catch (err) {
    hint.textContent='无法预览，未提交。'+err.message;
    return;
  } finally { cmd.disabled=false; }
  // 同一批次只生成一次 id：超时 / 重试复用，服务端幂等，不会重复加钱
  if (!paperCapitalPendingId) paperCapitalPendingId = `cap-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const batchId = paperCapitalPendingId;
  if (cmd) { cmd.disabled = true; cmd.textContent = '提交中…'; }
  if (hint) hint.textContent = '正在给目标账户增加资金，请稍候（提交期间不要关闭页面）…';
  try {
    const res = await apiPost('/api/admin/paper/inject', { amount, note, onlyTraded, batchId, signature:preview.signature }, 60000);
    if (res.failed) {
      hint.textContent = res.users + ' 户成功，' + res.failed + ' 户失败。请查看逐户结果并续跑原批次。';
      await loadPaper();
      return;
    }
    paperCapitalPendingId = '';
    toast(res.duplicate
      ? '该批次已经执行过，本次未重复加钱'
      : `已给 ${n(res.users)} 个账户各增加 ${n(res.amount).toLocaleString('zh-CN')} 元（合计 ${n(res.total).toLocaleString('zh-CN')} 元）`, 'ok');
    await loadPaper();
  } catch (err) {
    // 结果未知时保留 batchId：再点一次「给全部账户增加」会带同一批次号重试
    if (hint) hint.textContent = `提交失败：${err.message}。如不确定是否已执行，可直接再点一次（同一批次会按幂等处理）。`;
    toast(`增量资金失败：${err.message}`, 'err');
  } finally {
    if (cmd) { cmd.disabled = false; cmd.textContent = '给全部账户增加'; }
  }
}

async function resetPaperUser(id, name, currentInitial) {
  const raw = window.prompt(`把「${name}」的模拟账户清空并按初始资金重开。输入初始资金（元）：`, String(currentInitial || 1000000));
  if (raw === null) return;
  const initial = Number(raw);
  if (!Number.isFinite(initial) || initial < 10000 || initial > 100000000) {
    toast('初始资金需在 10,000 ~ 100,000,000 元之间', 'warn');
    return;
  }
  const u=state.paper?.users?.find(user=>user.id===id);
  if (!u || !window.confirm('确认重置「'+name+'」？当前总资产 '+n(u.total).toLocaleString()+' 元，持仓 '+u.positionCount+
    ' 只，未结委托 '+n(u.orderCount)+' 笔。将清空仓位、交易与自动策略，按 '+initial.toLocaleString()+' 元重开。')) return;
  try {
    await apiPost('/api/admin/paper/reset', { id, initial }, 30000);
    toast(`已重置「${name}」的模拟盘（初始 ${initial.toLocaleString('zh-CN')} 元）`, 'ok');
    await loadPaper();
  } catch (err) {
    toast(`重置失败：${err.message}`, 'err');
  }
}

function showPaperDetail(id) {
  const data = state.paper || {};
  const user = (data.users || []).find((u) => u.id === id);
  const wrap = $('#paperDetailWrap');
  const box = $('#paperDetail');
  if (!user || !wrap || !box) return;
  const title = $('#paperDetailTitle');
  if (title) title.textContent = `${user.username} 的模拟持仓`;
  const rows = (user.positions || []).map((p) => `<tr>
    <td><span class="t-name">${esc(p.name || p.code)}</span><span class="t-code">${esc(p.code)}</span></td>
    <td class="num">${n(p.shares).toLocaleString('zh-CN')}</td>
    <td class="num">${n(p.cost).toFixed(3)}</td>
    <td class="num">${n(p.price).toFixed(3)}</td>
    <td class="num">${n(p.marketValue).toLocaleString('zh-CN')}</td>
    <td class="num ${p.profit > 0 ? 'ok' : p.profit < 0 ? 'bad' : ''}">${p.profit > 0 ? '+' : ''}${n(p.profit).toLocaleString('zh-CN')}</td>
    <td class="num">${p.profitPct === null || p.profitPct === undefined ? '--' : `${n(p.profitPct).toFixed(2)}%`}</td>
    <td class="num ${p.realizedAmount > 0 ? 'ok' : p.realizedAmount < 0 ? 'bad' : ''}">${p.realizedAmount ? `${p.realizedAmount > 0 ? '+' : ''}${n(p.realizedAmount).toLocaleString('zh-CN')}` : '--'}</td>
  </tr>`).join('');
  const orderRows = (user.orders || []).slice(0, 8).map((o) => `<tr>
    <td class="nowrap muted">${o.createdAt ? esc(fmtClock(o.createdAt)) : '--'}</td>
    <td>${esc(o.name || o.code || '')}<br><small class="muted">${esc(o.code || '')}</small></td>
    <td>${o.side === 'buy' ? '买' : '卖'}</td>
    <td>${o.type === 'limit' ? `限价 ${n(o.limitPrice).toFixed(3)}` : '市价'}</td>
    <td class="num">${n(o.filledShares)} / ${n(o.shares)}</td>
    <td>${esc(o.status || '')}${o.lastCheck && o.lastCheck.reason ? `<br><small class="muted">${esc(o.lastCheck.reason)}</small>` : ''}</td>
  </tr>`).join('');
  const condCount = (user.conditions || []).filter((c) => c.status === 'active').length;
  const planCount = (user.plans || []).filter((p) => p.status === 'active').length;
  box.innerHTML = `<div class="admin-kv-list">
      <div class="admin-kv"><span>初始资金 / 累计追加 / 本金</span><b>${n(user.initial).toLocaleString('zh-CN')} / ${n(user.injected || 0).toLocaleString('zh-CN')} / ${n(user.principal || user.initial).toLocaleString('zh-CN')} 元</b></div>
      <div class="admin-kv"><span>可用资金</span><b>${n(user.cash).toLocaleString('zh-CN')} 元</b></div>
      <div class="admin-kv"><span>持仓市值 / 总资产</span><b>${n(user.marketValue).toLocaleString('zh-CN')} / ${n(user.total).toLocaleString('zh-CN')} 元</b></div>
      <div class="admin-kv"><span>累计盈亏</span><b>${user.profit > 0 ? '+' : ''}${n(user.profit).toLocaleString('zh-CN')} 元（${n(user.profitPct).toFixed(2)}%）</b></div>
      <div class="admin-kv"><span>自动化</span><b>未结委托 ${n(user.orderCount || 0)} 笔 · 条件单 ${n(condCount)} 条 · 计划 ${n(planCount)} 个 · 跟单 ${n(user.followers || 0)} 人${user.allowFollow === false ? ' · 已关闭跟单' : ''}</b></div>
      ${(user.periods && user.periods.todayPct !== null) ? `<div class="admin-kv"><span>今日 / 本月 / 今年</span><b>${user.periods.todayPct === null ? '--' : `${user.periods.todayPct.toFixed(2)}%`} / ${user.periods.monthPct === null ? '--' : `${user.periods.monthPct.toFixed(2)}%`} / ${user.periods.yearPct === null ? '--' : `${user.periods.yearPct.toFixed(2)}%`} · 最大回撤 ${user.periods.mdd === null ? '--' : `${user.periods.mdd.toFixed(2)}%`}</b></div>` : ''}
    </div>
    ${rows ? `<table class="admin-table"><thead><tr><th>标的</th><th>份额</th><th>成本</th><th>现价</th><th>市值</th><th>浮盈</th><th>收益率</th><th>已实现</th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="admin-empty">该账户当前空仓</div>'}
    ${orderRows ? `<h3 class="mt12">最近委托</h3><table class="admin-table"><thead><tr><th>时间</th><th>标的</th><th>方向</th><th>类型</th><th>成交 / 委托</th><th>状态</th></tr></thead><tbody>${orderRows}</tbody></table>` : ''}
    ${(user.corporate || []).length ? `<h3 class="mt12">分红除权入账</h3><table class="admin-table"><thead><tr><th>除权日</th><th>现金</th><th>股数变化</th><th>备注</th></tr></thead><tbody>${user.corporate.map((c) => `<tr><td>${esc(c.exDate || '')}</td><td class="num">+${n(c.cash).toLocaleString('zh-CN')}</td><td class="num">${n(c.sharesBefore)} → ${n(c.sharesAfter)}</td><td class="muted">${esc(c.note || '')}</td></tr>`).join('')}</tbody></table>` : ''}`;
  wrap.hidden = false;
  wrap.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/**
 * 仿真度开关（v2.27.0）
 * @param {boolean} allOn true = 一键全部开启（预设），false = 按当前勾选保存
 */
async function savePaperSimulation(allOn = false) {
  const pick = (sel, def) => {
    const el = $(sel);
    if (allOn) return true;
    return el ? el.checked : def;
  };
  const volumeCapPct = Number($('#paperTradingVolumePct') ? $('#paperTradingVolumePct').value : 10);
  if (!Number.isFinite(volumeCapPct) || volumeCapPct < 1 || volumeCapPct > 100) {
    toast('成交量上限比例需在 1 ~ 100 之间', 'warn');
    return;
  }
  const trading = {
    priceCage: pick('#paperTradingCage', false),
    auction: pick('#paperTradingAuction', false),
    limitQueue: pick('#paperTradingQueue', false),
    volumeCap: pick('#paperTradingVolume', false),
    volumeCapPct,
    slippageScale: pick('#paperTradingSlipScale', false),
    orderLimit: allOn ? true : (($('#paperTradingOrderLimit') || {}).checked === true),
  };
  const btn = $('#paperSaveSimulation');
  if (btn) btn.disabled = true;
  try {
    await apiPost('/api/admin/paper/config', { trading }, 20000);
    const on = Object.entries(trading).filter(([k, v]) => v === true && k !== 'volumeCapPct').map(([k]) => k);
    toast(allOn ? `已全部开启仿真度（${on.length} 项）` : '仿真度已保存（对新的成交生效）', 'ok');
    await loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindPaper() {
  const save = $('#paperSaveInitial');
  if (save) save.addEventListener('click', savePaperInitial);
  const capital = $('#paperCapitalBtn');
  if (capital) capital.addEventListener('click', submitPaperCapital);
  // v2.12.0：费率 / 交易规则 / 分红除权
  const feeBtn = $('#paperSaveFees');
  if (feeBtn) feeBtn.addEventListener('click', savePaperFees);
  const ruleBtn = $('#paperSaveTrading');
  if (ruleBtn) ruleBtn.addEventListener('click', savePaperTrading);
  // v2.27.0：仿真度开关
  const simBtn = $('#paperSaveSimulation');
  if (simBtn) simBtn.addEventListener('click', () => savePaperSimulation(false));
  const simAll = $('#paperSimulationAll');
  if (simAll) simAll.addEventListener('click', () => savePaperSimulation(true));
  const divBtn = $('#paperDivAdd');
  if (divBtn) divBtn.addEventListener('click', addPaperDividend);
  // v2.24.0：休市日清单 + 幽灵成交修复
  const holBtn = $('#paperSaveHolidays');
  if (holBtn) holBtn.addEventListener('click', savePaperHolidays);
  const rpPreview = $('#paperRepairPreview');
  if (rpPreview) rpPreview.addEventListener('click', () => runPaperRepair(true));
  const rpApply = $('#paperRepairApply');
  if (rpApply) rpApply.addEventListener('click', () => runPaperRepair(false));
  // 改了金额 / 范围 / 备注就当成新的批次，避免沿用上一次的 batchId 被幂等吞掉
  ['#paperCapitalAmount', '#paperCapitalNote', '#paperCapitalOnlyTraded'].forEach((sel) => {
    const el = $(sel);
    if (!el) return;
    el.addEventListener('input', () => { paperCapitalPendingId = ''; });
    el.addEventListener('change', () => { paperCapitalPendingId = ''; });
  });
  const close = $('#paperDetailClose');
  if (close) close.addEventListener('click', () => { const wrap = $('#paperDetailWrap'); if (wrap) wrap.hidden = true; });
}

/* v2.24.0：休市日清单（data/paper-holidays.json） */
async function loadPaperHolidaysAdmin() {
  try {
    const data = await api('/api/admin/paper/holidays', 15000);
    const days = (data && data.days) || [];
    const input = $('#paperHolidaysInput');
    if (input && document.activeElement !== input) input.value = days.join(', ');
    const hint = $('#paperHolidaysHint');
    if (hint) {
      hint.textContent = days.length
        ? `当前共 ${days.length} 天休市：${days.slice(0, 12).join('、')}${days.length > 12 ? ` 等 ${days.length} 天` : ''}`
        : '当前：未配置休市日（只按周末判断）';
    }
  } catch (err) {
    const hint = $('#paperHolidaysHint');
    if (hint) hint.textContent = `读取失败：${err.message}`;
  }
}

async function savePaperHolidays() {
  const input = $('#paperHolidaysInput');
  if (!input) return;
  const days = String(input.value || '')
    .split(/[\s,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  try {
    const res = await apiPost('/api/admin/paper/holidays', { days }, 15000);
    toast(`已保存 ${((res && res.days) || []).length} 天休市日`, 'ok');
    loadPaperHolidaysAdmin();
    loadPaper();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  }
}

/* v2.24.0：幽灵成交修复（按委托 fills 补记缺失的成交流水） */
async function runPaperRepair(dryRun) {
  const sel = $('#paperRepairUser');
  const id = sel ? sel.value : '';
  if (!id) { toast('先选一个用户', 'warn'); return; }
  if (!dryRun && !window.confirm('确认把缺失的成交补记到该账户？补记会立即改变现金与持仓。')) return;
  const box = $('#paperRepairResult');
  if (box) box.innerHTML = '<div class="admin-empty">处理中…</div>';
  try {
    const res = await apiPost('/api/admin/paper/repair-fills', { id, dryRun }, 60000);
    const items = res.items || [];
    const failed = res.failed || [];
    if (box) {
      box.innerHTML = `<p class="admin-note">${res.dryRun ? '预演' : '已补记'}：扫描 ${n(res.scanned)} 笔委托，缺成交 ${n(res.missing)} 笔，${res.dryRun ? '将补' : '已补'} ${n(res.fixed)} 笔，失败 ${n(failed.length)} 笔，金额合计 ${n(res.total).toLocaleString('zh-CN')} 元。</p>`
        + (items.length ? `<table class="admin-table"><thead><tr><th>时间</th><th>标的</th><th>方向</th><th>股数</th><th>均价</th><th>金额</th></tr></thead><tbody>${items.map((r) => `<tr><td>${esc(new Date(r.at || 0).toLocaleString('zh-CN'))}</td><td>${esc(r.name || r.secid || '')}</td><td>${r.side === 'sell' ? '卖出' : '买入'}</td><td class="num">${n(r.shares)}</td><td class="num">${n(r.price)}</td><td class="num">${n(r.amount).toLocaleString('zh-CN')}</td></tr>`).join('')}</tbody></table>` : '')
        + (failed.length ? `<table class="admin-table mt8"><thead><tr><th>标的</th><th>方向</th><th>股数</th><th>无法修复原因</th></tr></thead><tbody>${failed.map((r) => `<tr><td>${esc(r.name || r.secid || '')}</td><td>${r.side === 'sell' ? '卖出' : '买入'}</td><td class="num">${n(r.shares)}</td><td>${esc(r.reason || '')}</td></tr>`).join('')}</tbody></table>` : '');
    }
    if (!dryRun) { toast('补记完成', 'ok'); loadPaper(); }
  } catch (err) {
    if (box) box.innerHTML = `<div class="admin-empty">失败：${esc(err.message)}</div>`;
    toast(`修复失败：${err.message}`, 'err');
  }
}

/* ---------------- 持仓保存历史 / 本机 ⇄ NAS 数据互通（v2.9.2） ----------------
   背景：本机与线上 NAS 是两套 data/，用户在一边改的持仓另一边看不到；
   以前同步失败也没有任何提示。这里把「每次保存的快照」和「两边单向同步」
   做成两个可操作的卡片，先解释再动手，每次操作都留痕。
   -------------------------------------------------------------------------- */

async function loadPortfolioUsers(force = false) {
  if (!force && state.portfolioUsers && Date.now() - (state.portfolioUsersAt || 0) < 30000) {
    return state.portfolioUsers;
  }
  const data = await api('/api/admin/users');
  state.portfolioUsers = data.users || [];
  state.portfolioUsersAt = Date.now();
  return state.portfolioUsers;
}

function fillPortfolioUserSelect(sel, users) {
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = users
    .map((u) => `<option value="${esc(u.id)}">${esc(u.username)}${u.primary ? '（主账号）' : ''}</option>`)
    .join('');
  if (prev && users.some((u) => u.id === prev)) sel.value = prev;
}

/* ---------------- 持仓删除历史（v2.10.5） ----------------
   用户删掉「我的持仓」里的一个 TAB 或其中一只基金时，服务端只记录
   被删的那个 TAB（TAB 名称 + 基金 / 份额 / 成本 / 建仓日）。这里按 TAB
   展示删除记录，「详情」看当时的 TAB 数据，「恢复」按原状态写回。
   旧版本记录没有建仓日的，统一按 LEGACY_ADDED_DATE（2026-11-01）显示 / 恢复（v2.10.7）。
   -------------------------------------------------------------------------- */
// 与服务端 lib/store.js 的 LEGACY_ADDED_AT、前端 core.js 的 LEGACY_ADDED_DATE 保持一致
const LEGACY_ADDED_DATE = '2026-11-01';

function fmtDayOnly(ts) {
  if (!ts) return '-';
  try {
    return new Date(Number(ts)).toLocaleDateString('en-CA', { timeZone: 'Asia/Hong_Kong' });
  } catch { return String(ts); }
}

async function loadDeletionHistory() {
  const sel = $('#phUser');
  const box = $('#phList');
  const meta = $('#phMeta');
  if (!box) return;
  try {
    const users = await loadPortfolioUsers();
    fillPortfolioUserSelect(sel, users);
    const uid = (sel && sel.value) || (users[0] && users[0].id);
    if (!uid) {
      box.innerHTML = '<div class="admin-empty">还没有账号</div>';
      return;
    }
    if (sel && !sel.value) sel.value = uid;
    const pendingOnly = $('#phPending') && $('#phPending').checked ? '&pending=1' : '';
    const data = await api(`/api/admin/portfolio/deletions?userId=${encodeURIComponent(uid)}${pendingOnly}`);
    const items = data.items || [];
    const pending = items.filter((it) => !it.restoredAt).length;
    if (meta) {
      meta.textContent = `${data.user.username} · ${items.length} 条删除记录（待恢复 ${pending}）· 留档 ${data.retentionDays || 365} 天`;
    }
    if (!items.length) {
      box.innerHTML = `<div class="admin-empty">${pendingOnly ? '没有待恢复的删除记录' : '还没有删除记录（用户删除「我的持仓」里的 TAB / 基金后会出现在这里）'}</div>`;
      return;
    }
    const fundTable = (funds) => `<table class="admin-table admin-trash-snap"><thead><tr><th>基金</th><th>代码</th><th>份额</th><th>成本净值</th><th>建仓日</th></tr></thead><tbody>${(funds || []).map((f) => `<tr>
      <td>${esc(f.name || f.code)}</td>
      <td class="muted">${esc(f.code)}</td>
      <td class="num">${n(f.shares).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}</td>
      <td class="num">${f.cost ? Number(f.cost).toFixed(4) : '-'}</td>
      <td class="nowrap">${f.addedAt ? esc(fmtDayOnly(f.addedAt)) : `<span title="旧版本没记录建仓日：恢复时统一按 ${LEGACY_ADDED_DATE} 写回">${LEGACY_ADDED_DATE}<span class="muted">（旧记录默认）</span></span>`}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="muted">没有基金记录</td></tr>'}</tbody></table>`;
    box.innerHTML = `<table class="admin-table"><thead><tr>
        <th>删除时间</th><th>TAB 名称</th><th>删除类型</th><th>基金数</th><th>状态</th><th>操作</th>
      </tr></thead><tbody>${items.map((it) => {
        const tabName = it.portfolioName || (it.portfolioId === 'default' ? '主持仓' : it.portfolioId);
        const funds = Array.isArray(it.funds) ? it.funds : [];
        const tabFunds = Array.isArray(it.tabHoldings) ? it.tabHoldings : [];
        const count = Number(it.tabHoldingCount) || tabFunds.length || funds.length;
        const showTabFunds = tabFunds.length > 0 && (it.tabDeleted || tabFunds.length !== funds.length);
        return `<tr>
        <td class="nowrap">${esc(fmtClock(it.deletedAt))}</td>
        <td>${esc(tabName)}</td>
        <td>${it.tabDeleted ? '整个 TAB' : '单只基金'}</td>
        <td class="num">${count}</td>
        <td>${it.restoredAt ? `<span class="muted">已恢复 ${esc(fmtClock(it.restoredAt))}</span>` : '<span class="tone-up">待恢复</span>'}</td>
        <td class="nowrap">
          <button type="button" class="admin-btn" data-del-detail="${esc(it.id)}">详情</button>
          ${it.restoredAt ? '' : `<button type="button" class="admin-btn" data-del-restore="${esc(it.id)}" data-tab="${esc(tabName)}" data-count="${count}">恢复</button>`}
        </td>
      </tr>
      <tr class="admin-del-detail" data-del-detail-row="${esc(it.id)}" hidden><td colspan="6">
        <div class="admin-trash-detail-head">「${esc(tabName)}」· 删除于 ${esc(fmtClock(it.deletedAt))}${it.tabDeleted ? ' · 整个 TAB 被删除' : ''}</div>
        <div class="admin-del-section">本次删除的${it.tabDeleted ? ' TAB 数据' : '持仓'}（${funds.length} 只）</div>
        ${fundTable(funds)}
        ${showTabFunds ? `<div class="admin-del-section">删除时该 TAB 下的全部持仓（${tabFunds.length} 只，恢复时按这份写回）</div>${fundTable(tabFunds)}` : ''}
      </td></tr>`;
      }).join('')}</tbody></table>`;
    $$('[data-del-detail]', box).forEach((btn) => btn.addEventListener('click', () => {
      const row = box.querySelector(`[data-del-detail-row="${btn.getAttribute('data-del-detail')}"]`);
      if (row) row.hidden = !row.hidden;
    }));
    $$('[data-del-restore]', box).forEach((btn) => btn.addEventListener('click', () => {
      restoreDeletionEventEntry(uid, btn.getAttribute('data-del-restore'), btn.getAttribute('data-tab'), Number(btn.getAttribute('data-count')) || 0);
    }));
  } catch (err) {
    box.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

async function restoreDeletionEventEntry(userId, id, tabName, count) {
  if (!window.confirm(`按删除前的状态恢复「${tabName || '这个 TAB'}」（${count || 0} 只基金）？\n会保留原来的份额 / 成本 / 建仓日，盈亏统计仍从原建仓日开始（旧记录没有建仓日的按 ${LEGACY_ADDED_DATE} 恢复）；TAB 已被删除的会按原名称重建；现在已经有持仓的基金会跳过。`)) return;
  try {
    const out = await apiPost('/api/admin/portfolio/deletions/restore', { userId, id }, 30000);
    toast(out.message || '已恢复', 'ok', 6000);
    await loadDeletionHistory();
  } catch (err) {
    toast(`恢复失败：${err.message}`, 'err', 6000);
  }
}

async function transferPortfolioData(direction) {
  const sel = $('#ptUser');
  const result = $('#ptResult');
  const targetSel = $('#ptTarget');
  try {
    const users = await loadPortfolioUsers();
    fillPortfolioUserSelect(sel, users);
    const uid = (sel && sel.value) || (users[0] && users[0].id);
    if (!uid) { toast('还没有账号', 'warn'); return; }
    const mode = ($('#ptMode') && $('#ptMode').value) || 'merge';
    const target = (targetSel && targetSel.value) === 'nas' ? 'nas' : 'imac';
    const destLabel = target === 'nas' ? 'NAS' : 'iMac';
    const label = direction === 'pull' ? `${destLabel} → 本机` : `本机 → ${destLabel}`;
    const modeText = mode === 'replace' ? '整体覆盖（以来源为准）' : '合并（推荐）';
    if (!window.confirm(`${label}\n账号：${sel.options[sel.selectedIndex].textContent}\n模式：${modeText}\n\n操作前后都会留备份/快照，继续？`)) return;
    if (result) result.textContent = `正在执行…（${target === 'nas' ? '首次连接 NAS 可能要 10~30 秒' : '通过部署私钥连 iMac'}）`;
    const out = await apiPost('/api/admin/portfolio/transfer', { direction, userId: uid, mode, target }, 180000);
    if (result) result.textContent = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })} · ${out.message || '完成'}`;
    toast(out.message || '数据互通完成', 'ok', 5000);
    await loadDeletionHistory();
  } catch (err) {
    if (result) result.textContent = `失败：${err.message}`;
    toast(`数据互通失败：${err.message}`, 'err', 7000);
  }
}

function syncPortfolioTargetLabels() {
  const target = ($('#ptTarget') && $('#ptTarget').value) === 'nas' ? 'NAS' : 'iMac';
  if ($('#ptPush')) $('#ptPush').textContent = `本机 → ${target}`;
  if ($('#ptPull')) $('#ptPull').textContent = `${target} → 本机`;
}

function bindPortfolioCards() {
  const sel = $('#phUser');
  if (sel && !sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', loadDeletionHistory);
  }
  const reload = $('#phReload');
  if (reload && !reload.dataset.bound) {
    reload.dataset.bound = '1';
    reload.addEventListener('click', loadDeletionHistory);
  }
  const pending = $('#phPending');
  if (pending && !pending.dataset.bound) {
    pending.dataset.bound = '1';
    pending.addEventListener('change', loadDeletionHistory);
  }
  const target = $('#ptTarget');
  if (target && !target.dataset.bound) {
    target.dataset.bound = '1';
    target.addEventListener('change', syncPortfolioTargetLabels);
    syncPortfolioTargetLabels();
  }
  const push = $('#ptPush');
  if (push && !push.dataset.bound) {
    push.dataset.bound = '1';
    push.addEventListener('click', () => transferPortfolioData('push'));
  }
  const pull = $('#ptPull');
  if (pull && !pull.dataset.bound) {
    pull.dataset.bound = '1';
    pull.addEventListener('click', () => transferPortfolioData('pull'));
  }
}

/** 切到「持仓数据」页（v2.9.3 从模拟交易拆出）：先填账号下拉，再拉删除历史。
    之前「数据互通」卡的账号下拉要等点了按钮才填，刚进页面是空的，这次一并补上。 */
async function loadDataOps() {
  await loadDeletionHistory();
  try {
    const users = await loadPortfolioUsers();
    fillPortfolioUserSelect($('#ptUser'), users);
  } catch (err) {
    const box = $('#ptResult');
    if (box) box.textContent = `账号列表读取失败：${err.message}`;
  }
}

function bindDataOps() {
  bindPortfolioCards();
}

/* ---------------- 界面管理（v2.10.0） ---------------- */

const UI_FUND_MODULES = [
  ['sector', '板块资金', 'ETF 主力净流入 + 资金主线 + 板块明细'],
  ['theme', '板块总览', '基金主题按当日涨跌 / 连涨天数排序，点开看当日分时与历史走势'],
  ['dist', '基金涨跌分布', '上涨 / 下跌家数与分档柱状图、净值日'],
  ['openfund', '场外基金', '涨幅榜 / 跌幅榜 / 热门榜 / ETF 榜，含基金比较'],
  ['openflow', '场外资金流', '基金季报申购赎回（用户反馈参考性不强，默认隐藏）'],
  ['proxy', '每日代理', '目标 ETF 资金流按规模分摊（默认隐藏）'],
  ['flow', 'ETF 资金流', 'ETF 当日主力净流入明细（默认隐藏）'],
  ['stock', '股票型基金', '股票 / 指数 / 混合型基金排行与情报（默认隐藏）'],
  ['bond', '债基', '债券型基金排行（默认隐藏）'],
];
const UI_FUND_DEFAULTS = {
  sector: true, theme: true, dist: true, openfund: true,
  openflow: false, proxy: false, flow: false, stock: false, bond: false,
};

function renderUiModules() {
  const box = $('#uiModules');
  if (!box) return;
  const cfg = (state.uiConfig && state.uiConfig.fundModules) || UI_FUND_DEFAULTS;
  box.innerHTML = UI_FUND_MODULES.map(([key, label, desc]) => `
    <label class="admin-row admin-ui-row">
      <span><b>${esc(label)}</b><small>${esc(desc)}</small></span>
      <input type="checkbox" data-ui-module="${esc(key)}" ${cfg[key] !== false ? 'checked' : ''}>
    </label>`).join('');
  if (state.uiConfig?.etfFlowEnabled === false) {
    box.querySelectorAll('[data-ui-module="flow"],[data-ui-module="proxy"]').forEach(input => {
      input.disabled = true;
      input.checked = false;
      input.closest('label').querySelector('small').textContent = '服务端已停用 ETF 批量资金查询';
    });
  }
}

async function loadUi() {
  const box = $('#uiModules');
  if (box) box.innerHTML = '<div class="admin-empty">加载中…</div>';
  try {
    const data = await api('/api/ui/config', 12000);
    state.uiConfig = data;
    renderUiModules();
    if ($('#uiMeta')) {
      $('#uiMeta').textContent = data.updatedAt
        ? `最后保存 ${new Date(data.updatedAt).toLocaleString('zh-CN', { hour12: false })}`
        : '尚未保存过（当前为代码内置默认）';
    }
  } catch (err) {
    if (box) box.innerHTML = `<div class="admin-empty">读取失败：${esc(err.message)}</div>`;
  }
}

async function saveUi(fundModules) {
  const patch = fundModules || {};
  if (!fundModules) {
    $$('[data-ui-module]:not(:disabled)').forEach((el) => { patch[el.dataset.uiModule] = el.checked; });
  }
  const btn = $('#uiSave');
  if (btn) btn.disabled = true;
  try {
    const data = await apiPost('/api/admin/ui/config', { fundModules: patch }, 15000);
    state.uiConfig = data.config;
    renderUiModules();
    if ($('#uiMeta')) $('#uiMeta').textContent = `已保存 ${new Date(data.config.updatedAt).toLocaleString('zh-CN', { hour12: false })}`;
    toast('界面设置已保存，前端刷新后生效', 'ok');
  } catch (err) {
    toast(`保存失败：${err.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function bindUi() {
  $('#uiSave') && $('#uiSave').addEventListener('click', () => saveUi());
  $('#uiReset') && $('#uiReset').addEventListener('click', () => saveUi({ ...UI_FUND_DEFAULTS }));
}

/* ---------------- 启动 ---------------- */

function bindChrome() {
  $('#adminLoginForm').addEventListener('submit', doLogin);
  $('#adminLogout').addEventListener('click', async () => {
    livePanel?.stop();
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    location.replace('/admin.html');
  });
  // 菜单点进来：分组菜单恢复到上次停留的子页（tab），单页菜单直接切过去
  $$('#adminNav button').forEach((btn) => btn.addEventListener('click', () => {
    const key = btn.dataset.sec;
    switchSection(TAB_GROUP[key] ? (state.groupTab[key] || key) : key);
  }));
  // 分组顶部的 tab（只绑一次，事件委托；tab 是 switchSection 动态渲染的）
  const tabBox = $('#adminTabs');
  if (tabBox) {
    tabBox.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-tab]');
      if (btn) switchSection(btn.dataset.tab);
    });
  }
  // 概览 / 系统状态里的「查看全部 / 查看日志」跨页跳转
  $$('[data-goto-sec]').forEach((btn) => btn.addEventListener('click', () => switchSection(btn.dataset.gotoSec)));
  $('#adminRefresh').addEventListener('click', () => loadSection(state.section));
  bindLogs();
  bindDeploy();
  bindSwitch();
  witnessPanel=window.mountWitness?.({$,api,apiPost,esc,toast,dateTime:fmtDateTime,age:swAgo,
    active:()=>state.section==='witness' && !$('#adminApp').hidden,superUser:swIsSuper});
  bindStrategy();
  bindPaper();
  bindQuant();
  livePanel = window.mountQuantLive?.({
    $, api, esc, quantEngineName, quantPrediction, quantFloorSummary,
    active: () => state.section === 'quantLive' && !$('#adminApp').hidden,
  });
  bindDataOps();
  bindUi();
  bindChangelog();
  stTipBind();
  stModalBind();
  setInterval(() => {
    if (document.hidden || $('#adminApp').hidden) return;
    if (state.section === 'quant') loadQuant();
    else if (state.section === 'overview') loadTaskStatus();
    else if (state.section === 'logins') loadLogins();
    else if (state.section === 'stats') loadStats();
    else if (state.section === 'system') loadSystem(); // 走 15 秒缓存，不额外打 SSH
  }, 60000);
}

async function loadTaskStatus() {
  const actor=state.me;
  try {
    const data=await api('/api/admin/tasks');
    if (state.me!==actor || !data.tasks) return;
    const bad = t=>t.failures || t.late;
    const issues=data.tasks.filter(bad);
    const markets={stock:'个股',cn:'A 股',fund:'基金',global:'全球',commodities:'商品',fx:'外汇'};
    $('#opsQuality').innerHTML=quantTable(['市场','取数时间','主来源','报价覆盖','补位','昨收','无时刻','最早报价'],(data.quality||[]).map(row=>[
      esc(markets[row.group]||row.group),esc(fmtClock(row.at)),esc(row.primary),n(row.received)+'/'+n(row.requested),n(row.fallback),
      n(row.previous),n(row.undated),row.oldest?esc(fmtDateTime(row.oldest)):'—'
    ]),'本机尚无报价样本');
    $('#opsPush').textContent=data.push ? '最近推送 '+fmtDateTime(data.push.at)+' · '+(data.push.ok?'成功':'失败，请查看推送记录') : '暂无推送记录';
    $('#opsMeta').textContent=[data.role, data.store, 'v'+data.version, '回测任务 '+data.jobs, '异常 '+issues.length, fmtClock(data.at)].join(' · ');
    $('#opsTasks').innerHTML = data.tasks.filter(t=>!$('#opsErrors').checked || bad(t)).map(t=>{
      const label = t.failures ? '连续失败 '+t.failures+' 次' : t.late?'延迟':t.running?'运行中':t.success?'已检查':'待首次检查';
      let detail=t.error || t.detail || (t.skips?'上轮未结束，跳过 '+t.skips+' 次':'');
      const scan=data.alertScan;
      if (t.key==='alerts' && scan && !scan.standby && !scan.running && scan.maxQueueMs!=null) {
        detail+=' · 账户排队 P95 '+n(scan.p95QueueMs)+' ms，最长 '+n(scan.maxQueueMs)+' ms';
        if (scan.trendLoads || scan.deferred) {
          detail+=' · 日线 '+n(scan.trendLoads)+' 只，缺失或过期 '+n(scan.trendUnavailable)
            +' · 趋势规则最长等待 '+(scan.maxRuleWaitMs/1000).toFixed(1)+' 秒，轮转补查 '+n(scan.resumedRules)+' 条';
        }
      }
      return '<div class="ops-task'+(bad(t)?' warn':'')+'"><div><b>'+esc(t.label)+'</b><span>'+esc(label)+'</span></div>'
        +'<small>'+(t.success?'最近成功 '+esc(fmtClock(t.success)):'尚无成功记录')+(t.ms!=null?' · '+n(t.ms)+' ms':'')+'</small>'
        +'<p>'+esc(detail)+'</p></div>';
    }).join('') || '<p>当前没有异常任务</p>';
    $('#opsEvents').textContent=data.events.slice(0,3).map(e=>fmtClock(e.at)+' '+data.tasks.find(t=>t.key===e.key)?.label+' '+e.message).join(' · ') ||
      '每分钟检查一次。这里显示本进程的调度结果，休市或没有待处理数据也可正常完成检查。';
  } catch(err) { if (actor===state.me) $('#opsMeta').textContent='任务状态读取失败，'+err.message; }
}
function openOps(title) {
  const dialog=$('#opsDialog');
  $('#opsTitle').textContent=title;
  $('#opsContent').replaceChildren();
  if (!dialog.open) dialog.showModal();
  return $('#opsContent');
}

function editScopes(id) {
  const u=state.users.find(x=>x.id===id);
  if (!u || state.me.role!=='super') return;
  const box=openOps(u.username+' 的管理权限');
  const names={capital:'批量加资、重置与账本修复',rules:'全局规则、休市日与分红',restore:'持仓恢复'};
  box.innerHTML='<p>仅影响后台管理操作。本人自选量化仍然可用。</p>'+Object.entries(names).map(([key,title])=>
    '<label class="quant-setting"><input type="checkbox" value="'+key+'" '+(!u.scopes || u.scopes.includes(key)?'checked':'')+'>'+title+'</label>').join('')+
    '<button type="button" class="admin-btn primary">保存权限</button>';
  box.querySelector('button').onclick=async()=>{
    const scopes=[...box.querySelectorAll('input:checked')].map(f=>f.value);
    try {
      await apiPost('/api/admin/users/scopes',{id,scopes});
      $('#opsDialog').close();
      await loadUsers();
      toast('权限已保存');
    } catch(err){toast(err.message,'err');}
  };
}

async function showBatch(id) {
  const actor=state.me;
  try {
    const job=await api('/api/admin/paper/capital-details?batchId='+encodeURIComponent(id));
    if (actor!==state.me) return;
    const box=openOps('加资明细 · '+id);
    const done=new Set(job.done);
    const reasons=new Map((job.result?.failures || []).map(r=>[r.username,r.reason]));
    const rows=job.targets.map(u=>[u.username,done.has(u.id)?'已完成':reasons.get(u.username)||'未完成']);
    box.innerHTML='<p>每户 '+job.amount.toLocaleString()+' 元 · 完成 '+done.size+'/'+rows.length+' 户</p><button type="button" class="admin-btn">导出明细</button>'
      +(done.size<rows.length || !job.result?' <button class="admin-btn primary" data-resume>'
        +(done.size<rows.length?'续跑未完成账户':'核对并完成批次')+'</button>':'')
      +'<div class="admin-table-wrap">'+quantTable(['用户名','结果'],rows.map(r=>r.map(x=>esc(x))))+'</div>';
    box.querySelector('button').onclick=()=>{
      const url=URL.createObjectURL(new Blob([JSON.stringify(job,null,2)],{type:'application/json'}));
      const a=document.createElement('a');
      a.href=url;a.download='capital-'+id+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
    };
    const resume=box.querySelector('[data-resume]');
    if (resume) resume.onclick=()=>{
      $('#paperCapitalAmount').value=job.amount;
      $('#paperCapitalNote').value=job.note;
      $('#paperCapitalOnlyTraded').checked=job.onlyTraded;
      paperCapitalPendingId=id;
      $('#opsDialog').close();
      submitPaperCapital();
    };
  } catch(err){toast(err.message,'warn');}
}

function bindOps() {
  $('#opsErrors').addEventListener('change',loadTaskStatus);
  document.addEventListener('click',event=>{
    const btn=event.target.closest('button');
    if(btn?.dataset.batch) showBatch(btn.dataset.batch);
    if(btn?.dataset.scopes) editScopes(btn.dataset.scopes);
  });
  const page = next=>{
    state.paperPage=next;
    if(state.paper) renderPaperPage(state.paper.users || [],state.paper.config||{});
  };
  $('#paperSearch').oninput=()=>page(0);
  $('#paperPrev').onclick=()=>page(state.paperPage-1);
  $('#paperNext').onclick=()=>page(state.paperPage+1);
}

bindOps();
bindChrome();
checkSession();
