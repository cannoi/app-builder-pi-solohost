import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

test('Arabic locale switches document dir="rtl", formats Intl plural & numbers, and stylesheets include logical properties + RTL icon flip', async () => {
  const i18nSrc = await fs.readFile(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const stylesCss = await fs.readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
  const panelCss = await fs.readFile(new URL('../public/ai-panel.css', import.meta.url), 'utf8');
  const arTable = JSON.parse(await fs.readFile(new URL('../public/locales/ar.json', import.meta.url), 'utf8'));
  const enTable = JSON.parse(await fs.readFile(new URL('../public/locales/en.json', import.meta.url), 'utf8'));

  const doc = {
    documentElement: { lang: 'en', dir: 'ltr' },
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  const sandbox = {
    window: null,
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'en-US' },
    Intl,
    fetch: async (url) => {
      const m = String(url).match(/\/locales\/([a-zA-Z-]+)\.json/);
      const loc = m?.[1];
      const map = { en: enTable, ar: arTable };
      return { ok: Boolean(map[loc]), json: async () => map[loc] || {} };
    },
    CustomEvent: class CustomEvent { constructor(n, opts) { this.type = n; this.detail = opts?.detail; } },
  };
  sandbox.window = sandbox;
  sandbox.window.dispatchEvent = () => {};
  vm.runInNewContext(i18nSrc, sandbox);

  await sandbox.pafI18n.setLocaleAsync('ar');
  assert.equal(doc.documentElement.lang, 'ar');
  assert.equal(doc.documentElement.dir, 'rtl');
  assert.equal(sandbox.pafI18n.isRtl('ar'), true);
  assert.equal(sandbox.pafI18n.isRtl('en'), false);
  assert.ok(sandbox.pafI18n.tPlural('progress.stepsPlural', 2).length > 0);
  assert.ok(sandbox.pafI18n.formatNumber(12345).length > 0);

  await sandbox.pafI18n.setLocaleAsync('en');
  assert.equal(doc.documentElement.dir, 'ltr');

  assert.match(stylesCss, /Noto Sans Arabic|Noto Naskh Arabic/);
  assert.match(stylesCss, /padding-inline-start/);
  assert.match(stylesCss, /\[dir="rtl"\].*flip-rtl/);
  assert.match(panelCss, /\[dir="rtl"\]/);
});
