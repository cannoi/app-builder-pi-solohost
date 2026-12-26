import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectEscalationTier } from '../src/panel/engine-router.js';
import { modelTier as resolveHubModelTier } from '../src/ai/hub/model-strength.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { buildImplementationBlueprint, assessDraftStructure } from '../src/blueprint/implementation-blueprint.js';
import { applyVerifiedBlueprintDrafts, computeSha256_16 } from '../src/agent/blueprint-reuse.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { saveWorkingMemory, loadWorkingMemory } from '../src/agent/working-memory.js';

describe('v1.51.5 strong-model repair escalation & P0/P1 behavioral checks', () => {
  it('weak model (resolved from real modelTier) escalates to strong L2 tool-calling', () => {
    const tier = resolveHubModelTier('gemini-3.1-flash-lite-preview');
    assert.equal(tier, 'C');
    const plan = selectEscalationTier({
      engineMode: 'hybrid',
      attempt: 2,
      modelTier: tier,
      microFixCount: 0,
      maxMicroFixPerTask: 2,
    });
    assert.equal(plan.tier, 'L2');
    assert.equal(plan.preferStrongModel, true);
    assert.equal(plan.lockModel, false);
    assert.equal(plan.expandWorkspace, true);
    assert.ok(['agent-tool-calling', 'micro-fix'].includes(plan.path));
  });

  it('micro-fix cap still stops at L3', () => {
    const plan = selectEscalationTier({
      engineMode: 'hybrid',
      attempt: 5,
      modelTier: 'C',
      microFixCount: 2,
      maxMicroFixPerTask: 2,
    });
    assert.equal(plan.tier, 'L3');
  });

  it('runNativeToolLoop executes cleanly and forwards preferredTier to ai.complete', async () => {
    const seenTiers = [];
    const ai = {
      async complete(req) {
        seenTiers.push(req.preferredTier);
        return {
          text: '',
          toolCalls: [{ id: 'tc1', name: 'finish', args: { summary: 'done' } }],
          provider: 'mock',
          model: 'mock-strong',
        };
      },
    };
    const res = await runNativeToolLoop({
      ai,
      executeTools: async () => [{ ok: true }],
      prompt: 'test repair',
      allowWrite: false,
      preferredTier: 'strong',
      limits: { maxIterations: 2, maxToolCalls: 4 },
    });
    assert.equal(res.stopReason, 'finish');
    assert.deepEqual(seenTiers, ['strong']);
  });

  it('assessDraftStructure accepts draftSnippetOrContent produced by buildImplementationBlueprint', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bp-draft-'));
    try {
      await mkdir(path.join(dir, 'src'), { recursive: true });
      const content = 'import http from "node:http";\nconst server = http.createServer((req, res) => { res.end("ok"); });\nserver.listen(process.env.PORT || 3000, "0.0.0.0");\n';
      const bp = await buildImplementationBlueprint({
        scenario: 'CREATE',
        goal: 'Create a simple HTTP app',
        sourceDir: dir,
        isNewApp: true,
        aiDrafts: [{ path: 'src/server.js', content, reason: 'Entry server' }],
      });
      const draft = bp.fileDraftsOrPatches.find((d) => d.path === 'src/server.js');
      assert.ok(draft, 'Expected src/server.js draft');
      assert.ok(draft.draftSnippetOrContent, 'Expected draftSnippetOrContent field');
      const check = assessDraftStructure(draft);
      assert.equal(check.ok, true, `Unexpected structure issues: ${check.issues.join(', ')}`);
      assert.equal(check.ready, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('applyVerifiedBlueprintDrafts applies patch_anchor search/replace drafts safely', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'bp-patch-'));
    try {
      await mkdir(path.join(dir, 'src'), { recursive: true });
      const filePath = path.join(dir, 'src/app.js');
      const initial = 'export function greet() {\n  return "old";\n}\n';
      await writeFile(filePath, initial, 'utf8');
      const res = await applyVerifiedBlueprintDrafts({
        sourceDir: dir,
        readyDrafts: [{
          path: 'src/app.js',
          mode: 'patch_anchor',
          search: 'return "old";',
          replace: 'return "new";',
        }],
      });
      assert.equal(res.ok, true, JSON.stringify(res.errors));
      assert.deepEqual(res.appliedFiles, ['src/app.js']);
      const updated = await readFile(filePath, 'utf8');
      assert.ok(updated.includes('return "new";'));
      assert.equal(res.fileHashes['src/app.js'], computeSha256_16(updated));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('AIProviderHub promotes strong Gemini candidates for PANEL_PLANNING even with includeFallbacks=false and weak preferredModels', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'hub-promote-'));
    try {
      const mem = new Map();
      const db = {
        setting: (k, def) => (mem.has(k) ? mem.get(k) : def),
        setSetting: (k, v) => mem.set(k, v),
      };
      const hub = new AIProviderHub({
        cfg: { dataDir: dir, ai: {} },
        db,
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });
      hub.upsertConnection({
        provider: 'gemini',
        apiKey: 'AIzaTestDummyKeyForUnitTest123456',
        models: [{ id: 'gemini-3.1-flash-lite-preview', verified: true }],
      });
      hub.setRouting({ preferredModels: ['gemini:gemini-3.1-flash-lite-preview'] });
      const cands = hub.candidates('PANEL_PLANNING', '', { includeFallbacks: false, preferredTier: 'strong' });
      assert.ok(cands.length > 0, 'Expected promoted strong candidates instead of empty list');
      assert.ok(cands.every((c) => !String(c.model).includes('flash-lite')), `Unexpected weak candidate: ${cands.map((c) => c.model).join(', ')}`);
      assert.equal(cands[0].conn.provider, 'gemini');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('working memory preserves prior decisions across saves when merged', async () => {
    const store = new Map();
    const projects = {
      async readMetadata(_p, k, def = null) { return store.has(k) ? store.get(k) : def; },
      async saveMetadata(_p, k, v) { store.set(k, v); },
    };
    const proj = { id: 'p1' };
    await saveWorkingMemory(projects, proj, {
      goal: 'Build app',
      decisions: [{ at: 't0', type: 'prior_choice', note: 'sqlite' }],
    });
    const prev = await loadWorkingMemory(projects, proj);
    await saveWorkingMemory(projects, proj, {
      goal: 'Build app',
      decisions: [...(prev.decisions || []), { at: 't1', type: 'mission_approved', planHash: 'abc' }],
    });
    const after = await loadWorkingMemory(projects, proj);
    assert.equal(after.decisions.length, 2);
    assert.equal(after.decisions[0].type, 'prior_choice');
    assert.equal(after.decisions[1].type, 'mission_approved');
  });
});
