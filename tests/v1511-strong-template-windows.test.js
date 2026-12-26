import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('v1.51.1 strong model + template survey + windows launcher', () => {
  it('hub expands weak-only gemini lists for strong tasks', () => {
    const hub = readFileSync(path.join(root, 'src/ai/hub/hub.js'), 'utf8');
    assert.ok(hub.includes('_promotedFromWeakOnly') || hub.includes('promotedFromWeakOnly'));
    assert.ok(hub.includes('flash-lite'));
    assert.ok(hub.includes('enforceStrongModel'));
  });

  it('template inspector surveys more files by default', () => {
    const ti = readFileSync(path.join(root, 'src/panel/template-inspector.js'), 'utf8');
    assert.ok(ti.includes('MAX_INSPECT_FILES = 1200'));
    assert.ok(ti.includes('|| 400)'));
    assert.ok(ti.includes('slice(0, 16)'));
  });

  it('Windows launcher is ASCII-safe PowerShell', () => {
    const ps1 = readFileSync(path.join(root, 'start-windows.ps1'), 'utf8');
    assert.ok(ps1.includes('#Requires -Version 5.1'));
    assert.ok(ps1.includes('Find-OllamaExe') || ps1.includes('ollama'));
    assert.ok(ps1.includes('node src/server.js'));
    // no UTF-8 mojibake markers from prior broken builds
    assert.equal(ps1.includes('\ufffd'), false);
  });

  it('panel planning still prefers strong tier', () => {
    const svc = readFileSync(path.join(root, 'src/panel/service.js'), 'utf8');
    assert.ok(svc.includes("PANEL_PLANNING"));
    assert.ok(svc.includes("'strong'") || svc.includes('"strong"'));
  });
});
