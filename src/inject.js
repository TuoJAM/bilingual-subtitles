// Runs in the page's own JavaScript world (MAIN) at document_start.
// It watches the subtitle data the video player itself downloads and hands it
// to content.js (isolated world) with window.postMessage.
(() => {
  'use strict';
  if (window.__vtInjected) return;
  window.__vtInjected = true;

  const TAG = '__vt__';
  const replayers = [];
  const post = (type, data) => {
    try { window.postMessage({ [TAG]: 'in', type, data }, location.origin); } catch (_) { /* ignore */ }
  };

  // content.js may start after the player already loaded subtitles: it asks
  // for a replay of everything captured so far.
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data[TAG] !== 'out') return;
    if (e.data.type === 'replay') replayers.forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } });
  });

  const absUrl = (u) => { try { return new URL(u, location.href).href; } catch (_) { return String(u); } };
  const host = location.hostname;
  if (/(^|\.)youtube\.com$/.test(host)) hookYouTube();
  if (/(^|\.)netflix\.com$/.test(host)) hookNetflix();

  // ---------- YouTube: capture /api/timedtext responses ----------
  function hookYouTube() {
    const recent = [];
    const isTimedText = (u) => typeof u === 'string' && u.indexOf('/api/timedtext') !== -1;
    const emit = (url, text) => {
      if (typeof text !== 'string' || text.length < 20) return;
      const d = { url: absUrl(url), text };
      recent.push(d);
      if (recent.length > 4) recent.shift();
      post('yt-timedtext', d);
    };
    replayers.push(() => recent.forEach((d) => post('yt-timedtext', d)));

    const XHR = XMLHttpRequest.prototype;
    const open = XHR.open;
    const send = XHR.send;
    XHR.open = function (method, url) {
      try { this.__vtUrl = String(url); } catch (_) { /* ignore */ }
      return open.apply(this, arguments);
    };
    XHR.send = function () {
      if (isTimedText(this.__vtUrl)) {
        this.addEventListener('load', () => {
          try {
            if (this.status < 200 || this.status >= 300) return;
            const rt = this.responseType;
            let text = null;
            if (!rt || rt === 'text') text = this.responseText;
            else if (rt === 'json') text = JSON.stringify(this.response);
            else if (rt === 'arraybuffer') text = new TextDecoder().decode(this.response);
            emit(this.responseURL || this.__vtUrl, text);
          } catch (_) { /* ignore */ }
        });
      }
      return send.apply(this, arguments);
    };

    const origFetch = window.fetch;
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
        if (isTimedText(url)) {
          p.then((r) => (r.ok ? r.clone().text() : null)).then((t) => t && emit(url, t)).catch(() => {});
        }
      } catch (_) { /* ignore */ }
      return p;
    };
  }

  // ---------- Netflix: subtitle list from the manifest + selected track ----------
  function hookNetflix() {
    const PROFILES = ['dfxp-ls-sdh', 'imsc1.1', 'webvtt-lssdh-ios8', 'simplesdh'];
    const manifests = new Map();

    const extractTracks = (list) => {
      const out = [];
      for (const t of list || []) {
        if (!t || t.isNoneTrack) continue;
        const dl = t.ttDownloadables || t.downloadables || {};
        const urls = {};
        for (const p of PROFILES) {
          const d = dl[p];
          if (!d) continue;
          let u = [];
          if (d.downloadUrls) u = Object.values(d.downloadUrls);
          else if (Array.isArray(d.urls)) u = d.urls.map((x) => x && x.url).filter(Boolean);
          if (u.length) urls[p] = u[0];
        }
        if (!Object.keys(urls).length) continue; // image-only subtitles
        out.push({
          id: t.id != null ? String(t.id) : null,
          newId: t.new_track_id != null ? String(t.new_track_id) : null,
          lang: t.language || '',
          name: t.languageDescription || '',
          cc: t.rawTrackType === 'closedcaptions',
          forced: !!t.isForcedNarrative,
          urls,
        });
      }
      return out;
    };

    const origParse = JSON.parse;
    JSON.parse = function () {
      const res = origParse.apply(this, arguments);
      try {
        const r = res && typeof res === 'object' ? res.result : null;
        if (r && r.movieId && (r.timedtexttracks || r.textTracks)) {
          const tracks = extractTracks(r.timedtexttracks || r.textTracks);
          if (tracks.length) {
            const movieId = String(r.movieId);
            manifests.set(movieId, tracks);
            post('nf-manifest', { movieId, tracks });
          }
        }
      } catch (_) { /* ignore */ }
      return res;
    };
    replayers.push(() => manifests.forEach((tracks, movieId) => post('nf-manifest', { movieId, tracks })));

    // Which subtitle track the player has selected (Netflix player API).
    let lastKey = '';
    let lastInfo = null;
    const readPlayer = () => {
      try {
        const vp = window.netflix.appContext.state.playerApp.getAPI().videoPlayer;
        const ids = vp.getAllPlayerSessionIds() || [];
        const id = ids.find((s) => /watch/i.test(s)) || ids[ids.length - 1];
        if (!id) return null;
        const p = vp.getVideoPlayerBySessionId(id);
        if (!p) return null;
        let tt = null;
        let movieId = null;
        try { tt = p.getTextTrack(); } catch (_) { /* ignore */ }
        try { movieId = p.getMovieId(); } catch (_) { /* ignore */ }
        const kind = tt ? String(tt.rawTrackType || tt.trackType || '') + ' ' + String(tt.displayName || '') : '';
        return {
          movieId: movieId != null ? String(movieId) : null,
          track: tt ? {
            id: tt.trackId != null ? String(tt.trackId) : null,
            lang: tt.bcp47 || tt.language || null,
            name: tt.displayName || null,
            none: !!tt.isNoneTrack,
            cc: /\[cc\]|\bcc\b|sdh|closedcaptions/i.test(kind),
          } : null,
        };
      } catch (_) {
        return null;
      }
    };
    setInterval(() => {
      const info = readPlayer();
      const key = JSON.stringify(info);
      if (key !== lastKey) {
        lastKey = key;
        lastInfo = info;
        post('nf-player', info);
      }
    }, 1000);
    replayers.push(() => lastInfo && post('nf-player', lastInfo));
  }
})();
