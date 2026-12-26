import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  AUTO_TIERS,
  normalizeAutoTier,
  autoTierOrder,
  compareModelsForTask,
  modelTier,
} from '../src/ai/hub/model-strength.js';
import { AIProviderHub, pickLowerTierQuotaFallbacks } from '../src/ai/hub/hub.js';
import {
  buildHandoffPacketV2,
  validateReturnReport,
  detectRequirementContradictions,
  MAX_HANDOFF_CHARS_STRONG,
  MAX_HANDOFF_CHARS_WEAK,
} from '../src/panel/task-contract-v3.js';
import { classifyZipIntent, digestAttachments } from '../src/panel/attachment-digest.js';
import {
  runUniquenessAndSecurityGate,
  autoFixSafeSecurityIssues,
} from '../src/jobs/uniqueness-security-gate.js';
import {
  appScopedKeyPrefix,
  stripTemplateOriginHints,
  buildDeploymentSecretsTemplate,
} from '../src/jobs/originality.js';
import { mountPlanView } from '../public/plan-view.js';

const ROOT = process.cwd();

function makeMemoryDb(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    setting(k, fb = null) { return store.has(k) ? structuredClone(store.get(k)) : fb; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
  };
}

function makeTempHub(t, connections, extra = {}) {
  let dir = '';
  const setup = async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1440-hub-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const db = makeMemoryDb({
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        autoTier: extra.autoTier || 'max',
        allowPaidFallback: true,
        freeOnly: false,
        lockPreferredModel: Boolean(extra.lockPreferredModel),
        allowSensitiveOnTrainingProviders: false,
        preferredProvider: extra.preferredProvider || '',
        preferredModel: extra.preferredModel || '',
        preferredModels: extra.preferredModels || [],
        connections,
      },
    });
    const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: null });
    for (const c of connections) {
      hub.vault.set(c.credentialRef || c.id, 'sk-test-key-123456');
    }
    return { hub, db };
  };
  return setup();
}

test('v1.44.0 autoTier: defines medium/strong/max ordering for planning vs execution', () => {
  assert.deepEqual([...AUTO_TIERS], ['medium', 'strong', 'max']);
  assert.equal(normalizeAutoTier('invalid'), 'medium');
  assert.deepEqual(autoTierOrder('medium', 'AGENT_CREATE'), ['B', 'A', 'S', 'C']);
  assert.deepEqual(autoTierOrder('medium', 'PANEL_PLANNING'), ['A', 'S', 'B', 'C']);
  assert.deepEqual(autoTierOrder('strong', 'AGENT_CREATE'), ['A', 'B', 'S', 'C']);
  assert.deepEqual(autoTierOrder('strong', 'PANEL_PLANNING'), ['S', 'A', 'B', 'C']);
  assert.deepEqual(autoTierOrder('max', 'AGENT_CREATE'), ['S', 'A', 'B', 'C']);

  const flagship = { model: 'gemini-2.5-pro', verified: true, score: 100 };
  const medium = { model: 'gpt-4o-mini', verified: true, score: 60 };
  assert.equal(modelTier(flagship.model), 'S');
  assert.equal(modelTier(medium.model), 'B');
  // In medium mode, execution picks B ahead of S
  assert.ok(compareModelsForTask(medium, flagship, { task: 'AGENT_EDIT', autoTier: 'medium' }) < 0);
  // In max mode, execution picks S ahead of B
  assert.ok(compareModelsForTask(flagship, medium, { task: 'AGENT_EDIT', autoTier: 'max' }) < 0);
});

test('v1.44.0 hub: pickLowerTierQuotaFallbacks samples 2 distinct lower tiers on the same key', () => {
  const conn = {
    id: 'gm-1',
    provider: 'gemini',
    models: [
      { id: 'gemini-2.5-pro', available: true },
      { id: 'gemini-2.5-flash', available: true },
      { id: 'gemini-2.0-flash', available: true },
      { id: 'gemini-2.5-flash-lite', available: true },
    ],
  };
  const picks = pickLowerTierQuotaFallbacks(conn, 'gemini-2.5-pro', { maxCount: 2, rng: () => 0.25 });
  assert.equal(picks.length, 2);
  assert.ok(picks.every((p) => p.id !== 'gemini-2.5-pro'));
  const tiers = new Set(picks.map((p) => modelTier(p.id)));
  assert.equal(tiers.size, 2, `expected 2 distinct lower tiers, got ${[...tiers].join(',')}`);
});

test('v1.44.0 hub: quota/balance exhaustion on flagship probes 2 lower tiers on SAME key before dropping it', async (t) => {
  const { hub } = await makeTempHub(t, [
    {
      id: 'gm-1',
      provider: 'gemini',
      credentialRef: 'gm-1',
      status: 'VERIFIED',
      healthState: 'HEALTHY',
      models: [
        { id: 'gemini-2.5-pro', verified: true },
        { id: 'gemini-2.5-flash', verified: false },
        { id: 'gemini-2.0-flash', verified: false },
        { id: 'gemini-2.5-flash-lite', verified: false },
      ],
    },
  ]);

  const tried = [];
  hub.adapter = () => ({
    async complete({ model }) {
      tried.push(model);
      if (model === 'gemini-2.5-pro') {
        throw Object.assign(new Error('insufficient_balance for flagship'), { status: 402 });
      }
      if (model === 'gemini-2.5-flash') {
        throw Object.assign(new Error('quota exhausted on flash'), { status: 429 });
      }
      return { text: 'ok-from-lower-tier', provider: 'gemini', model, durationMs: 12, tokens: 10 };
    },
  });

  const res = await hub.execute({ task: 'AGENT_EDIT', prompt: 'hi', system: '', timeoutMs: 5000 });
  assert.equal(res.text, 'ok-from-lower-tier');
  assert.ok(tried.includes('gemini-2.5-pro'));
  assert.ok(tried.length >= 2, `expected fallback retry on same key, got ${tried.join(', ')}`);
  const connAfter = hub.state().connections.find((c) => c.id === 'gm-1');
  assert.notEqual(connAfter.healthState, 'QUOTA_EXCEEDED', 'key must stay healthy when lower-tier model succeeds');
});

test('v1.44.0 hub: setRouting persists autoTier and exposes it in publicState()', async (t) => {
  const { hub } = await makeTempHub(t, []);
  hub.setRouting({ autoTier: 'medium' });
  assert.equal(hub.publicState().autoTier, 'medium');
  hub.setRouting({ autoTier: 'strong' });
  assert.equal(hub.publicState().autoTier, 'strong');
  hub.setRouting({ autoTier: 'bogus' });
  assert.equal(hub.publicState().autoTier, 'medium');
});

test('v1.44.0 handoff v2: respects tiered budgets, trims lowest priority first, validates return report & contradictions', () => {
  const pktWeak = buildHandoffPacketV2({
    intent: 'Add invoice export',
    taskKind: 'edit',
    acceptance: ['Exports CSV correctly'],
    scope: { targets: ['src/export.js'] },
    facts: Array.from({ length: 15 }, (_, i) => `fact-${i}: ${'x'.repeat(180)}`),
    evidence: Array.from({ length: 10 }, (_, i) => `ev-${i}: ${'y'.repeat(180)}`),
    attachments: 'a'.repeat(1500),
    style: 's'.repeat(400),
    modelTier: 'C',
  });
  assert.equal(pktWeak.version, 2);
  assert.ok(pktWeak.actualChars <= MAX_HANDOFF_CHARS_WEAK, `weak packet ${pktWeak.actualChars} > ${MAX_HANDOFF_CHARS_WEAK}`);
  assert.equal(pktWeak.style, '');
  assert.equal(pktWeak.acceptance.length, 1);

  const pktStrong = buildHandoffPacketV2({ intent: 'Build dashboard', modelTier: 'A' });
  assert.equal(pktStrong.budgetChars, MAX_HANDOFF_CHARS_STRONG);
  assert.equal(pktStrong.withinBudget, true);

  const badRep = validateReturnReport({ filesChanged: ['a.js'] });
  assert.equal(badRep.ok, false);
  assert.match(badRep.retryPrompt, /assumptions/);

  const goodRep = validateReturnReport({
    filesChanged: ['a.js'],
    assumptions: [],
    unverified: [],
    decisionsMade: ['kept API'],
    risks: [],
    nextSuggestions: ['add test'],
  });
  assert.equal(goodRep.ok, true);

  const conflicts = detectRequirementContradictions([
    { id: 'r1', text: 'App must work with no login required' },
    { id: 'r2', text: 'Users must require login before dashboard' },
  ]);
  assert.equal(conflicts.length, 1);
});

test('v1.44.0 attachments phase 2: zipIntent, status tags, and requirementsMatrix', async () => {
  assert.equal(classifyZipIntent(['package.json', 'public/index.html', 'src/server.js']), 'webapp');
  assert.equal(classifyZipIntent(['src/server.js']), 'api');
  assert.equal(classifyZipIntent(['notes.md', 'spec.pdf']), 'docs');
  assert.equal(classifyZipIntent(['sales.csv', 'budget.xlsx']), 'data');

  const out = await digestAttachments([
    { originalname: 'spec.md', buffer: Buffer.from('# Spec\n- [ ] Add dark mode toggle\n- [ ] Export CSV report\n') },
    { originalname: 'scan.pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF') },
    { originalname: 'bad.exe', buffer: Buffer.from('MZ') },
  ]);
  assert.equal(out.items[0].status, 'read');
  assert.equal(out.items[1].status, 'partial');
  assert.equal(out.items[1].scannedPdfLikely, true);
  assert.equal(out.items[2].status, 'unreadable');
  assert.ok(out.requirementsMatrix.length >= 2);
});

test('v1.44.0 security & originality phase 2: high CORS rule has 0 template false positives and auto-fixes safely', async () => {
  const templatesDir = path.join(ROOT, 'templates', 'domains');
  const domains = await fs.readdir(templatesDir);
  for (const d of domains) {
    const dir = path.join(templatesDir, d);
    const st = await fs.stat(dir);
    if (!st.isDirectory()) continue;
    const res = await runUniquenessAndSecurityGate({ sourceDir: dir });
    const high = res.securityIssues.filter((x) => x.severity === 'high');
    assert.deepEqual(high, [], `template ${d} triggered unexpected high finding: ${JSON.stringify(high)}`);
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-sec-fix-'));
  try {
    await fs.writeFile(path.join(tmp, 'server.js'), "app.use(cors({ origin: '*', credentials: true }));\n");
    const before = await runUniquenessAndSecurityGate({ sourceDir: tmp });
    const corsIssue = before.securityIssues.find((x) => x.id === 'permissive-cors-credentials');
    assert.ok(corsIssue && corsIssue.severity === 'high');
    const fixed = await autoFixSafeSecurityIssues({ sourceDir: tmp, issues: before.securityIssues });
    assert.equal(fixed.fixed.length, 1);
    const after = await runUniquenessAndSecurityGate({ sourceDir: tmp });
    assert.equal(after.securityIssues.filter((x) => x.id === 'permissive-cors-credentials').length, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  assert.match(appScopedKeyPrefix({ id: 'p1', slug: 'my-shop' }), /^my_shop_[0-9a-f]{6}$/);
  assert.ok(!/template crm/i.test(stripTemplateOriginHints('Created from template crm.\n# My App')));
  const dep = buildDeploymentSecretsTemplate({ id: 'p1', slug: 'my-shop' });
  assert.equal(dep.storageHint, 'metadata/app-secrets.env');
  assert.match(dep.env.SESSION_SECRET, /^[0-9a-f]{64}$/);
});

test('v1.44.0 UI contracts: Auto (full) button, removed Settings checkboxes, clean preview header, autoTier select above model list, .docx/.xlsx accept', async () => {
  const html = await fs.readFile(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.match(html, /id="aiAutoTierSelect"/);
  assert.ok(html.indexOf('id="aiAutoTierSelect"') < html.indexOf('id="aiModelList"'), 'Auto-Tier dropdown must sit directly above model lock list');
  assert.match(html, /accept="[^"]*\.docx[^"]*\.xlsx/);
  assert.doesNotMatch(html, /id="previewMeta">Desktop</);

  const pc = await fs.readFile(path.join(ROOT, 'public/provider-center.js'), 'utf8');
  assert.doesNotMatch(pc, /id="pcAllowPaid"/);
  assert.doesNotMatch(pc, /id="pcAllowTrain"/);

  const appJs = await fs.readFile(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.doesNotMatch(appJs, /Desktop · Fullscreen/);
  assert.match(appJs, /setAutoTierFromPicker/);
  assert.match(appJs, /orchAutoToggle/);
  assert.match(appJs, /'approvedPlan',\s*'true'/);

  const fakeContainer = { hidden: true, innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  mountPlanView(fakeContainer, {
    mission: { id: 'm1', status: 'waiting_user', title: 'Test Plan', tasks: [{ id: 't1', title: 'Step 1', status: 'pending' }] },
  });
  assert.match(fakeContainer.innerHTML, /data-plan-action="toggle_auto"/);
});
