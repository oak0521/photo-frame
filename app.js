/* 전자 액자 — Google Drive 폴더의 사진·동영상을 전체 화면 슬라이드쇼로 보여 줍니다.
 * - 폴더를 30초마다 확인하고, 새로 올라온 파일을 먼저 보여 줍니다.
 * - 사진·동영상은 구글 주소에서 바로 불러옵니다(다음 사진을 미리 불러 둔 뒤 바꿔서 끊김이 없게).
 * - 화면 꺼짐 방지(Screen Wake Lock)를 요청합니다.
 */
(() => {
  'use strict';

  // ---------- 설정 ----------
  const CFG_KEY = 'frame.config.v1';
  const INDEX_KEY = 'frame.index.v1';
  const CACHE_NAME = 'frame-media-v1';
  const DEFAULTS = { folder: '', apiKey: '', interval: 60, shuffle: true, fade: true, sound: false };
  const SYNC_EVERY_MS = 30 * 1000;          // 폴더 확인 주기
  const FADE_MS = 1500;
  const APP_VERSION = '5';
  const params = new URLSearchParams(location.search);
  const DEMO = params.has('demo');           // 개발용 시험 모드 (demo/list.json 사용)

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');

  function loadConfig() {
    try { return Object.assign({}, DEFAULTS, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); }
    catch { return Object.assign({}, DEFAULTS); }
  }
  function saveConfig(c) { localStorage.setItem(CFG_KEY, JSON.stringify(c)); }
  let cfg = loadConfig();
  if (DEMO) { cfg.folder = cfg.folder || 'demo'; cfg.apiKey = cfg.apiKey || 'demo'; }
  if (DEMO && params.has('interval')) cfg.interval = Number(params.get('interval')) || cfg.interval;

  function folderId(text) {
    const s = (text || '').trim();
    let m = s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
    return '';
  }
  const configured = () => DEMO || (folderId(cfg.folder) && cfg.apiKey.trim());

  // ---------- 파일 목록 (Google Drive) ----------
  function mediaUrl(f) {
    if (DEMO) return f.url;
    return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&key=${encodeURIComponent(cfg.apiKey.trim())}`;
  }

  async function explainError(r) {
    let detail = '';
    try { const j = await r.json(); detail = (j.error && j.error.message) || ''; } catch {}
    if (r.status === 400 && /API key/i.test(detail)) return 'API 키가 올바르지 않아요. 키를 다시 복사해 넣어 주세요.';
    if (r.status === 403 && /has not been used|disabled/i.test(detail)) return 'Google Drive API가 켜져 있지 않아요. 구글 클라우드 콘솔에서 “Google Drive API”를 사용 설정해 주세요.';
    if (r.status === 403 && /referer|referrer|blocked/i.test(detail)) return 'API 키의 웹사이트 제한 때문에 막혔어요. 키 설정의 웹사이트 주소를 확인해 주세요.';
    if (r.status === 403) return '접근이 거부됐어요. 폴더 공유가 “링크가 있는 모든 사용자”로 되어 있는지 확인해 주세요. (' + detail + ')';
    if (r.status === 404) return '폴더나 파일을 찾을 수 없어요. 폴더 링크와 공유 설정을 확인해 주세요.';
    if (r.status === 429) return '요청이 너무 많아 잠시 쉬는 중이에요. 곧 다시 시도해요.';
    return `오류 ${r.status}: ${detail || r.statusText}`;
  }

  async function listFiles() {
    if (DEMO) {
      const r = await fetch('demo/list.json', { cache: 'no-store' });
      return (await r.json()).files;
    }
    const id = folderId(cfg.folder);
    const files = [];
    let pageToken = '';
    do {
      const p = new URLSearchParams({
        q: `'${id}' in parents and trashed = false`,
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,md5Checksum)',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        key: cfg.apiKey.trim(),
      });
      if (pageToken) p.set('pageToken', pageToken);
      const r = await fetch('https://www.googleapis.com/drive/v3/files?' + p, { cache: 'no-store' });
      if (!r.ok) throw new Error(await explainError(r));
      const j = await r.json();
      files.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  function kindOf(f) {
    if (/^image\//.test(f.mimeType)) return 'image';
    if (/^video\//.test(f.mimeType)) return 'video';
    return '';
  }
  const versionOf = (f) => f.md5Checksum || f.modifiedTime || 'v';

  // ---------- 아이패드에 저장된 목록 ----------
  // items: id -> { id, name, kind, ver, size, created, status: 'ready' | 'stream' }
  const items = new Map();
  function loadIndex() {
    try { for (const it of JSON.parse(localStorage.getItem(INDEX_KEY) || '[]')) items.set(it.id, it); } catch {}
  }
  function saveIndex() {
    localStorage.setItem(INDEX_KEY, JSON.stringify([...items.values()]));
  }
  const cacheKey = (type, it) => `media-store/${type}/${encodeURIComponent(it.id)}/${encodeURIComponent(it.ver)}`;
  let cachePromise = null;
  const openCache = () => (cachePromise ||= caches.open(CACHE_NAME));

  async function removeFromCache(it) {
    const c = await openCache();
    await c.delete(cacheKey('media', it));
    await c.delete(cacheKey('thumb', it));
  }

  // ---------- 내려받기 ----------
  const queue = [];        // 받아야 할 파일 목록 (최신 파일이 앞)
  const failed = new Map(); // id -> 실패 횟수
  let downloading = null;   // 지금 받는 파일 id
  let firstSyncDone = false;
  const fresh = [];         // 새로 올라와서 먼저 보여 줄 파일
  const initialIds = new Set(); // 앱을 켤 때 이미 있던 파일 (먼저 보여 주지 않음)

  function maxEdge() {
    const w = screen.width * (window.devicePixelRatio || 1);
    const h = screen.height * (window.devicePixelRatio || 1);
    return Math.min(2560, Math.max(1280, Math.round(Math.max(w, h))));
  }

  // 구글은 다른 사이트(이 액자)에서 파일을 직접 내려받는 것을 막아서(“Load failed”),
  // 파일을 저장해 두지 않고 화면에 띄울 때 구글 주소에서 바로 불러옵니다.
  async function download(f) {
    return {
      id: f.id, name: f.name, kind: kindOf(f), ver: versionOf(f), size: Number(f.size) || 0,
      created: f.createdTime || f.modifiedTime || '', url: f.url || '', status: 'remote',
    };
  }

  // 사진 주소: 구글이 화면 크기로 줄여 주는 주소를 먼저 쓰고, 안 되면 원본 주소
  function imageSources(it) {
    if (DEMO) return [it.url];
    const id = encodeURIComponent(it.id);
    return [`https://lh3.googleusercontent.com/d/${id}=s${maxEdge()}`, mediaUrl(it)];
  }
  function blurSource(it) {
    if (DEMO) return it.url;
    return `https://lh3.googleusercontent.com/d/${encodeURIComponent(it.id)}=s64`;
  }

  async function pump() {
    if (downloading) return;
    while (queue.length) {
      const f = queue.shift();
      downloading = f.id;
      updateStatus();
      try {
        const old = items.get(f.id);
        const it = await download(f);
        if (old && old.ver !== it.ver) await removeFromCache(old).catch(() => {});
        items.set(it.id, it);
        saveIndex();
        failed.delete(f.id);
        if (!old && !initialIds.has(it.id)) {
          fresh.push(it.id); // 새로 올라온 사진은 바로 보여 주기
          if (!current || currentKind !== 'video') showNext(); // 동영상 재생 중이면 끝난 뒤에
        } else if (!current) showNext();
      } catch (e) {
        failed.set(f.id, (failed.get(f.id) || 0) + 1);
        setError(`“${f.name}” 받기 실패: ${e.message}`);
      }
    }
    downloading = null;
    updateStatus();
  }

  // ---------- 폴더 확인 ----------
  let lastSync = null;
  let syncing = false;
  let lastError = '';

  async function sync() {
    if (!configured() || syncing) return;
    syncing = true;
    try {
      const all = (await listFiles()).filter((f) => kindOf(f));
      const seen = new Set();
      const todo = [];
      for (const f of all) {
        seen.add(f.id);
        const it = items.get(f.id);
        const tries = failed.get(f.id) || 0;
        if ((!it || it.ver !== versionOf(f)) && tries < 3 && f.id !== downloading && !queue.some((q) => q.id === f.id)) todo.push(f);
      }
      // 폴더에서 지운 파일은 아이패드에서도 지우기
      let removed = false;
      for (const it of [...items.values()]) {
        if (!seen.has(it.id)) {
          items.delete(it.id);
          removeFromCache(it).catch(() => {});
          removed = true;
        }
      }
      if (removed) saveIndex();
      todo.sort((a, b) => String(b.createdTime || b.modifiedTime).localeCompare(String(a.createdTime || a.modifiedTime)));
      if (!firstSyncDone) todo.forEach((f) => initialIds.add(f.id));
      queue.push(...todo);
      lastSync = new Date();
      clearError();
      firstSyncDone = true;
      pump();
    } catch (e) {
      setError(navigator.onLine === false ? '인터넷 연결이 없어요. 저장된 사진으로 계속 보여 줄게요.' : e.message);
    } finally {
      syncing = false;
      updateStatus();
      if (!current) showNext();
    }
  }

  // ---------- 재생 ----------
  let current = null;     // 지금 화면의 slide 요소
  let currentKind = '';
  let timer = 0;
  let seq = 0;
  let bag = [];
  let lastShown = '';

  function playable(it) {
    if (!it) return false;
    if (it.status === 'ready') return true;
    if (it.status === 'stream' || it.status === 'remote') return navigator.onLine !== false;
    return false;
  }

  function pickNext() {
    while (fresh.length) {
      const id = fresh.shift();
      if (playable(items.get(id))) return items.get(id);
    }
    for (let round = 0; round < 2; round++) {
      while (bag.length) {
        const it = items.get(bag.shift());
        if (playable(it)) return it;
      }
      const ids = [...items.values()].filter(playable).sort((a, b) => String(a.created).localeCompare(String(b.created)) || a.name.localeCompare(b.name)).map((it) => it.id);
      if (!ids.length) return null;
      if (cfg.shuffle) {
        for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
        if (ids.length > 1 && ids[0] === lastShown) ids.push(ids.shift());
      }
      bag = ids;
    }
    return null;
  }

  async function blobUrlFor(type, it) {
    const c = await openCache();
    const r = await c.match(cacheKey(type, it));
    if (!r) return '';
    return URL.createObjectURL(await r.blob());
  }

  function waitFor(el, okEvents, timeoutMs) {
    return new Promise((resolve, reject) => {
      const done = (ok, e) => {
        clearTimeout(t);
        okEvents.forEach((ev) => el.removeEventListener(ev, onOk));
        el.removeEventListener('error', onErr);
        ok ? resolve() : reject(e || new Error('불러오기 실패'));
      };
      const onOk = () => done(true);
      const onErr = () => done(false, new Error('재생할 수 없는 파일'));
      const t = setTimeout(() => done(false, new Error('시간 초과')), timeoutMs);
      okEvents.forEach((ev) => el.addEventListener(ev, onOk));
      el.addEventListener('error', onErr);
    });
  }

  async function buildSlide(it) {
    const slide = document.createElement('div');
    slide.className = 'slide';
    slide.urls = [];
    if (it.kind === 'image' && it.status !== 'ready') {
      const bg = new Image();
      bg.className = 'bg';
      bg.alt = '';
      bg.onerror = () => bg.remove();
      bg.src = blurSource(it);
      slide.appendChild(bg);
      let img = null;
      let lastErr = null;
      for (const src of imageSources(it)) {
        const cand = new Image();
        cand.className = 'fg';
        cand.alt = '';
        cand.src = src;
        try { await cand.decode(); img = cand; break; } catch (e) { lastErr = e; }
      }
      if (!img) throw lastErr || new Error('사진을 불러오지 못했어요');
      slide.appendChild(img);
    } else if (it.kind === 'image') {
      const url = await blobUrlFor('media', it);
      if (!url) throw new Error('저장된 사진이 없어요');
      slide.urls.push(url);
      const thumbUrl = await blobUrlFor('thumb', it);
      if (thumbUrl) {
        slide.urls.push(thumbUrl);
        const bg = new Image();
        bg.className = 'bg';
        bg.src = thumbUrl;
        bg.alt = '';
        slide.appendChild(bg);
      }
      const img = new Image();
      img.className = 'fg';
      img.alt = '';
      img.src = url;
      await img.decode();
      slide.appendChild(img);
    } else {
      const v = document.createElement('video');
      v.className = 'fg';
      v.playsInline = true;
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      v.muted = !cfg.sound;
      v.defaultMuted = !cfg.sound;
      v.preload = 'auto';
      let src = '';
      if (it.status === 'ready') { src = await blobUrlFor('media', it); if (src) slide.urls.push(src); }
      if (!src) src = mediaUrl(it);
      v.src = src;
      slide.appendChild(v);
      stage.appendChild(slide); // 화면에 붙여야 아이패드가 재생을 시작해요 (아직 투명)
      const playing = waitFor(v, ['playing'], 45000);
      try {
        await v.play();
      } catch {
        v.muted = true; // 소리 있는 자동 재생이 막히면 소리 끄고 재생
        await v.play();
      }
      await playing;
    }
    return slide;
  }

  function destroySlide(slide) {
    if (!slide) return;
    const v = slide.querySelector('video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
    (slide.urls || []).forEach((u) => URL.revokeObjectURL(u));
    slide.remove();
  }

  async function showNext() {
    clearTimeout(timer);
    const my = ++seq;
    const it = pickNext();
    if (!it) {
      if (!current) showMessage(configured() ? (downloading || queue.length ? '사진을 받는 중이에요…' : '폴더에 사진이나 동영상을 올려 주세요.\n올리면 잠시 뒤 여기에 나타나요.') : '');
      timer = setTimeout(showNext, 5000);
      return;
    }
    let slide;
    try {
      slide = await buildSlide(it);
    } catch (e) {
      if (my !== seq) return;
      console.warn('건너뜀:', it.name, e);
      setError(`“${it.name}” 보여 주기 실패: ${(e && e.message) || e}`);
      if (slide) destroySlide(slide);
      stage.querySelectorAll('.slide:not(.on)').forEach(destroySlide);
      timer = setTimeout(showNext, 800);
      return;
    }
    if (my !== seq) { destroySlide(slide); return; } // 그 사이에 다른 넘김이 시작됨
    hideMessage();
    if (!slide.isConnected) stage.appendChild(slide);
    stage.style.setProperty('--fade', cfg.fade ? FADE_MS / 1000 + 's' : '0s');
    void slide.offsetWidth; // 페이드가 확실히 보이도록
    slide.classList.add('on');
    const old = current;
    current = slide;
    currentKind = it.kind;
    lastShown = it.id;
    if (old) setTimeout(() => destroySlide(old), cfg.fade ? FADE_MS + 200 : 50);

    if (it.kind === 'video') {
      const v = slide.querySelector('video');
      const limit = ((isFinite(v.duration) ? v.duration : 600) + 20) * 1000;
      v.addEventListener('ended', () => { if (my === seq) showNext(); }, { once: true });
      v.addEventListener('error', () => { if (my === seq) showNext(); }, { once: true });
      timer = setTimeout(() => { if (my === seq) showNext(); }, limit); // 멈춰 버렸을 때 대비
    } else {
      timer = setTimeout(showNext, Math.max(3, cfg.interval) * 1000);
    }
  }

  // ---------- 안내 문구 ----------
  function showMessage(text) {
    if (!text) { hideMessage(); return; }
    $('messageText').textContent = text;
    $('messageText').style.whiteSpace = 'pre-line';
    $('message').hidden = false;
  }
  function hideMessage() { $('message').hidden = true; }

  // ---------- 화면 꺼짐 방지 ----------
  let wakeLock = null;
  let awakeState = 'checking'; // on | denied | unsupported | checking

  async function keepAwake() {
    if (!('wakeLock' in navigator)) { awakeState = 'unsupported'; updateStatus(); return; }
    if (wakeLock || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      awakeState = 'on';
      wakeLock.addEventListener('release', () => { wakeLock = null; awakeState = 'checking'; updateStatus(); });
    } catch (e) {
      awakeState = 'denied';
    }
    updateStatus();
  }

  // ---------- 전체 화면 (시간·배터리 줄 숨기기) ----------
  const FULL_KEY = 'frame.fullscreen.v1';
  const root = document.documentElement;
  // 홈 화면 앱인지 (Safari 전체 화면일 때와 헷갈리지 않게 navigator.standalone 우선)
  const isHomeApp = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const fullSupported = () => !!(root.requestFullscreen || root.webkitRequestFullscreen);
  const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  function enterFull() {
    if (!fullSupported()) { setError('이 아이패드 화면에서는 전체 화면 기능을 쓸 수 없어요. 시간·배터리 줄은 숨길 수 없어요.'); return; }
    try {
      const p = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen();
      if (p && p.catch) p.catch(() => { setError('이 화면에서는 전체 화면을 켤 수 없어요. (홈 화면 앱에서 막혀 있을 수 있어요)'); });
    } catch { setError('이 화면에서는 전체 화면을 켤 수 없어요.'); }
  }
  function exitFull() {
    try { (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch {}
  }
  function updateFullButton() {
    const b = $('btnFull');
    b.hidden = isHomeApp(); // 홈 화면 앱에서는 전체 화면이 막혀 있어서 버튼을 숨김
    b.textContent = isFull() ? '전체 화면 끄기' : '전체 화면 ⤢';
  }

  // ---------- 상태 창 ----------
  let overlayTimer = 0;
  function setError(msg) { lastError = msg; updateStatus(); }
  function clearError() { lastError = ''; }

  function updateStatus() {
    const all = [...items.values()];
    const photos = all.filter((i) => i.kind === 'image').length;
    const videos = all.filter((i) => i.kind === 'video').length;
    const waiting = queue.length + (downloading ? 1 : 0);
    $('statusMedia').textContent = `사진 ${photos}장 · 동영상 ${videos}개` + (waiting ? ` · ${waiting}개 받는 중` : '');
    $('statusSync').textContent = lastSync
      ? `폴더 마지막 확인: ${lastSync.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} (30초마다 확인)`
      : '폴더를 아직 확인하지 못했어요';
    const awakeText = {
      on: '화면 꺼짐 방지: 켜짐 ✓',
      denied: '화면 꺼짐 방지: 아직 꺼짐 — 화면을 한 번 눌러 보고, 계속 이러면 설정 > 디스플레이 및 밝기 > 자동 잠금 > 안 함',
      unsupported: '화면 꺼짐 방지: 이 기기에서 지원 안 함 — 설정 > 디스플레이 및 밝기 > 자동 잠금 > 안 함',
      checking: '화면 꺼짐 방지: 확인 중',
    }[awakeState];
    $('statusAwake').textContent = awakeText;
    $('statusVersion').textContent = `앱 버전 ${APP_VERSION}`;
    $('statusError').hidden = !lastError;
    $('statusError').textContent = lastError;
  }

  function showOverlay() {
    updateStatus();
    $('overlay').hidden = false;
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(hideOverlay, 10000);
  }
  function hideOverlay() { $('overlay').hidden = true; clearTimeout(overlayTimer); }

  // ---------- 설정 화면 ----------
  const isStandalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;

  function openSettings() {
    hideOverlay();
    $('cfgFolder').value = cfg.folder;
    $('cfgKey').value = cfg.apiKey;
    $('cfgInterval').value = String(cfg.interval);
    if (!$('cfgInterval').value) $('cfgInterval').value = '60';
    $('cfgShuffle').checked = cfg.shuffle;
    $('cfgFade').checked = cfg.fade;
    $('cfgSound').checked = cfg.sound;
    $('testResult').hidden = true;
    $('installHint').hidden = isStandalone();
    $('settings').hidden = false;
  }

  function readForm() {
    return {
      folder: $('cfgFolder').value.trim(),
      apiKey: $('cfgKey').value.trim(),
      interval: Number($('cfgInterval').value) || 60,
      shuffle: $('cfgShuffle').checked,
      fade: $('cfgFade').checked,
      sound: $('cfgSound').checked,
    };
  }

  function showTest(msg, isError) {
    const el = $('testResult');
    el.textContent = msg;
    el.classList.toggle('error', !!isError);
    el.hidden = false;
  }

  async function testConnection() {
    const c = readForm();
    if (!folderId(c.folder)) return showTest('폴더 링크를 확인해 주세요. Drive에서 폴더의 “링크 복사”로 얻은 주소를 붙여 넣으면 돼요.', true);
    if (!c.apiKey) return showTest('API 키를 넣어 주세요.', true);
    showTest('확인하는 중…');
    const saved = cfg;
    cfg = Object.assign({}, cfg, c);
    try {
      const files = await listFiles();
      const p = files.filter((f) => kindOf(f) === 'image').length;
      const v = files.filter((f) => kindOf(f) === 'video').length;
      showTest(`연결됐어요! 사진 ${p}장, 동영상 ${v}개를 찾았어요.` + (p + v === 0 ? ' (폴더가 비어 있어도 괜찮아요. 올리면 나타나요.)' : ''));
    } catch (e) {
      showTest(e.message, true);
    } finally {
      cfg = saved;
    }
  }

  function saveSettings(ev) {
    ev.preventDefault();
    const c = readForm();
    if (!folderId(c.folder) || !c.apiKey) { showTest('폴더 링크와 API 키를 모두 넣어 주세요.', true); return; }
    const folderChanged = folderId(c.folder) !== folderId(cfg.folder) || c.apiKey !== cfg.apiKey;
    cfg = Object.assign({}, cfg, c);
    saveConfig(cfg);
    $('settings').hidden = true;
    if (folderChanged) {
      // 다른 폴더로 바뀌면 저장해 둔 사진을 비우고 새로 받아요
      items.clear(); saveIndex(); queue.length = 0; fresh.length = 0; bag = []; failed.clear(); initialIds.clear(); firstSyncDone = false;
      caches.delete(CACHE_NAME).catch(() => {}); cachePromise = null;
    }
    bag = [];
    keepAwake();
    sync();
    showNext();
  }

  // ---------- 시작 ----------
  function start() {
    loadIndex();
    updateStatus();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    if ('serviceWorker' in navigator && !DEMO) navigator.serviceWorker.register('sw.js').catch(() => {});

    stage.addEventListener('click', () => {
      keepAwake();
      if (!isHomeApp() && localStorage.getItem(FULL_KEY) === '1' && !isFull()) enterFull(); // 전에 전체 화면을 켰으면 다시 켜기
      if ($('overlay').hidden) showOverlay(); else hideOverlay();
    });
    $('btnFull').addEventListener('click', (e) => {
      e.stopPropagation();
      if (isFull()) { localStorage.setItem(FULL_KEY, '0'); exitFull(); } else { localStorage.setItem(FULL_KEY, '1'); enterFull(); }
      setTimeout(updateFullButton, 600);
    });
    ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, updateFullButton));
    updateFullButton();
    $('btnNext').addEventListener('click', (e) => { e.stopPropagation(); showNext(); showOverlay(); });
    $('btnSettings').addEventListener('click', (e) => { e.stopPropagation(); openSettings(); });
    $('btnClose').addEventListener('click', (e) => { e.stopPropagation(); hideOverlay(); });
    $('btnTest').addEventListener('click', testConnection);
    $('settingsForm').addEventListener('submit', saveSettings);
    document.addEventListener('touchmove', (e) => { if ($('settings').hidden) e.preventDefault(); }, { passive: false });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        keepAwake();
        sync();
        const v = current && current.querySelector('video');
        if (v && v.paused) v.play().catch(() => showNext());
      }
    });
    window.addEventListener('online', sync);
    setInterval(sync, SYNC_EVERY_MS);
    setInterval(() => { if (!wakeLock) keepAwake(); }, 60 * 1000);

    if (!configured()) { openSettings(); return; }
    keepAwake();
    showNext();
    sync();
  }

  start();
})();
