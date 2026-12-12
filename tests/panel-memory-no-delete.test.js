import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';

test('Layer-1 conversation memory never deletes turns after 60+ messages, supports FTS5 retrieval & _general attach', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-mem-nodelete-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let createdProj = null;
  const projects = {
    list: () => (createdProj ? [createdProj] : []),
    get: (id) => (createdProj && createdProj.id === id ? createdProj : null),
    sourceDir: (slug) => path.join(dir, 'projects', slug),
    projectDir: (p) => path.join(dir, 'projects-meta', typeof p === 'string' ? p : p.slug),
    readMetadata: async () => null,
    saveMetadata: async () => {},
  };

  const mem = new PanelMemory({ db, cfg: { dataDir: dir }, projects });

  // Append 65 messages, with a unique searchable needle in turn #2
  for (let i = 1; i <= 65; i++) {
    const content = i === 2
      ? 'Important user requirement #2: include keyword alphaBetaUnique and CSV invoice export.'
      : `Turn #${i}: refine responsive card layout and bilingual toast notifications.`;
    mem.appendMessage(GENERAL_PROJECT_KEY, {
      role: i % 2 ? 'user' : 'assistant',
      content,
    });
  }

  // Zero DELETE invariant: all 65 rows must persist in panel_messages
  assert.equal(mem.getTotalMessageCount(GENERAL_PROJECT_KEY), 65);
  const allRows = mem.getMessages(GENERAL_PROJECT_KEY, 100, { includeArchived: true });
  assert.equal(allRows.length, 65);
  assert.ok(allRows.some((m) => m.archived === true), 'Older messages must be marked archived rather than deleted');

  // Active unarchived window remains compact & semanticSummary is populated
  const activeRows = mem.getMessages(GENERAL_PROJECT_KEY, 100, { includeArchived: false });
  assert.ok(activeRows.length < 30);
  const ws = mem.getWorkspace(GENERAL_PROJECT_KEY);
  assert.ok(ws.rollingSummary.length > 0);
  assert.ok(ws.uiState?.semanticSummary);

  // Archived turn #2 is still retrievable via FTS5/searchMessages
  const hits = mem.searchMessages(GENERAL_PROJECT_KEY, 'alphaBetaUnique', { limit: 5, includeArchived: true });
  assert.ok(hits.length >= 1, 'Search must recover turn #2 from archived storage');
  assert.match(hits[0].content, /alphaBetaUnique/);

  // attachGeneralToProject moves all 65 rows to the created project without deleting them
  createdProj = { id: 'p_invoice', slug: 'invoice-pro', name: 'Invoice Pro', status: 'ready' };
  await mem.attachGeneralToProject(createdProj);
  assert.equal(mem.getTotalMessageCount('p_invoice'), 65);
  assert.equal(mem.getTotalMessageCount(GENERAL_PROJECT_KEY), 0);

  const hitsAfterAttach = mem.searchMessages('p_invoice', 'alphaBetaUnique', { limit: 5, includeArchived: true });
  assert.ok(hitsAfterAttach.length >= 1);
});
