import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const app = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const panel = fs.readFileSync(new URL('../public/ai-panel.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

test('New app chat is handed to the AI Panel before any direct build call', () => {
  const send = app.slice(app.indexOf('async function sendMessage()'), app.indexOf('async function downloadZip'));
  const handoff = send.indexOf('pafPanelHandoff');
  const direct = send.indexOf("'/api/chat'");
  assert.ok(handoff > 0 && direct > 0 && handoff < direct, 'hand-off must run before the legacy /api/chat call');
  assert.match(send, /!state\.projectId/);
});

test('AI Panel exposes the hand-off: opens New-app workspace, files go to intake, text goes to discovery chat', () => {
  assert.match(panel, /window\.pafPanelHandoff\s*=/);
  assert.match(panel, /targetKey: '_general'/);
  assert.match(panel, /runIntakeAnalysis\(null\)/);
  assert.ok(!/makePlan: looksLikeRequest/.test(panel), 'first message must not auto-plan');
  assert.match(panel, /panel-discovery/);
});

test('cache-busting versions were bumped so browsers load the new scripts', () => {
  const ver = (html.match(/app\.js\?v=(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
  assert.equal(ver.length, 3, 'app.js must carry a version query');
  assert.ok(ver[0] > 1 || ver[1] > 14 || (ver[1] === 14 && ver[2] >= 4), 'cache-bust must be >= 1.14.4');
  assert.match(html, /ai-panel\.js\?v=1\.\d+\.\d+/);
});
