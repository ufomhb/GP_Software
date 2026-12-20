'use strict';
/**
 * HTTP 路由分发（P2 从 server.js 外移，2026-11-15）
 *
 * 只做「路径 → 处理函数」的分发：鉴权、管理员、行情/数据接口三组。
 * 所有数据能力由 createHttpRoutes(deps) 注入，模块本身不读文件、不碰数据库。
 *
 * 依赖约定：deps 里的每一项都必须是 server.js 的顶层绑定；
 * 少传一个会在启动时抛 ReferenceError（而不是等到某个接口 500）。
 */
function createHttpRoutes(deps) {
  const {
    ALLOW_REGISTER,
    FUND_SORT_MAP,
    HOST,
    LOGIN_FAIL_LIMIT,
    LOGIN_FAIL_IP_LIMIT,
    LOGIN_FAIL_WINDOW,
    PORT,
    PUSH_FILE,
    ROLE_RANK,
    SECTOR_PERIODS,
    STATS_FILE,
    STATS_ONLINE_WINDOW,
    STOCK_FUND_TYPES,
    STORE_MODE,
    VERSION,
    accessUrls,
    analyze,
    applySourceConfig,
    clientIp,
    crypto,
    currentUser,
    dataStore,
    datacenter,
    deployToNas,
    deployToImac,
    switchover,
    healthExtra,
    dropSession,
    estimateFundDayPctBatch,
    fetchFundMNFInfo,
    getAlertBox,
    saveAlertBox,
    getPaperAlertBox,
    savePaperAlertBox,
    getFundAlertBox,
    saveFundAlertBox,
    getAlertCenter,
    getArchiveStatus,
    // v2.33.0：读某一天的市场快照（只读、需登录；文件内容不含账号/持仓）
    readArchive,
    getPaper,
    getPaperAdminOverview, taskStatus, grantsFor, saveGrants, capitalDetails,
    paperQuant,
    paperResearch,
    getPaperPnl,
    getPaperConfig,
    getUiConfig,
    saveUiConfig,
    getPaperRanking,
    getPaperRankingDetail,
    injectPaperCapital,
    getFundPnlSeries,
    paperTrade,
    resetPaper,
    // v2.12.0：模拟盘自动化（委托/条件单/网格定投/跟单/复盘/分红除权）
    paperSweepAccount,
    paperSeedEquityFor,
    rebuildAllPaperEquity,
    cancelPaperOrder,
    // v2.27.0：改单 / 资金流水 / 交割单 / 持仓导出
    replacePaperOrder,
    paperFlowOf,
    paperStatementOf,
    paperExportPositions,
    createPaperCondition,
    cancelPaperCondition,
    createPaperPlan,
    updatePaperPlan,
    deletePaperPlan,
    followPaperUser,
    unfollowPaperUser,
    setPaperAllowFollow,
    getPaperReview,
    paperExportCsv,
    repairPaperFills,
    addCorporateEvent,
    removeCorporateEvent,
    // v2.24.0：休市日清单
    loadPaperHolidays,
    savePaperHolidays,
    savePaperConfig,
    // v2.9.2：持仓多端合并 + 写入审计/快照
    portfolioRevOf,
    recordPortfolioWrite,
    listPortfolioHistory,
    restorePortfolioSnapshot,
    transferPortfolio,
    // v2.10.3：持仓回收站（删除留档 / 按原值恢复）
    listHoldingTrash,
    restoreHoldingTrash,
    // v2.10.4：按删除时的 TAB 快照整组恢复
    restoreHoldingTab,
    // v2.10.5：按「被删的那个 TAB」汇总的删除历史
    listDeletionEvents,
    restoreDeletionEvent,
    // v2.10.0：多份持仓组合（主持仓 + 额外组合）
    mutatePortfolioGroup,
    publicPortfolioList,
    fetchQuoteList,
    flushStats,
    fs,
    fundAnalytics,
    getAdvice,
    getBattle,
    getChangelog,
    getChinaDistribution,
    getConvertibleBoard,
    getCsi300FundRatio,
    getDailyProxyBoard,
    getEtfFlow,
    getFlow,
    getFundCompare,
    getFundDetail,
    getFundHoldingsHistory,
    getFundMetrics,
    getFundSearch,
    getFundSectorFlow,
    getFundWarnings,
    getFundWatch,
    getHotFunds,
    getIndexCompare,
    getIndexPeriods,
    getIntraday,
    getKline,
    getLadder,
    getMetalsIntraday,
    getMoneyMoves,
    getNews,
    getOpenFundFlow,
    getOverview,
    getPortfolioHealth,
    getRank,
    getScreener,
    scoreScreenerStocks,
    getSearch,
    getSectorConfirm,
    getSectorExport,
    getSectorMembers,
    getSectorPeriod,
    getSectors,
    getStock,
    getStockFundDetail,
    getStockFundRank,
    getStockFundSectors,
    getSystemLogs,
    getSystemStatus,
    getTenDay,
    getTimelineData,
    getMarketTurnover,
    getUSDashboard,
    getUSDistribution,
    getUsMinutes,
    getWatchlist,
    hashPassword,
    invalidateUserSessions,
    inviteMatches,
    isSuperUser,
    issueSession,
    lanAddresses,
    lastDateKeys,
    loadPortfolio,
    loadUsers,
    loginFails,
    loginKey,
    // v2.33.0：IP 维度限流 + 限流表上限 + 异步口令校验（登录链路不再阻塞事件循环）
    loginKeyIp,
    pruneLoginFails,
    verifyPasswordAsync,
    logsStore,
    num,
    probeSource,
    publicUser,
    recordLoginEvent,
    recordViewPing,
    registerAllowed,
    requireAdmin,
    requireSuper,
    resolveFundTodayPct,
    roleOf,
    runSource,
    sanitizePortfolio,
    savePortfolio,
    saveUsers,
    shanghaiToday,
    sourceStatus,
    statsDateKey,
    statsForDayUser,
    statsStore,
    strategyLog,
    topIpOf,
    userDataFile,
    userStatsSummary,
    verifyPassword,
  } = deps;

/**
 * 预警盒写操作的版本校验（v2.33.0）
 *
 * 三类云端预警（自选股 / 模拟盘 / 基金）以前都是「整份覆盖」：
 * 另一个设备拿着旧列表一提交，就把服务端刚触发的 active=false 重置回未触发，
 * 同一条规则会再推一次。现在客户端带上加载时的 updatedAt 作为 baseRev，
 * 服务端版本不一致就 409，让前端先同步再改。
 * 只切换开关（不带 items）时不校验——开关不是整份覆盖。
 */
function assertAlertRev(current, body) {
  const baseRev = Number(body && body.baseRev) || 0;
  if (!baseRev) return;
  if (!body || body.items === undefined) return;
  const cur = Number(current && current.updatedAt) || 0;
  if (cur && cur !== baseRev) {
    throw Object.assign(new Error('云端预警已被其他设备更新，请刷新后再改'), { status: 409, updatedAt: cur });
  }
}

async function handleAuth(req, res, url) {
  const p = url.pathname;
  if (p === '/api/auth/me') {
    const user = currentUser(req);
    return { ok: true, user: user ? publicUser(user) : null };
  }
  if (p === '/api/auth/register') {
    if (req.method !== 'POST') throw Object.assign(new Error('方法不允许'), { status: 405 });
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    if (!/^[\w\u4e00-\u9fa5.-]{3,20}$/.test(username)) {
      throw Object.assign(new Error('用户名需为 3-20 位中文、字母、数字、下划线、点或横线'), { status: 400 });
    }
    if (password.length < 6 || password.length > 64) {
      throw Object.assign(new Error('密码长度需为 6-64 位'), { status: 400 });
    }
    const store = loadUsers();
    // P0：注册默认关闭；空库时允许创建第一个账号（bootstrap），之后需要 ALLOW_REGISTER=1 或邀请码。
    if (store.users.length > 0) {
      if (!ALLOW_REGISTER) {
        throw Object.assign(new Error('注册已关闭，请联系管理员开通账号'), { status: 403 });
      }
      if (!inviteMatches(body.invite)) {
        throw Object.assign(new Error('邀请码不正确'), { status: 403 });
      }
      if (!registerAllowed(req)) {
        throw Object.assign(new Error('注册过于频繁，请稍后再试'), { status: 429 });
      }
    }
    if (store.users.some((u) => String(u.username).toLowerCase() === username.toLowerCase())) {
      throw Object.assign(new Error('该用户名已被注册'), { status: 409 });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: `u${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`,
      username,
      salt,
      hash: hashPassword(password, salt),
      primary: store.users.length === 0,
      role: store.users.length === 0 ? 'admin' : 'user',
      createdAt: new Date().toISOString(),
    };
    store.users.push(user);
    saveUsers(store);
    // 主账号沿用推送配置里的持仓；其它账号从空白开始。
    if (!user.primary) savePortfolio(user, { funds: [], holdings: {}, watchlist: [] });
    // v2.9.0：注册也支持「7 天免登录」（同一次请求里勾选）
    const rememberRegister = body.remember === true || body.remember === '1';
    issueSession(req, res, user, { remember: rememberRegister });
    recordLoginEvent(req, {
      user, ok: true, action: 'register', reason: rememberRegister ? '7 天免登录' : '',
    });
    return { ok: true, user: publicUser(user) };
  }
  if (p === '/api/auth/login') {
    if (req.method !== 'POST') throw Object.assign(new Error('方法不允许'), { status: 405 });
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const ip = clientIp(req);
    const failKey = loginKey(req, username);
    const ipFailKey = typeof loginKeyIp === 'function' ? loginKeyIp(req) : '';
    const fail = loginFails.get(failKey);
    const ipFail = ipFailKey ? loginFails.get(ipFailKey) : null;
    const blocked = (rec) => rec && Number(rec.until) > Date.now();
    if (blocked(fail) || blocked(ipFail)) {
      const until = Math.max(Number(fail && fail.until) || 0, Number(ipFail && ipFail.until) || 0);
      const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
      throw Object.assign(new Error(`尝试次数过多，请 ${mins} 分钟后再试`), { status: 429 });
    }
    const store = loadUsers();
    const user = store.users.find((u) => String(u.username).toLowerCase() === username.toLowerCase());
    // v2.33.0：异步 scrypt，命中真实账号时不再阻塞事件循环（行情请求不跟着卡）
    const passwordOk = user
      ? await (typeof verifyPasswordAsync === 'function'
        ? verifyPasswordAsync(password, user.salt, user.hash)
        : Promise.resolve(verifyPassword(password, user.salt, user.hash)))
      : false;
    if (!user || !passwordOk) {
      const bump = (key, prev, limit) => {
        const fresh = prev && prev.since > Date.now() - LOGIN_FAIL_WINDOW ? prev : { count: 0, since: Date.now() };
        fresh.count = Number(fresh.count || 0) + 1;
        fresh.until = fresh.count >= limit ? Date.now() + LOGIN_FAIL_WINDOW : 0;
        loginFails.set(key, fresh);
      };
      bump(failKey, fail, LOGIN_FAIL_LIMIT);
      // IP 维度阈值高得多（防用户名枚举，但不能误伤同一 IP 的其它账号）
      if (ipFailKey) bump(ipFailKey, ipFail, (typeof LOGIN_FAIL_IP_LIMIT === 'number' ? LOGIN_FAIL_IP_LIMIT : 30));
      if (typeof pruneLoginFails === 'function') pruneLoginFails();
      recordLoginEvent(req, { user: user || null, username, ok: false, action: 'login', reason: '用户名或密码错误' });
      throw Object.assign(new Error('用户名或密码错误'), { status: 401 });
    }
    loginFails.delete(failKey);
    // IP 聚合记录保留：不然攻击者成功登录一次就能把自己的枚举记录清零
    user.lastLoginAt = new Date().toISOString();
    user.lastLoginIp = ip;
    user.loginCount = (Number(user.loginCount) || 0) + 1;
    saveUsers(store);
    // v2.9.0：勾选「7 天免登录」→ 会话跳过每日 0 点失效，Cookie 7 天；
    // 后台登录记录仍照常落一条（说明列标「7 天免登录」），便于审计。
    const remember = body.remember === true || body.remember === '1';
    issueSession(req, res, user, { remember });
    recordLoginEvent(req, { user, ok: true, action: 'login', reason: remember ? '7 天免登录' : '' });
    return { ok: true, user: publicUser(user) };
  }
  // 登录页的「修改密码」：校验旧密码后重设，并让该账号所有旧会话失效。
  if (p === '/api/auth/password') {
    if (req.method !== 'POST') throw Object.assign(new Error('方法不允许'), { status: 405 });
    const body = req.body || {};
    const username = String(body.username || '').trim();
    const oldPassword = String(body.oldPassword || '');
    const newPassword = String(body.newPassword || '');
    const ip = clientIp(req);
    const failKey = loginKey(req, username);
    const fail = loginFails.get(failKey);
    if (fail && Number(fail.until) > Date.now()) {
      const mins = Math.ceil((fail.until - Date.now()) / 60000);
      throw Object.assign(new Error(`尝试次数过多，请 ${mins} 分钟后再试`), { status: 429 });
    }
    if (!username) throw Object.assign(new Error('请填写用户名'), { status: 400 });
    if (newPassword.length < 6 || newPassword.length > 64) {
      throw Object.assign(new Error('新密码长度需为 6-64 位'), { status: 400 });
    }
    const store = loadUsers();
    const user = store.users.find((u) => String(u.username).toLowerCase() === username.toLowerCase());
    const oldOk = user
      ? await (typeof verifyPasswordAsync === 'function'
        ? verifyPasswordAsync(oldPassword, user.salt, user.hash)
        : Promise.resolve(verifyPassword(oldPassword, user.salt, user.hash)))
      : false;
    if (!user || !oldOk) {
      const fresh = fail && fail.since > Date.now() - LOGIN_FAIL_WINDOW ? fail : { count: 0, since: Date.now() };
      fresh.count = Number(fresh.count || 0) + 1;
      fresh.until = fresh.count >= LOGIN_FAIL_LIMIT ? Date.now() + LOGIN_FAIL_WINDOW : 0;
      loginFails.set(failKey, fresh);
      if (typeof pruneLoginFails === 'function') pruneLoginFails();
      recordLoginEvent(req, { user: user || null, username, ok: false, action: 'password', reason: '原密码不正确' });
      throw Object.assign(new Error('用户名或原密码不正确'), { status: 400 });
    }
    if (await (typeof verifyPasswordAsync === 'function'
      ? verifyPasswordAsync(newPassword, user.salt, user.hash)
      : Promise.resolve(verifyPassword(newPassword, user.salt, user.hash)))) {
      throw Object.assign(new Error('新密码不能与原密码相同'), { status: 400 });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    user.salt = salt;
    user.hash = hashPassword(newPassword, salt);
    user.updatedAt = new Date().toISOString();
    saveUsers(store);
    invalidateUserSessions(user.id);
    loginFails.delete(failKey);
    recordLoginEvent(req, { user, ok: true, action: 'password' });
    return { ok: true, username: user.username };
  }
  if (p === '/api/auth/logout') {
    // v2.33.0：只允许 POST。以前任何方法都放行，跨站顶层导航（<img>/<a> 或表单 GET）
    // 就能把用户踢下线，属于低成本骚扰。
    if (req.method !== 'POST') throw Object.assign(new Error('方法不允许'), { status: 405 });
    dropSession(req, res);
    return { ok: true };
  }
  throw Object.assign(new Error('未知接口'), { status: 404 });
}

async function handleAdmin(req, res, url) {
  const actor = requireAdmin(req);
  const actorRank = ROLE_RANK[roleOf(actor)];
  const p = url.pathname;
  const q = url.searchParams;

  if (p === '/api/admin/tasks' && req.method === 'GET') return taskStatus();
  if (p === '/api/admin/paper/capital-details' && req.method === 'GET') {
    const job = capitalDetails(q.get('batchId') || '');
    if (!job) throw Object.assign(new Error('该批次暂无逐户记录'),{status:404});
    return job;
  }
  if (p === '/api/admin/users/scopes' && req.method === 'POST') {
    requireSuper(req);
    const target = loadUsers().users.find(u=>u.id===req.body?.id);
    const scopes = req.body?.scopes;
    if (!target || roleOf(target)!=='admin' || !Array.isArray(scopes)
      || scopes.some(k=>!['capital','rules','restore'].includes(k))) {
      throw Object.assign(new Error('只能为普通管理员配置有效的业务权限'),{status:400});
    }
    const before = grantsFor(target.id);
    saveGrants(target.id, [...new Set(scopes)]);
    recordLoginEvent(req, {user:actor,ok:true,action:'role', reason:target.username+' 业务权限 '+(before?.join('/')??'默认全部')+' → '+(scopes.join('/')||'全部关闭')});
    return {ok:true};
  }
  if (req.method === 'POST' && !isSuperUser(actor)) {
    const scope = ['/api/admin/paper/inject','/api/admin/paper/reset','/api/admin/paper/repair-fills','/api/admin/paper/rebuild-equity'].includes(p) ? 'capital'
      : /^\/api\/admin\/paper\/(config|holidays|dividends)(\/|$)/.test(p) ? 'rules'
      : p.startsWith('/api/admin/portfolio/') && p.includes('restore') ? 'restore' : '';
    if (scope) {
      const allowed = grantsFor(actor.id);
      if (Array.isArray(allowed) && !allowed.includes(scope)) throw Object.assign(new Error('该操作需要超级管理员授予相应业务权限'),{status:403});
    }
  }
  if (p === '/api/admin/users' && req.method === 'GET') {
    const todayKey = statsDateKey();
    const cutoff = Date.now() - STATS_ONLINE_WINDOW;
    const users = loadUsers().users
      .map((u) => {
        const today = statsForDayUser(todayKey, u.id);
        const week = userStatsSummary(u.id, 7);
        return {
          ...publicUser(u),
          scopes: isSuperUser(actor) && roleOf(u)==='admin' ? grantsFor(u.id) : undefined,
          lastLoginIp: u.lastLoginIp || '',
          today: today
            ? {
                requests: Number(today.requests) || 0,
                bytes: Number(today.bytes) || 0,
                activeMs: Number(today.activeMs) || 0,
                logins: Number(today.logins) || 0,
                lastSeen: Number(today.lastSeen) || 0,
                ip: topIpOf(today),
              }
            : null,
          week,
          online: Boolean(today && Number(today.lastSeen) > cutoff),
        };
      })
      .sort((a, b) => {
        if (a.primary !== b.primary) return a.primary ? -1 : 1;
        if (a.role !== b.role) return ROLE_RANK[b.role] - ROLE_RANK[a.role];
        return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
      });
    return { ok: true, users, onlineWindowSec: STATS_ONLINE_WINDOW / 1000 };
  }

  if (p === '/api/admin/users/role' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.id || '');
    if (!isSuperUser(actor) && Array.isArray(grantsFor(actor.id)) && grantsFor(actor.id).length<3) {
      throw Object.assign(new Error('已限制业务权限的管理员不能修改其他账户角色'), {status:403});
    }
    const nextRole = ['user', 'admin', 'super'].includes(String(body.role)) ? String(body.role) : 'user';
    const store = loadUsers();
    const target = store.users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const targetRole = roleOf(target);
    if (target.id === actor.id) throw Object.assign(new Error('不能修改自己的角色'), { status: 400 });
    if (targetRole === 'super' && actorRank < ROLE_RANK.super) {
      throw Object.assign(new Error('只有超级管理员可以修改超级管理员'), { status: 403 });
    }
    if (nextRole === 'super' && actorRank < ROLE_RANK.super) {
      throw Object.assign(new Error('只有超级管理员可以授予超级管理员'), { status: 403 });
    }
    if (target.primary && nextRole === 'user') {
      throw Object.assign(new Error('主账号必须保留管理员权限'), { status: 400 });
    }
    const admins = store.users.filter((u) => ROLE_RANK[roleOf(u)] >= ROLE_RANK.admin).length;
    if (ROLE_RANK[targetRole] >= ROLE_RANK.admin && ROLE_RANK[nextRole] < ROLE_RANK.admin && admins <= 1) {
      throw Object.assign(new Error('至少要保留一个管理员'), { status: 400 });
    }
    const supers = store.users.filter((u) => roleOf(u) === 'super').length;
    if (targetRole === 'super' && nextRole !== 'super' && supers <= 1) {
      throw Object.assign(new Error('至少要保留一个超级管理员'), { status: 400 });
    }
    if (nextRole === 'user' && targetRole !== 'user') paperQuant.disable(target);
    target.role = nextRole;
    target.updatedAt = new Date().toISOString();
    saveUsers(store);
    recordLoginEvent(req, { user: actor, ok: true, action: 'role', reason: `${target.username}: ${targetRole} -> ${nextRole}` });
    return { ok: true, user: { id: target.id, username: target.username, role: nextRole } };
  }

  // 管理员重置某个用户的密码（不需要旧密码）；重置后该用户所有会话失效。
  if (p === '/api/admin/users/password' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.id || '');
    const password = String(body.password || '');
    if (password.length < 6 || password.length > 64) {
      throw Object.assign(new Error('密码长度需为 6-64 位'), { status: 400 });
    }
    const store = loadUsers();
    const target = store.users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const targetRank = ROLE_RANK[roleOf(target)];
    if (targetRank >= actorRank && !isSuperUser(actor)) {
      throw Object.assign(new Error('不能重置同级或更高级别用户的密码'), { status: 403 });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    target.salt = salt;
    target.hash = hashPassword(password, salt);
    target.updatedAt = new Date().toISOString();
    saveUsers(store);
    invalidateUserSessions(target.id);
    recordLoginEvent(req, { user: actor, ok: true, action: 'reset', reason: `重置 ${target.username} 的密码` });
    return { ok: true, id: target.id, username: target.username };
  }

  // 强制下线：清掉该用户全部会话（不删账号）。
  if (p === '/api/admin/users/kick' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.id || '');
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const targetRank = ROLE_RANK[roleOf(target)];
    if (targetRank >= actorRank && !isSuperUser(actor)) {
      throw Object.assign(new Error('不能强制同级或更高级别用户下线'), { status: 403 });
    }
    const changed = invalidateUserSessions(target.id);
    recordLoginEvent(req, { user: actor, ok: true, action: 'kick', reason: `强制下线 ${target.username}` });
    return { ok: true, username: target.username, sessions: changed };
  }

  /* ---------------------------------------------------------
     模拟交易控制（v2.9.0）
     - GET  /api/admin/paper          全部用户模拟盘 + 全局配置
     - POST /api/admin/paper/config   初始资金 / 排行榜黑名单
     - POST /api/admin/paper/reset    重置某个用户的模拟盘（可指定初始资金）
     --------------------------------------------------------- */
  if (p === '/api/admin/paper' && req.method === 'GET') {
    return getPaperAdminOverview();
  }
  if (p === '/api/admin/paper/quant' && req.method === 'GET') {
    return paperQuant.status(actor);
  }
  if (p === '/api/admin/paper/quant/live' && req.method === 'GET') {
    return paperQuant.live(actor);
  }
  if (p === '/api/admin/paper/quant/backtest' && req.method === 'GET') {
    return paperResearch.status(actor,q.get('run')||'');
  }
  if (p === '/api/admin/paper/quant/cancel' && req.method === 'POST') {
    return paperResearch.cancel(actor);
  }
  if (p === '/api/admin/paper/quant/backtest' && req.method === 'POST') {
    return paperResearch.start(actor, req.body);
  }
  if (p === '/api/admin/paper/quant' && req.method === 'POST') {
    const body = req.body || {};
    if (Object.keys(body).some(k => !['enabled', 'confirm', 'version', 'rules', 'autoTune', 'tuneHistoryOnly', 'resetRisk', 'observeOnly'].includes(k))) {
      throw Object.assign(new Error('仅可配置本人策略，不接受标的、交易指令或其他账户'), { status: 400 });
    }
    const result = await paperQuant.change(actor, body);
    recordLoginEvent(req, { user: actor, ok: true, action: 'paper',
      reason: result.enabled ? '启动本人模拟盘自选量化 ' + JSON.stringify({ ...result.rules, observeOnly: result.observeOnly,
        autoTune: result.autoTune, resetRisk: !!body.resetRisk }) : '暂停本人模拟盘自选量化' });
    return result;
  }
  if (p === '/api/admin/paper/config' && req.method === 'POST') {
    const body = req.body || {};
    const patch = {};
    if (body.initial !== undefined) patch.initial = body.initial;
    if (body.hiddenUserIds !== undefined) patch.hiddenUserIds = body.hiddenUserIds;
    // v2.12.0：费率（含滑点）、交易规则开关（T+1 / 涨跌停 / 停牌）、委托有效期
    if (body.fees !== undefined) patch.fees = body.fees;
    if (body.trading !== undefined) patch.trading = body.trading;
    if (body.order !== undefined) patch.order = body.order;
    const before = getPaperConfig();
    const config = savePaperConfig(patch);
    const feeText = `佣金 ${(config.fees.rate * 10000).toFixed(2)} 万（最低 ${config.fees.min} 元）· 印花税 ${(config.fees.taxRate * 10000).toFixed(2)} 万 · 滑点 ${config.fees.slippageBps} bp`;
    const ruleText = `T+1 ${config.trading.t1 ? '开' : '关'} · 涨跌停 ${config.trading.limitCheck ? '开' : '关'} · 停牌 ${config.trading.suspend ? '开' : '关'}`;
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'paper',
      reason: `模拟盘配置：初始资金 ${before.initial} → ${config.initial}，隐藏 ${config.hiddenUserIds.length} 人；${feeText}；${ruleText}`,
    });
    return { ok: true, config };
  }
  /* v2.24.0：休市日清单（节假日）
     - GET  /api/admin/paper/holidays   读取
     - POST /api/admin/paper/holidays   { days: ['2026-10-01', ...] } 整体覆盖 */
  if (p === '/api/admin/paper/holidays') {
    if (req.method === 'POST') {
      const body = req.body || {};
      const before = loadPaperHolidays();
      const days = savePaperHolidays(body.days !== undefined ? body.days : body);
      recordLoginEvent(req, {
        user: actor, ok: true, action: 'paper',
        reason: `模拟盘休市日清单：${before.length} → ${days.length} 天`,
      });
      return { ok: true, days };
    }
    return { ok: true, days: loadPaperHolidays() };
  }
  /* v2.12.0：分红除权事件（管理员录入）
     - POST /api/admin/paper/dividends          新增
     - POST /api/admin/paper/dividends/remove   删除 */
  if (p === '/api/admin/paper/dividends' && req.method === 'POST') {
    const body = req.body || {};
    const list = addCorporateEvent({
      ...body,
      createdAt: Date.now(),
      createdBy: actor.username,
    });
    recordLoginEvent(req, {
      user: actor, ok: true, action: 'paper',
      reason: `新增分红除权：${body.name || body.code || body.secid} ${body.exDate} 每股派 ${body.cashPerShare || 0} 元 / 每 10 股送转 ${body.shareRatio || 0} 股`,
    });
    return { ok: true, events: list };
  }
  if (p === '/api/admin/paper/dividends/remove' && req.method === 'POST') {
    const body = req.body || {};
    const list = removeCorporateEvent(body.id);
    recordLoginEvent(req, {
      user: actor, ok: true, action: 'paper', reason: `删除分红除权事件 ${body.id || ''}`,
    });
    return { ok: true, events: list };
  }
  if (p === '/api/admin/paper/reset' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.id || '');
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const res = await resetPaper(target, body.initial);
    recordLoginEvent(req, {
      user: actor, ok: true, action: 'paper', reason: `重置 ${target.username} 的模拟盘（初始 ${res.initial}）`,
    });
    return { ok: true, id: target.id, username: target.username, initial: res.initial };
  }
  // v2.11.0：增量资金（给全部 / 仅已有模拟记录的账户各加等额资金，不改变历史盈亏）
  if (p === '/api/admin/paper/inject' && req.method === 'POST') {
    const body = req.body || {};
    const res = await injectPaperCapital({
      amount: body.amount,
      note: body.note,
      onlyTraded: body.onlyTraded,
      batchId: body.batchId,
      preview: body.preview === true,
      signature: body.signature,
      by: actor.username,
    });
    if (body.preview === true) return res;
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'paper',
      reason: res.duplicate
        ? `增量资金批次重复提交（${res.batchId}，未重复执行）`
        : `增量资金：${res.users} 个账户各 +${res.amount} 元，共 ${res.total} 元（批次 ${res.batchId}）`,
    });
    return res;
  }
  // v2.15.4：按成交流水 + 日线收盘价重算日终权益（排行榜的本周 / 本月 / 今年 / 回撤）
  if (p === '/api/admin/paper/rebuild-equity' && req.method === 'POST') {
    const body = req.body || {};
    const res = await rebuildAllPaperEquity({ onlyTraded: body.onlyTraded !== false });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'paper',
      reason: `重算模拟盘日终权益：重建 ${res.rebuilt} 个账户，跳过 ${res.skipped}，失败 ${res.failed}`,
    });
    return res;
  }
  /* v2.24.0：幽灵成交修复（历史版本服务端撮合没写账户）
     - POST /api/admin/paper/repair-fills  { id, dryRun=true|false } */
  if (p === '/api/admin/paper/repair-fills' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.id || '');
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const dryRun = body.dryRun !== false;
    const res = await repairPaperFills(target, { dryRun });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'paper',
      reason: `修复幽灵成交${dryRun ? '（预演）' : ''}：${target.username} 缺 ${res.missing} 笔，补记 ${res.fixed} 笔，失败 ${res.failed.length} 笔`,
    });
    return res;
  }

  /* ---------------------------------------------------------
     界面管理（v2.10.0）
     - POST /api/admin/ui/config   基金页子页显隐（板块资金/板块总览/涨跌分布/场外基金/
       场外资金流/每日代理/ETF资金流/股票型基金/债基）
     --------------------------------------------------------- */
  if (p === '/api/admin/ui/config' && req.method === 'POST') {
    const body = req.body || {};
    const before = getUiConfig().fundModules;
    const config = saveUiConfig({ fundModules: body.fundModules });
    const changed = Object.keys(config.fundModules)
      .filter((key) => config.fundModules[key] !== before[key])
      .map((key) => `${key}:${config.fundModules[key] ? '显示' : '隐藏'}`);
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'ui',
      reason: changed.length ? `界面模块调整（${changed.join('，')}）` : '界面模块调整（无变化）',
    });
    return { ok: true, config };
  }

  /* ---------------------------------------------------------
     持仓保存历史与恢复（v2.9.2）
     - GET  /api/admin/portfolio/history?userId=&limit=  最近 N 次写入快照
     - POST /api/admin/portfolio/restore                 恢复到某一版快照
     - POST /api/admin/portfolio/transfer                本机 ⇄ NAS 数据互通（只看超级管理员）
     --------------------------------------------------------- */
  if (p === '/api/admin/portfolio/history' && req.method === 'GET') {
    const id = String(q.get('userId') || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const limit = Math.max(1, Math.min(50, Number(q.get('limit') || 20)));
    const items = listPortfolioHistory(target.id, limit);
    return {
      ok: true,
      user: { id: target.id, username: target.username },
      items,
      rev: portfolioRevOf(target),
      // 当前这份数据最后一次保存时间（与前端「数据来源」那行同一个口径）
      updatedAt: portfolioRevOf(target) || null,
    };
  }
  if (p === '/api/admin/portfolio/restore' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.userId || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    // 恢复会覆盖该账号的持仓，但操作本身与「重置模拟盘 / 重置密码」同级：管理员即可
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const out = restorePortfolioSnapshot({ user: target, rev: body.rev, ip: clientIp(req) });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'portfolio',
      reason: `恢复 ${target.username} 的持仓到快照 ${out.restoredFrom}`,
    });
    return out;
  }
  /* ---------------------------------------------------------
     持仓回收站（v2.10.3）
     - GET  /api/admin/portfolio/trash?userId=&all=1   用户删掉的持仓（原份额 / 成本 / 建仓日）
     - POST /api/admin/portfolio/trash/restore         按原值恢复；已重新持有的那只会跳过
     --------------------------------------------------------- */
  if (p === '/api/admin/portfolio/trash' && req.method === 'GET') {
    const id = String(q.get('userId') || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const items = listHoldingTrash(target, { includeRestored: q.get('all') === '1' });
    return {
      ok: true,
      user: { id: target.id, username: target.username },
      items,
      total: items.length,
      retentionDays: 365,
    };
  }
  if (p === '/api/admin/portfolio/trash/restore' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.userId || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const out = restoreHoldingTrash({
      user: target,
      ids: Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []),
      ip: clientIp(req),
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'portfolio',
      reason: `从回收站恢复 ${target.username} 的 ${out.restored} 条持仓`,
    });
    return out;
  }
  if (p === '/api/admin/portfolio/trash/restore-tab' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.userId || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const out = restoreHoldingTab({ user: target, id: body.id, ip: clientIp(req) });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'portfolio',
      reason: `按 TAB 快照恢复 ${target.username} 的「${out.portfolioName}」${out.restored} 只持仓`,
    });
    return out;
  }

  /* ---------------------------------------------------------
     持仓删除历史（v2.10.5）
     - GET  /api/admin/portfolio/deletions?userId=&pending=1  按「被删的那个 TAB」汇总的删除记录
     - POST /api/admin/portfolio/deletions/restore           按原状态恢复该 TAB（保留建仓日）
     --------------------------------------------------------- */
  if (p === '/api/admin/portfolio/deletions' && req.method === 'GET') {
    const id = String(q.get('userId') || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const items = listDeletionEvents(target, { includeRestored: q.get('pending') !== '1' });
    return {
      ok: true,
      user: { id: target.id, username: target.username },
      items,
      total: items.length,
      retentionDays: 365,
    };
  }
  if (p === '/api/admin/portfolio/deletions/restore' && req.method === 'POST') {
    const body = req.body || {};
    const id = String(body.userId || '').trim();
    if (!id) throw Object.assign(new Error('缺少 userId'), { status: 400 });
    const target = loadUsers().users.find((u) => u.id === id);
    if (!target) throw Object.assign(new Error('用户不存在'), { status: 404 });
    const out = restoreDeletionEvent({ user: target, id: body.id, ip: clientIp(req) });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'portfolio',
      reason: `从删除历史恢复 ${target.username} 的「${out.portfolioName}」${out.restored} 只持仓`,
    });
    return out;
  }
  if (p === '/api/admin/portfolio/transfer' && req.method === 'POST') {
    if (!isSuperUser(actor)) throw Object.assign(new Error('需要超级管理员权限'), { status: 403 });
    const body = req.body || {};
    const target = body.target === 'imac' ? 'imac' : 'nas';
    const out = await transferPortfolio({
      direction: body.direction === 'pull' ? 'pull' : 'push',
      userId: String(body.userId || '').trim(),
      mode: body.mode === 'replace' ? 'replace' : 'merge',
      dryRun: body.dryRun === true,
      target,
      actor,
      ip: clientIp(req),
    });
    const destLabel = target === 'imac' ? 'iMac' : 'NAS';
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'portfolio',
      reason: `持仓${out.direction === 'pull' ? `从 ${destLabel} 拉取到本机` : `从本机推送到 ${destLabel}`}${out.dryRun ? '（预检）' : ''}：${out.message || ''}`,
    });
    return out;
  }

  // 概览：今日汇总 + 最近 N 天曲线 + 当前在线 + 最近登录事件
  if (p === '/api/admin/overview' && req.method === 'GET') {    const days = Math.max(1, Math.min(30, Number(q.get('days') || 14)));
    const keys = lastDateKeys(days);
    const series = keys.map((date) => {
      const day = statsStore.days[date] || {};
      let requests = 0;
      let bytes = 0;
      let activeMs = 0;
      let logins = 0;
      let users = 0;
      for (const entry of Object.values(day)) {
        if (!entry) continue;
        users += 1;
        requests += Number(entry.requests) || 0;
        bytes += Number(entry.bytes) || 0;
        activeMs += Number(entry.activeMs) || 0;
        logins += Number(entry.logins) || 0;
      }
      return { date, requests, bytes, activeMs, logins, users };
    });
    const todayKey = keys[keys.length - 1];
    const today = statsStore.days[todayKey] || {};
    const cutoff = Date.now() - STATS_ONLINE_WINDOW;
    const online = Object.entries(today)
      .filter(([, entry]) => entry && Number(entry.lastSeen) > cutoff)
      .map(([userId, entry]) => ({
        userId,
        username: entry.username || userId,
        lastSeen: Number(entry.lastSeen) || 0,
        ip: topIpOf(entry),
        ua: entry.ua || '',
      }))
      .sort((a, b) => b.lastSeen - a.lastSeen);
    const allUsers = loadUsers().users;
    let statsBytes = 0;
    try { statsBytes = fs.statSync(STORE_MODE === 'sqlite' ? dataStore.DB_FILE : STATS_FILE).size; } catch { statsBytes = 0; }
    return {
      ok: true,
      serverTime: Date.now(),
      today: series[series.length - 1],
      series,
      online,
      onlineWindowSec: STATS_ONLINE_WINDOW / 1000,
      users: {
        total: allUsers.length,
        admins: allUsers.filter((u) => roleOf(u) === 'admin').length,
        supers: allUsers.filter((u) => roleOf(u) === 'super').length,
        primary: allUsers.filter((u) => u.primary).length,
      },
      recentLogins: statsStore.logins.slice(-10).reverse(),
      statsFileBytes: statsBytes,
      statsDays: Object.keys(statsStore.days).length,
    };
  }

  // 使用统计：按天 × 用户展开
  if (p === '/api/admin/stats' && req.method === 'GET') {
    const days = Math.max(1, Math.min(30, Number(q.get('days') || 14)));
    const userId = String(q.get('userId') || '');
    const keys = lastDateKeys(days);
    const rows = [];
    for (const date of keys.slice().reverse()) {
      const day = statsStore.days[date] || {};
      for (const [id, entry] of Object.entries(day)) {
        if (userId && id !== userId) continue;
        if (!entry) continue;
        rows.push({
          date,
          userId: id,
          username: entry.username || id,
          requests: Number(entry.requests) || 0,
          api: Number(entry.api) || 0,
          assets: Number(entry.assets) || 0,
          bytes: Number(entry.bytes) || 0,
          activeMs: Number(entry.activeMs) || 0,
          logins: Number(entry.logins) || 0,
          lastSeen: Number(entry.lastSeen) || 0,
          views: entry.views || {},
          ip: topIpOf(entry),
          ua: entry.ua || '',
        });
      }
    }
    const series = keys.map((date) => {
      const day = statsStore.days[date] || {};
      const out = { date, requests: 0, bytes: 0, activeMs: 0, logins: 0, users: 0 };
      for (const [id, entry] of Object.entries(day)) {
        if (!entry) continue;
        if (userId && id !== userId) continue;
        out.users += 1;
        out.requests += Number(entry.requests) || 0;
        out.bytes += Number(entry.bytes) || 0;
        out.activeMs += Number(entry.activeMs) || 0;
        out.logins += Number(entry.logins) || 0;
      }
      return out;
    });
    const totals = series.reduce(
      (acc, item) => ({
        requests: acc.requests + item.requests,
        bytes: acc.bytes + item.bytes,
        activeMs: acc.activeMs + item.activeMs,
        logins: acc.logins + item.logins,
      }),
      { requests: 0, bytes: 0, activeMs: 0, logins: 0 },
    );
    const known = new Map();
    for (const u of loadUsers().users) known.set(u.id, u.username);
    for (const day of Object.values(statsStore.days)) {
      for (const [id, entry] of Object.entries(day || {})) {
        if (entry && entry.username && !known.has(id)) known.set(id, entry.username);
      }
    }
    return {
      ok: true,
      days,
      userId,
      series,
      rows,
      totals,
      users: [...known.entries()].map(([id, username]) => ({ id, username })).sort((a, b) => String(a.username).localeCompare(String(b.username))),
    };
  }

  // 登录 / 改密 / 强制下线等事件
  if (p === '/api/admin/logins' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(500, Number(q.get('limit') || 80)));
    const userId = String(q.get('userId') || '');
    const action = String(q.get('action') || '');
    const onlyFailed = q.get('ok') === '0';
    const list = statsStore.logins.filter((item) => {
      if (userId && item.userId !== userId) return false;
      if (action && item.action !== action) return false;
      if (onlyFailed && item.ok) return false;
      return true;
    });
    return { ok: true, total: list.length, logins: list.slice(-limit).reverse() };
  }

  if (p === '/api/admin/logins/clear' && req.method === 'POST') {
    requireSuper(req);
    const count = statsStore.logins.length;
    statsStore.logins = [];
    flushStats();
    recordLoginEvent(req, { user: actor, ok: true, action: 'clear', reason: `清空 ${count} 条登录日志` });
    return { ok: true, cleared: count };
  }

  /* v2.24.0：每日市场快照归档状态（只给个数与最近一份，不给文件内容） */
  if (p === '/api/admin/archive' && req.method === 'GET') {
    if (typeof getArchiveStatus !== 'function') {
      throw Object.assign(new Error('归档服务不可用'), { status: 503 });
    }
    return { ok: true, ...getArchiveStatus() };
  }
  if (p === '/api/admin/system' && req.method === 'GET') {
    // v2.22.0：跟随当前线上侧（NAS / iMac）取数；运行时状态、统计存储、服务/定时任务/备份
    // 都在这里一次算完（统计文件大小不再用「本机文件」冒充线上）。
    // fresh=1：跳过 10/15 秒缓存（进入页面 / 切换完成后用，保证刚切完就显示新的那一侧）。
    const status = await getSystemStatus({ fresh: q.get('fresh') === '1' });
    return { ok: true, ...status };
  }

  // 系统日志：只回「末尾 N 行」，可带关键词过滤；文件白名单由 logsStore 内部维护，
  // 前端传的 file 只是 id（不接受任意路径）。
  // v2.22.0：同样跟随线上侧——NAS 读 journalctl / /data/gp/logs，iMac 读 docker logs /
  // 宿主机 logs，本机是那一侧就直接跑本地命令，开发机后台走 SSH，失败回退本机日志。
  if (p === '/api/admin/logs' && req.method === 'GET') {
    const lines = Math.max(10, Math.min(2000, Number(q.get('lines') || 200)));
    const id = String(q.get('file') || 'app');
    const filter = q.get('q') || '';
    const view = await getSystemLogs({ id, lines, filter, fresh: q.get('fresh') === '1' });
    return { ok: true, ...view };
  }

  /* ---------------------------------------------------------
     部署：把本机最新代码推送到 NAS（2026-11-17）
     - status 只读，管理员都能看进度与版本对比；
     - start 会重启线上服务，只允许 super，且仅限本机开发环境可用；
     - 前端靠轮询 status 显示进度（响应层只输出 JSON）。
     --------------------------------------------------------- */
  if (p === '/api/admin/deploy/status' && req.method === 'GET') {
    return deployToNas.snapshotWithNas();
  }

  if (p === '/api/admin/deploy/start' && req.method === 'POST') {
    requireSuper(req);
    // 显式确认位：防止误点、脚本误触发（路由回归测试也会打到这个端点）。
    const body = req.body || {};
    if (body.confirm !== true) throw Object.assign(new Error('缺少确认参数 confirm=true'), { status: 400 });
    // v2.33.0：互斥补上「反向」——切换/收敛进行中不允许再发部署，否则两侧会交错停应用、换库
    if (switchover && typeof switchover.busy === 'function' && switchover.busy().running) {
      throw Object.assign(new Error('有切换任务正在进行，请等它结束再部署'), { status: 409 });
    }
    const started = deployToNas.start();
    recordLoginEvent(req, { user: actor, ok: true, action: 'deploy', reason: `推送到 NAS（任务 ${started.id}）` });
    return { ok: true, jobId: started.id };
  }

  /* ---------------------------------------------------------
     部署到 iMac（2026-12-01）：线上迁到 iMac 后新增的推送目标。
     - 与「部署到 NAS」并存：NAS 那条留着，等它能 root 后还能用；
     - 引擎在 src/lib/imac-deploy.js（构建镜像 + 切换容器），
       status 只读、start 只允许 super 且必须带 confirm；
     - 两个部署任务互不影响（各自维护自己的任务状态）。
     --------------------------------------------------------- */
  if (p === '/api/admin/deploy/imac/status' && req.method === 'GET') {
    return deployToImac.snapshotWithImac();
  }

  if (p === '/api/admin/deploy/imac/start' && req.method === 'POST') {
    requireSuper(req);
    const body = req.body || {};
    if (body.confirm !== true) throw Object.assign(new Error('缺少确认参数 confirm=true'), { status: 400 });
    // v2.33.0：同上，切换进行中不适合再往 iMac 推镜像（会重建容器）
    if (switchover && typeof switchover.busy === 'function' && switchover.busy().running) {
      throw Object.assign(new Error('有切换任务正在进行，请等它结束再部署'), { status: 409 });
    }
    const started = deployToImac.start();
    recordLoginEvent(req, { user: actor, ok: true, action: 'deploy', reason: `推送到 iMac（任务 ${started.id}）` });
    return { ok: true, jobId: started.id };
  }

  /* ---------------------------------------------------------
     线上切换（v2.20.0）：NAS ⇄ iMac 之间搬「代码 + 数据库 + 角色 + 隧道」
     - status 只读：两侧角色/版本/应用/隧道/库新鲜度/守卫 + 公网健康 + 冲突；
       probe=0 时只回缓存，不发 SSH（测试与「快速刷新」用）；
     - start / install / repair 都会改线上（会停应用、换库、切隧道），
       只允许 super、必须 confirm=true，且与两条部署引擎互斥；
     - 真正的执行在 src/lib/switchover.js，这里只做「鉴权 + 校验 + 留痕」。
     --------------------------------------------------------- */
  if (p === '/api/admin/switch/witness' && req.method === 'GET') {
    if (!switchover?.witnessStatus) throw Object.assign(new Error('仲裁面板尚未就绪'), {status:503});
    const result=await switchover.witnessStatus();
    if (result.container && !isSuperUser(actor)) {
      const {revision,actions,...info}=result.container;
      return {...result,container:info};
    }
    return result;
  }

  if (p === '/api/admin/switch/witness' && req.method === 'POST') {
    requireSuper(req);
    if (!switchover?.witnessControl) throw Object.assign(new Error('仲裁控制未就绪'), {status:503});
    const {action,revision,confirm}=req.body || {};
    const labels={start:'启动',stop:'停止',restart:'重启'};
    if (confirm!==true || typeof action!=='string' || !Object.hasOwn(labels,action)
        || typeof revision!=='string' || !/^[0-9a-f]{64}$/.test(revision)
        || Object.keys(req.body).some(k=>!['action','revision','confirm'].includes(k)))
      throw Object.assign(new Error('请确认操作，且使用最新状态'),{status:400});
    const reason=labels[action]+' NAS 仲裁观察容器';
    let out;
    try { out=await switchover.witnessControl(action,revision); }
    catch (e) {
      recordLoginEvent(req,{user:actor,ok:false,action:'witness',reason:reason+'，未确认成功'});
      throw e;
    }
    recordLoginEvent(req,{user:actor,ok:true,action:'witness',reason});
    return out;
  }

  if (p === '/api/admin/switch/status' && req.method === 'GET') {
    if (!switchover) throw Object.assign(new Error('切换引擎未就绪'), { status: 503 });
    const probe = q.get('probe') !== '0';
    return switchover.status({ probe, fresh: q.get('fresh') === '1' });
  }

  if (p === '/api/admin/switch/start' && req.method === 'POST') {
    requireSuper(req);
    if (!switchover) throw Object.assign(new Error('切换引擎未就绪'), { status: 503 });
    const body = req.body || {};
    if (body.confirm !== true) throw Object.assign(new Error('缺少确认参数 confirm=true'), { status: 400 });
    const target = body.target === 'imac' ? 'imac' : body.target === 'nas' ? 'nas' : '';
    if (!target) throw Object.assign(new Error('target 必须是 nas 或 imac'), { status: 400 });
    const started = switchover.start({
      target,
      dryRun: body.dryRun === true,
      skipCode: body.skipCode === true,
      operator: actor && actor.username ? actor.username : '',
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'switch',
      reason: `${body.dryRun === true ? '预检' : '切换'}到 ${target === 'nas' ? 'NAS' : 'iMac'}（任务 ${started.id}）`,
    });
    return { ok: true, jobId: started.id };
  }

  if (p === '/api/admin/switch/config' && req.method === 'POST') {
    requireSuper(req);
    if (!switchover) throw Object.assign(new Error('切换引擎未就绪'), { status: 503 });
    const body = req.body || {};
    const out = await switchover.configure({
      failover: body.failover && typeof body.failover === 'object' ? body.failover : {},
      sync: body.sync && typeof body.sync === 'object' ? body.sync : {},
      operator: actor && actor.username ? actor.username : '',
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'switch',
      reason: `更新容错配置：${out.config.failover.enabled ? '开' : '关'}/${out.config.failover.mode}`,
    });
    return { ok: true, config: out.config, applied: out.applied };
  }

  if (p === '/api/admin/switch/install' && req.method === 'POST') {
    requireSuper(req);
    if (!switchover) throw Object.assign(new Error('切换引擎未就绪'), { status: 503 });
    const body = req.body || {};
    if (body.confirm !== true) throw Object.assign(new Error('缺少确认参数 confirm=true'), { status: 400 });
    const started = switchover.install({ operator: actor && actor.username ? actor.username : '' });
    recordLoginEvent(req, { user: actor, ok: true, action: 'switch', reason: `安装两侧守卫（任务 ${started.id}）` });
    return { ok: true, jobId: started.id };
  }

  if (p === '/api/admin/switch/repair' && req.method === 'POST') {
    requireSuper(req);
    if (!switchover) throw Object.assign(new Error('切换引擎未就绪'), { status: 503 });
    const body = req.body || {};
    if (body.confirm !== true) throw Object.assign(new Error('缺少确认参数 confirm=true'), { status: 400 });
    const out = await switchover.repair({
      action: String(body.action || ''),
      target: body.target === 'imac' ? 'imac' : body.target === 'nas' ? 'nas' : '',
      operator: actor && actor.username ? actor.username : '',
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'switch',
      reason: `修复：${String(body.action || '')} ${body.target || ''} · ${out.message || ''}`.slice(0, 200),
    });
    return { ok: true, message: out.message };
  }

  /* ---------------------------------------------------------
     持仓策略：按天记录 + 次日评价（2026-11-17）
     - GET  snapshot：今日建议、历史记录、命中率统计、调参建议
     - POST record：立即记录当天建议（force=true 覆盖当天已有记录）
     - POST evaluate：手动补评价（正常由每分钟的 tick 自动完成）
     - POST config：保存策略规则参数（推送与记录立即生效）
     --------------------------------------------------------- */
  if (p === '/api/admin/strategy' && req.method === 'GET') {
    const snap = strategyLog.snapshot({
      limit: Number(q.get('limit') || 60),
      source: q.get('source') || 'all',
    });
    // 实时市场氛围：页面打开时给出当前的 A 股 + 外围快照，记录里也会存一份当时快照。
    // 行情不可用时返回 null，不影响其它字段。
    try {
      snap.liveMarket = await strategyLog.marketContext();
    } catch {
      snap.liveMarket = null;
    }
    return snap;
  }

  if (p === '/api/admin/strategy/record' && req.method === 'POST') {
    const body = req.body || {};
    const res = await strategyLog.recordNow({
      force: body.force === true,
      slotTime: '14:30',
      source: body.source === 'auto' ? 'auto' : 'manual',
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: res.recorded ? `记录当日持仓策略（${res.date}）` : `当日持仓策略已存在（${res.date}）`,
    });
    return res;
  }

  if (p === '/api/admin/strategy/evaluate' && req.method === 'POST') {
    const res = await strategyLog.evaluateNow();
    return res;
  }

  /* ---------------------------------------------------------
     历史回测（v2.9.0）：按现有规则逐日重建 15:00 估值，
     给出当天建议 + 次日判定；回测记录同时进命中率与自动调参。
     --------------------------------------------------------- */
  if (p === '/api/admin/strategy/backfill' && req.method === 'POST') {
    const body = req.body || {};
    const days = Math.max(30, Math.min(180, Math.trunc(Number(body.days) || 130)));
    const startedAt = Date.now();
    const res = await strategyLog.backfillNow({ days, force: body.force === true });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: `历史回测（近 ${days} 个交易日）：${res.records || 0} 条记录，${res.from || '--'} → ${res.to || '--'}`,
    });
    return { ...res, days, seconds: Math.round((Date.now() - startedAt) / 100) / 10 };
  }

  if (p === '/api/admin/strategy/config' && req.method === 'POST') {
    const body = req.body || {};
    const res = strategyLog.saveConfig({ rules: body.rules, bands: body.bands, paperMode:body.paperMode });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: '调整持仓策略参数',
    });
    return res;
  }

  if (p === '/api/admin/strategy/auto-tune' && req.method === 'POST') {
    const body = req.body || {};
    // 只改自动调参的开关/门槛时不用跑；显式 run=true 才立刻执行一次
    if (body.run === true) {
      // 必须通过历史重放的多窗口验证，历史取不到时不改参数。
      const res = await strategyLog.runAutoTuneV2({ force: body.force === true });
      recordLoginEvent(req, {
        user: actor,
        ok: true,
        action: 'strategy',
        reason: res.tuned
          ? `手动执行自动调参（${res.mode === 'records' ? '记录口径' : '历史重放'}，改 ${res.tune.changes.length} 项）`
          : `自动调参未变更（${res.reason || '样本不足'}）`,
      });
      return res;
    }
    const res = strategyLog.setAutoTuneConfig(body.autoTune || body);
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: `自动调参设置（${res.autoTune.enabled ? '开' : '关'}）`,
    });
    return res;
  }

  /* ---------------------------------------------------------
     参数体检（v2.9.1）：历史回放 + 坐标搜索 + 前后验证
     - POST tune/search：只出建议（当前 vs 建议，训练/验证指标），不改参数
     - POST tune/apply：采纳最近一次体检推荐的那一档参数
     --------------------------------------------------------- */
  if (p === '/api/admin/strategy/tune/search' && req.method === 'POST') {
    const body = req.body || {};
    const days = Math.max(30, Math.min(180, Math.trunc(Number(body.days) || 130)));
    const startedAt = Date.now();
    const res = await strategyLog.tuneSearch({ days, refresh: body.refresh === true });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: `参数体检（近 ${days} 个交易日）：${res.best ? `建议 ${res.best.field} ${res.best.from}→${res.best.to}` : '未找到更优参数'}`,
    });
    return { ...res, seconds: Math.round((Date.now() - startedAt) / 100) / 10 };
  }
  if (p === '/api/admin/strategy/tune/apply' && req.method === 'POST') {
    const body = req.body || {};
    const res = strategyLog.applyTuneCandidate({ field: body.field, to: body.to });
    recordLoginEvent(req, {
      user: actor,
      ok: Boolean(res.ok),
      action: 'strategy',
      reason: res.ok
        ? `采纳参数体检建议（${res.tune.changes.map((c) => `${c.field} ${c.from}→${c.to}`).join('，')}）`
        : `采纳参数建议失败（${res.message || res.reason || '未知'}）`,
    });
    if (!res.ok) {
      const err = new Error(res.message || '采纳失败');
      err.status = 400;
      throw err;
    }
    return res;
  }

  /* ---------------------------------------------------------
     量化增强（v2.23.0）
     - POST quant/train：训练模型（重放历史 + walk-forward 样本外评估），需要 confirm:true
       —— 没有确认位直接 400：路由回归测试会用空 body 打每个 POST 端点，不能真触发训练。
     - POST quant/config：开关 / 每周自动重训 / 训练窗口（权重与概率门槛在策略参数里）
     --------------------------------------------------------- */
  if (p === '/api/admin/strategy/qdii/train' && req.method === 'POST') {
    if (req.body?.confirm !== true) throw Object.assign(new Error('请确认运行 QDII 验证'), {status:400});
    const result = await strategyLog.refreshQdii();
    recordLoginEvent(req, {user:actor, ok:result.ok, action:'strategy',
      reason:result.ok ? 'QDII 分市场验证，识别 ' + result.qdii.items.length + ' 只基金' : result.reason});
    return result;
  }
  if (p === '/api/admin/strategy/quant/train' && req.method === 'POST') {
    const body = req.body || {};
    const confirmed = body.confirm === true || body.confirm === '1' || body.confirm === 1;
    if (!confirmed) {
      const err = new Error('训练会重放历史并训练模型，请带 confirm:true 再提交');
      err.status = 400;
      throw err;
    }
    const days = body.days === undefined ? null : Math.max(60, Math.min(180, Math.trunc(Number(body.days) || 120)));
    const startedAt = Date.now();
    const res = await strategyLog.trainQuantNow({ days, refresh: body.refresh !== false });
    recordLoginEvent(req, {
      user: actor,
      ok: Boolean(res.ok),
      action: 'strategy',
      reason: res.ok
        ? `量化训练（${res.usable ? '可用' : '未达标'}${res.metrics && res.metrics.auc !== null ? `，AUC ${res.metrics.auc}` : ''}${res.reason ? `：${res.reason}` : ''}）`
        : `量化训练失败（${res.message || res.reason || '未知'}）`,
    });
    return { ...res, seconds: Math.round((Date.now() - startedAt) / 100) / 10 };
  }
  if (p === '/api/admin/strategy/quant/config' && req.method === 'POST') {
    const body = req.body || {};
    const has = ['enabled', 'autoTrain', 'days'].some((k) => body[k] !== undefined);
    if (!has) {
      const err = new Error('没有可保存的量化设置（enabled / autoTrain / days）');
      err.status = 400;
      throw err;
    }
    const res = strategyLog.saveQuantConfig({
      enabled: body.enabled,
      autoTrain: body.autoTrain,
      days: body.days,
    });
    recordLoginEvent(req, {
      user: actor,
      ok: true,
      action: 'strategy',
      reason: `量化设置：${res.quant.enabled ? '开启' : '关闭'}${res.quant.autoTrain ? '，每周自动重训' : ''}`,
    });
    return res;
  }

  if (p === '/api/admin/strategy/rollback' && req.method === 'POST') {
    const res = strategyLog.rollbackLastTune();
    recordLoginEvent(req, {
      user: actor,
      ok: Boolean(res.ok),
      action: 'strategy',
      reason: res.ok ? '回滚上一次自动调参' : '没有可回滚的调参记录',
    });
    return res;
  }

  throw Object.assign(new Error('未知接口'), { status: 404 });
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const q = url.searchParams;
  // v2.33.0：handleAuth 改成 async（异步 scrypt），这里要 await 才拿得到结果
  if (p.startsWith('/api/auth/')) return await handleAuth(req, res, url);
  if (p.startsWith('/api/admin/')) return handleAdmin(req, res, url);
  if (p === '/api/changelog') return getChangelog();
  // v2.10.0：界面模块显隐（公开只读，前端启动时据此隐藏基金页子页）
  if (p === '/api/ui/config') return { ok: true, ...getUiConfig() };
  if (p === '/api/health') {
    // v2.20.0：加上 instance / role / switchAt / store / dbAt。
    // 容错接管靠公网这一份判断「现在是谁在服务」，老版本没有这些字段时保持兼容。
    let extra = {};
    try {
      if (typeof healthExtra === 'function') extra = healthExtra() || {};
    } catch { /* 健康检查绝不能因为 role.json 读失败而 500 */ }
    return { ok: true, version: VERSION, time: new Date().toISOString(), ...extra };
  }
  // 前端心跳：记录页面访问与在线时长（每 60 秒一次；切页时额外记一次 view）
  if (p === '/api/activity/ping' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const body = req.body || {};
    recordViewPing(req, user, body.view, body.activeSec, body.event);
    return { ok: true };
  }
  // 手机 / 局域网访问地址（设置页「手机访问」用）
  if (p === '/api/net') {
    const urls = accessUrls();
    return {
      ok: true,
      port: PORT,
      host: HOST,
      urls,
      mobile: urls.filter((u) => !u.includes('127.0.0.1')),
      lan: lanAddresses(),
      lanEnabled: HOST === '0.0.0.0' || HOST === '::',
    };
  }
  // 自选基金 / 持仓：按当前登录账号隔离。主账号的数据同时是推送用的那一份。
  /* 组合体检（v2.24.0）：集中度 / 相关性 / 回撤归因，只返回计算结果，不返回净值原始序列 */
  if (p === '/api/portfolio/health') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    if (typeof getPortfolioHealth !== 'function') {
      throw Object.assign(new Error('体检服务不可用'), { status: 503 });
    }
    const days = Math.max(20, Math.min(250, Math.trunc(Number(q.get('days')) || 60)));
    return getPortfolioHealth(user, { days });
  }
  /* 我的策略表现（v2.24.0）：只给聚合数字，任何登录用户可看，不含持仓代码/金额 */
  if (p === '/api/strategy/performance') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return strategyLog.performance();
  }
  if (p === '/api/portfolio' && req.method === 'GET') {
    const user = currentUser(req);
    const portfolio = loadPortfolio(user);
    const updatedAt = portfolioRevOf(user) || null;
    return {
      ok: true,
      user: user ? publicUser(user) : null,
      funds: portfolio.funds,
      // v2.9.2：对外只给还持有的条目（删除墓碑与内部时间戳不外泄）
      holdings: dataStore.publicHoldings(portfolio.holdings),
      // v2.10.0：多份持仓组合（主持仓排第一，holdings 带 addedAt 建仓日）
      portfolios: publicPortfolioList(user, portfolio),
      watchlist: portfolio.watchlist,
      updatedAt,
      // 客户端拿 rev 做「基于哪一版提交」，用来发现两个标签页/两台设备同时改
      rev: updatedAt,
    };
  }
  if (p === '/api/portfolio/groups' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const body = req.body || {};
    return mutatePortfolioGroup({
      user,
      action: ['create', 'rename', 'delete'].includes(String(body.action)) ? String(body.action) : 'create',
      id: body.id,
      name: body.name,
      ip: clientIp(req),
    });
  }
  if (p === '/api/portfolio' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const body = req.body || {};
    const cleaned = sanitizePortfolio(body);
    const current = loadPortfolio(user);
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const curRev = portfolioRevOf(user) || 0;
    const baseRev = body.baseRev === undefined || body.baseRev === null || body.baseRev === ''
      ? null
      : Number(body.baseRev);
    // v2.9.2：自选基金 / 自选股是整份列表，冲突就用 409 让前端先对齐再重试，
    // 避免「另一台设备刚加的自选被这一台整份覆盖」。
    if (Number.isFinite(baseRev) && baseRev > 0 && curRev > 0 && baseRev !== curRev) {
      const sameFunds = !has('funds') || JSON.stringify(cleaned.funds) === JSON.stringify(current.funds || []);
      const sameWatch = !has('watchlist') || JSON.stringify(cleaned.watchlist) === JSON.stringify(current.watchlist || []);
      if (!sameFunds || !sameWatch) {
        return {
          ok: false,
          conflict: true,
          error: '数据已在其它设备更新，请先同步再试',
          rev: curRev,
          server: {
            funds: current.funds || [],
            holdings: dataStore.publicHoldings(current.holdings || {}),
            watchlist: current.watchlist || [],
            portfolios: publicPortfolioList(user, current),
          },
        };
      }
    }
    // 持仓：条目级合并（按 updatedAt 取新、墓碑删旧），不再是「整份覆盖」
    const stampMissing = Number.isFinite(baseRev) && baseRev > 0;
    function mergePositions(existing, incoming, raw) {
      // sanitizeHoldingMap 会为无时间的旧客户端数据补当前时间，须依据原始字段识别公开快照。
      const changes = { ...incoming };
      if (stampMissing) for (const [code, row] of Object.entries(changes)) {
        const prev = existing[code];
        if (!prev || Number(raw?.[code]?.updatedAt) > 0) continue;
        if (baseRev !== curRev || (row.shares === prev.shares && row.cost === prev.cost
          && !row.ops && (!row.addedAt || row.addedAt === prev.addedAt))) delete changes[code];
      }
      return dataStore.mergePortfolioHoldings(existing, changes, { stampMissing });
    }
    const holdings = has('holdings')
      ? mergePositions(current.holdings || {}, cleaned.holdings, body.holdings)
      : (current.holdings || {});
    // v2.10.0：额外组合只做「按 id 的持仓合并」——新建/改名/删除走 /api/portfolio/groups，
    // 这样「只保存某一组」的请求不会把其它组合误删。
    let nextExtras = null;
    if (has('portfolios')) {
      const incoming = Array.isArray(cleaned.portfolios) ? cleaned.portfolios : [];
      const incomingMap = new Map(incoming.map((g) => [g.id, g]));
      nextExtras = (current.portfolios || [])
        .filter((g) => !g.isDefault)
        .map((g) => {
          const patch = incomingMap.get(g.id);
          if (!patch) return { ...g };
          return {
            ...g,
            updatedAt: Date.now(),
            holdings: mergePositions(g.holdings || {}, patch.holdings || {},
              Array.isArray(body.portfolios) ? body.portfolios.find(raw => raw?.id === g.id)?.holdings : null),
          };
        });
    }
    const next = {
      funds: has('funds') ? cleaned.funds : (current.funds || []),
      holdings,
      watchlist: has('watchlist') ? cleaned.watchlist : (current.watchlist || []),
    };
    if (nextExtras) next.portfolios = nextExtras;
    savePortfolio(user, next);
    const saved = loadPortfolio(user);
    const rev = portfolioRevOf(user) || 0;
    recordPortfolioWrite({
      user,
      ip: clientIp(req),
      action: body.action === 'sync' ? 'sync' : 'save',
      before: current,
      after: saved,
      rev,
      source: String(body.source || 'web').slice(0, 40),
    });
    return {
      ok: true,
      conflict: false,
      rev,
      funds: (has('funds') ? cleaned.funds : (current.funds || [])).length,
      holdings: Object.keys(dataStore.publicHoldings(holdings)).length,
      portfolios: publicPortfolioList(user, saved),
      watchlist: (has('watchlist') ? cleaned.watchlist : (current.watchlist || [])).length,
    };
  }
  if (p === '/api/source/status') return sourceStatus();
  // 数据源切换属于全局配置，2026-11-15 起移到后台管理，只有管理员能改。
  if (p === '/api/source/config') {
    if (req.method === 'POST') requireAdmin(req);
    return applySourceConfig(req, q);
  }
  if (p === '/api/source/probe') return probeSource(q.get('cap') || '');
  if (p === '/api/overview') return getOverview();
  if (p === '/api/market/turnover') return getMarketTurnover();
  if (p === '/api/csi300-ratio') return getCsi300FundRatio(Number(q.get('top') || 10));
  if (p === '/api/us') return getUSDashboard();
  if (p === '/api/us/minutes') {
    const symbols = (q.get('symbols') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return getUsMinutes(symbols);
  }
  if (p === '/api/distribution') {
    return q.get('market') === 'us' ? getUSDistribution() : getChinaDistribution();
  }
  if (p === '/api/advice') return getAdvice(q.get('risk') || 'balanced');
  if (p === '/api/battle') return getBattle();
  if (p === '/api/sector-confirm') return getSectorConfirm();
  if (p === '/api/money-moves') return getMoneyMoves();
  if (p === '/api/ladder') return getLadder();
  if (p === '/api/timeline') return getTimelineData();
  if (p === '/api/ten-day') {
    return getTenDay(q.get('dir') === 'down' ? 'down' : 'up', q.get('force') === '1');
  }
  if (p === '/api/sector/export') {
    const code = q.get('code');
    if (!code) throw new Error('缺少板块代码');
    return getSectorExport(code);
  }
  if (p === '/api/sector/members') {
    const code = q.get('code');
    if (!code) throw new Error('缺少板块代码');
    return getSectorMembers(code, q.get('name') || '', q.get('type') === 'industry' ? 'industry' : 'concept');
  }
  if (p === '/api/intraday') {
    return getIntraday(q.get('secid') || '1.000001', q.get('date'));
  }
  if (p === '/api/metals/intraday') {
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return getMetalsIntraday(codes);
  }
  if (p === '/api/index-compare') return getIndexCompare(Number(q.get('days') || 250));
  if (p === '/api/index-periods') return getIndexPeriods();
  if (p === '/api/kline') {
    const secid = q.get('secid') || '1.000001';
    const klt = Number(q.get('klt') || 101);
    const limit = Math.max(30, Math.min(3000, Number(q.get('limit') || 160)));
    const allowed = new Set([1, 5, 15, 30, 60, 101, 102, 103]);
    if (!allowed.has(klt)) throw new Error('不支持的 K 线周期');
    // 复权口径白名单：0 不复权 / 1 前复权 / 2 后复权；没传或非法按不复权处理。
    const rawFqt = q.get('fqt');
    const fqt = rawFqt === null || rawFqt === '' ? 0 : ([0, 1, 2].includes(Number(rawFqt)) ? Number(rawFqt) : 0);
    const kline = await getKline(secid, klt, limit, fqt);
    let analysis = null;
    try { analysis = analyze(kline.candles); } catch { /* 数据不足时仍返回 K 线 */ }
    return { ...kline, analysis };
  }
  if (p === '/api/stock') {
    const secid = q.get('secid');
    if (!secid) throw new Error('缺少 secid');
    const fqt = [0, 1, 2].includes(Number(q.get('fqt'))) ? Number(q.get('fqt')) : 0;
    return getStock(secid, q.get('risk') || 'balanced', fqt);
  }
  if (p === '/api/quotes') {
    const secids = (q.get('secids') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const items = await fetchQuoteList(secids, 'stock');
    return { items, updatedAt: Date.now() };
  }
  if (p === '/api/watchlist') {
    const secids = (q.get('secids') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return getWatchlist(secids, q.get('risk') || 'balanced', q.get('phase'));
  }
  if (p === '/api/sectors') {
    return getSectors(q.get('type') === 'concept' ? 'concept' : 'industry');
  }
  if (p === '/api/sectors/period') {
    return getSectorPeriod(
      q.get('type') === 'concept' ? 'concept' : 'industry',
      SECTOR_PERIODS[q.get('period')] ? q.get('period') : 'today',
    );
  }
  if (p === '/api/sector/constituents') {
    const code = q.get('code');
    if (!code) throw new Error('缺少板块代码');
    try {
      const { data } = await runSource('sectorDetail', [code]);
      return data;
    } catch {
      // 成分股接口偶发限流时，不阻断板块走势抽屉。
      return {
        code,
        items: [],
        unavailable: true,
        note: '成分股接口暂时不可用，板块走势仍可查看',
        updatedAt: Date.now(),
      };
    }
  }
  if (p === '/api/sector/kline') {
    const code = q.get('code');
    if (!code) throw new Error('缺少板块代码');
    return getKline(`90.${code}`, 101, 120);
  }
  if (p === '/api/rank') {
    const type = ['gain', 'loss', 'inflow', 'outflow', 'amount'].includes(q.get('type'))
      ? q.get('type')
      : 'gain';
    return getRank(type, Math.min(50, Number(q.get('limit') || 20)));
  }
  if (p === '/api/news') {
    return getNews(Math.min(50, Number(q.get('limit') || 40)));
  }
  /* ---------------------------------------------------------
     数据中心（阶段 2/3）
     龙虎榜 / 财经日历 / 可转债 / 条件选股 / 港股 / F10
     --------------------------------------------------------- */
  if (p === '/api/longhu') {
    return datacenter.longhuBoard({
      date: q.get('date') || undefined,
      limit: Number(q.get('limit') || 40),
    });
  }
  if (p === '/api/longhu/stock') {
    const code = q.get('code');
    if (!code) throw new Error('缺少股票代码');
    return datacenter.longhuStock(code, { limit: Number(q.get('limit') || 12) });
  }
  // 龙虎榜席位明细（机构专用 / 营业部），按上榜日分组
  if (p === '/api/longhu/seats') {
    const code = q.get('code');
    if (!code) throw new Error('缺少股票代码');
    return datacenter.longhuSeats(code, { limit: Number(q.get('limit') || 60) });
  }
  if (p === '/api/calendar') {
    const type = q.get('type');
    const kind = ['bonus', 'cb', 'ipo', 'cbapply'].includes(type) ? type : 'lift';
    const limit = Number(q.get('limit') || 30);
    if (kind === 'bonus') return datacenter.calendarBonus({ limit });
    if (kind === 'cb') return getConvertibleBoard(limit);
    if (kind === 'ipo') return datacenter.calendarIpo({ limit, since: q.get('since') || undefined });
    if (kind === 'cbapply') return datacenter.calendarCbApply({ limit, since: q.get('since') || undefined });
    return datacenter.calendarLift({ limit, since: q.get('since') || undefined });
  }
  if (p === '/api/screener') {
    const keys = [
      'pctMin', 'pctMax', 'turnoverMin', 'turnoverMax', 'amountMinYi', 'amountMaxYi',
      'capMinYi', 'capMaxYi', 'floatCapMinYi', 'floatCapMaxYi', 'peMin', 'peMax',
      'pbMin', 'pbMax', 'priceMin', 'priceMax', 'board', 'sort', 'sortDir', 'pages', 'limit',
    ];
    const params = {};
    for (const k of keys) {
      const v = q.get(k);
      if (v !== null) params[k] = v;
    }
    if (q.get('excludeSt') === '0') params.excludeSt = false;
    return getScreener(params);
  }
  /* 条件选股 · 附加技术评分（v2.24.0）：登录用户可用，一次最多 20 只 */
  if (p === '/api/screener/score' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const body = req.body || {};
    if (typeof scoreScreenerStocks !== 'function') {
      throw Object.assign(new Error('评分服务不可用'), { status: 503 });
    }
    return scoreScreenerStocks(body.secids);
  }
  if (p === '/api/hk/quotes') {
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!codes.length) return { items: [], count: 0 };
    return datacenter.hkQuotes(codes);
  }
  if (p === '/api/hk/quote') {
    const code = q.get('code');
    if (!code) throw new Error('缺少港股代码');
    return datacenter.hkQuote(code);
  }
  if (p === '/api/hk/kline') {
    const code = q.get('code');
    if (!code) throw new Error('缺少港股代码');
    // 注意：q.get('fqt') 缺省是 null，Number(null) === 0 会被误判成「显式不复权」，
    // 从而拼出 ...day,,,20, 这种空复权标记，腾讯会直接报错。这里显式区分「没传」。
    const rawFqt = q.get('fqt');
    const fqt = rawFqt === null || rawFqt === '' ? 1 : ([0, 1, 2].includes(Number(rawFqt)) ? Number(rawFqt) : 1);
    return datacenter.hkKline(code, { limit: Number(q.get('limit') || 160), fqt });
  }
  if (p === '/api/hk/minute') {
    const code = q.get('code');
    if (!code) throw new Error('缺少港股代码');
    return datacenter.hkMinute(code);
  }
  if (p === '/api/f10') {
    const secid = q.get('secid') || '';
    const code = q.get('code') || '';
    if (!code && !secid) throw new Error('缺少股票代码');
    return datacenter.f10(secid, code);
  }
  /* ---------------------------------------------------------
     服务端预警（阶段 2.4）/ 模拟交易（3.3）/ 个股资讯（3.6）
     --------------------------------------------------------- */
  if (p === '/api/alerts') {
    if (req.method === 'POST') {
      const user = currentUser(req);
      if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
      const body = req.body || {};
      const current = getAlertBox(user);
      assertAlertRev(current, body);
      const merged = saveAlertBox(user, {
        enabled: body.enabled === undefined ? current.enabled : body.enabled === true,
        items: body.items === undefined ? current.items : body.items,
      });
      return { ok: true, enabled: merged.enabled, items: merged.items, updatedAt: merged.updatedAt };
    }
    return getAlertBox(currentUser(req));
  }
  /* 统一预警中心（v2.24.0）：一次拿回自选股 / 模拟盘 / 基金三类云端预警的只读视图 */
  if (p === '/api/alerts/all') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getAlertCenter(user);
  }
  /* 每日市场快照（v2.33.0）：只读回看入口。
     不带 date 返回已归档清单；带 date 返回当日快照（指数 / 板块 TOP15 / 涨跌分布 / 涨停池）。
     内容不含任何账号或持仓信息，所以登录用户即可读，不需要管理员。 */
  if (p === '/api/archive' && req.method === 'GET') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    if (typeof getArchiveStatus !== 'function' || typeof readArchive !== 'function') {
      throw Object.assign(new Error('归档服务不可用'), { status: 503 });
    }
    const date = String(q.get('date') || '').slice(0, 10);
    if (!date) return { ok: true, ...getArchiveStatus() };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw Object.assign(new Error('date 格式必须是 YYYY-MM-DD'), { status: 400 });
    }
    const day = readArchive(date);
    if (!day) throw Object.assign(new Error(`没有 ${date} 的市场快照`), { status: 404 });
    return { ok: true, date, ...day };
  }
  /* 基金云端预警（v2.24.0）：规则与自选股同一套模型，单独存 fund_alerts */
  if (p === '/api/fund-alerts') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    if (req.method === 'POST') {
      const body = req.body || {};
      const current = getFundAlertBox(user);
      assertAlertRev(current, body);
      const merged = saveFundAlertBox(user, {
        enabled: body.enabled === undefined ? current.enabled : body.enabled === true,
        items: body.items === undefined ? current.items : body.items,
      });
      return { ok: true, enabled: merged.enabled, items: merged.items, updatedAt: merged.updatedAt };
    }
    return getFundAlertBox(user);
  }
  /* 模拟盘持仓条件预警（v2.12.0）：规则存在 user_extras['paper_alerts']，
     与自选股预警同一套评估与推送，只是独立存放，互不覆盖。 */
  if (p === '/api/paper/alerts') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    if (req.method === 'POST') {
      const body = req.body || {};
      const current = getPaperAlertBox(user);
      assertAlertRev(current, body);
      const merged = savePaperAlertBox(user, {
        enabled: body.enabled === undefined ? current.enabled : body.enabled === true,
        items: body.items === undefined ? current.items : body.items,
      });
      return { ok: true, enabled: merged.enabled, items: merged.items, updatedAt: merged.updatedAt };
    }
    return getPaperAlertBox(user);
  }
  if (p === '/api/paper') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getPaper(user);
  }
  // v2.11.0：模拟账户逐日盈亏（盈亏日历 / 资产曲线），days 夹取 60~1500 个交易日
  if (p === '/api/paper/pnl') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getPaperPnl(user, Number(q.get('days') || 800));
  }
  // v2.8.0：全员模拟账户排行榜（所有登录用户可见彼此的模拟持仓与总资产）
  if (p === '/api/paper/ranking') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getPaperRanking();
  }
  // v2.11.0：排行榜里点某个用户 → 看他的具体持仓（不透出 userId / 成交流水）
  if (p === '/api/paper/ranking/detail') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getPaperRankingDetail(q.get('username') || '', user);
  }
  if (p === '/api/paper/trade' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return paperTrade(user, req.body || {});
  }
  if (p === '/api/paper/reset' && req.method === 'POST') {
    // v2.14.0：客户端不再提供「重置账户」，统一由后台管理操作。
    // 普通用户直接拒绝（管理员仍可用 /api/admin/paper/reset）。
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    if (user.role !== 'admin' && user.role !== 'super') {
      throw Object.assign(new Error('模拟账户只能由管理员在后台统一重置'), { status: 403 });
    }
    return resetPaper(user);
  }
  /* ---------------------------------------------------------
     模拟盘自动化（v2.12.0）
     - POST /api/paper/order/cancel      撤单
     - POST /api/paper/condition         新增条件单（止盈止损/价格条件）
     - POST /api/paper/condition/cancel  取消条件单
     - POST /api/paper/plan              新增网格 / 定投
     - POST /api/paper/plan/update       暂停 / 恢复 / 改参数
     - POST /api/paper/plan/delete       删除计划
     - GET  /api/paper/review            复盘报告（胜率/盈亏比/回撤/集中度）
     - POST /api/paper/follow            跟单某人
     - POST /api/paper/unfollow          取消跟单
     - POST /api/paper/follow/allow      是否允许别人跟单
     - POST /api/paper/sweep             立刻撮合一次（页面刷新用）
     --------------------------------------------------------- */
  if (p === '/api/paper/order/cancel' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return cancelPaperOrder(user, (req.body || {}).orderId);
  }
  // v2.27.0：改单（未成交的限价委托改价 / 改量，沿用创建时间）
  if (p === '/api/paper/order/replace' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return replacePaperOrder(user, req.body || {});
  }
  // v2.27.0：资金流水（逐笔现金变动 + 余额，可按日期区间取）
  if (p === '/api/paper/flow') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return paperFlowOf(user, {
      from: q.get('from') || '',
      to: q.get('to') || '',
      limit: Math.min(5000, Math.max(1, Number(q.get('limit') || 400))),
    });
  }
  // v2.27.0：交割单（按交易日汇总：期初现金 → 逐笔 → 期末现金）
  if (p === '/api/paper/statement') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return paperStatementOf(user, { from: q.get('from') || '', to: q.get('to') || '' });
  }
  if (p === '/api/paper/condition' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return createPaperCondition(user, req.body || {});
  }
  if (p === '/api/paper/condition/cancel' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return cancelPaperCondition(user, (req.body || {}).id);
  }
  if (p === '/api/paper/plan' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return createPaperPlan(user, req.body || {});
  }
  if (p === '/api/paper/plan/update' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return updatePaperPlan(user, req.body || {});
  }
  if (p === '/api/paper/plan/delete' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return deletePaperPlan(user, (req.body || {}).id);
  }
  if (p === '/api/paper/review') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return getPaperReview(user);
  }
  // v2.24.0：导出成交 / 委托 / 条件单 CSV（返回 { filename, csv }，前端触发下载）
  // v2.27.0：新增 持仓 / 资金流水 / 交割单 / 权益曲线 四类
  if (p === '/api/paper/export') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const type = q.get('type') || 'trades';
    if (type === 'positions') return { ok: true, ...(await paperExportPositions(user)) };
    const allow = ['trades', 'orders', 'conditions', 'flow', 'statement', 'equity'];
    return { ok: true, ...paperExportCsv(user, allow.includes(type) ? type : 'trades') };
  }
  if (p === '/api/paper/follow' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return followPaperUser(user, req.body || {});
  }
  if (p === '/api/paper/unfollow' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return unfollowPaperUser(user, (req.body || {}).username);
  }
  if (p === '/api/paper/follow/allow' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    return setPaperAllowFollow(user, (req.body || {}).allow !== false);
  }
  if (p === '/api/paper/sweep' && req.method === 'POST') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const res = await paperSweepAccount(user, { force: true });
    // 交互刷新不等待历史日线，缺失快照仍由后台定时任务补齐。
    if (q.get('account') === '1') return { ok: true, ...res, account: await getPaper(user) };
    // 顺便把这个账户的日终权益快照补齐（排行榜的周期收益 / 回撤要用），一天最多一次
    const seeded = await paperSeedEquityFor(user).catch(() => 0);
    return { ok: true, ...res, seeded };
  }
  if (p === '/api/stock/news') {
    const code = q.get('code');
    // 业务参数错误给 400，否则会被默认映射成 502（服务暂时不可用），前端看不出是参数问题
    if (!code) throw Object.assign(new Error('缺少股票代码'), { status: 400 });
    return datacenter.stockNews(code, { limit: Number(q.get('limit') || 10) });
  }
  if (p === '/api/search') return getSearch(q.get('q'));
  if (p === '/api/flow') {
    const secid = q.get('secid') || '1.000001';
    return getFlow(secid);
  }
  if (p === '/api/funds/open-flow') {
    return getOpenFundFlow(q.get('category') || 'all', q.get('limit') || 50);
  }
  if (p === '/api/funds/daily-proxy') {
    return getDailyProxyBoard(Math.min(100, Math.max(10, Number(q.get('limit') || 50))));
  }
  if (p === '/api/funds/flow') {
    const type = q.get('type') === 'outflow' ? 'outflow' : 'inflow';
    const category = ['equity', 'bond', 'commodity', 'money'].includes(q.get('category'))
      ? q.get('category')
      : 'all';
    return getEtfFlow(type, Math.min(50, Number(q.get('limit') || 30)), category);
  }
  if (p === '/api/funds/search') return getFundSearch(q.get('q'));
  if (p === '/api/funds/watch') {
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return getFundWatch(codes, q.get('risk') || 'balanced');
  }
  // 穿透估算明细：排查「当日涨跌」是怎么算出来的（也用于核对是否与官方净值接近）。
  // ?asof=pre 时额外给出「假设当日净值还没公布」时 14:30 会采用的涨跌口径。
  if (p === '/api/funds/estimate') {
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
    if (!codes.length) return { ok: true, items: [] };
    const today = shanghaiToday();
    const infoRows = await fetchFundMNFInfo(codes).catch(() => []);
    const infoMap = new Map(infoRows.map((r) => [r.FCODE, r]));
    const map = await estimateFundDayPctBatch(codes.map((code) => ({ code, name: (infoMap.get(code) || {}).SHORTNAME || '' })));
    const asIfPre = q.get('asof') === 'pre';
    return {
      ok: true,
      today,
      items: codes.map((code) => {
        const info = infoMap.get(code);
        const item = { code, name: (info && info.SHORTNAME) || '', ...(map.get(code) || {}) };
        if (asIfPre && info) {
          item.navDate = String(info.PDATE || '');
          item.navPct = num(info.NAVCHGRT);
          item.preview = resolveFundTodayPct({
            navDate: '1970-01-01',
            navPct: num(info.NAVCHGRT),
            gsz: 0,
            gszzl: null,
            gzTime: '',
            est: map.get(code) || null,
            today,
          });
        }
        return item;
      }),
    };
  }
  if (p === '/api/funds/detail') {
    const code = q.get('code');
    if (!code) throw new Error('缺少基金代码');
    return getFundDetail(code, q.get('type'));
  }
  if (p === '/api/funds/metrics') {
    const code = q.get('code');
    if (!code) throw new Error('缺少基金代码');
    return getFundMetrics(code, q.get('type'));
  }
  // v2.8.0：自选基金盈亏曲线（只给有持仓的基金拉净值序列，最多 12 只）
  if (p === '/api/funds/pnl-series') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const rawIndex = q.get('index');
    return getFundPnlSeries(codes, Number(q.get('days') || 400), {
      index: rawIndex === '0' || rawIndex === 'none' ? false : (rawIndex || '1.000001'),
    });
  }
  if (p === '/api/funds/stock-rank') {
    const ft = STOCK_FUND_TYPES[q.get('type')] ? q.get('type') : 'gp';
    const sort = FUND_SORT_MAP[q.get('sort')] ? q.get('sort') : 'year';
    return getStockFundRank(ft, sort, Math.min(50, Number(q.get('limit') || 30)), q.get('sector') || '');
  }
  if (p === '/api/funds/stock-detail') {
    const code = q.get('code');
    if (!code) throw new Error('缺少基金代码');
    return getStockFundDetail(code);
  }
  if (p === '/api/funds/holdings-history') {
    const code = q.get('code');
    if (!code) throw new Error('缺少基金代码');
    return { code, quarters: await getFundHoldingsHistory(code), updatedAt: Date.now() };
  }
  if (p === '/api/funds/compare') {
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return getFundCompare(codes);
  }
  if (p === '/api/funds/sectors') {
    const ft = STOCK_FUND_TYPES[q.get('type')] ? q.get('type') : 'gp';
    const sort = ['day', 'week', 'month', 'year'].includes(q.get('sort')) ? q.get('sort') : 'day';
    return getStockFundSectors(ft, sort);
  }
  if (p === '/api/funds/sector-flow') return getFundSectorFlow();
  if (p === '/api/funds/hot') return getHotFunds();
  if (p === '/api/funds/warnings') return getFundWarnings();
  /* ---------------------------------------------------------
     v2.10.0：基金页新增子页
     - /api/funds/distribution   基金涨跌分布（scope=equity|etf）
     - /api/funds/themes         板块总览（基金主题口径）
     - /api/funds/theme          某个主题的当日分时 + 历史走势 + 组内基金
     - /api/funds/board          场外基金四榜（gain/loss/hot/etf）
     - /api/funds/intraday-series 当日「我的组合 vs 上证」盘中估算序列
     --------------------------------------------------------- */
  if (p === '/api/funds/distribution') {
    return fundAnalytics.getFundDistribution(q.get('scope') === 'etf' ? 'etf' : 'equity');
  }
  if (p === '/api/funds/themes') {
    return fundAnalytics.getFundThemeOverview({ type: q.get('type') === 'etf' ? 'etf' : 'equity' });
  }
  if (p === '/api/funds/theme') {
    const sector = q.get('sector');
    if (!sector) throw Object.assign(new Error('缺少板块名称'), { status: 400 });
    return fundAnalytics.getFundThemeDetail({ sector, days: Number(q.get('days') || 120) });
  }
  if (p === '/api/funds/board') {
    return fundAnalytics.getFundBoard({
      tab: q.get('tab') || 'gain',
      type: q.get('type') || 'all',
      limit: Number(q.get('limit') || 50),
    });
  }
  if (p === '/api/funds/intraday-series') {
    const user = currentUser(req);
    if (!user) throw Object.assign(new Error('未登录'), { status: 401 });
    const codes = (q.get('codes') || '').split(',').map((s) => s.trim()).filter(Boolean);
    return fundAnalytics.getFundIntradaySeries({
      codes,
      indexSecid: q.get('index') || '1.000001',
    });
  }
  const err = new Error('未知接口');
  err.status = 404;
  throw err;
}

  return { handleAuth, handleAdmin, handleApi, requiredDeps: Object.keys(deps) };
}

module.exports = { createHttpRoutes };
