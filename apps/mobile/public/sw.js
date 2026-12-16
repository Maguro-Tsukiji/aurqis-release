// AURQIS mobile service worker: network-first so a fresh deploy
// always wins; the cache keeps the shell runnable even when all
// desktops or the shell origin are temporarily offline.
const CACHE = "aurqis2-mobile-v4";
const SHELL_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
];

function extractAssetUrls(html) {
  const urls = [];
  const re = /\b(?:src|href)=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1];
    if (!raw || raw.startsWith("data:") || raw.startsWith("http:") || raw.startsWith("https:")) continue;
    try {
      const resolved = new URL(raw, self.registration.scope);
      if (resolved.origin === location.origin) urls.push(resolved.toString());
    } catch { /* ignore malformed attribute */ }
  }
  return urls;
}

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    try {
      const cache = await caches.open(CACHE);
      await Promise.allSettled(SHELL_URLS.map((u) => cache.add(u)));
      const indexRes = await cache.match("./index.html") || await cache.match("./");
      if (indexRes) {
        const html = await indexRes.text();
        const assets = extractAssetUrls(html);
        if (assets.length) {
          await Promise.allSettled(assets.map((u) => cache.add(u)));
        }
      }
    } catch { /* best-effort precache */ }
    self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("push", (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { /* shown without details */ }
  // Every push must show something, or the browser withdraws the permission.
  e.waitUntil(self.registration.showNotification(data.title || "AURQIS", {
    body: data.body || "",
    icon: "./icon-192.png",
    // A newer notice replaces the older one of the same thread.
    tag: data.chatId ? `${data.hostId}:${data.chatId}` : "aurqis",
    renotify: true,
    data: { hostId: data.hostId, chatId: data.chatId },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { hostId, chatId } = e.notification.data || {};
  e.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages[0];
    if (page) {
      await page.focus();
      if (chatId) page.postMessage({ type: "open-chat", hostId, chatId });
      return;
    }
    const hash = chatId ? `#open=${encodeURIComponent(hostId)}&chat=${encodeURIComponent(chatId)}` : "";
    await self.clients.openWindow(`./${hash}`);
  })());
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  if (url.origin !== location.origin) return;

  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res && res.ok) {
        const copy = res.clone();
        void caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => undefined);
        return res;
      }
      const cached = await caches.match(e.request);
      if (cached) return cached;
      if (e.request.mode === "navigate") {
        return (await caches.match("./", { ignoreSearch: true }))
          || (await caches.match("./index.html", { ignoreSearch: true }))
          || res;
      }
      return res;
    } catch {
      const cached = await caches.match(e.request);
      if (cached) return cached;
      if (e.request.mode === "navigate") {
        const shell = (await caches.match("./", { ignoreSearch: true }))
          || (await caches.match("./index.html", { ignoreSearch: true }));
        if (shell) return shell;
      }
      return Response.error();
    }
  })());
});
