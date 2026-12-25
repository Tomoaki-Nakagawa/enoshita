// 縁の下：アプリ本体をオフラインでも開けるようにする（データは端末内に保存済み）
const CACHE = 'enoshita-v10';
const SHELL = ['./', 'index.html', 'style.css?v=10', 'app.js?v=10', 'sort.js?v=10', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return; // Google APIなどには触らない
  // 通信できるときは常に最新版を取り、できないときだけ保存済みを返す（更新が反映されないのを防ぐ）
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => { if (r.ok) caches.open(CACHE).then((c) => c.put(e.request, r.clone())); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
