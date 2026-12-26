import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AIProviderHub } from '../src/ai/hub/hub.js';
import { mergeModelsWithSeed } from '../src/ai/hub/registry.js';
import { buildInterleavedRankedModels } from '../src/ai/hub/model-strength.js';
import { GeminiProvider } from '../src/ai/providers/gemini.js';

function makeTempHub(connections = [], extraRouting = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1426-'));
  const store = {
    aiHub: {
      mode: 'SELECTED',
      routingMode: extraRouting.routingMode || 'AUTO',
      allowPaidFallback: true,
      freeOnly: false,
      lockPreferredModel: Boolean(extraRouting.lockPreferredModel),
      preferredProvider: extraRouting.preferredProvider || '',
      preferredModel: extraRouting.preferredModel || '',
      preferredModels: extraRouting.preferredModels || (extraRouting.preferredModel ? [extraRouting.preferredModel] : []),
      connections,
    },
  };
  const db = {
    setting(k, def = null) { return k in store ? store[k] : def; },
    setSetting(k, v) { store[k] = v; },
  };
  const cfg = { dataDir: dir, ai: { minCallGapMs: 0, deepseekKey: '', geminiKey: '', deepseekModel: '', geminiModel: '' } };
  const log = { info() {}, warn() {}, error() {} };
  const hub = new AIProviderHub({ cfg, db, log });
  return { hub, store, dir };
}

test('v1.42.6: GeminiProvider.listModels requests pageSize=1000 and follows nextPageToken pagination', async () => {
  const seenUrls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    seenUrls.push(String(url));
    if (!String(url).includes('pageToken=')) {
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
        ],
        nextPageToken: 'page-2-tok',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash dup', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3-pro-preview', displayName: 'Gemini 3 Pro Preview', supportedGenerationMethods: ['generateContent'] },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const prov = new GeminiProvider({ apiKey: 'test-gemini-key' });
    const models = await prov.listModels();
    assert.equal(seenUrls.length, 2, 'should request both page 1 and page 2');
    assert.match(seenUrls[0], /pageSize=1000/);
    assert.match(seenUrls[1], /pageToken=page-2-tok/);
    assert.equal(models.length, 3, 'should deduplicate overlapping models across pages');
    assert.deepEqual(models.map((m) => String(m.name).replace(/^models\//, '')), [
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-3-pro-preview',
    ]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('v1.42.6: AIProviderHub.discover keeps > 48 live models (up to 400) and dedupes entries', async () => {
  const { hub, dir } = makeTempHub([]);
  const origFetch = globalThis.fetch;
  const generated = [];
  for (let i = 1; i <= 120; i += 1) {
    generated.push({ id: `gpt-5-exp-${String(i).padStart(3, '0')}`, display_name: `GPT-5 Exp ${i}` });
  }
  generated.push({ id: 'gpt-5-exp-001', display_name: 'Duplicate' });
  globalThis.fetch = async (url) => {
    if (String(url).includes('/models')) {
      return new Response(JSON.stringify({ data: generated }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const conn = {
      id: 'openai-test',
      provider: 'openai',
      name: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-123456',
      models: [],
    };
    const found = await hub.discover(conn);
    assert.equal(found.length, 120, 'should preserve all 120 unique live models instead of truncating at 48');
    assert.equal(found.some((m) => m.id === 'gpt-5-exp-120'), true);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.42.6: mergeModelsWithSeed preserves manual models and user-edited display names across refreshes', () => {
  const { models, deprecatedIds } = mergeModelsWithSeed(
    'gemini',
    [{ id: 'gemini-2.5-flash', displayName: 'API Flash Name', available: true }],
    [
      { id: 'my-custom-gemini-next', displayName: 'My Next Model', manual: true, source: 'manual', available: true },
      { id: 'gemini-2.5-flash', displayName: 'My Favorite Flash', manual: true, source: 'manual', available: true },
      { id: 'old-verified-model', displayName: 'Old Auto', source: 'api', verified: true, available: true },
    ],
  );
  const custom = models.find((m) => m.id === 'my-custom-gemini-next');
  assert.ok(custom, 'manual model must survive live refresh');
  assert.equal(custom.available, true);
  assert.equal(custom.deprecated, false);
  assert.equal(custom.manual, true);
  const edited = models.find((m) => m.id === 'gemini-2.5-flash');
  assert.equal(edited?.displayName, 'My Favorite Flash', 'user-edited display name must persist across refreshes');
  assert.equal(edited?.manual, true);
  assert.deepEqual(deprecatedIds, ['old-verified-model']);
});

test('v1.42.6: buildInterleavedRankedModels keeps manual models even with unusual IDs', () => {
  const list = buildInterleavedRankedModels([
    {
      id: 'c1',
      provider: 'openai',
      name: 'OpenAI',
      status: 'VERIFIED',
      models: [
        { id: 'my-private-embed-alias', displayName: 'Private Alias', manual: true, source: 'manual', available: true },
        { id: 'gpt-5', displayName: 'GPT-5', available: true, verified: true },
      ],
    },
  ]);
  const manualEntry = list.find((m) => m.model === 'my-private-embed-alias');
  assert.ok(manualEntry, 'manual model must stay visible in picker list');
  assert.equal(manualEntry.manual, true);
});

test('v1.42.6: upsertManualModel adds, renames (migrating lock), and deleteManualModel cleanly unlocks', () => {
  const { hub, dir } = makeTempHub([
    {
      id: 'conn-1',
      provider: 'gemini',
      name: 'Gemini',
      apiKey: 'fake-key-1234',
      status: 'VERIFIED',
      models: [{ id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', available: true, verified: true }],
    },
  ]);
  try {
    const added = hub.upsertManualModel({
      connectionId: 'conn-1',
      provider: 'gemini',
      modelId: 'models/gemini-3-ultra-custom',
      displayName: 'Gemini 3 Ultra Custom',
      lockAfterSave: true,
    });
    assert.equal(added.ok, true);
    assert.equal(added.model.id, 'gemini-3-ultra-custom');
    assert.equal(added.model.manual, true);
    assert.equal(hub.state().preferredModel, 'gemini:gemini-3-ultra-custom');
    assert.equal(hub.state().lockPreferredModel, true);

    const renamed = hub.upsertManualModel({
      connectionId: 'conn-1',
      provider: 'gemini',
      oldModelId: 'gemini-3-ultra-custom',
      modelId: 'gemini-3-ultra-v2',
      displayName: 'Gemini 3 Ultra v2',
      lockAfterSave: false,
    });
    assert.equal(renamed.model.id, 'gemini-3-ultra-v2');
    assert.equal(hub.state().preferredModel, 'gemini:gemini-3-ultra-v2', 'renaming locked model must migrate the lock');

    const del = hub.deleteManualModel({
      connectionId: 'conn-1',
      provider: 'gemini',
      modelId: 'gemini-3-ultra-v2',
    });
    assert.equal(del.ok, true);
    assert.equal(hub.state().preferredModel, '', 'deleting locked model must clear lock');
    assert.equal(hub.state().lockPreferredModel, false);
    assert.equal(hub.state().routingMode, 'AUTO');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v1.42.6: UI HTML, JS, routes, and all 14 locales wire refresh + manual model editing', () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const appJs = fs.readFileSync('public/app.js', 'utf8');
  const routesJs = fs.readFileSync('src/api/routes.js', 'utf8');

  for (const id of ['aiModelRefreshBtn', 'aiModelStatusBar', 'aiModelEditor', 'aiEditConn', 'aiEditId', 'aiEditName', 'aiEditSaveBtn', 'aiEditDeleteBtn', 'aiEditCancelBtn', 'aiModelCount', 'aiModelAddBtn']) {
    assert.ok(html.includes(`id="${id}"`), `public/index.html missing #${id}`);
  }
  for (const ep of ['/api/ai/hub/refresh-all', '/api/ai/hub/models/upsert', '/api/ai/hub/models/delete']) {
    assert.ok(routesJs.includes(ep), `src/api/routes.js missing ${ep}`);
    assert.ok(appJs.includes(ep), `public/app.js missing call to ${ep}`);
  }
  assert.match(html, /__APP_VERSION__ = '1\.42\.\d+'/);

  const requiredKeys = [
    'ai.refreshModels',
    'ai.refreshingModels',
    'ai.refreshDone',
    'ai.refreshNoKeys',
    'ai.refreshError',
    'ai.modelCount',
    'ai.addModelBtn',
    'ai.addModelTitle',
    'ai.editModelTitle',
    'ai.editModelAria',
    'ai.modelIdPlaceholder',
    'ai.modelNamePlaceholder',
    'ai.saveAndUseModel',
    'ai.deleteModel',
    'ai.cancel',
    'ai.quickAddModel',
    'ai.manualTag',
    'ai.modelSavedNotice',
    'ai.modelDeletedNotice',
    'ai.modelIdRequired',
    'ai.modelSaveError',
  ];
  const cognateAllow = new Set([
    'es.json:ai.manualTag',
    'pt-BR.json:ai.manualTag',
    'id.json:ai.manualTag',
  ]);
  const en = JSON.parse(fs.readFileSync('public/locales/en.json', 'utf8'));
  const files = fs.readdirSync('public/locales').filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 14, 'must have all 14 locale JSON files');
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join('public/locales', f), 'utf8'));
    for (const k of requiredKeys) {
      assert.equal(typeof data[k], 'string', `${f} missing ${k}`);
      assert.ok(data[k].trim().length > 0, `${f} empty ${k}`);
      if (f !== 'en.json' && !cognateAllow.has(`${f}:${k}`)) {
        assert.notEqual(data[k], en[k], `${f} leaked untranslated English for ${k}`);
      }
    }
  }
});
