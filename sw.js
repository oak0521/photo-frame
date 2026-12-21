// 앱 화면 파일을 저장해 두어, 인터넷이 잠깐 끊겨도 앱이 열리게 합니다.
// (사진·동영상은 app.js가 따로 저장합니다)
const SHELL = 'frame-shell-v2';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'help.html', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('frame-shell-') && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // 구글 드라이브 요청은 건드리지 않음
  // 새 버전이 있으면 받아 쓰고, 인터넷이 없으면 저장해 둔 것을 씀
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }) // 늘 새 버전을 확인
      .then((r) => {
        if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
