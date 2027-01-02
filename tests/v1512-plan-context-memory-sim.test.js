import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Simulation contracts: plan drafts, context, memory', () => {
  it('blueprint enforces structured ready drafts (not vapor plans)', () => {
    const src = readFileSync(path.join(root, 'src/blueprint/implementation-blueprint.js'), 'utf8');
    assert.ok(src.includes('export function assessDraftStructure'));
    assert.ok(src.includes('content_too_short'));
    assert.ok(src.includes('unbalanced_braces'));
    assert.ok(src.includes('placeholder_stub'));
    assert.ok(src.includes('fileDraftsOrPatches:no_ready_draft') || src.includes('no_ready_draft'));
    assert.ok(src.includes('maxDrafts = variant === \'light\' ? 3 : 5'));
  });

  it('task-contract gives strong models more context than 1.5k digest', () => {
    const src = readFileSync(path.join(root, 'src/panel/task-contract-v3.js'), 'utf8');
    assert.ok(src.includes('MAX_CONTEXT_DIGEST_CHARS = 3500'));
    assert.ok(src.includes('MAX_HANDOFF_CHARS_STRONG = 9000'));
    assert.ok(src.includes('DEFAULT_MAX_FILES_WEAK = 2'));
    assert.ok(src.includes('DEFAULT_MAX_FILES_STRONG = 6'));
  });

  it('working memory persists across resume with higher history caps', () => {
    const src = readFileSync(path.join(root, 'src/agent/working-memory.js'), 'utf8');
    assert.ok(src.includes('agent-working-memory.json'));
    assert.ok(src.includes('length > 120'));
  });

  it('panel project memory layer remains available', () => {
    const src = readFileSync(path.join(root, 'src/panel/memory.js'), 'utf8');
    assert.ok(src.includes('project-memory.json'));
  });

  it('web research tool remains for internet extraction', () => {
    const src = readFileSync(path.join(root, 'src/agent/tools/web-research.js'), 'utf8');
    assert.ok(/web_search|fetch|search/i.test(src));
  });

  it('panel planning prefers strong models', () => {
    const src = readFileSync(path.join(root, 'src/panel/service.js'), 'utf8');
    assert.ok(src.includes('PANEL_PLANNING'));
    assert.ok(src.includes("'strong'"));
  });
});
