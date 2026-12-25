// Shared constants for the service worker, popup and content scripts.
(function (root) {
  'use strict';

  const DEFAULTS = {
    enabled: true,
    targetLang: 'zh-CN',
    // bilingual | original | translation
    mode: 'bilingual',
    // stack: both at the bottom, original first
    // stack-rev: both at the bottom, translation first
    // split: translation at the top of the picture, original at the bottom
    // split-rev: original at the top, translation at the bottom
    layout: 'split',
    fontScale: 1,
    transColor: '#ffd54a',
    background: true,
    // google | ai
    engine: 'google',
    aiProvider: 'claude',
    aiKey: '',
    aiModel: '',
    aiBaseUrl: '',
  };

  // [code, native name, English name used in AI prompts]
  const LANGS = [
    ['zh-CN', '简体中文', 'Simplified Chinese'],
    ['zh-TW', '繁體中文', 'Traditional Chinese'],
    ['en', 'English', 'English'],
    ['ja', '日本語', 'Japanese'],
    ['ko', '한국어', 'Korean'],
    ['fr', 'Français', 'French'],
    ['de', 'Deutsch', 'German'],
    ['es', 'Español', 'Spanish'],
    ['pt', 'Português', 'Portuguese'],
    ['it', 'Italiano', 'Italian'],
    ['ru', 'Русский', 'Russian'],
    ['vi', 'Tiếng Việt', 'Vietnamese'],
    ['th', 'ไทย', 'Thai'],
  ];

  const AI_PRESETS = {
    claude: { label: 'Claude（Anthropic）', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5', keyHint: 'sk-ant-...' },
    deepseek: { label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', keyHint: 'sk-...' },
    custom: { label: '自定义（OpenAI 兼容接口）', kind: 'openai', baseUrl: '', model: '', keyHint: 'API Key' },
  };

  // Settings whose change makes existing translations stale.
  const TRANSLATION_KEYS = ['targetLang', 'engine', 'aiProvider', 'aiModel', 'aiBaseUrl', 'aiKey'];

  // Groups language tags so "zh-Hans" and "zh-CN" count as the same language.
  function langGroup(code) {
    if (!code) return '';
    const c = String(code).toLowerCase().replace('_', '-');
    if (c.startsWith('zh')) {
      return /hant|tw|hk|mo/.test(c) ? 'zh-tw' : 'zh-cn';
    }
    return c.split('-')[0];
  }

  root.VT_SHARED = { DEFAULTS, LANGS, AI_PRESETS, TRANSLATION_KEYS, langGroup };
})(typeof globalThis !== 'undefined' ? globalThis : self);
