/* 모두의 전자액자 — Google Drive 폴더의 사진·동영상을 전체 화면 슬라이드쇼로 보여 줍니다.
 * - 폴더를 주기적으로 확인하고, 새로 올라온 파일을 먼저 보여 줍니다.
 * - 사진·동영상은 구글 주소에서 바로 불러옵니다. 구글은 다른 사이트가 파일을 직접 내려받는 것을
 *   막아서(“Load failed”), 저장하지 않고 다음 사진을 미리 불러 둔 뒤 바꿔 끊김을 없앱니다.
 * - 화면 꺼짐 방지(Screen Wake Lock)를 요청합니다.
 */
(() => {
  'use strict';

  // ---------- 기본값 ----------
  const APP_VERSION = '8';
  // 공용 API 키: 비어 있으면 각자 자기 키를 넣어야 해요. (이 사이트 주소와 Drive API로만 쓸 수 있게 제한된 키)
  const PUBLIC_KEY = '';
  const CFG_KEY = 'frame.config.v1';
  const INDEX_KEY = 'frame.index.v1';
  const FULL_KEY = 'frame.fullscreen.v1';
  const DEFAULTS = { folder: '', apiKey: '', interval: 60, order: 'shuffle', fade: true, sound: false };
  const ORDERS = ['shuffle', 'taken', 'uploaded'];
  const FADE_MS = 1500;
  const params = new URLSearchParams(location.search);
  const DEMO = params.has('demo'); // 개발용 시험 모드 (demo/list.json 사용)

  const $ = (id) => document.getElementById(id);
  const stage = $('stage');

  function loadConfig() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(CFG_KEY) || '{}'); } catch {}
    const c = Object.assign({}, DEFAULTS, saved);
    if (!ORDERS.includes(saved.order)) c.order = saved.shuffle === false ? 'uploaded' : 'shuffle'; // 예전 설정 옮기기
    delete c.shuffle;
    return c;
  }
  let cfg = loadConfig();
  if (DEMO) { cfg.folder = cfg.folder || 'demo-folder-0000'; cfg.apiKey = cfg.apiKey || 'demo'; }
  if (DEMO && params.has('interval')) cfg.interval = Number(params.get('interval')) || cfg.interval;
  if (DEMO && ORDERS.includes(params.get('order'))) cfg.order = params.get('order');

  function folderId(text) {
    const s = (text || '').trim();
    const m = s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
    return '';
  }
  const keyFor = (c) => ((c.apiKey || '').trim() || PUBLIC_KEY);
  const usingPublicKey = () => !(cfg.apiKey || '').trim() && !!PUBLIC_KEY;
  const configured = () => DEMO || (folderId(cfg.folder) && keyFor(cfg));
  const syncEveryMs = () => (usingPublicKey() ? 60 : 30) * 1000; // 공용 키는 여럿이 나눠 쓰니 조금 천천히

  // ---------- Google Drive ----------
  function mediaUrl(it, c = cfg) {
    if (DEMO) return it.url;
    return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(it.id)}?alt=media&key=${encodeURIComponent(keyFor(c))}`;
  }
  function maxEdge() {
    const r = window.devicePixelRatio || 1;
    return Math.min(2560, Math.max(1280, Math.round(Math.max(screen.width, screen.height) * r)));
  }
  // 사진: 구글이 화면 크기로 줄여 주는 주소를 먼저, 안 되면 원본
  function imageSources(it) {
    if (DEMO) return [it.url];
    return [`https://lh3.googleusercontent.com/d/${encodeURIComponent(it.id)}=s${maxEdge()}`, mediaUrl(it)];
  }
  const blurSource = (it) => (DEMO ? it.url : `https://lh3.googleusercontent.com/d/${encodeURIComponent(it.id)}=s64`);

  async function explainError(r, ownKey) {
    let detail = '';
    try { const j = await r.json(); detail = (j.error && j.error.message) || ''; } catch {}
    if (r.status === 400 && /API key/i.test(detail)) return 'API 키가 올바르지 않습니다. 고급 설정의 키를 확인해 주세요.';
    if (r.status === 403 && /has not been used|disabled/i.test(detail)) return 'API 키의 프로젝트에서 Google Drive API가 사용 중지되어 있습니다.';
    if (r.status === 403 && /referer|referrer|blocked/i.test(detail)) return 'API 키의 웹사이트 제한으로 연결이 차단되었습니다.';
    if (r.status === 403 && /rate|quota/i.test(detail)) return '사용량이 많아 잠시 대기 중입니다. 잠시 뒤 자동으로 다시 연결합니다.';
    if (r.status === 403 || r.status === 404) return '폴더에 접근할 수 없습니다. 폴더 공유가 ‘링크가 있는 모든 사용자’로 설정되어 있는지 확인해 주세요.' + (ownKey ? ' 개인 API 키를 쓰는 경우 키의 제한 설정도 확인해 주세요.' : '');
    if (r.status === 429) return '사용량이 많아 잠시 대기 중입니다. 잠시 뒤 자동으로 다시 연결합니다.';
    return `연결 오류가 발생했습니다 (${r.status})`;
  }

  async function driveGet(path, query, ownKey) {
    let r;
    try { r = await fetch(`https://www.googleapis.com/drive/v3/${path}?${new URLSearchParams(query)}`, { cache: 'no-store' }); }
    catch { throw new Error(navigator.onLine === false ? '인터넷에 연결되어 있지 않습니다.' : '구글 드라이브에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.'); }
    if (!r.ok) throw new Error(await explainError(r, ownKey));
    return r.json();
  }

  async function folderInfo(c) {
    if (DEMO) return { name: '시험용 폴더', isFolder: true };
    const j = await driveGet(`files/${encodeURIComponent(folderId(c.folder))}`, { fields: 'name,mimeType', supportsAllDrives: 'true', key: keyFor(c) }, !!(c.apiKey || '').trim());
    return { name: j.name, isFolder: j.mimeType === 'application/vnd.google-apps.folder' };
  }

  async function listFiles(c = cfg) {
    if (DEMO) return (await (await fetch('demo/list.json', { cache: 'no-store' })).json()).files;
    const files = [];
    let pageToken = '';
    do {
      const q = {
        q: `'${folderId(c.folder)}' in parents and trashed = false`,
        fields: 'nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,md5Checksum,imageMediaMetadata(time))',
        pageSize: '1000', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', key: keyFor(c),
      };
      if (pageToken) q.pageToken = pageToken;
      const j = await driveGet('files', q, !!(c.apiKey || '').trim());
      files.push(...(j.files || []));
      pageToken = j.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  const kindOf = (f) => (/^image\//.test(f.mimeType) ? 'image' : /^video\//.test(f.mimeType) ? 'video' : '');
  const versionOf = (f) => f.md5Checksum || f.modifiedTime || 'v';
  const countKinds = (files) => ({
    photos: files.filter((f) => kindOf(f) === 'image').length,
    videos: files.filter((f) => kindOf(f) === 'video').length,
  });

  // ---------- 목록 ----------
  // items: id -> { id, name, kind, ver, created, url }
  const items = new Map();
  let folderName = localStorage.getItem('frame.folderName') || '';
  function loadIndex() {
    try { for (const it of JSON.parse(localStorage.getItem(INDEX_KEY) || '[]')) items.set(it.id, it); } catch {}
  }
  const saveIndex = () => localStorage.setItem(INDEX_KEY, JSON.stringify([...items.values()]));
  // 찍은 시각: 사진 속 촬영 정보(EXIF) → 파일 이름의 날짜(IMG_20240305_…) → 올린 날짜 순으로 찾아요
  function takenOf(f) {
    const exif = f.imageMediaMetadata && f.imageMediaMetadata.time;
    const m1 = exif && String(exif).match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
    if (m1 && m1[1] > '1970') return { taken: `${m1[1]}-${m1[2]}-${m1[3]}T${m1[4]}:${m1[5]}:${m1[6]}`, sure: true };
    const m2 = String(f.name || '').match(/(?:^|\D)(20\d{2})[-_.]?(0[1-9]|1[0-2])[-_.]?(0[1-9]|[12]\d|3[01])(?:[ _T-]?([01]\d|2[0-3])[-_.:]?([0-5]\d)[-_.:]?([0-5]\d))?(?!\d)/);
    if (m2) return { taken: `${m2[1]}-${m2[2]}-${m2[3]}T${m2[4] || '00'}:${m2[5] || '00'}:${m2[6] || '00'}`, sure: true };
    const times = [f.createdTime, f.modifiedTime].filter(Boolean).sort();
    return { taken: (times[0] || '').replace(/\.\d+Z$|Z$/, ''), sure: false };
  }
  const toItem = (f) => {
    const t = takenOf(f);
    return { id: f.id, name: f.name, kind: kindOf(f), ver: versionOf(f), created: f.createdTime || f.modifiedTime || '', taken: t.taken, takenSure: t.sure, url: f.url || '' };
  };

  // ---------- 폴더 확인 ----------
  let lastSync = null;
  let syncing = false;
  let firstSync = true;
  let syncError = '';
  let slideError = '';
  const fresh = []; // 새로 올라온 파일 (먼저 보여 줌)

  async function sync() {
    if (!configured() || syncing) return;
    syncing = true;
    try {
      if (!folderName) {
        folderInfo(cfg).then((i) => { folderName = i.name; localStorage.setItem('frame.folderName', i.name); updateStatus(); }).catch(() => {});
      }
      const all = (await listFiles()).filter((f) => kindOf(f));
      const seen = new Set();
      const added = [];
      for (const f of all) {
        seen.add(f.id);
        const old = items.get(f.id);
        if (!old || old.ver !== versionOf(f) || old.taken === undefined) {
          items.set(f.id, toItem(f));
          if (!old && !firstSync) added.push(f);
        }
      }
      for (const id of [...items.keys()]) if (!seen.has(id)) items.delete(id); // 폴더에서 지운 파일
      saveIndex();
      added.sort((a, b) => String(b.createdTime).localeCompare(String(a.createdTime)));
      fresh.push(...added.map((f) => f.id));
      lastSync = new Date();
      syncError = '';
      firstSync = false;
      if (added.length && !paused && currentKind !== 'video') showNext(); // 새 사진은 바로 (동영상은 끝난 뒤)
      else if (!items.size && current) showNext(); // 폴더가 비었으면 바로 안내
    } catch (e) {
      syncError = e.message;
    } finally {
      syncing = false;
      updateStatus();
      if (!current && !building) showNext();
    }
  }

  // ---------- 재생 ----------
  let current = null;
  let currentKind = '';
  let currentItem = null;
  let timer = 0;
  let seq = 0;
  let bag = [];
  let lastShown = '';
  let paused = false;
  let building = false;

  const playable = (it) => !!it && (DEMO || navigator.onLine !== false);

  function pickNext() {
    while (fresh.length) {
      const it = items.get(fresh.shift());
      if (playable(it)) return it;
    }
    for (let round = 0; round < 2; round++) {
      while (bag.length) {
        const it = items.get(bag.shift());
        if (playable(it)) return it;
      }
      const key = cfg.order === 'taken' ? 'taken' : 'created';
      const ids = [...items.values()].filter(playable)
        .sort((a, b) => String(a[key]).localeCompare(String(b[key])) || a.name.localeCompare(b.name))
        .map((it) => it.id);
      if (!ids.length) return null;
      if (cfg.order === 'shuffle') {
        for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
        if (ids.length > 1 && ids[0] === lastShown) ids.push(ids.shift());
      }
      bag = ids;
    }
    return null;
  }

  function waitFor(el, okEvent, timeoutMs) {
    return new Promise((resolve, reject) => {
      const done = (err) => {
        clearTimeout(t);
        el.removeEventListener(okEvent, onOk);
        el.removeEventListener('error', onErr);
        err ? reject(err) : resolve();
      };
      const onOk = () => done();
      const onErr = () => done(new Error('재생할 수 없는 파일입니다'));
      const t = setTimeout(() => done(new Error('불러오는 시간이 너무 오래 걸립니다')), timeoutMs);
      el.addEventListener(okEvent, onOk);
      el.addEventListener('error', onErr);
    });
  }

  async function buildSlide(it) {
    const slide = document.createElement('div');
    slide.className = 'slide';
    if (it.kind === 'image') {
      const bg = new Image();
      bg.className = 'bg';
      bg.alt = '';
      bg.onerror = () => bg.remove();
      bg.src = blurSource(it);
      slide.appendChild(bg);
      let img = null;
      for (const src of imageSources(it)) {
        const cand = new Image();
        cand.className = 'fg';
        cand.alt = '';
        cand.src = src;
        try { await cand.decode(); img = cand; break; } catch {}
      }
      if (!img) throw new Error('사진을 불러오지 못했습니다');
      slide.appendChild(img);
      return slide;
    }
    const v = document.createElement('video');
    v.className = 'fg';
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.muted = !cfg.sound;
    v.defaultMuted = !cfg.sound;
    v.preload = 'auto';
    v.src = mediaUrl(it);
    slide.appendChild(v);
    stage.appendChild(slide); // 화면에 붙어 있어야 아이패드가 재생해요 (아직 투명)
    const playing = waitFor(v, 'playing', 45000);
    try { await v.play(); }
    catch { v.muted = true; await v.play(); } // 소리 있는 자동 재생이 막히면 소리 끄고
    await playing;
    return slide;
  }

  function destroySlide(slide) {
    if (!slide) return;
    const v = slide.querySelector('video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
    slide.remove();
  }

  function scheduleAdvance(my) {
    clearTimeout(timer);
    if (paused || !current) return;
    if (currentKind === 'video') {
      const v = current.querySelector('video');
      const left = isFinite(v.duration) ? Math.max(0, v.duration - v.currentTime) : 600;
      timer = setTimeout(() => { if (my === seq) showNext(); }, (left + 20) * 1000); // 멈춰 버렸을 때 대비
    } else {
      timer = setTimeout(() => { if (my === seq) showNext(); }, Math.max(3, cfg.interval) * 1000);
    }
  }

  async function showNext() {
    clearTimeout(timer);
    const my = ++seq;
    const it = pickNext();
    if (!it) {
      building = false;
      // 폴더가 비면 마지막 사진도 치우고 안내를 보여 줘요
      stage.querySelectorAll('.slide').forEach(destroySlide);
      current = null; currentKind = ''; currentItem = null;
      showEmpty();
      timer = setTimeout(() => { if (my === seq) showNext(); }, 5000);
      return;
    }
    building = true;
    let slide;
    try {
      slide = await buildSlide(it);
    } catch (e) {
      if (my !== seq) return;
      building = false;
      slideError = `‘${it.name}’ 파일을 건너뛰었습니다. ${e.message}`;
      stage.querySelectorAll('.slide:not(.on)').forEach(destroySlide);
      updateStatus();
      timer = setTimeout(() => { if (my === seq) showNext(); }, 800);
      return;
    }
    if (my !== seq) { destroySlide(slide); return; } // 그 사이 다른 넘김이 시작됨
    building = false;
    slideError = '';
    $('message').hidden = true;
    if (!slide.isConnected) stage.appendChild(slide);
    stage.style.setProperty('--fade', cfg.fade ? FADE_MS / 1000 + 's' : '0s');
    void slide.offsetWidth;
    slide.classList.add('on');
    const old = current;
    current = slide;
    currentItem = it;
    currentKind = it.kind;
    lastShown = it.id;
    if (old) setTimeout(() => destroySlide(old), cfg.fade ? FADE_MS + 200 : 50);

    if (it.kind === 'video') {
      const v = slide.querySelector('video');
      v.addEventListener('ended', () => { if (my === seq) showNext(); }, { once: true });
      v.addEventListener('error', () => { if (my === seq) showNext(); }, { once: true });
      if (paused) v.pause();
    }
    scheduleAdvance(my);
    updateStatus();
  }

  function setPaused(p) {
    paused = p;
    const v = current && current.querySelector('video');
    if (paused) {
      clearTimeout(timer);
      if (v) v.pause();
    } else {
      if (v) v.play().catch(() => showNext());
      if (current) scheduleAdvance(seq); else showNext();
    }
    $('pausedBadge').hidden = !paused;
    $('icoPause').hidden = paused;
    $('icoPlay').hidden = !paused;
    $('lblPause').textContent = paused ? '재생' : '일시정지';
  }

  // ---------- 빈 화면 ----------
  function showEmpty() {
    if (!configured()) { $('message').hidden = true; return; }
    const offline = navigator.onLine === false;
    $('msgTitle').textContent = offline ? '인터넷 연결을 기다리는 중입니다' : syncError ? '폴더에 연결할 수 없습니다' : lastSync ? '아직 사진이 없습니다' : '폴더를 확인하는 중입니다';
    $('msgBody').textContent = offline
      ? 'Wi-Fi에 연결되면 자동으로 다시 재생합니다.'
      : syncError
        ? syncError + '\n화면을 누르면 설정을 변경할 수 있습니다.'
        : lastSync
          ? `${folderName ? `‘${folderName}’ 폴더에` : '폴더에'} 사진이나 동영상을 올려 주세요.\n올린 뒤 1분 안에 이 화면에 표시됩니다.`
          : '잠시만 기다려 주세요.';
    $('message').hidden = false;
  }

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
    } catch { awakeState = 'denied'; }
    updateStatus();
  }

  // ---------- 전체 화면 (Safari에서만) ----------
  const root = document.documentElement;
  const isHomeApp = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const fullSupported = () => !!(root.requestFullscreen || root.webkitRequestFullscreen);
  const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  function enterFull() {
    if (!fullSupported()) { slideError = '이 화면에서는 전체 화면을 사용할 수 없습니다.'; updateStatus(); return; }
    try {
      const p = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen();
      if (p && p.catch) p.catch(() => {});
    } catch {}
  }
  function exitFull() { try { (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch {} }
  function updateFullButton() {
    $('btnFull').hidden = isHomeApp();
    $('lblFull').textContent = isFull() ? '전체 화면 끄기' : '전체 화면';
  }

  // ---------- 상태 창 ----------
  let hudTimer = 0;
  const timeText = (d) => d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  function dateText(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}년 ${Number(m[2])}월 ${Number(m[3])}일` : '';
  }

  function updateStatus() {
    const all = [...items.values()];
    const photos = all.filter((i) => i.kind === 'image').length;
    const videos = all.filter((i) => i.kind === 'video').length;
    $('hudFolder').textContent = folderName || '모두의 전자액자';
    $('hudCount').textContent = `사진 ${photos} · 동영상 ${videos}`;
    $('hudSync').textContent = lastSync ? `${timeText(lastSync)} 동기화` : '동기화 중';
    const d = currentItem && currentItem.takenSure && dateText(currentItem.taken);
    $('hudDate').hidden = !d;
    $('hudDate').textContent = d ? `${d} 촬영` : '';
    const chip = $('chipAwake');
    chip.className = 'chip';
    if (awakeState === 'on') { chip.classList.add('ok'); chip.textContent = '화면 켜짐 유지 중'; }
    else if (awakeState === 'checking') { chip.textContent = '화면 켜짐 유지 확인 중'; }
    else { chip.classList.add('warn'); chip.textContent = '화면이 꺼질 수 있습니다. 설정 › 디스플레이 및 밝기 › 자동 잠금 › 안 함으로 바꿔 주세요.'; }
    const err = syncError || slideError;
    $('hudError').hidden = !err;
    $('hudError').textContent = err;
    if (!current && !$('message').hidden) showEmpty();
  }

  function showHud() {
    updateStatus();
    updateFullButton();
    $('overlay').hidden = false;
    clearTimeout(hudTimer);
    hudTimer = setTimeout(hideHud, 8000);
  }
  function hideHud() { $('overlay').hidden = true; clearTimeout(hudTimer); }
  const pokeHud = () => { clearTimeout(hudTimer); hudTimer = setTimeout(hideHud, 8000); };

  // ---------- 설정 화면 ----------
  const form = $('settingsForm');
  let checkSeq = 0;
  let checkTimer = 0;

  function setRadio(name, value) {
    const el = form.querySelector(`input[name="${name}"][value="${value}"]`);
    if (el) el.checked = true;
  }
  function getRadio(name) {
    const el = form.querySelector(`input[name="${name}"]:checked`);
    return el ? el.value : '';
  }

  function closestInterval(v) {
    const opts = [10, 30, 60, 300, 600];
    return opts.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a), 60);
  }

  function openSettings() {
    hideHud();
    $('cfgFolder').value = DEMO ? '' : cfg.folder;
    $('cfgKey').value = DEMO ? '' : cfg.apiKey;
    setRadio('interval', closestInterval(cfg.interval));
    setRadio('order', cfg.order);
    updateOrderHint();
    setRadio('fade', cfg.fade ? '1' : '0');
    setRadio('sound', cfg.sound ? '1' : '0');
    $('folderStatus').hidden = true;
    $('formError').hidden = true;
    $('inAppNote').hidden = isHomeApp() || !isInAppBrowser();
    $('installCard').hidden = isHomeApp() || isInAppBrowser();
    $('btnCloseSettings').hidden = !configured();
    $('btnSave').textContent = configured() ? '저장' : '액자 시작';
    if (!navigator.clipboard || !navigator.clipboard.readText) $('btnPaste').hidden = true;
    if (!PUBLIC_KEY) {
      // 공용 키가 없으면 내 키가 꼭 필요해요
      $('advanced').open = true;
      $('keyLabel').textContent = 'Google API 키 (필수)';
      $('keyHelp').innerHTML = '키 발급 방법은 <a href="help.html#mykey">도움말</a>을 참고하세요.';
    } else if (cfg.apiKey) {
      $('advanced').open = true;
    }
    $('appVersion').textContent = `버전 ${APP_VERSION}`;
    $('settings').hidden = false;
    $('settings').scrollTop = 0;
    if ($('cfgFolder').value) checkFolder();
  }
  function closeSettings() { $('settings').hidden = true; }

  function readForm() {
    return {
      folder: $('cfgFolder').value.trim(),
      apiKey: $('cfgKey').value.trim(),
      interval: Number(getRadio('interval')) || 60,
      order: ORDERS.includes(getRadio('order')) ? getRadio('order') : 'shuffle',
      fade: getRadio('fade') !== '0',
      sound: getRadio('sound') === '1',
    };
  }

  function folderStatus(text, kind) {
    const el = $('folderStatus');
    el.textContent = text;
    el.className = 'field-status' + (kind ? ' ' + kind : '');
    el.hidden = !text;
  }

  async function checkFolder() {
    const c = readForm();
    const my = ++checkSeq;
    if (!c.folder) { folderStatus(''); return null; }
    if (!folderId(c.folder)) { folderStatus('폴더 링크 형식이 아닙니다. 드라이브에서 폴더의 ‘링크 복사’로 얻은 주소를 넣어 주세요.', 'err'); return false; }
    if (!keyFor(c)) { folderStatus('고급 설정에 Google API 키를 입력해 주세요.', 'err'); return false; }
    folderStatus('폴더를 확인하는 중입니다…');
    try {
      const info = await folderInfo(c);
      if (my !== checkSeq) return null;
      if (!info.isFolder) { folderStatus('파일 링크입니다. 폴더의 링크를 넣어 주세요.', 'err'); return false; }
      const n = countKinds(await listFiles(c));
      if (my !== checkSeq) return null;
      folderStatus(`연결됨 · ‘${info.name}’ · 사진 ${n.photos}장, 동영상 ${n.videos}개` + (n.photos + n.videos === 0 ? '\n비어 있는 폴더입니다. 사진을 올리면 바로 표시됩니다.' : ''), 'ok');
      return info;
    } catch (e) {
      if (my !== checkSeq) return null;
      folderStatus(e.message, 'err');
      return false;
    }
  }
  const checkSoon = () => { clearTimeout(checkTimer); checkTimer = setTimeout(checkFolder, 500); };

  async function pasteFolder() {
    try {
      const t = (await navigator.clipboard.readText()).trim();
      if (t) { $('cfgFolder').value = t; checkFolder(); }
    } catch {
      $('cfgFolder').focus();
    }
  }

  async function saveSettings(ev) {
    ev.preventDefault();
    const c = readForm();
    $('formError').hidden = true;
    if (!folderId(c.folder)) { showFormError('구글 드라이브 폴더 링크를 입력해 주세요.'); return; }
    if (!keyFor(c)) { $('advanced').open = true; showFormError('Google API 키를 입력해 주세요.'); return; }
    $('btnSave').disabled = true;
    const info = await checkFolder();
    $('btnSave').disabled = false;
    if (info === false) { showFormError('폴더에 연결하지 못했습니다. 위 안내를 확인해 주세요.'); return; }
    const sourceChanged = folderId(c.folder) !== folderId(cfg.folder) || keyFor(c) !== keyFor(cfg);
    cfg = Object.assign({}, cfg, c);
    if (!DEMO) localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    if (sourceChanged) {
      items.clear(); saveIndex(); fresh.length = 0; bag = []; firstSync = true; lastSync = null; syncError = '';
      folderName = (info && info.name) || '';
      localStorage.setItem('frame.folderName', folderName);
      destroySlide(current); current = null; currentKind = '';
    }
    bag = [];
    closeSettings();
    keepAwake();
    if (paused) setPaused(false);
    await sync();
    if (!current) showNext();
  }
  function showFormError(msg) { $('formError').textContent = msg; $('formError').hidden = false; }

  const ORDER_HINTS = {
    shuffle: '모든 사진을 한 번씩 섞어서 보여 줍니다.',
    taken: '사진에 기록된 촬영 날짜 기준으로, 오래된 사진부터 차례로 보여 줍니다. 아이의 성장 과정을 순서대로 볼 수 있습니다. 촬영 날짜가 없는 파일은 올린 날짜를 기준으로 합니다.',
    uploaded: '드라이브에 올린 순서대로 보여 줍니다.',
  };
  function updateOrderHint() { $('orderHint').textContent = ORDER_HINTS[getRadio('order')] || ''; }

  // ---------- 홈 화면 추가 안내 ----------
  const isInAppBrowser = () => /Instagram|FBAN|FBAV|KAKAOTALK|NAVER\(|Line\/|DaumApps|Threads|Twitter/i.test(navigator.userAgent);
  function openGuide() {
    const phone = Math.min(screen.width, screen.height) < 600;
    $('guideArrow').classList.toggle('bottom', phone);
    $('guideWhere').textContent = phone ? '아래쪽 가운데' : '오른쪽 위';
    $('installGuide').hidden = false;
  }
  async function copyLink() {
    const url = location.origin + location.pathname;
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; } catch {
      const t = document.createElement('textarea');
      t.value = url; document.body.appendChild(t); t.select();
      try { ok = document.execCommand('copy'); } catch {}
      t.remove();
    }
    $('copyStatus').textContent = ok ? '복사했습니다. Safari 주소창에 붙여 넣어 주세요.' : '복사하지 못했습니다. 주소를 길게 눌러 복사해 주세요.';
  }

  // ---------- 시작 ----------
  function start() {
    loadIndex();
    if ('serviceWorker' in navigator && !DEMO) navigator.serviceWorker.register('sw.js').catch(() => {});

    stage.addEventListener('click', () => {
      keepAwake();
      if (!isHomeApp() && localStorage.getItem(FULL_KEY) === '1' && !isFull()) enterFull();
      if ($('overlay').hidden) showHud(); else hideHud();
    });
    $('overlay').addEventListener('click', (e) => { if (e.target === $('overlay')) hideHud(); else pokeHud(); });
    $('btnPause').addEventListener('click', () => setPaused(!paused));
    $('btnNext').addEventListener('click', () => showNext());
    $('btnFull').addEventListener('click', () => {
      if (isFull()) { localStorage.setItem(FULL_KEY, '0'); exitFull(); } else { localStorage.setItem(FULL_KEY, '1'); enterFull(); }
      setTimeout(updateFullButton, 600);
    });
    ['fullscreenchange', 'webkitfullscreenchange'].forEach((ev) => document.addEventListener(ev, updateFullButton));
    $('btnSettings').addEventListener('click', openSettings);
    $('btnCloseSettings').addEventListener('click', closeSettings);
    $('btnPaste').addEventListener('click', pasteFolder);
    $('btnInstallGuide').addEventListener('click', openGuide);
    $('btnGuideClose').addEventListener('click', () => { $('installGuide').hidden = true; });
    $('installGuide').addEventListener('click', (e) => { if (e.target === $('installGuide')) $('installGuide').hidden = true; });
    $('btnCopyLink').addEventListener('click', copyLink);
    form.querySelectorAll('input[name="order"]').forEach((el) => el.addEventListener('change', updateOrderHint));
    $('cfgFolder').addEventListener('input', checkSoon);
    $('cfgKey').addEventListener('change', checkFolder);
    form.addEventListener('submit', saveSettings);
    document.addEventListener('touchmove', (e) => { if ($('settings').hidden && $('installGuide').hidden) e.preventDefault(); }, { passive: false });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      keepAwake();
      sync();
      const v = current && current.querySelector('video');
      if (v && v.paused && !paused) v.play().catch(() => showNext());
    });
    window.addEventListener('online', sync);
    window.addEventListener('offline', updateStatus);
    let syncLoop = () => { sync(); setTimeout(syncLoop, syncEveryMs()); };
    setTimeout(syncLoop, syncEveryMs());
    setInterval(() => { if (!wakeLock) keepAwake(); }, 60 * 1000);

    updateStatus();
    if (!configured()) { openSettings(); return; }
    keepAwake();
    showNext();
    sync();
  }

  start();
})();
