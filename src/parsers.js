// Subtitle parsers. Every parser returns cues sorted by start time:
//   [{ start: seconds, end: seconds, text: 'line 1\nline 2' }]
(function (root) {
  'use strict';

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return Object.prototype.hasOwnProperty.call(ENTITIES, e) ? ENTITIES[e] : m;
    });
  }

  function cleanText(s) {
    return String(s)
      .replace(/[​‎‏﻿]/g, '')
      .split('\n')
      .map((l) => l.replace(/[ \t ]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  }

  function finish(cues) {
    const out = cues
      .filter((c) => c.text && Number.isFinite(c.start) && Number.isFinite(c.end))
      .map((c) => ({ start: c.start, end: c.end > c.start ? c.end : c.start + 2, text: c.text }));
    out.sort((a, b) => a.start - b.start);
    return out;
  }

  // ---------- YouTube json3 ----------
  function parseJson3(data, asrHint) {
    const events = (data && data.events ? data.events : []).filter((e) => e && e.segs && e.segs.length);
    const wordTimed = events.some((e) => e.segs.some((s) => s.tOffsetMs != null));
    if (asrHint || wordTimed) {
      const words = [];
      for (const e of events) {
        if (e.aAppend) continue;
        for (const s of e.segs) {
          const w = (s.utf8 || '').replace(/\n/g, ' ');
          if (!w.trim()) continue;
          words.push({ t: (e.tStartMs || 0) + (s.tOffsetMs || 0), w });
        }
      }
      words.sort((a, b) => a.t - b.t);
      return mergeWords(words);
    }
    return finish(events.map((e) => ({
      start: (e.tStartMs || 0) / 1000,
      end: ((e.tStartMs || 0) + (e.dDurationMs || 2000)) / 1000,
      text: cleanText(e.segs.map((s) => s.utf8 || '').join('')),
    })));
  }

  // Auto-generated (ASR) captions arrive word by word. Join the words into
  // sentence-sized cues so each line can be translated as a whole.
  // Chinese and Japanese are written without spaces between words.
  const NO_SPACE = /[぀-ヿ㐀-鿿豈-﫿＀-￯]/;
  function joinWords(list) {
    let s = '';
    for (const { w } of list) {
      // The first word of each caption event comes without a leading space.
      if (s && !/\s$/.test(s) && !/^\s/.test(w) && !NO_SPACE.test(s[s.length - 1]) && !NO_SPACE.test(w[0])) s += ' ';
      s += w;
    }
    return s;
  }

  const MAX_WORDS = 16; // longest auto-caption line before a forced break
  const MIN_WORDS = 6; // shortest line a forced break may leave behind

  function mergeWords(words) {
    const cues = [];
    let cur = [];
    const emit = (list, end) => {
      const text = cleanText(joinWords(list));
      if (text) cues.push({ start: list[0].t / 1000, end: end / 1000, text });
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      cur.push(w);
      const next = words[i + 1];
      if (!next) { emit(cur, w.t + 2000); cur = []; break; }
      const gap = next.t - w.t;
      const word = w.w.trim();
      const n = cur.length;
      const sentenceEnd = /[.?!。？！…]["'”’)\]]?$/.test(word);
      const clauseEnd = /[,;:，；：、]$/.test(word);
      if ((sentenceEnd && n >= 3) || (gap > 1200 && n >= 2) || gap > 2500 || (clauseEnd && n >= 10) || (gap > 700 && n >= 8)) {
        emit(cur, Math.min(next.t, w.t + 2000));
        cur = [];
        continue;
      }
      if (n >= MAX_WORDS) {
        // Too long and no punctuation: break after the longest pause.
        let best = n - 1;
        let bestGap = gap;
        for (let j = MIN_WORDS - 1; j < n - 1; j++) {
          const g = cur[j + 1].t - cur[j].t;
          if (g > bestGap) { bestGap = g; best = j; }
        }
        const head = cur.slice(0, best + 1);
        const tail = cur.slice(best + 1);
        emit(head, Math.min(tail.length ? tail[0].t : next.t, head[head.length - 1].t + 2000));
        cur = tail;
      }
    }
    return finish(cues);
  }

  // ---------- WebVTT ----------
  function vttTime(s) {
    const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(s);
    if (!m) return NaN;
    return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000;
  }
  function parseVTT(text) {
    const lines = text.replace(/\r/g, '').split('\n');
    const cues = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].indexOf('-->') === -1) continue;
      const [a, b] = lines[i].split('-->');
      const body = [];
      let j = i + 1;
      while (j < lines.length && lines[j].trim() !== '') body.push(lines[j++]);
      i = j;
      const t = decodeEntities(body.join('\n').replace(/<[^>]+>/g, ''));
      cues.push({ start: vttTime(a), end: vttTime(b), text: cleanText(t) });
    }
    return finish(cues);
  }

  // ---------- XML helpers (TTML / YouTube srv1-3) ----------
  function attr(el, local) {
    if (!el || !el.attributes) return null;
    for (const a of el.attributes) if (a.localName === local) return a.value;
    return null;
  }
  function collectText(node) {
    let s = '';
    for (const c of node.childNodes) {
      if (c.nodeType === 3) s += c.nodeValue;
      else if (c.nodeType === 1) s += c.localName === 'br' ? '\n' : collectText(c);
    }
    return s;
  }
  function parseXml(text) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    if (doc.getElementsByTagName('parsererror').length) return null;
    return doc;
  }

  // ---------- TTML / DFXP / IMSC (Netflix) ----------
  function parseTTML(text) {
    const doc = parseXml(text);
    if (!doc) return [];
    const tt = doc.documentElement;
    const tickRate = Number(attr(tt, 'tickRate')) || 10000000;
    let frameRate = Number(attr(tt, 'frameRate')) || 30;
    const mult = attr(tt, 'frameRateMultiplier');
    if (mult) {
      const [n, d] = mult.split(/\s+/).map(Number);
      if (n && d) frameRate = (frameRate * n) / d;
    }
    const time = (s) => {
      if (!s) return NaN;
      s = s.trim();
      let m;
      if ((m = /^(\d+(?:\.\d+)?)t$/.exec(s))) return Number(m[1]) / tickRate;
      if ((m = /^(\d+(?:\.\d+)?)(h|m|s|ms|f)$/.exec(s))) {
        const v = Number(m[1]);
        return { h: v * 3600, m: v * 60, s: v, ms: v / 1000, f: v / frameRate }[m[2]];
      }
      if ((m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(s))) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      if ((m = /^(\d+):(\d{2}):(\d{2}):(\d+(?:\.\d+)?)$/.exec(s))) {
        return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / frameRate;
      }
      return NaN;
    };
    const cues = [];
    for (const p of doc.getElementsByTagNameNS('*', 'p')) {
      const start = time(attr(p, 'begin'));
      let end = time(attr(p, 'end'));
      if (!Number.isFinite(end)) end = start + (time(attr(p, 'dur')) || 2);
      cues.push({ start, end, text: cleanText(collectText(p)) });
    }
    return finish(cues);
  }

  // ---------- YouTube XML (srv3 <p t d> / srv1 <text start dur>) ----------
  function parseYtXml(text) {
    const doc = parseXml(text);
    if (!doc) return [];
    const cues = [];
    for (const p of doc.getElementsByTagName('p')) {
      const t = Number(p.getAttribute('t'));
      const d = Number(p.getAttribute('d')) || 2000;
      cues.push({ start: t / 1000, end: (t + d) / 1000, text: cleanText(collectText(p)) });
    }
    for (const el of doc.getElementsByTagName('text')) {
      const s = Number(el.getAttribute('start'));
      const d = Number(el.getAttribute('dur')) || 2;
      cues.push({ start: s, end: s + d, text: cleanText(decodeEntities(el.textContent)) });
    }
    return finish(cues);
  }

  function parseAny(text, opts) {
    const t = String(text || '').replace(/^﻿/, '').trimStart();
    if (!t) return [];
    if (t.startsWith('{')) {
      try { return parseJson3(JSON.parse(t), opts && opts.asr); } catch (_) { return []; }
    }
    if (t.startsWith('WEBVTT')) return parseVTT(t);
    if (t.startsWith('<')) {
      if (/<tt[\s>]/.test(t.slice(0, 2000))) return parseTTML(t);
      return parseYtXml(t);
    }
    return [];
  }

  // Latest-starting cue that is on screen at time t (cues sorted by start).
  function findCue(cues, t) {
    let lo = 0;
    let hi = cues.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    for (let i = idx; i >= 0 && i > idx - 8; i--) {
      if (cues[i].end > t) return cues[i];
    }
    return null;
  }

  root.VT_PARSERS = { parseAny, parseJson3, parseVTT, parseTTML, parseYtXml, findCue, decodeEntities, cleanText };
})(typeof globalThis !== 'undefined' ? globalThis : self);
