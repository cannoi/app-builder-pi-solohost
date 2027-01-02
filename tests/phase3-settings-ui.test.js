import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

test('Phase 3: Settings UI renders AI Usage Level, Popular Providers, Discover More, and keeps legacy IDs', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  for (const id of [
    'aiUsageLevelSelect',
    'pcPopularGrid',
    'pcDiscoverMoreBtn',
    'hubProvider',
    'hubKey',
    'hubBaseWrap',
    'hubBase',
    'hubAdd',
    'hubList',
    'stCrossProviderToggle',
    'aiModelPicker',
    'aiModelSearch',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required Settings/Picker element #${id}`);
  }
  assert.ok(!html.includes('data-i18n="ai.autoLabel">Auto<'), 'Top model picker trigger must no longer default to Auto');
  assert.match(html, /provider-center\.js\?v=1\.53\.1/);
});

test('Phase 3: provider-center.js defines 8 Popular Providers, expanded filters, and CREATE-compatible toggle', async () => {
  const src = await fs.readFile(path.resolve('public/provider-center.js'), 'utf8');
  for (const pid of ['gemini', 'deepseek', 'openai', 'anthropic', 'openrouter', 'groq', 'mistral', 'ollama']) {
    assert.ok(src.includes(`id: '${pid}'`), `Popular Providers must include ${pid}`);
  }
  for (const flt of ['cloud', 'free-tier', 'paid', 'local', 'openai-compat', 'nocard', 'special']) {
    assert.ok(src.includes(`'${flt}'`), `Discover catalog must support filter ${flt}`);
  }
  assert.match(src, /pcCreateOnlyToggle/);
  assert.match(src, /pcStrictProvider/);
  assert.match(src, /pcAllowPaidFallback/);
});

test('Phase 3: all 14 locales parse cleanly and contain new Phase 3 UI keys', async () => {
  const locDir = path.resolve('public/locales');
  const files = (await fs.readdir(locDir)).filter((f) => f.endsWith('.json')).sort();
  assert.equal(files.length, 14, `Expected 14 locales, found ${files.length}`);
  const required = [
    'pc.discoverMore',
    'pc.popularTitle',
    'pc.usageLevel.label',
    'pc.usageLevel.free',
    'pc.usageLevel.paid',
    'pc.tool.verified',
    'pc.tool.inferred',
    'pc.status.connected',
    'pc.status.notConnected',
    'st.autoModelNote',
  ];
  for (const f of files) {
    const data = JSON.parse(await fs.readFile(path.join(locDir, f), 'utf8'));
    for (const k of required) {
      assert.ok(typeof data[k] === 'string' && data[k].trim().length > 0, `${f} missing key ${k}`);
    }
  }
});
