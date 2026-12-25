// Test harness for ego (ego lite cannot load unpacked extensions programmatically).
// Runs the extension scripts on a real page the way Chrome would: inject.js in
// the page world, everything else in an isolated world, with a chrome.* shim
// that routes messages to background.js. Usage from an ego-browser script:
//   const H = await import("file:///<project folder>/tools/ego-harness.mjs");
//   await H.setupPage(page, { layout: "split" }); await page.goto(url); H.status(page); H.overlay(page)
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const rd = (p) => readFile(ROOT + p, 'utf8');

const SHIM = String.raw`
(() => {
  const settings = Object.assign({}, VT_SHARED.DEFAULTS, globalThis.__vtInitialSettings || {});
  const L = { bg: [], cs: [], changed: [] };
  const pick = (d) => {
    if (d == null) return { ...settings };
    if (typeof d === 'string') return { [d]: settings[d] };
    if (Array.isArray(d)) return Object.fromEntries(d.map((k) => [k, settings[k]]));
    return Object.fromEntries(Object.keys(d).map((k) => [k, k in settings ? settings[k] : d[k]]));
  };
  const local = {
    get(d, cb) { const o = pick(d); if (cb) cb(o); return Promise.resolve(o); },
    set(patch, cb) {
      const ch = {};
      for (const k of Object.keys(patch)) { ch[k] = { oldValue: settings[k], newValue: patch[k] }; settings[k] = patch[k]; }
      L.changed.forEach((f) => f(ch, 'local'));
      if (cb) cb();
      return Promise.resolve();
    },
  };
  globalThis.chrome = {
    runtime: {
      id: 'vt-test',
      lastError: undefined,
      onInstalled: { addListener() {} },
      onMessage: { addListener(fn) { (globalThis.__vtBgPhase ? L.bg : L.cs).push(fn); } },
      sendMessage(msg, cb) {
        const D = (globalThis.__vtDbg = globalThis.__vtDbg || { sent: 0, replied: 0, last: null, bgCount: 0 });
        D.sent++; D.bgCount = L.bg.length;
        if (msg.type === 'translate') {
          const v = document.querySelector('#movie_player video, video');
          D.log = (D.log || []).concat([{ n: msg.texts.length, first: msg.texts[0].slice(0, 40), vt: v ? Math.round(v.currentTime) : null, at: Math.round(performance.now()) }]).slice(-12);
        }
        const sentAt = Math.round(performance.now()); const done = (r) => { D.replied++; D.replies = (D.replies || []).concat([{ type: msg.type, sentAt, at: Math.round(performance.now()), ok: r && r.ok, err: r && r.error }]).slice(-12); D.last = JSON.stringify(r).slice(0, 300); document.documentElement.dataset.vtDebug = JSON.stringify(D); cb && cb(r); };
        document.documentElement.dataset.vtDebug = JSON.stringify(D);
        if (msg.type === 'fetchText' && globalThis.__vtFixtures) {
          for (const [k, v] of Object.entries(globalThis.__vtFixtures)) {
            if (msg.url.includes(k)) { D.fetched = (D.fetched || []).concat(msg.url); setTimeout(() => done({ ok: true, text: v }), 50); return; }
          }
        }
        for (const fn of L.bg) { if (fn(msg, {}, done) === true) return; }
      },
    },
    storage: { local, onChanged: { addListener(fn) { L.changed.push(fn); } } },
  };
  globalThis.importScripts = () => {};
  setInterval(() => {
    for (const fn of L.cs) fn({ type: 'vt-status' }, {}, (st) => { if (document.documentElement) document.documentElement.dataset.vtStatus = JSON.stringify(st); });
  }, 400);
  document.addEventListener('vt-test-set', (e) => local.set(JSON.parse(e.detail)));
})();
`;

export async function setupPage(page, initialSettings = {}, fixtures = null) {
  const [inject, shared, parsers, content, css, bg] = await Promise.all(
    ['src/inject.js', 'src/shared.js', 'src/parsers.js', 'src/content.js', 'src/content.css', 'src/background.js'].map(rd),
  );
  const cssInjector = `(() => { const add = () => { const s = document.createElement('style'); s.textContent = ${JSON.stringify(css)}; (document.head || document.documentElement).appendChild(s); }; if (document.documentElement) add(); else document.addEventListener('readystatechange', add, { once: true }); })();`;
  const isolated = [
    shared,
    `globalThis.__vtInitialSettings = ${JSON.stringify(initialSettings)}; globalThis.__vtDebugOn = true; globalThis.__vtFixtures = ${JSON.stringify(fixtures)};`,
    SHIM,
    'globalThis.__vtBgPhase = true;',
    `(function(){\n${bg}\n})();`,
    'globalThis.__vtBgPhase = false;',
    parsers,
    content,
    cssInjector,
  ].join('\n;\n');
  await page.cdp('Page.enable');
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: inject });
  await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: isolated, worldName: 'vt_isolated' });
}

export async function status(page) {
  return page.evaluate(() => {
    try { return JSON.parse(document.documentElement.dataset.vtStatus || 'null'); } catch (e) { return null; }
  });
}

export async function overlay(page) {
  return page.evaluate(() => {
    const r = document.querySelector('.vt-root');
    if (!r) return null;
    const v = document.querySelector('#movie_player video, video');
    return {
      top: [...r.querySelectorAll('.vt-top .vt-line')].map((n) => ({ cls: n.className, text: n.textContent })),
      bottom: [...r.querySelectorAll('.vt-bottom .vt-line')].map((n) => ({ cls: n.className, text: n.textContent })),
      t: v ? Number(v.currentTime.toFixed(2)) : null,
      paused: v ? v.paused : null,
      nativeHidden: document.documentElement.className,
    };
  });
}

export async function setSettings(page, patch) {
  await page.evaluate((p) => document.dispatchEvent(new CustomEvent('vt-test-set', { detail: JSON.stringify(p) })), patch);
}
