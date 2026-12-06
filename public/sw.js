/*
 * Service Worker（v2.27.0）
 * ---------------------------------------------------------------
 * 设计原则：**网络优先，缓存只做离线兜底**。
 *
 * 为什么不用「缓存优先」：本项目历史上踩过发版缓存陷阱——发版后浏览器继续用旧 JS，
 * 登录后一直转圈，只能让用户手动清缓存。所以这里：
 *   1) 任何请求先走网络，成功就顺手更新缓存（stale-while-revalidate 的反向用法）；
 *   2) 网络失败（真离线）才回退缓存；
 *   3) /api/ 一律不缓存（行情要新，且带 Cookie 的响应不该落盘）。
 * 这样发版后用户刷新即可拿到新版本，离线时至少能打开壳页面。
 *
 * v2.27.0 追加：
 *   - 预缓存主屏图标（PNG），离线时图标不会变成白块；
 *   - 导航请求离线时返回一页「离线提示」（带重试按钮），而不是纯文本 503；
 *   - 支持通知点击（notificationclick）：聚焦已开的窗口并跳到 #paper，没有就新开。
 */
const CACHE = 'gp-shell-v2';
// 只预缓存「壳」资源；JS/CSS 交给运行时按需缓存，避免版本号变了还留旧文件
const SHELL = [
  '/', '/index.html', '/login.html', '/manifest.webmanifest', '/icon.svg',
  '/icons/icon-192.png', '/icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  // 逐个 add：/index.html 需要登录才能 200，任何一个失败都不该让整批预缓存失败
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** 离线兜底页：比纯文本 503 友好，带一个重试按钮 */
const OFFLINE_HTML = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>离线 · 寰球智投</title>
<style>
html,body{height:100%;margin:0;background:#070b12;color:#e9f0fa;
font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:32px;text-align:center}
h1{font-size:18px;margin:0;font-weight:600}
p{margin:0;color:#7f8fa8;font-size:13px;max-width:22em}
button{margin-top:6px;padding:11px 22px;border-radius:999px;border:1px solid rgba(56,189,248,.4);
background:rgba(56,189,248,.14);color:#38bdf8;font-size:14px;font-weight:600}
</style></head><body><div class="wrap">
<h1>当前离线</h1>
<p>网络恢复后刷新即可继续。已缓存的页面仍可打开，但行情、模拟交易等实时数据需要联网。</p>
<button onclick="location.reload()">重新加载</button>
</div></body></html>`;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 只接管同源请求；跨域（行情接口/图表 CDN）直接放过
  if (url.origin !== self.location.origin) return;
  // 接口与后台请求不缓存
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin')) return;

  event.respondWith((async () => {
    try {
      const fresh = await fetch(req);
      if (fresh && fresh.ok) {
        const copy = fresh.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
      }
      return fresh;
    } catch {
      const cached = await caches.match(req);
      if (cached) return cached;
      // 导航请求离线时兜底到壳页面，再不行给一页离线提示
      if (req.mode === 'navigate') {
        const shell = await caches.match('/index.html');
        if (shell) return shell;
        return new Response(OFFLINE_HTML, {
          status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('离线且没有缓存', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});

/* ---------------------------------------------------------
   通知点击（v2.27.0）：模拟盘成交 / 委托状态变化的系统通知
   - 已经有窗口：聚焦它并跳到 /#paper；
   - 没有窗口：新开一个。
   --------------------------------------------------------- */
self.addEventListener('notificationclick', (event) => {
  const target = (event.notification && event.notification.data && event.notification.data.url) || '/#paper';
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (client.url && new URL(client.url).origin === self.location.origin) {
        try {
          await client.focus();
          if (typeof client.navigate === 'function') await client.navigate(target).catch(() => {});
          return;
        } catch { /* 换下一个窗口 */ }
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});

/* 推送（如果以后接 Web Push，直接用同一条通知点击逻辑） */
self.addEventListener('push', (event) => {
  if (!event.data) return;
  let payload = {};
  try { payload = event.data.json(); } catch { payload = { title: '寰球智投', body: event.data.text() }; }
  event.waitUntil(self.registration.showNotification(payload.title || '寰球智投', {
    body: payload.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: payload.tag || 'gp-push',
    data: { url: payload.url || '/' },
  }));
});
