// Service worker: translation engines and subtitle downloads.
importScripts('shared.js');

const { DEFAULTS, LANGS, AI_PRESETS } = self.VT_SHARED;

chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.local.get(null);
  await chrome.storage.local.set({ ...DEFAULTS, ...cur });
});

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
}

const errMsg = (e) => (e && e.message) || String(e);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'translate') {
    handleTranslate(msg.texts).then(sendResponse, (e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }
  if (msg.type === 'fetchText') {
    fetchSubtitle(msg.url).then(sendResponse, (e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }
  if (msg.type === 'testEngine') {
    testEngine().then(sendResponse, (e) => sendResponse({ ok: false, error: errMsg(e) }));
    return true;
  }
});

// ---------------------------------------------------------------------
// Cache (lives as long as the service worker)
// ---------------------------------------------------------------------
const cache = new Map();
const CACHE_MAX = 6000;
function cacheGet(k) {
  if (!cache.has(k)) return undefined;
  const v = cache.get(k);
  cache.delete(k);
  cache.set(k, v);
  return v;
}
function cachePut(k, v) {
  cache.set(k, v);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function engineSig(s) {
  if (s.engine !== 'ai') return `google|${s.targetLang}`;
  return `ai|${s.aiProvider}|${s.aiModel}|${s.aiBaseUrl}|${s.targetLang}`;
}

async function handleTranslate(texts) {
  if (!Array.isArray(texts) || !texts.length) return { ok: true, texts: [] };
  const s = await getSettings();
  const sig = engineSig(s);
  const out = new Array(texts.length);
  const missing = [];
  texts.forEach((t, i) => {
    const v = cacheGet(`${sig}\u0001${t}`);
    if (v !== undefined) out[i] = v; else missing.push(i);
  });
  let warning = null;
  if (missing.length) {
    const src = missing.map((i) => texts[i]);
    let res;
    if (s.engine === 'ai') {
      try {
        res = await translateAI(src, s);
      } catch (e) {
        warning = `AI 翻译失败，这部分已改用 Google：${errMsg(e)}`;
        res = await translateGoogle(src, s.targetLang);
      }
    } else {
      res = await translateGoogle(src, s.targetLang);
    }
    missing.forEach((i, k) => {
      out[i] = res[k];
      // Fallback results are not cached under the AI signature.
      if (!warning) cachePut(`${sig}\u0001${texts[i]}`, res[k]);
    });
  }
  return { ok: true, texts: out, warning };
}

async function testEngine() {
  const s = await getSettings();
  const sample = ["I can't believe it's already Monday.", 'Let me show you how this works.'];
  const t0 = Date.now();
  const texts = s.engine === 'ai' ? await translateAI(sample, s) : await translateGoogle(sample, s.targetLang);
  return { ok: true, texts, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
async function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('请求超时');
    throw new Error(`网络错误：${errMsg(e)}`);
  } finally {
    clearTimeout(timer);
  }
}

function chunkTexts(texts, maxItems, maxChars) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const t of texts) {
    if (cur.length && (cur.length >= maxItems || len + t.length > maxChars)) {
      chunks.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(t);
    len += t.length + 3;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const decodeEntities = (s) => s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (m, e) => ENT[e]);

// ---------------------------------------------------------------------
// Google (free web endpoint, batch: one q= per line)
// ---------------------------------------------------------------------
async function translateGoogle(texts, target) {
  const out = [];
  for (const chunk of chunkTexts(texts, 50, 4500)) {
    const url = `https://translate.googleapis.com/translate_a/t?client=gtx&dt=t&sl=auto&tl=${encodeURIComponent(target)}&format=text`;
    const body = chunk.map((t) => `q=${encodeURIComponent(t)}`).join('&');
    const r = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body,
    }, 15000);
    if (r.status === 429) throw new Error('Google 翻译请求过于频繁（429），稍后自动重试');
    if (!r.ok) throw new Error(`Google 翻译出错（HTTP ${r.status}）`);
    let data = await r.json();
    if (!Array.isArray(data)) data = [data];
    if (chunk.length === 1 && data.length === 2 && typeof data[0] === 'string' && typeof data[1] === 'string') data = [data[0]];
    if (data.length !== chunk.length) throw new Error('Google 翻译返回的条数不对');
    for (const x of data) out.push(decodeEntities(String(Array.isArray(x) ? x[0] : x)));
  }
  return out;
}

// ---------------------------------------------------------------------
// AI engines
// ---------------------------------------------------------------------
function langName(code) {
  const l = LANGS.find((x) => x[0] === code);
  return l ? l[2] : code;
}

function systemPrompt(n, target) {
  return [
    `You translate video subtitles into ${target}.`,
    `The user message is a JSON array of ${n} consecutive subtitle lines from one video, in playback order.`,
    `Translate every line into natural, concise ${target} that reads well as an on-screen subtitle.`,
    'Use the neighbouring lines as context so names, pronouns and tone stay consistent, but keep a strict one-to-one mapping: never merge, split, skip or reorder lines, even when a sentence continues onto the next line.',
    'Keep names that have no common translation as they are. Translate sound cues such as [music] too.',
    `Reply with JSON only, in the form {"t": ["...", "..."]}, where "t" holds exactly ${n} strings in the same order as the input.`,
  ].join('\n');
}

function parseLines(text, n) {
  let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const i = s.search(/[[{]/);
  if (i > 0) s = s.slice(i);
  let data;
  try {
    data = JSON.parse(s);
  } catch (_) {
    throw new Error('模型没有返回合法 JSON');
  }
  const arr = Array.isArray(data) ? data : data && Array.isArray(data.t) ? data.t : null;
  if (!arr) throw new Error('模型返回格式不对');
  if (arr.length !== n) throw new Error(`模型返回 ${arr.length} 行，应为 ${n} 行`);
  return arr.map((x) => String(x == null ? '' : x));
}

async function translateAI(texts, s) {
  const preset = AI_PRESETS[s.aiProvider] || AI_PRESETS.custom;
  if (!s.aiKey) throw new Error('还没有填写 API Key');
  const out = [];
  for (const chunk of chunkTexts(texts, 40, 6000)) {
    const res = preset.kind === 'anthropic' ? await callClaude(chunk, s, preset) : await callOpenAICompatible(chunk, s, preset);
    out.push(...res);
  }
  return out;
}

async function callClaude(texts, s, preset) {
  const model = s.aiModel || preset.model;
  const base = (s.aiBaseUrl || preset.baseUrl).replace(/\/+$/, '');
  const body = {
    model,
    max_tokens: 16000,
    system: systemPrompt(texts.length, langName(s.targetLang)),
    messages: [{ role: 'user', content: JSON.stringify(texts) }],
    output_config: {
      effort: 'low',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { t: { type: 'array', items: { type: 'string' } } },
          required: ['t'],
          additionalProperties: false,
        },
      },
    },
  };
  const headers = {
    'content-type': 'application/json',
    'x-api-key': s.aiKey,
    'anthropic-version': '2026-10-21',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  // Server-side refusal fallback for the models that support it.
  if (/^claude-(opus-5|sonnet-5-5|fable-5|mythos-5)/.test(model)) {
    body.fallbacks = 'default';
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  }
  const r = await fetchWithTimeout(`${base}/v1/messages`, { method: 'POST', headers, body: JSON.stringify(body) }, 90000);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Claude 出错（HTTP ${r.status}）${data && data.error ? '：' + data.error.message : ''}`);
  if (data.stop_reason === 'refusal') throw new Error('Claude 拒绝翻译这批字幕');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude 输出被截断');
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return parseLines(text, texts.length);
}

async function callOpenAICompatible(texts, s, preset) {
  const model = s.aiModel || preset.model;
  const base = (s.aiBaseUrl || preset.baseUrl).replace(/\/+$/, '');
  if (!base) throw new Error('还没有填写接口地址');
  if (!model) throw new Error('还没有填写模型名');
  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt(texts.length, langName(s.targetLang)) },
      { role: 'user', content: JSON.stringify(texts) },
    ],
    temperature: 0.3,
    stream: false,
  };
  if (s.aiProvider === 'deepseek') body.response_format = { type: 'json_object' };
  const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  const r = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.aiKey}` },
    body: JSON.stringify(body),
  }, 90000);
  const data = await r.json().catch(() => null);
  if (!r.ok) {
    const m = data && data.error ? data.error.message || JSON.stringify(data.error) : '';
    throw new Error(`接口出错（HTTP ${r.status}）${m ? '：' + m : ''}`);
  }
  const content = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
  return parseLines(content, texts.length);
}

// ---------------------------------------------------------------------
// Netflix subtitle files (CDN, no cookies needed)
// ---------------------------------------------------------------------
async function fetchSubtitle(url) {
  let u;
  try { u = new URL(url); } catch (_) { throw new Error('字幕地址无效'); }
  if (!/(^|\.)nflxvideo\.net$/.test(u.hostname) && !/(^|\.)netflix\.com$/.test(u.hostname)) {
    throw new Error('不允许的字幕地址');
  }
  const r = await fetchWithTimeout(url, {}, 20000);
  if (!r.ok) throw new Error(`字幕下载失败（HTTP ${r.status}）`);
  return { ok: true, text: await r.text() };
}
