(() => {
  'use strict';
  const { DEFAULTS, LANGS, AI_PRESETS } = window.VT_SHARED;
  const $ = (sel) => document.querySelector(sel);
  let s = { ...DEFAULTS };

  const save = (patch) => {
    Object.assign(s, patch);
    return chrome.storage.local.set(patch);
  };

  // ---------- fill controls ----------
  function fillStatic() {
    const tl = $('#targetLang');
    for (const [code, name] of LANGS) tl.add(new Option(name, code));
    const pv = $('#aiProvider');
    for (const [k, p] of Object.entries(AI_PRESETS)) pv.add(new Option(p.label, k));
  }

  function syncPicker(container) {
    const key = container.dataset.key;
    for (const b of container.querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === String(s[key]));
  }

  function syncAll() {
    $('#enabled').checked = !!s.enabled;
    $('#background').checked = !!s.background;
    $('#targetLang').value = s.targetLang;
    $('#fontScale').value = s.fontScale;
    $('#fontScaleVal').textContent = `${Math.round(s.fontScale * 100)}%`;
    document.querySelectorAll('[data-key]').forEach(syncPicker);
    $('#layoutWrap').classList.toggle('disabled', s.mode !== 'bilingual');
    $('#aiPanel').hidden = s.engine !== 'ai';
    $('#aiProvider').value = s.aiProvider;
    syncAiFields();
  }

  function syncAiFields() {
    const p = AI_PRESETS[s.aiProvider] || AI_PRESETS.custom;
    $('#aiKey').value = s.aiKey || '';
    $('#aiKey').placeholder = p.keyHint;
    $('#aiModel').value = s.aiModel || '';
    $('#aiModel').placeholder = p.model ? `默认 ${p.model}` : '例如 qwen-plus、gpt-4o-mini';
    $('#aiBaseUrl').value = s.aiBaseUrl || '';
    $('#aiBaseUrl').placeholder = p.baseUrl ? `默认 ${p.baseUrl}` : '例如 https://xxx/v1';
  }

  // ---------- events ----------
  function bind() {
    $('#enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
    $('#background').addEventListener('change', (e) => save({ background: e.target.checked }));
    $('#targetLang').addEventListener('change', (e) => save({ targetLang: e.target.value }));
    $('#fontScale').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('#fontScaleVal').textContent = `${Math.round(v * 100)}%`;
      save({ fontScale: v });
    });
    document.querySelectorAll('[data-key]').forEach((c) => {
      c.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        save({ [c.dataset.key]: b.dataset.v }).then(syncAll);
      });
    });
    $('#aiProvider').addEventListener('change', (e) => {
      save({ aiProvider: e.target.value, aiModel: '', aiBaseUrl: '' }).then(syncAll);
    });
    for (const id of ['aiKey', 'aiModel', 'aiBaseUrl']) {
      $(`#${id}`).addEventListener('change', (e) => save({ [id]: e.target.value.trim() }));
    }
    $('#testBtn').addEventListener('click', runTest);
  }

  async function runTest() {
    const btn = $('#testBtn');
    const out = $('#testResult');
    btn.disabled = true;
    out.className = 'test-result';
    out.textContent = '测试中…';
    try {
      const patch = {
        aiKey: $('#aiKey').value.trim(),
        aiModel: $('#aiModel').value.trim(),
        aiBaseUrl: $('#aiBaseUrl').value.trim(),
      };
      // Custom endpoints need a host permission, which Chrome only grants
      // from a click like this one.
      if (s.engine === 'ai') {
        const p = AI_PRESETS[s.aiProvider] || AI_PRESETS.custom;
        const base = patch.aiBaseUrl || p.baseUrl;
        if (base) {
          let origin;
          try { origin = new URL(base).origin; } catch (_) { throw new Error('接口地址格式不对'); }
          const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
          if (!granted) throw new Error(`没有获得访问 ${origin} 的权限`);
        }
      }
      await save(patch);
      const res = await chrome.runtime.sendMessage({ type: 'testEngine' });
      if (!res || !res.ok) throw new Error((res && res.error) || '没有响应');
      out.className = 'test-result ok';
      out.textContent = `✓ ${(res.ms / 1000).toFixed(1)}s：${res.texts[0]}`;
    } catch (e) {
      out.className = 'test-result err';
      out.textContent = `✗ ${e.message || e}`;
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- live status of the current tab ----------
  function setStatus(cls, text, sub) {
    const el = $('#status');
    el.className = `status ${cls}`;
    $('#statusText').textContent = text;
    $('#statusSub').innerHTML = '';
    for (const [k, v] of sub || []) {
      if (!v) continue;
      const d = document.createElement('div');
      if (k) d.className = k;
      d.textContent = v;
      $('#statusSub').appendChild(d);
    }
  }

  const langNames = (() => { try { return new Intl.DisplayNames(['zh-CN'], { type: 'language' }); } catch (_) { return null; } })();
  const langLabel = (code) => {
    if (!code) return '未知语言';
    try { return (langNames && langNames.of(code)) || code; } catch (_) { return code; }
  };

  function describe(st) {
    if (!st.enabled) return ['', '已关闭', [['', '打开右上角开关即可显示双语字幕']]];
    if (!st.hasVideo) return ['wait', '等待视频播放器…', []];
    const extra = [['e', st.error], ['w', st.warning]];
    const prog = st.cues ? `已翻译 ${st.translated} / ${st.cues} 条` : '';
    const cls = st.error ? 'err' : 'ok';
    if (st.site === 'youtube') {
      if (st.mode === 'track') {
        const src = `${langLabel(st.trackLang)}${st.asr ? '（自动生成）' : ''}`;
        if (!st.needsTranslation) return [cls, `字幕已经是目标语言：${src}`, [['', '只显示原文'], ...extra]];
        return [cls, `正在显示双语字幕 · 原文 ${src}`, [['', prog], ...extra]];
      }
      if (st.mode === 'dom') return [cls, '正在实时翻译播放器字幕', extra];
      if (st.ccButton === 'missing') return ['wait', '这个视频没有字幕', [['', '没有原文字幕就无法翻译']]];
      return ['wait', '正在获取字幕…', [['', '一般几秒内自动开始；没反应就点一下播放器的 CC 按钮'], ...extra]];
    }
    if (st.nfSubsOff) return ['wait', '请在 Netflix 播放器里打开字幕', [['', '选原文语言（例如 English），插件会自动隐藏它并显示双语'], ...extra]];
    if (st.mode === 'track+dom') return [cls, `正在显示双语字幕 · 原文 ${langLabel(st.trackLang)}`, [['', prog ? `${prog}（已提前加载整集字幕）` : ''], ...extra]];
    if (st.mode === 'dom') return [cls, '正在实时翻译当前字幕', extra];
    return ['wait', '播放并打开字幕后开始翻译', extra];
  }

  async function refreshStatus() {
    let tab;
    try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch (_) { /* ignore */ }
    if (!tab) return;
    chrome.tabs.sendMessage(tab.id, { type: 'vt-status' }, { frameId: 0 }, (st) => {
      if (chrome.runtime.lastError || !st) {
        setStatus('', '当前页面不是 YouTube / Netflix', [['', '打开视频页面后再点开这里。刚安装插件的话，需要刷新一下视频页面。']]);
        return;
      }
      const [cls, text, sub] = describe(st);
      setStatus(cls, text, sub);
    });
  }

  // ---------- start ----------
  fillStatic();
  chrome.storage.local.get(DEFAULTS, (v) => {
    s = { ...DEFAULTS, ...v };
    syncAll();
    bind();
  });
  refreshStatus();
  setInterval(refreshStatus, 1000);
})();
