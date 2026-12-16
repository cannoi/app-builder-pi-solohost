import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAction, planNextAction, BROWSER_AGENT_TOOL_SCHEMA } from '../src/index.js';

test('normalizeAction maps aliases and blocks invalid actions', () => {
  assert.deepEqual(normalizeAction({ type: 'goto', url: 'http://localhost:3000' }), {
    type: 'navigate',
    url: 'http://localhost:3000'
  });
  assert.equal(normalizeAction({ type: 'unknown_op' }).type, 'fail');
});

test('planNextAction parses model JSON safely', async () => {
  const res = await planNextAction({
    llmComplete: async () => '{"thought":"Click submit","action":{"type":"click","selector":"#submit"}}',
    goal: 'Submit form',
    url: 'http://localhost:3000',
    observation: { title: 'Test', visibleTextSnippet: 'Hello' }
  });
  assert.equal(res.action.type, 'click');
  assert.equal(res.action.selector, '#submit');
});

test('tool schema exposes required fields for App Builder', () => {
  assert.equal(BROWSER_AGENT_TOOL_SCHEMA.name, 'browser_agent');
  assert.deepEqual(BROWSER_AGENT_TOOL_SCHEMA.parameters.required, ['url', 'mode', 'goal']);
});
