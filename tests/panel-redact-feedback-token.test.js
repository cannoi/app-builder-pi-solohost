import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { redactText } from '../src/panel/redact.js';

test('Panel redacts feedback tokens, SHFH/cannoi tokens, and API secrets in prompts, replies, and mission events without touching Feedback Hub', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-redact-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Synthetic secret/token strings (no real credentials)
  const synCannoi = 'cannoi_synthetic_99887766';
  const synHub = 'SHFH-TEST-11223344';
  const synBearer = 'Bearer tok_synthetic_bearer_5566';
  const synApi = 'sk-synthetic1234567890abcdef';

  const red = redactText(`tokens: ${synCannoi} ${synHub} ${synBearer} ${synApi}`);
  assert.doesNotMatch(red, /cannoi_synthetic_99887766/);
  assert.doesNotMatch(red, /SHFH-TEST-11223344/);
  assert.doesNotMatch(red, /tok_synthetic_bearer_5566/);
  assert.doesNotMatch(red, /sk-synthetic1234567890abcdef/);

  let seenPrompt = '';
  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete({ prompt }) {
      seenPrompt = prompt;
      return { text: `Echo should redact ${synCannoi} and ${synHub}`, provider: 'gemini', model: 'm1' };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai });
  const res = await svc.handleChat({ message: `Please check token ${synCannoi} and ${synHub}` });
  assert.doesNotMatch(seenPrompt, /cannoi_synthetic_99887766/);
  assert.doesNotMatch(res.body.reply, /cannoi_synthetic_99887766/);
  assert.doesNotMatch(res.body.reply, /SHFH-TEST-11223344/);

  const mission = await svc.createMission({
    goal: `Fix feedback using ${synCannoi}`,
    tasks: [{ id: 't1', title: `Check ${synHub}`, goal: 'Inspect config' }],
  });
  svc.store.recordEvent(mission.id, 't1', 'info', `Event leak guard ${synCannoi} ${synApi}`);
  const refreshed = svc.store.getMission(mission.id);
  const serialized = JSON.stringify(refreshed);
  assert.doesNotMatch(serialized, /cannoi_synthetic_99887766/);
  assert.doesNotMatch(serialized, /SHFH-TEST-11223344/);
  assert.doesNotMatch(serialized, /sk-synthetic1234567890abcdef/);
});
