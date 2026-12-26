import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isChatCapableModelId } from '../src/ai/hub/registry.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

function createTestHub(connections = [], routing = {}) {
  const settings = {
    aiHub: {
      mode: 'AUTO',
      routingMode: 'AUTO',
      allowPaidFallback: false,
      preferFree: true,
      preferLocal: true,
      strictSelection: false,
      preferredProvider: '',
      preferredModel: '',
      preferredModels: [],
      taskRouting: {},
      connections,
      ...routing,
    },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-v1392-'));
  const db = {
    setting(key, fallback = null) {
      return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback;
    },
    setSetting(key, val) {
      settings[key] = val;
    },
  };
  const cfg = { dataDir, ai: {} };
  const hub = new AIProviderHub({ db, cfg });
  for (const c of connections) {
    if (c.credentialRef) hub.vault.set(c.credentialRef, `key-${c.id}`);
  }
  return { hub, dataDir };
}

test('isChatCapableModelId blocks non-chat specialized models and allows chat/coding models', () => {
  const blocked = [
    'gemini-2.5-flash-image',
    'lyria-realtime-exp',
    'nano-banana-pro',
    'robotics-er-1.5',
    'computer-use-preview',
    'antigravity-agent',
    'nvidia/embed-qa-4',
    'nvidia/nemoretriever-parse',
    'nvidia/nvclip',
    'fastino/gliner2-pii',
    'ai-synthetic-video-detector',
    'ising-calibration-1',
    'nvidia/nemoguard-content-safety',
    'nvidia/riva-translate-4b-instruct',
    'bigcode/starcoder2-15b',
    'mistral-code-fim-latest',
    'whisper-large-v3',
    'imagen-3',
    'veo-2',
    'sora-1',
  ];
  for (const id of blocked) {
    assert.equal(isChatCapableModelId(id), false, `expected ${id} to be blocked`);
  }

  const allowed = [
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'mistral/codestral-2508',
    'nvidia/thinkingmachines/inkling-2-mini',
    'nvidia/nemotron-3-ultra-550b-a55b',
    'gpt-4o-mini',
    'claude-sonnet-4-5',
    'qwen2.5-coder-32b-instruct',
  ];
  for (const id of allowed) {
    assert.equal(isChatCapableModelId(id), true, `expected ${id} to be allowed`);
  }
});

test('AIProviderHub lets paid-only accounts use their own paid key even with allowPaidFallback=false', () => {
  const { hub, dataDir } = createTestHub([
    {
      id: 'paid-1',
      provider: 'openai',
      credentialRef: 'paid-1-ref',
      status: 'HEALTHY',
      healthState: 'HEALTHY',
      pricingTier: 'PAID',
      models: [
        { id: 'gpt-4o-mini', displayName: 'gpt-4o-mini', verified: true, available: true, capabilities: { chat: true, speed: 'fast', latencyTier: 'low' } },
      ],
    },
  ], { allowPaidFallback: false });
  try {
    const picks = hub.candidates('USER_CHAT');
    assert.equal(picks.length, 1);
    assert.equal(picks[0].conn.id, 'paid-1');
    assert.equal(picks[0].model, 'gpt-4o-mini');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AIProviderHub still blocks silent free-to-paid fallback when a free provider exists', () => {
  const { hub, dataDir } = createTestHub([
    {
      id: 'free-1',
      provider: 'gemini',
      credentialRef: 'free-1-ref',
      status: 'HEALTHY',
      healthState: 'HEALTHY',
      pricingTier: 'FREE_FOREVER',
      models: [
        { id: 'gemini-3.5-flash-lite', displayName: 'gemini-3.5-flash-lite', verified: true, available: true, capabilities: { chat: true, speed: 'fast', latencyTier: 'low' } },
      ],
    },
    {
      id: 'paid-1',
      provider: 'openai',
      credentialRef: 'paid-1-ref',
      status: 'HEALTHY',
      healthState: 'HEALTHY',
      pricingTier: 'PAID',
      models: [
        { id: 'gpt-4o-mini', displayName: 'gpt-4o-mini', verified: true, available: true, capabilities: { chat: true, speed: 'fast', latencyTier: 'low' } },
      ],
    },
  ], { allowPaidFallback: false });
  try {
    const picks = hub.candidates('USER_CHAT', '', { includeFallbacks: true });
    assert.ok(picks.some((p) => p.conn.id === 'free-1'));
    assert.ok(!picks.some((p) => p.conn.id === 'paid-1'), 'paid provider must not enter silent fallback pool');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AIProviderHub testConnection never falsely marks models verified when all probes fail', async () => {
  const { hub, dataDir } = createTestHub([]);
  try {
    hub.discover = async () => [
      { id: 'nvidia/embed-qa-4', displayName: 'embed', verified: false, available: true },
      { id: 'nvidia/chat-a', displayName: 'chat-a', verified: false, available: true },
      { id: 'nvidia/chat-b', displayName: 'chat-b', verified: false, available: true },
    ];
    let probed = [];
    hub.probeModel = async (_conn, modelId) => {
      probed.push(modelId);
      return { ok: false, error: Object.assign(new Error('model timeout'), { classify: { code: 'TIMEOUT', user: 'Model timed out.' } }) };
    };
    const res = await hub.testConnection({ provider: 'nvidia', apiKey: 'nvapi-test' });
    assert.equal(res.ok, true);
    assert.equal(res.verifiedModel, null);
    assert.equal(res.healthState, 'CONNECTED');
    assert.ok(!probed.includes('nvidia/embed-qa-4'), 'embed model must not be probed');
    assert.ok(res.models.every((m) => m.verified === false), 'failed probes must never falsely mark a model verified');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AIProviderHub execute triggers on-demand auto-discover when no models are stored yet', async () => {
  const { hub, dataDir } = createTestHub([
    {
      id: 'nv-auto',
      provider: 'nvidia',
      credentialRef: 'nv-auto-ref',
      status: 'CONNECTED',
      healthState: 'CONNECTED',
      pricingTier: 'FREE_FOREVER',
      models: [],
    },
  ]);
  try {
    let discovered = 0;
    hub.discover = async (conn) => {
      discovered += 1;
      const st = hub.state();
      const target = st.connections.find((c) => c.id === conn.id);
      const mods = [
        { id: 'nvidia/fast-mini', displayName: 'fast-mini', verified: true, available: true, capabilities: { chat: true, speed: 'fast', latencyTier: 'low' } },
      ];
      if (target) {
        target.models = mods;
        target.cacheAt = new Date().toISOString();
        hub.save(st);
      }
      return mods;
    };
    hub.adapter = () => ({
      async complete({ model }) {
        return { text: 'ok', model, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });
    const out = await hub.execute({ task: 'USER_CHAT', prompt: 'hi' });
    assert.equal(discovered, 1);
    assert.equal(out.text, 'ok');
    assert.equal(out.model, 'nvidia/fast-mini');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v1.39.2 hub, auto-plan routing, checklist, failure telemetry, zip download header, and locale parity contracts', () => {
  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  const panelJs = fs.readFileSync(path.resolve('public/ai-panel.js'), 'utf8');
  const checklistJs = fs.readFileSync(path.resolve('public/progress-checklist.js'), 'utf8');
  const httpJs = fs.readFileSync(path.resolve('src/http.js'), 'utf8');
  const gatewayJs = fs.readFileSync(path.resolve('src/ai/gateway.js'), 'utf8');

  // Unified Agent workspace (v1.40.0): integrated planOnly toggle replaces old floating AI Panel handoff
  assert.match(appJs, /planOnly/);
  assert.match(panelJs, /projectId\s*=\s*null,\s*autoPlan\s*=\s*false/);
  assert.match(panelJs, /sumEl\.dataset\.baseLabel/);
  assert.match(panelJs, /view\.scrollTop\s*=\s*view\.scrollHeight/);
  assert.match(checklistJs, /paf-cl-latest/);

  // Reliable ZIP download headers
  assert.match(httpJs, /Content-Disposition/);
  assert.match(httpJs, /attachment;\s*filename=/);

  // Failed AI calls recorded in gateway
  assert.match(gatewayJs, /success:\s*0/);

  // All 14 locales present & EN/VI parity
  const locales = fs.readdirSync('public/locales').filter((f) => f.endsWith('.json'));
  assert.equal(locales.length, 14);
  const en = Object.keys(JSON.parse(fs.readFileSync('public/locales/en.json', 'utf8')));
  const vi = Object.keys(JSON.parse(fs.readFileSync('public/locales/vi.json', 'utf8')));
  assert.equal(en.length, vi.length);
  assert.deepEqual(en.filter((k) => !vi.includes(k)), []);
});
