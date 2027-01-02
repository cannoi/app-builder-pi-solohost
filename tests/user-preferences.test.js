import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/http.js';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { registerPanelRoutes } from '../src/panel/routes.js';

test('Tier-3 User Preferences: strict provenance, sensitive field rejection, repeatCount >= 3 promotion, opt-out toggle & HTTP reset', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-prefs-'));
  const db = openDb(dir);
  const projects = {
    list: () => [{ id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' }],
    get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' } : null),
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'meta', typeof p === 'string' ? p : p.slug),
    readMetadata: async () => null,
    saveMetadata: async () => {},
  };
  const panel = new PanelService({ cfg: { dataDir: dir }, db, ai: { status: () => ({ configured: false }) }, projects });
  const app = createApp();
  registerPanelRoutes(app, panel);
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 1. Single-turn unconfirmed speculation is rejected cleanly
  const unconfirmed = panel.memory.setUserPreferences(
    { featurePrefs: ['Auto-telemetry'] },
    { source: 'inferred', confirmed: false, repeatCount: 1 },
  );
  assert.equal(unconfirmed.saved, false);
  assert.equal(unconfirmed.reason, 'PREFERENCE_REQUIRES_CONFIRMATION_OR_REPETITION');

  // 2. Sensitive keys & choices are stripped / blocked
  panel.memory.setUserPreferences(
    { featurePrefs: ['Keyboard shortcuts'], apiKey: 'sk-should-drop', password: '123', religion: 'x' },
    { source: 'explicit', confirmed: true },
  );
  panel.memory.recordPreferenceChoice({ choice: 'Store password in plain text', accepted: true, confirmed: true });
  const curPrefs = panel.memory.getUserPreferences();
  assert.equal(curPrefs.apiKey, undefined);
  assert.equal(curPrefs.password, undefined);
  assert.equal(curPrefs.religion, undefined);
  assert.ok(curPrefs.featurePrefs.includes('Keyboard shortcuts'));

  // 3. Repeated choice only promotes into featurePrefs once repeatCount reaches 3
  panel.memory.recordPreferenceChoice({ choice: 'Dark Mode Toggle', category: 'feature', accepted: true, confirmed: false });
  assert.equal(panel.memory.getUserPreferences().featurePrefs.includes('Dark Mode Toggle'), false);
  panel.memory.recordPreferenceChoice({ choice: 'Dark Mode Toggle', category: 'feature', accepted: true, confirmed: false });
  assert.equal(panel.memory.getUserPreferences().featurePrefs.includes('Dark Mode Toggle'), false);
  panel.memory.recordPreferenceChoice({ choice: 'Dark Mode Toggle', category: 'feature', accepted: true, confirmed: false });
  assert.equal(panel.memory.getUserPreferences().featurePrefs.includes('Dark Mode Toggle'), true);

  // 4. Enabled = false opt-out omits preference notice from assembled context
  panel.memory.setUserPreferences({ enabled: false }, { source: 'explicit', confirmed: true });
  const ctxOptOut = panel.memory.buildTokenBudgetedContext('p1');
  assert.equal(ctxOptOut.userPreferences, null);
  assert.equal(ctxOptOut.preferenceNotice, null);

  // 5. PUT enable + DELETE /api/panel/preferences resets preferences cleanly
  const putRes = await fetch(`${base}/api/panel/preferences`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, explanationTone: 'concise' }),
  }).then((r) => r.json());
  assert.equal(putRes.ok, true);
  assert.equal(putRes.preferences.explanationTone, 'concise');

  const delRes = await fetch(`${base}/api/panel/preferences`, { method: 'DELETE' }).then((r) => r.json());
  assert.equal(delRes.ok, true);
  assert.equal(delRes.cleared, true);
  assert.equal(delRes.preferences.explanationTone, '');
  assert.deepEqual(delRes.preferences.featurePrefs, []);
});
