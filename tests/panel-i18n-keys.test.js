import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { buildPanelChatSystem } from '../src/panel/prompts.js';
import { resolveEffectiveLanguage, PRIMARY_LOCALES, SECONDARY_LOCALES } from '../src/ai/language.js';

test('i18n.js + /public/locales/*.json provide identical panel.* key sets across all 14 locales and support RTL switching', async () => {
  const i18nSrc = await fs.readFile(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const cssSrc = await fs.readFile(new URL('../public/ai-panel.css', import.meta.url), 'utf8');
  const allLocales = [...PRIMARY_LOCALES, ...SECONDARY_LOCALES];
  const localeTables = {};
  for (const loc of allLocales) {
    localeTables[loc] = JSON.parse(await fs.readFile(path.join(process.cwd(), 'public/locales', `${loc}.json`), 'utf8'));
  }

  const elements = new Map();
  const doc = {
    documentElement: { lang: 'en', dir: 'ltr' },
    querySelectorAll: () => [],
    getElementById: (id) => elements.get(id) || null,
  };
  const sandbox = {
    window: null,
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'en-US' },
    fetch: async (url) => {
      const match = String(url || '').match(/\/locales\/([a-zA-Z-]+)\.json/);
      const loc = match?.[1] || 'en';
      return {
        ok: Boolean(localeTables[loc]),
        json: async () => localeTables[loc] || {},
      };
    },
    CustomEvent: class CustomEvent { constructor(n, opts) { this.type = n; this.detail = opts?.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.window.dispatchEvent = () => {};
  vm.runInNewContext(i18nSrc, sandbox);

  const enPanelKeys = Object.keys(localeTables.en).filter((k) => k.startsWith('panel.')).sort();
  assert.ok(enPanelKeys.length >= 37);

  const panelKeysByLocale = {};
  for (const loc of allLocales) {
    const locPanelKeys = Object.keys(localeTables[loc]).filter((k) => k.startsWith('panel.')).sort();
    assert.deepEqual(locPanelKeys, enPanelKeys, `panel.* key mismatch for locale ${loc}`);
    await sandbox.pafI18n.setLocaleAsync(loc);
    assert.equal(doc.documentElement.lang, loc);
    assert.equal(doc.documentElement.dir, loc === 'ar' ? 'rtl' : 'ltr');
    panelKeysByLocale[loc] = {};
    for (const k of enPanelKeys) {
      const val = sandbox.pafI18n.t(k);
      assert.notEqual(val, k, `Missing translation key ${k} in locale ${loc}`);
      assert.ok(val.length > 0, `Empty translation ${k} in locale ${loc}`);
      panelKeysByLocale[loc][k] = val;
    }
  }
  assert.notEqual(panelKeysByLocale.vi['panel.title'], panelKeysByLocale.en['panel.title']);
  assert.notEqual(panelKeysByLocale.ja['panel.tab.plan'], panelKeysByLocale.es['panel.tab.plan']);

  assert.equal(resolveEffectiveLanguage({ message: 'Tạo app quản lý kho', uiLocale: 'en' }), 'Vietnamese');
  assert.equal(resolveEffectiveLanguage({ message: 'Build inventory tracker', uiLocale: 'vi' }), 'English');
  assert.equal(resolveEffectiveLanguage({ message: '在庫管理アプリを作って', uiLocale: 'en' }), 'Japanese');
  assert.equal(resolveEffectiveLanguage({ message: 'Hola, quiero crear una aplicación para mi tienda', uiLocale: 'en' }), 'Spanish');
  assert.equal(resolveEffectiveLanguage({ message: 'مرحبا أريد تطبيق متجر', uiLocale: 'en' }), 'Arabic');
  assert.match(buildPanelChatSystem({ language: 'Arabic' }), /Arabic/);
  assert.match(cssSrc, /\[dir="rtl"\]\s*\.panel/);
});
