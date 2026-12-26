import test from 'node:test';
import assert from 'node:assert/strict';
import { PanelReadTools } from '../src/panel/tools.js';
import { PANEL_READ_TOOL_SCHEMAS } from '../src/panel/tool-schemas.js';
import { MAX_INSPECT_TOOL_CALLS, MAX_INSPECT_FILES, MAX_READ_LINES, MAX_SNAPSHOT_CHARS } from '../src/panel/template-inspector.js';

test('AI Panel Web Research & Extended Limits: schemas, execution, and elevated inspection caps', async () => {
  // 1. Verify tool schemas expose web_search and web_read
  const searchSchema = PANEL_READ_TOOL_SCHEMAS.find((s) => s.name === 'web_search');
  const readSchema = PANEL_READ_TOOL_SCHEMAS.find((s) => s.name === 'web_read');
  assert.ok(searchSchema, 'web_search schema must be present');
  assert.ok(readSchema, 'web_read schema must be present');
  assert.equal(searchSchema.parameters.required[0], 'query');
  assert.equal(readSchema.parameters.required[0], 'url');

  // 2. Verify elevated template inspector limits
  assert.ok(MAX_INSPECT_TOOL_CALLS >= 10, 'MAX_INSPECT_TOOL_CALLS should be >= 10');
  assert.ok(MAX_INSPECT_FILES >= 1000, 'MAX_INSPECT_FILES should be >= 1000');
  assert.ok(MAX_READ_LINES >= 300, 'MAX_READ_LINES should be >= 300');
  assert.ok(MAX_SNAPSHOT_CHARS >= 20000, 'MAX_SNAPSHOT_CHARS should be >= 20000');

  // 3. Verify PanelReadTools executes web_search safely
  const tools = new PanelReadTools({ projects: { list: () => [], get: () => null } });
  const searchRes = await tools.run('web_search', { query: 'sqlite express tutorial', limit: 2 });
  assert.equal(searchRes.tool, 'web_search');
  assert.ok('ok' in searchRes);
  assert.ok('fenced' in searchRes);

  // 4. Verify PanelReadTools blocks private/loopback URLs on web_read
  const blockedLocal = await tools.run('web_read', { url: 'http://127.0.0.1:8080/secret' });
  assert.equal(blockedLocal.ok, false);
  assert.equal(blockedLocal.code, 'BLOCKED_LOCAL_URL');
});
