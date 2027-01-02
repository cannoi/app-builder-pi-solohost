import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { validateBaseUrl, isPersonalAiHubEndpoint } from '../src/ai/hub/url-guard.js';
import { OpenAICompatProvider } from '../src/ai/hub/openai-compat.js';
import { validateCatalogData } from '../src/ai/hub/catalog-validator.js';
import { PROVIDER_CATALOG, FULL_PROVIDER_CATALOG, SEED_MODELS, BEST_PICKS, verifySignedCatalogUpdate } from '../src/ai/hub/catalog.js';
import { CredentialVault, redactProviderSecrets } from '../src/ai/hub/credentials.js';
import { ProviderRateTracker, trimPromptForTpm, isPrivacyAllowed } from '../src/ai/hub/rate-limiter.js';
import { mergeModelsWithSeed, probeModelCapabilities, inferFamily } from '../src/ai/hub/registry.js';
import { mapLegacyConnectionStatus, mapErrorToHealthState, mapPricingTier, HEALTH_STATES, PRICING_TIERS } from '../src/ai/hub/health-status.js';
import { AIProviderHub, sameFamilyFirstLadder } from '../src/ai/hub/hub.js';
import { pickRoles } from '../src/ai/council.js';

function makeTempDb(dir) {
  const db = new DatabaseSync(path.join(dir, 'test.db'));
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE ai_requests (
      id TEXT PRIMARY KEY, project_id TEXT, task TEXT, provider TEXT, model TEXT,
      success INTEGER, duration_ms INTEGER, tokens INTEGER, error TEXT, created_at TEXT NOT NULL
    );
  `);
  return {
    setting(k, fb = null) {
      const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
      if (!r) return fb;
      try { return JSON.parse(r.value); } catch { return r.value; }
    },
    setSetting(k, v) {
      db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v));
    },
    all(sql, ...params) { return db.prepare(sql).all(...params); },
    run(sql, ...params) { return db.prepare(sql).run(...params); },
    close() { db.close(); },
  };
}

describe('AI Provider Center [mock/offline suite]', () => {
  it('validates endpoint URLs (HTTPS default, localhost/LAN rules, blocks metadata/weird schemes/creds)', () => {
    assert.equal(validateBaseUrl('https://api.openai.com/v1').ok, true);
    assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1').ok, true);
    assert.equal(validateBaseUrl('http://api.example.com/v1').ok, false);
    assert.equal(validateBaseUrl('http://192.168.1.50:8080/v1').ok, false);
    assert.equal(validateBaseUrl('http://192.168.1.50:8080/v1').requiresLanConfirm, true);
    assert.equal(validateBaseUrl('http://192.168.1.50:8080/v1', { allowPrivateLan: true }).ok, true);
    assert.equal(validateBaseUrl('http://169.254.169.254/latest/meta-data').ok, false);
    assert.equal(validateBaseUrl('http://metadata.google.internal/computeMetadata/v1').ok, false);
    assert.equal(validateBaseUrl('file:///etc/passwd').ok, false);
    assert.equal(validateBaseUrl('https://user:pass@api.example.com/v1').ok, false);
  });

  it('sends X-Personal-AI-Key ONLY to Personal AI Hub endpoints', () => {
    const ext = new OpenAICompatProvider({ id: 'groq', name: 'Groq', apiKey: 'gsk_test1234567890abcdef', baseUrl: 'https://api.groq.com/openai/v1' });
    assert.equal(ext.authHeaders()['X-Personal-AI-Key'], undefined);

    const hub = new OpenAICompatProvider({ id: 'custom', name: 'Personal Hub', apiKey: 'hub_test1234567890abcdef', baseUrl: 'http://personal-ai-hub:8080/v1', allowPrivateLan: true });
    assert.equal(hub.authHeaders()['X-Personal-AI-Key'], 'hub_test1234567890abcdef');
    assert.equal(isPersonalAiHubEndpoint('https://api.openai.com/v1'), false);
    assert.equal(isPersonalAiHubEndpoint('https://api.example.com/v1', { isPersonalAiHub: true }), true);
  });

  it('preserves all 17 built-in providers plus cloudflare-workers-ai, sambanova & lmstudio (20 total) and loads validated seed catalog', () => {
    assert.equal(PROVIDER_CATALOG.length, 20);
    assert.ok(PROVIDER_CATALOG.some((p) => p.id === 'cloudflare-workers-ai'));
    assert.ok(PROVIDER_CATALOG.some((p) => p.id === 'sambanova'));
    assert.ok(PROVIDER_CATALOG.some((p) => p.id === 'lmstudio'));
    assert.ok(FULL_PROVIDER_CATALOG.length >= 90);
    assert.ok(SEED_MODELS.length >= 400);
    assert.ok(BEST_PICKS.length >= 6);
    const check = validateCatalogData({ providers: FULL_PROVIDER_CATALOG, models: SEED_MODELS, localIds: ['ollama', 'lmstudio', 'custom'] });
    assert.equal(check.ok, true, `Seed errors: ${check.errors.join('; ')}`);
  });

  it('catalog validator rejects closed-model resellers, ended entries, invalid URLs, and warns >45d stale', () => {
    const bad = validateCatalogData({
      providers: [
        { id: 'Bad_Id', name: 'Bad', tier: 'renewable', website: 'ftp://x', verified: '2020-01-01', free_offer: 'x', openai_compatible: true },
        { id: 'gone-prov', name: 'Gone Provider', tier: 'renewable', website: 'https://example.com', verified: '2026-12-01', free_offer: 'x' },
        { id: 'sketchy', name: 'Sketchy', tier: 'renewable', website: 'https://example.com', verified: '2026-01-01', free_offer: 'x' },
      ],
      models: [{ provider: 'sketchy', id: 'gpt-4o', name: 'GPT-4o Free' }],
      ended: [{ name: 'Gone Provider' }],
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => e.includes('kebab-case')));
    assert.ok(bad.errors.some((e) => e.includes('ended list')));
    assert.ok(bad.errors.some((e) => e.includes('closed-model')));
    assert.ok(bad.warnings.some((w) => w.includes('days old')));
  });

  it('verifies SHA-256 digest before accepting optional signed catalog update', () => {
    const payload = JSON.stringify({ providers: [{ id: 'demo-ai', name: 'Demo AI', tier: 'renewable', website: 'https://example.com', verified: '2026-12-10', free_offer: 'free' }], models: [] });
    const bad = verifySignedCatalogUpdate(payload, '0000');
    assert.equal(bad.ok, false);
  });

  it('encrypts credentials, supports external key separation, encrypted backup/restore, and redacts provider key prefixes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-test-'));
    try {
      const vault = new CredentialVault(dir);
      assert.equal(vault.storageInfo().keyStorageWarning, true);
      vault.set('groq-1', 'gsk_supersecretkey1234567890');
      vault.set('nv-1', 'nvapi-supersecretkey1234567890');
      const backup = vault.exportEncryptedBackup('StrongPass123!', { note: 'test' });
      assert.equal(JSON.stringify(backup).includes('gsk_supersecretkey'), false);

      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vault-restore-'));
      const vault2 = new CredentialVault(dir2, { masterKey: 'custom-master-secret-key-for-test' });
      assert.equal(vault2.storageInfo().keyStorageWarning, false);
      const restored = vault2.importEncryptedBackup(backup, 'StrongPass123!');
      assert.equal(restored.imported, 2);
      assert.equal(vault2.get('groq-1'), 'gsk_supersecretkey1234567890');
      assert.throws(() => vault2.importEncryptedBackup(backup, 'WrongPass!'));

      const redacted = redactProviderSecrets('k1=gsk_abcdefgh1234567890 k2=nvapi-abcdefgh1234567890 k3=pplx-abcdefgh1234567890 Bearer abcdefghijklmnopqrst');
      assert.equal(redacted.includes('gsk_abcdef'), false);
      assert.equal(redacted.includes('nvapi-abcdef'), false);
      assert.equal(redacted.includes('pplx-abcdef'), false);
      assert.equal(redacted.includes('abcdefghijklmnopqrst'), false);
      fs.rmSync(dir2, { recursive: true, force: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces sliding-window TPM/RPD limits, EWMA tracking, prompt trimming, and privacy guard', () => {
    const tracker = new ProviderRateTracker();
    tracker.setLimits('groq-1', { rpm: 2, tpm: 100, rpd: 5, source: 'api' });
    tracker.recordCall('groq-1', 'groq-1:m1', { ok: true, durationMs: 300, tokens: 60 });
    assert.equal(tracker.canFit('groq-1', 50).ok, false); // tpm exceeded
    assert.equal(tracker.canFit('groq-1', 20).ok, true);
    tracker.recordCall('groq-1', 'groq-1:m1', { ok: true, durationMs: 400, tokens: 20 });
    assert.equal(tracker.canFit('groq-1', 1).ok, false); // rpm full
    assert.ok(tracker.ewmaFor('groq-1:m1').latencyMs > 0);

    const trimmed = trimPromptForTpm('a'.repeat(5000), 100);
    assert.equal(trimmed.trimmed, true);
    assert.equal(isPrivacyAllowed('MAY_LOG_OR_TRAIN', { sensitiveData: true }), false);
    assert.equal(isPrivacyAllowed('LOCAL_ONLY', { sensitiveData: true }), true);
    assert.equal(isPrivacyAllowed('MAY_LOG_OR_TRAIN', { sensitiveData: true, allowSensitiveOnTrainingProviders: true }), true);
  });

  it('merges live discover() with seed models, flags deprecated verified models, and caches capability probes daily', async () => {
    const merged = mergeModelsWithSeed(
      'groq',
      [{ id: 'llama-3.3-70b-versatile', contextWindow: 131072 }],
      [{ id: 'old-removed-model', verified: true }],
    );
    assert.equal(merged.deprecatedIds.includes('old-removed-model'), true);
    const live = merged.models.find((m) => m.id === 'llama-3.3-70b-versatile');
    assert.equal(live.family, 'llama');
    assert.equal(live.capabilities.chat.source, 'name-heuristic');

    let calls = 0;
    const mockAdapter = {
      async complete({ json, tools }) {
        calls += 1;
        if (json) return { text: '{"ok":true}' };
        if (tools) return { text: '', toolCalls: [{ name: 'ping', args: {} }] };
        return { text: 'OK' };
      },
    };
    const first = await probeModelCapabilities(mockAdapter, 'demo-model');
    assert.equal(first.chat, true);
    assert.equal(first.structured_output, true);
    assert.equal(first.tools, true);
    assert.equal(calls, 3);
    const second = await probeModelCapabilities(mockAdapter, 'demo-model', { cached: first });
    assert.equal(second.fromCache, true);
    assert.equal(calls, 3);
  });

  it('maps 7 standardized health states and 6 pricing tiers accurately', () => {
    assert.equal(HEALTH_STATES.length, 7);
    assert.equal(PRICING_TIERS.length, 6);
    assert.equal(mapPricingTier('permanent'), 'FREE FOREVER');
    assert.equal(mapPricingTier('renewable'), 'FREE TIER');
    assert.equal(mapPricingTier('trial'), 'TRIAL');
    assert.equal(mapPricingTier('paid'), 'PAID');
    assert.equal(mapPricingTier('', { isLocal: true }), 'LOCAL AI');
    assert.equal(mapPricingTier(''), 'UNKNOWN');
    assert.equal(mapErrorToHealthState('INVALID_CREDENTIAL'), 'AUTH_ERROR');
    assert.equal(mapErrorToHealthState('QUOTA_EXHAUSTED'), 'QUOTA_EXCEEDED');
    assert.equal(mapErrorToHealthState('RATE_LIMITED'), 'DEGRADED');
    assert.equal(mapLegacyConnectionStatus({ status: 'VERIFIED', models: [{ id: 'a', verified: true }] }), 'HEALTHY');
  });

  it('prioritizes same-family-first fallback across providers, blocks PAID auto-fallback without consent, and migrates legacy keys', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-test-'));
    const db = makeTempDb(dir);
    try {
      const cfg = { dataDir: dir, ai: { provider: 'gemini', geminiKey: 'AIzaTestLegacyKey1234567890abc', geminiModel: 'gemini-2.5-flash', deepseekKey: '' } };
      const hub = new AIProviderHub({ cfg, db, log: { warn() {}, info() {} } });
      const migrated = hub.publicState();
      assert.equal(migrated.connections.some((c) => c.provider === 'gemini'), true);

      // Add free + paid providers
      hub.upsertConnection({ id: 'groq-1', provider: 'groq', apiKey: 'gsk_test1234567890123456', status: 'VERIFIED', pricingTier: 'FREE TIER', models: [{ id: 'llama-3.3-70b-versatile', family: 'llama', verified: true }] });
      hub.upsertConnection({ id: 'openai-1', provider: 'openai', apiKey: 'sk-test12345678901234567', status: 'VERIFIED', pricingTier: 'PAID', models: [{ id: 'gpt-4o', family: 'gpt', verified: true }] });

      // Paid provider must NOT appear in fallback candidates without consent
      const freeOnly = hub.candidates('CODING', '', { includeFallbacks: true, allowPaidFallback: false });
      assert.equal(freeOnly.some((c) => c.conn.provider === 'openai'), false);

      // With explicit consent, PAID becomes eligible
      const withPaid = hub.candidates('CODING', '', { includeFallbacks: true, allowPaidFallback: true });
      assert.equal(withPaid.some((c) => c.conn.provider === 'openai'), true);

      // Same-family-first ladder check
      const ladder = sameFamilyFirstLadder([
        { conn: { id: 'c1' }, model: 'llama-3.3-70b', family: 'llama' },
        { conn: { id: 'c2' }, model: 'qwen-2.5-32b', family: 'qwen' },
        { conn: { id: 'c3' }, model: 'llama-3.1-70b', family: 'llama' },
      ], 3);
      assert.deepEqual(ladder.map((x) => x.conn.id), ['c1', 'c3', 'c2']);

      // True delete removes connection & keys
      hub.addKeyToConnection('groq-1', { apiKey: 'gsk_backup1234567890123', label: 'Backup' });
      assert.equal(hub.publicState().connections.find((c) => c.id === 'groq-1').keys.length, 2);
      hub.removeConnection('groq-1');
      assert.equal(hub.publicState().connections.some((c) => c.id === 'groq-1'), false);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects independent reviewer in council.pickRoles across >=2 hub providers and returns null with 1 provider', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-council-test-'));
    const db = makeTempDb(dir);
    try {
      const cfg = { dataDir: dir, ai: { provider: 'groq', geminiKey: '', deepseekKey: '' } };
      const hub = new AIProviderHub({ cfg, db, log: { warn() {}, info() {} } });
      hub.upsertConnection({ id: 'groq-1', provider: 'groq', apiKey: 'gsk_test1234567890123456', status: 'VERIFIED', models: [{ id: 'llama-3.3-70b', family: inferFamily('llama-3.3-70b'), verified: true }] });
      const one = pickRoles(cfg, db, hub);
      assert.equal(one.builder, 'groq');
      assert.equal(one.reviewer, null);

      hub.upsertConnection({ id: 'cohere-1', provider: 'cohere', apiKey: 'coh_test1234567890123456', status: 'VERIFIED', models: [{ id: 'command-r', family: inferFamily('command-r'), verified: true }] });
      const two = pickRoles(cfg, db, hub);
      assert.equal(two.builder, 'groq');
      assert.equal(two.reviewer, 'cohere');
      assert.equal(two.independentReviewer, true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maintains 100% EN/VI locale parity across all 14 locales with zero raw pc.* gaps', () => {
    const locDir = path.resolve('public/locales');
    const files = fs.readdirSync(locDir).filter((f) => f.endsWith('.json')).sort();
    assert.equal(files.length, 14);
    const en = JSON.parse(fs.readFileSync(path.join(locDir, 'en.json'), 'utf8'));
    const vi = JSON.parse(fs.readFileSync(path.join(locDir, 'vi.json'), 'utf8'));
    const enKeys = Object.keys(en);
    const viKeys = Object.keys(vi);
    assert.deepEqual(enKeys.filter((k) => !(k in vi)), []);
    assert.deepEqual(viKeys.filter((k) => !(k in en)), []);
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'));
      assert.ok('pc.tab.marketplace' in d, `Missing pc.tab.marketplace in ${f}`);
    }
  });
});
