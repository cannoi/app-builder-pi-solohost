import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_AGENT_TOOL_SCHEMA,
  BROWSER_AGENT_SYSTEM_PROMPT,
  normalizeBrowserAgentEvidence,
  createLlmCompleteFromAi,
} from '../../src/engineering/browser/browser-agent-integration.js';
import PANEL_SCHEMAS from '../../src/panel/tool-schemas.js';

describe('Browser agent App Builder integration', () => {
  it('tool schema is registered in Panel schemas', () => {
    const found = PANEL_SCHEMAS.find((s) => s.name === 'browser_agent');
    assert.ok(found);
    assert.deepEqual(found.parameters.required, ['url', 'mode', 'goal']);
  });

  it('exports package schema and prompt', () => {
    assert.equal(BROWSER_AGENT_TOOL_SCHEMA.name, 'browser_agent');
    assert.match(BROWSER_AGENT_SYSTEM_PROMPT, /verify-error/);
  });

  it('normalizeBrowserAgentEvidence maps structured errors', () => {
    const n = normalizeBrowserAgentEvidence({
      ok: false,
      pageErrors: ['ReferenceError: x is not defined'],
      consoleErrors: ['TypeError: boom'],
      failedRequests: [{ status: 500, url: 'http://localhost/api/x' }],
      screenshots: ['/tmp/a.png'],
    });
    assert.equal(n.status, 'failed');
    assert.ok(n.errors.some((e) => e.code === 'PAGE_ERROR'));
    assert.ok(n.errors.some((e) => e.code === 'HTTP_ERROR'));
    assert.equal(n.evidenceKind, 'browser_agent');
  });

  it('llm adapter returns null without AI', () => {
    assert.equal(createLlmCompleteFromAi(null), null);
  });
});
