self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate' || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Дикие земли</title><style>body{background:#101522;color:#fff4db;font:18px system-ui;margin:2rem}a{color:#ffcf77}</style><h1>Дикие земли</h1><p>Связь с игровым сервером прервалась.</p><a href="/">Повторить подключение</a>',
    {headers:{'Content-Type':'text/html; charset=utf-8'}}
  )));
});
