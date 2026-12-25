// Isolated-world content script for YouTube and Netflix.
// Builds the subtitle overlay, keeps it in sync with the video and asks the
// service worker for translations.
(() => {
  'use strict';
  if (window.__vtContent) return;
  window.__vtContent = true;

  const { DEFAULTS, TRANSLATION_KEYS, langGroup } = globalThis.VT_SHARED;
  const { parseAny, findCue } = globalThis.VT_PARSERS;

  const TAG = '__vt__';
  const HOST = location.hostname;
  const SITE = /(^|\.)youtube\.com$/.test(HOST) ? 'youtube' : /(^|\.)netflix\.com$/.test(HOST) ? 'netflix' : null;
  if (!SITE) return;

  const LOOKAHEAD = 600; // seconds of subtitles translated ahead of playback
  const BATCH = 40; // lines per translation request
  const CONCURRENCY = 3;
  const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();

  let settings = { ...DEFAULTS };
  let alive = true;

  // ---------------------------------------------------------------------
  // Translation store: one entry per normalized subtitle text.
  // ---------------------------------------------------------------------
  const store = {
    map: new Map(), // key -> { s: 'pending'|'done'|'error', v?, retryAt?, tries? }
    queue: [],
    active: 0,
    gen: 0,
    lastError: null,
    warning: null,

    get(text) {
      const e = this.map.get(norm(text));
      return e && e.s === 'done' ? e.v : null;
    },
    wanted(key) {
      const e = this.map.get(key);
      if (!e) return true;
      return e.s === 'error' && Date.now() >= e.retryAt;
    },
    request(texts, urgent) {
      const fresh = [];
      for (const t of texts) {
        const k = norm(t);
        if (!k || !this.wanted(k)) continue;
        const prev = this.map.get(k);
        this.map.set(k, { s: 'pending', tries: prev ? prev.tries || 0 : 0 });
        fresh.push(k);
      }
      for (let i = 0; i < fresh.length; i += BATCH) {
        const job = { keys: fresh.slice(i, i + BATCH), gen: this.gen };
        if (urgent) this.queue.unshift(job); else this.queue.push(job);
      }
      this.pump();
    },
    // After a seek the queued look-ahead is for the wrong part of the video.
    dropQueued() {
      for (const job of this.queue) for (const k of job.keys) this.map.delete(k);
      this.queue = [];
    },
    reset() {
      this.gen++;
      this.map.clear();
      this.queue = [];
      this.lastError = null;
      this.warning = null;
    },
    pump() {
      while (alive && this.active < CONCURRENCY && this.queue.length) {
        const job = this.queue.shift();
        this.active++;
        this.run(job).finally(() => { this.active--; this.pump(); });
      }
    },
    async run(job) {
      let res;
      try {
        res = await sendMessage({ type: 'translate', texts: job.keys });
        if (!res || !res.ok) throw new Error((res && res.error) || '翻译服务无响应');
      } catch (err) {
        if (job.gen !== this.gen) return;
        for (const k of job.keys) {
          const prev = this.map.get(k) || {};
          const tries = (prev.tries || 0) + 1;
          this.map.set(k, { s: 'error', tries, retryAt: Date.now() + Math.min(60000, 2000 * 2 ** tries) });
        }
        this.lastError = err.message || String(err);
        return;
      }
      if (job.gen !== this.gen) return;
      job.keys.forEach((k, i) => this.map.set(k, { s: 'done', v: res.texts[i] || '' }));
      this.lastError = null;
      this.warning = res.warning || null;
    },
  };

  function sendMessage(msg) {
    return new Promise((resolve, reject) => {
      if (!chrome.runtime || !chrome.runtime.id) { shutdown(); reject(new Error('扩展已重新加载，请刷新页面')); return; }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message)); else resolve(res);
        });
      } catch (e) {
        if (/context invalidated/i.test(String(e && e.message))) shutdown();
        reject(e);
      }
    });
  }

  // ---------------------------------------------------------------------
  // Subtitle tracks
  // ---------------------------------------------------------------------
  const tracks = new Map(); // video key -> { cues, lang, from }
  const nfManifests = new Map(); // movieId -> track list
  let nfPlayer = null;
  let nfLoadedSig = null;
  let nfTrackError = null;

  function setTrack(key, track) {
    if (!key || !track.cues.length) return;
    tracks.set(key, track);
    if (tracks.size > 6) tracks.delete(tracks.keys().next().value);
    prefetch();
  }

  function onYtTimedtext({ url, text }) {
    let u;
    try { u = new URL(url); } catch (_) { return; }
    const vid = u.searchParams.get('v') || currentKey();
    const asr = u.searchParams.get('kind') === 'asr';
    const lang = u.searchParams.get('tlang') || u.searchParams.get('lang') || '';
    const cues = parseAny(text, { asr });
    if (cues.length) setTrack(vid, { cues, lang, asr, from: 'youtube' });
  }

  function onNfManifest({ movieId, tracks: list }) {
    nfManifests.set(movieId, list);
    if (nfManifests.size > 6) nfManifests.delete(nfManifests.keys().next().value);
    pickNetflixTrack();
  }

  async function pickNetflixTrack() {
    const movieId = (nfPlayer && nfPlayer.movieId) || currentKey();
    const list = nfManifests.get(movieId);
    const sel = nfPlayer && nfPlayer.track;
    if (!list || !sel || sel.none) return;
    let t = list.find((x) => sel.id && (x.id === sel.id || x.newId === sel.id));
    if (!t && sel.lang) {
      const same = list.filter((x) => !x.forced && langGroup(x.lang) === langGroup(sel.lang));
      t = same.find((x) => x.cc === sel.cc) || same[0];
    }
    if (!t) return;
    const sig = `${movieId}|${t.lang}|${t.cc}|${t.id}`;
    if (nfLoadedSig === sig) return;
    nfLoadedSig = sig;
    const url = t.urls['dfxp-ls-sdh'] || t.urls['imsc1.1'] || t.urls['webvtt-lssdh-ios8'] || t.urls.simplesdh;
    try {
      const res = await sendMessage({ type: 'fetchText', url });
      if (!res || !res.ok) throw new Error((res && res.error) || '下载失败');
      const cues = parseAny(res.text);
      if (!cues.length) throw new Error('字幕文件解析为空');
      nfTrackError = null;
      setTrack(movieId, { cues, lang: t.lang, from: 'netflix' });
    } catch (e) {
      nfTrackError = e.message || String(e);
      nfLoadedSig = null;
    }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data[TAG] !== 'in') return;
    const m = e.data;
    try {
      if (m.type === 'yt-timedtext') onYtTimedtext(m.data);
      else if (m.type === 'nf-manifest') onNfManifest(m.data);
      else if (m.type === 'nf-player') { nfPlayer = m.data; pickNetflixTrack(); }
    } catch (err) {
      console.warn('[双语字幕]', err);
    }
  });
  window.postMessage({ [TAG]: 'out', type: 'replay' }, location.origin);

  // ---------------------------------------------------------------------
  // Page helpers
  // ---------------------------------------------------------------------
  function currentKey() {
    if (SITE === 'youtube') {
      const v = new URLSearchParams(location.search).get('v');
      if (v) return v;
      const m = /\/(?:embed|live|shorts)\/([\w-]{6,})/.exec(location.pathname);
      return m ? m[1] : null;
    }
    const m = /\/watch\/(\d+)/.exec(location.pathname);
    return m ? m[1] : null;
  }

  function trackKey() {
    if (SITE === 'netflix') return (nfPlayer && nfPlayer.movieId) || currentKey();
    return currentKey();
  }

  function currentTrack() {
    const k = trackKey();
    return k ? tracks.get(k) || null : null;
  }

  function findVideo() {
    if (SITE === 'youtube') {
      return document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video');
    }
    const vids = [...document.querySelectorAll('video')];
    return vids.find((v) => v.closest('.watch-video')) || vids.find((v) => v.offsetWidth > 300) || null;
  }

  function findContainer(v) {
    if (SITE === 'youtube') return v.closest('#movie_player, .html5-video-player');
    return v.closest('.watch-video--player-view') || v.closest('[data-uia="player"]') || v.parentElement;
  }

  function textWithBreaks(node) {
    let s = '';
    for (const c of node.childNodes) {
      if (c.nodeType === 3) s += c.nodeValue;
      else if (c.nodeType === 1) s += c.tagName === 'BR' ? '\n' : textWithBreaks(c);
    }
    return s;
  }

  // Subtitle text the site's own player currently shows, one entry per block.
  function readNative() {
    const blocks = [];
    if (SITE === 'netflix') {
      for (const n of document.querySelectorAll('.player-timedtext .player-timedtext-text-container')) {
        const t = textWithBreaks(n).split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
        if (t) blocks.push(t);
      }
    } else {
      // One entry per visual line: auto-captions roll line by line, so a
      // finished line keeps its translation while the next one is growing.
      for (const w of document.querySelectorAll('#movie_player .ytp-caption-window-container .caption-window')) {
        const text = w.textContent || '';
        // The "English (auto-generated) · Click ⚙ for settings" notice.
        if (/click|点击|點擊/i.test(text) && /setting|设置|設定/i.test(text)) continue;
        for (const l of w.querySelectorAll('.caption-visual-line')) {
          const t = l.textContent.trim();
          if (t) blocks.push(t);
        }
      }
    }
    return blocks;
  }

  function needsTranslation(lang) {
    return !lang || langGroup(lang) !== langGroup(settings.targetLang);
  }

  // ---------------------------------------------------------------------
  // Overlay
  // ---------------------------------------------------------------------
  const ui = {
    root: null,
    top: null,
    bottom: null,
    sig: '',
    build() {
      if (this.root) return;
      const mk = (cls) => { const d = document.createElement('div'); d.className = cls; return d; };
      this.root = mk('vt-root');
      this.top = mk('vt-region vt-top');
      this.bottom = mk('vt-region vt-bottom');
      this.root.append(this.top, this.bottom);
    },
    attach(container) {
      this.build();
      if (this.root.parentNode !== container) {
        container.appendChild(this.root);
        this.sig = '';
        if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
      }
    },
    detach() {
      if (this.root && this.root.parentNode) this.root.remove();
      this.sig = '';
    },
    get attached() { return !!(this.root && this.root.isConnected); },
    applyStyle(container) {
      if (!this.root) return;
      const h = container.clientHeight || 360;
      const fs = !!document.fullscreenElement;
      const controls = SITE === 'youtube' && !container.classList.contains('ytp-autohide');
      const size = Math.max(12, Math.min(44, h * 0.037)) * (Number(settings.fontScale) || 1);
      let bottom = h * 0.06;
      if (controls) bottom = Math.max(bottom, fs ? 96 : 64);
      if (SITE === 'netflix') bottom = h * 0.08;
      const top = h * 0.05 + (controls && fs ? 56 : 0);
      const st = this.root.style;
      st.setProperty('--vt-size', `${size.toFixed(1)}px`);
      st.setProperty('--vt-bottom', `${Math.round(bottom)}px`);
      st.setProperty('--vt-top', `${Math.round(top)}px`);
      st.setProperty('--vt-trans-color', settings.transColor || '#ffd54a');
      this.root.classList.toggle('vt-bg', !!settings.background);
    },
    render(orig, trans, transNeeded) {
      const showO = settings.mode !== 'translation' || !transNeeded;
      const showT = settings.mode !== 'original' && transNeeded && !!trans && norm(trans).toLowerCase() !== norm(orig).toLowerCase();
      const o = showO && orig ? orig : '';
      const t = showT ? trans : '';
      const layout = settings.mode === 'bilingual' ? settings.layout : 'stack';
      const sig = `${o}\u0001${t}\u0001${layout}`;
      if (sig === this.sig) return;
      this.sig = sig;
      const line = (cls, text) => {
        if (!text) return null;
        const s = document.createElement('span');
        s.className = `vt-line ${cls}`;
        s.textContent = text;
        return s;
      };
      const on = line('vt-orig', o);
      const tn = line('vt-trans', t);
      const put = (region, ...nodes) => region.replaceChildren(...nodes.filter(Boolean));
      if (layout === 'split') { put(this.top, tn); put(this.bottom, on); }
      else if (layout === 'split-rev') { put(this.top, on); put(this.bottom, tn); }
      else if (layout === 'stack-rev') { put(this.top); put(this.bottom, tn, on); }
      else { put(this.top); put(this.bottom, on, tn); }
    },
  };

  function setHideNative(on) {
    document.documentElement.classList.toggle(`vt-hide-native-${SITE}`, on);
  }

  // ---------------------------------------------------------------------
  // Main loops
  // ---------------------------------------------------------------------
  let video = null;
  let container = null;
  let curKey = null;
  let keyChangedAt = 0;
  let lastAdAt = 0;
  const ccTried = new Set();
  const boundVideos = new WeakSet();
  let raf = 0;
  let lastNativePoll = 0;
  let nativeBlocks = [];
  const firstSeen = new Map(); // DOM-mode text -> when it first appeared
  let lastControls = null;
  let mode = 'none';

  function prefetch() {
    const tr = currentTrack();
    if (!tr || !video || !settings.enabled || !needsTranslation(tr.lang)) return;
    const t = video.currentTime || 0;
    const texts = [];
    for (const c of tr.cues) {
      if (c.end < t - 10) continue;
      if (c.start > t + LOOKAHEAD) break;
      texts.push(c.text);
    }
    store.request(texts, false);
  }

  function translationFor(blocks, lang, immediate) {
    if (!needsTranslation(lang)) return { needed: false, text: '' };
    const parts = [];
    const now = Date.now();
    for (const b of blocks) {
      const v = store.get(b);
      if (v != null) { parts.push(v); continue; }
      const k = norm(b);
      if (!store.wanted(k)) continue;
      if (!firstSeen.has(k)) firstSeen.set(k, now);
      // Rolling auto-captions change word by word: wait until a line settles.
      if (immediate || now - firstSeen.get(k) > 700) store.request([b], true);
    }
    if (firstSeen.size > 300) firstSeen.clear();
    return { needed: true, text: parts.filter(Boolean).join('\n') };
  }

  function frame(ts) {
    raf = requestAnimationFrame(frame);
    if (!settings.enabled || !video || !container || !ui.attached) return;

    const controls = SITE === 'youtube' && !container.classList.contains('ytp-autohide');
    if (controls !== lastControls) { lastControls = controls; ui.applyStyle(container); }

    const tr = currentTrack();
    let orig = '';
    let tx = { needed: false, text: '' };

    if (SITE === 'youtube' && tr) {
      mode = 'track';
      const ccBtn = container.querySelector('.ytp-subtitles-button');
      const ccOn = !ccBtn || ccBtn.getAttribute('aria-pressed') !== 'false';
      const ad = container.classList.contains('ad-showing');
      const cue = ccOn && !ad ? findCue(tr.cues, video.currentTime) : null;
      if (cue) {
        orig = cue.text;
        tx = translationFor([cue.text], tr.lang, true);
      }
    } else {
      // YouTube: the player's own captions are only a fallback for when the
      // caption file never arrives, and never during ads.
      let domAllowed = true;
      if (SITE === 'youtube') {
        if (container.classList.contains('ad-showing')) lastAdAt = Date.now();
        domAllowed = Date.now() - Math.max(keyChangedAt, lastAdAt) > 6000;
      }
      if (ts - lastNativePoll > 100) { lastNativePoll = ts; nativeBlocks = domAllowed ? readNative() : []; }
      if (tr) mode = 'track+dom';
      else if (nativeBlocks.length) mode = 'dom';
      if (nativeBlocks.length) {
        orig = nativeBlocks.join('\n');
        tx = translationFor(nativeBlocks, tr ? tr.lang : null, SITE === 'netflix');
      }
    }
    ui.render(orig, tx.text, tx.needed);
  }

  function onVideoChanged() {
    keyChangedAt = Date.now();
    nativeBlocks = [];
    firstSeen.clear();
    mode = 'none';
    nfTrackError = null;
    if (SITE === 'netflix') pickNetflixTrack();
  }

  // YouTube only downloads captions once the CC button is on.
  function maybeEnableCC() {
    if (SITE !== 'youtube' || !curKey || tracks.has(curKey) || ccTried.has(curKey)) return;
    if (Date.now() - keyChangedAt < 1500 || container.classList.contains('ad-showing')) return;
    const btn = container.querySelector('.ytp-subtitles-button');
    if (!btn || btn.offsetParent === null || btn.style.display === 'none') return;
    ccTried.add(curKey);
    if (btn.getAttribute('aria-pressed') === 'false') btn.click();
  }

  function housekeeping() {
    if (!alive) return;
    if (!settings.enabled) { teardown(); return; }
    if (!document.body) return;
    video = findVideo();
    container = video && findContainer(video);
    if (!video || !container) {
      ui.detach();
      setHideNative(false);
      return;
    }
    ui.attach(container);
    ui.applyStyle(container);
    setHideNative(true);
    if (!boundVideos.has(video)) {
      boundVideos.add(video);
      video.addEventListener('seeking', () => { store.dropQueued(); prefetch(); });
    }
    const key = currentKey();
    if (key !== curKey) { curKey = key; onVideoChanged(); }
    maybeEnableCC();
    prefetch();
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function teardown() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    ui.detach();
    setHideNative(false);
  }

  function shutdown() {
    alive = false;
    teardown();
    clearInterval(hkTimer);
  }

  const hkTimer = setInterval(housekeeping, 500);
  document.addEventListener('fullscreenchange', () => container && ui.applyStyle(container));
  window.addEventListener('resize', () => container && ui.applyStyle(container));

  // ---------------------------------------------------------------------
  // Settings + popup status
  // ---------------------------------------------------------------------
  chrome.storage.local.get(DEFAULTS, (s) => {
    settings = { ...DEFAULTS, ...s };
    housekeeping();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [k, { newValue }] of Object.entries(changes)) settings[k] = newValue;
    if (TRANSLATION_KEYS.some((k) => k in changes)) store.reset();
    ui.sig = '';
    if (container) ui.applyStyle(container);
    housekeeping();
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'vt-status') return;
    const tr = currentTrack();
    let done = 0;
    if (tr) for (const c of tr.cues) if (store.get(c.text) != null) done++;
    let ccButton = null;
    if (SITE === 'youtube' && container) {
      const b = container.querySelector('.ytp-subtitles-button');
      ccButton = b && b.offsetParent !== null ? b.getAttribute('aria-pressed') : 'missing';
    }
    sendResponse({
      site: SITE,
      enabled: settings.enabled,
      hasVideo: !!(video && container),
      mode,
      trackLang: tr ? tr.lang : null,
      asr: !!(tr && tr.asr),
      cues: tr ? tr.cues.length : 0,
      translated: done,
      needsTranslation: tr ? needsTranslation(tr.lang) : true,
      nativeShowing: nativeBlocks.length > 0,
      nfSubsOff: SITE === 'netflix' ? !!(nfPlayer && nfPlayer.track && nfPlayer.track.none) : null,
      nfPlayerApi: SITE === 'netflix' ? !!nfPlayer : null,
      ccButton,
      error: store.lastError || nfTrackError,
      warning: store.warning,
    });
  });
})();
