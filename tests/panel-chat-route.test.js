import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

test('Builder exposes /api/panel/chat using PanelService and AIGateway', async () => {
  const apiRoutes = await fs.readFile(new URL('../src/api/routes.js', import.meta.url), 'utf8');
  const panelRoutes = await fs.readFile(new URL('../src/panel/routes.js', import.meta.url), 'utf8');
  const panelService = await fs.readFile(new URL('../src/panel/service.js', import.meta.url), 'utf8');
  assert.match(apiRoutes, /registerPanelRoutes/);
  assert.match(panelRoutes, /\/api\/panel\/chat/);
  assert.match(panelService, /PANEL_CHAT/);
  assert.match(panelService, /this\.ai\.complete/);
});

test('UniversalAI client uses relative URLs, /api/panel/chat, /api/ai/chat fallback, and 90s timeout', async () => {
  const client = await fs.readFile(new URL('../public/ai-module/ai-module.js', import.meta.url), 'utf8');
  assert.match(client, /\/api\/panel\/chat/);
  assert.match(client, /return ''/);
  assert.match(client, /90000/);
  assert.match(client, /\/api\/ai\/chat/);
});

test('Panel knowledge stays short', async () => {
  const adapter = await fs.readFile(new URL('../src/lib/app-adapter.cjs', import.meta.url), 'utf8');
  const m = adapter.match(/knowledge:\s*`([\s\S]*?)`/);
  assert.ok(m);
  assert.ok(m[1].length < 900, `knowledge too long: ${m[1].length}`);
});
