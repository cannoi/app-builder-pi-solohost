import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { PanelMemory } from '../src/panel/memory.js';
import { PanelReadTools } from '../src/panel/tools.js';

test('PanelReadTools memory tools enforce workspace isolation and redact secrets across search and ADR writes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-mem-retrieval-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const projList = [
    { id: 'p_alpha', slug: 'alpha', name: 'Alpha', status: 'ready' },
    { id: 'p_beta', slug: 'beta', name: 'Beta', status: 'ready' },
  ];
  const projects = {
    list: () => projList,
    get: (id) => projList.find((p) => p.id === id) || null,
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'meta', typeof p === 'string' ? p : p.slug),
    readMetadata: async () => null,
    saveMetadata: async () => {},
  };

  const memory = new PanelMemory({ db, cfg: { dataDir: dir }, projects });
  const tools = new PanelReadTools({ projects, db, memory });

  // Seed secret-containing message in p_alpha & separate topic in p_beta
  memory.appendMessage('p_alpha', {
    role: 'user',
    content: 'Use pagination token AIzaSyFakeSecretToken1234567890abcdef and chartWidgetAlpha in dashboard.',
  });
  memory.appendMessage('p_beta', {
    role: 'user',
    content: 'Secret beta keyword betaOnlyNeedle for beta workspace.',
  });

  // 1. memory_search finds alpha turn and strips secret token
  const searchRes = await tools.run('memory_search', { projectId: 'p_alpha', query: 'chartWidgetAlpha' }, { boundProjectKey: 'p_alpha' });
  assert.ok(searchRes.matches.length >= 1);
  assert.doesNotMatch(JSON.stringify(searchRes), /AIzaSyFakeSecretToken/);

  // 2. Workspace isolation blocks cross-workspace search & open_topics read
  await assert.rejects(
    () => tools.run('memory_search', { projectId: 'p_beta', query: 'betaOnlyNeedle' }, { boundProjectKey: 'p_alpha' }),
    (err) => err.code === 'WORKSPACE_ISOLATION',
  );
  await assert.rejects(
    () => tools.run('memory_open_topics', { projectId: 'p_beta' }, { boundProjectKey: 'p_alpha' }),
    (err) => err.code === 'WORKSPACE_ISOLATION',
  );

  // 3. memory_upsert_decision records redacted ADR into Project Memory
  const adrRes = await tools.run(
    'memory_upsert_decision',
    {
      projectId: 'p_alpha',
      topic: 'Auth header format',
      decision: 'Use cookie session instead of Authorization: Bearer sk-live1234567890secretkey',
      status: 'approved',
    },
    { boundProjectKey: 'p_alpha' },
  );
  assert.equal(adrRes.ok, true);
  const pMem = memory.getProjectMemory('p_alpha');
  assert.ok(pMem.decisions.length >= 1);
  assert.doesNotMatch(JSON.stringify(pMem), /sk-live1234567890secretkey/);

  // 4. preferences_set and preferences_get persist explicit user preferences
  const setRes = await tools.run(
    'preferences_set',
    { patch: { featurePrefs: ['CSV Export', 'Dark Mode'] } },
    { boundProjectKey: 'p_alpha' },
  );
  assert.equal(setRes.ok, true);
  const getRes = await tools.run('preferences_get', {}, { boundProjectKey: 'p_alpha' });
  assert.ok(getRes.preferences.featurePrefs.includes('CSV Export'));
});
