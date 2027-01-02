/**
 * Deterministic AI-loop simulation (no paid API).
 * Proves: CREATE tools include eyes/hands; verify-before-finish; TaskOutcome gates false success.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTaskOutcome, isProductAccepted } from '../src/agent/task-outcome.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadProfiles() {
  const schemas = readFileSync(path.join(root, 'src/agent/tool-schemas.js'), 'utf8');
  const createMatch = schemas.match(/CREATE_PROFILE_TOOL_NAMES = Object\.freeze\(\[([\s\S]*?)\]\)/);
  const editMatch = schemas.match(/EDIT_PROFILE_TOOL_NAMES = Object\.freeze\(\[([\s\S]*?)\]\)/);
  const parse = (block) => [...block.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  return {
    create: new Set(parse(createMatch[1])),
    edit: new Set(parse(editMatch[1])),
    schemas,
  };
}

/** Simulated tool router the model would see */
function createSimHarness(profileTools) {
  const files = new Map();
  const calls = [];
  return {
    files,
    calls,
    async call(name, args = {}) {
      calls.push({ name, args });
      if (!profileTools.has(name) && name !== 'finish') {
        return { ok: false, error: `Tool not available in profile: ${name}` };
      }
      if (name === 'write_file') {
        files.set(args.path, args.content || '');
        return { ok: true, path: args.path, changed: true };
      }
      if (name === 'list_files') {
        return { ok: true, files: [...files.keys()] };
      }
      if (name === 'start_preview') {
        return { ok: true, port: 39201, url: 'http://127.0.0.1:39201/' };
      }
      if (name === 'preview_status') {
        return { ok: true, running: true, port: 39201 };
      }
      if (name === 'preview_request') {
        // Simulate hang bug fixed: always structured response
        if (args.multipart && String(args.multipart.fileName || '').endsWith('.txt')) {
          return {
            ok: false,
            httpStatus: 400,
            code: 'INVALID_MIME',
            bodySnippet: JSON.stringify({ ok: false, error: { code: 'INVALID_MIME', message: 'not an image' } }),
          };
        }
        if (args.path === '/api/photos' && args.method === 'POST' && args.multipart) {
          files.set('data/photos.json', '[{"id":1}]');
          return { ok: true, httpStatus: 201, bodySnippet: '{"ok":true}' };
        }
        if (args.path === '/api/photos' && (!args.method || args.method === 'GET')) {
          const has = files.has('data/photos.json');
          return { ok: has, httpStatus: has ? 200 : 404, bodySnippet: has ? '{"count":1}' : '{"count":0}' };
        }
        if (args.path === '/api/hang') {
          return { ok: false, code: 'NO_RESPONSE', error: 'Preview did not respond within 8000ms' };
        }
        return { ok: true, httpStatus: 200, bodySnippet: 'ok' };
      }
      if (name === 'finish') {
        return { ok: true, finished: true };
      }
      return { ok: true };
    },
  };
}

/** Simulated CREATE gallery mission policy */
async function simulateGalleryCreate(harness) {
  const steps = [];
  steps.push(await harness.call('write_file', {
    path: 'public/index.html',
    content: '<html><body><h1>Gallery</h1></body></html>',
  }));
  steps.push(await harness.call('write_file', {
    path: 'src/server.js',
    content: '// upload route returns JSON errors\n',
  }));
  steps.push(await harness.call('start_preview', {}));
  steps.push(await harness.call('preview_request', {
    path: '/api/photos',
    method: 'POST',
    multipart: {
      fieldName: 'file',
      fileName: 'a.png',
      contentBase64: Buffer.from([137, 80, 78, 71]).toString('base64'),
      contentType: 'image/png',
    },
  }));
  steps.push(await harness.call('preview_request', {
    path: '/api/photos',
    method: 'POST',
    multipart: { fileName: 'x.txt', contentBase64: 'eA==', contentType: 'text/plain' },
  }));
  steps.push(await harness.call('preview_request', { path: '/api/photos', method: 'GET' }));
  steps.push(await harness.call('finish', { summary: 'gallery ready' }));

  const uploadOk = steps[3].ok === true && steps[3].httpStatus === 201;
  const rejectOk = steps[4].ok === false && steps[4].httpStatus === 400;
  const listOk = steps[5].ok === true;
  const checks = [
    { name: 'upload_valid', status: uploadOk ? 'pass' : 'fail', evidence: JSON.stringify(steps[3]) },
    { name: 'reject_invalid_mime', status: rejectOk ? 'pass' : 'fail', evidence: JSON.stringify(steps[4]) },
    { name: 'list_photos', status: listOk ? 'pass' : 'fail', evidence: JSON.stringify(steps[5]) },
  ];
  const outcome = buildTaskOutcome({
    writes: 2,
    complete: true,
    checks,
    promotedFiles: uploadOk && rejectOk && listOk ? ['public/index.html', 'src/server.js'] : [],
    draftOnlyFiles: uploadOk && rejectOk && listOk ? [] : ['public/index.html', 'src/server.js'],
    blockedReason: uploadOk && rejectOk && listOk ? null : 'Acceptance checks failed',
  });
  return { steps, outcome, calls: harness.calls.map((c) => c.name) };
}

test('simulation: CREATE profile exposes verify tools (start_preview + preview_request)', () => {
  const { create } = loadProfiles();
  assert.ok(create.has('start_preview'));
  assert.ok(create.has('preview_request'));
  assert.ok(create.has('preview_status'));
  assert.ok(create.has('write_file'));
  assert.ok(create.has('run_command'));
});

test('simulation: model cannot finish gallery as success without verify evidence', async () => {
  const { create } = loadProfiles();
  const harness = createSimHarness(create);
  // Bad agent: only writes, finishes — no preview_request
  await harness.call('write_file', { path: 'public/index.html', content: 'x' });
  await harness.call('finish', {});
  const outcome = buildTaskOutcome({
    writes: 1,
    complete: true,
    checks: [{ name: 'upload_valid', status: 'unverified' }],
    promotedFiles: ['public/index.html'],
  });
  assert.equal(outcome.complete, false);
  assert.equal(isProductAccepted(outcome), false);
});

test('simulation: full gallery verify loop passes TaskOutcome', async () => {
  const { create } = loadProfiles();
  const harness = createSimHarness(create);
  const { outcome, calls } = await simulateGalleryCreate(harness);
  assert.ok(calls.includes('preview_request'));
  assert.ok(calls.includes('start_preview'));
  assert.equal(outcome.verification, 'verified');
  assert.equal(outcome.complete, true);
  assert.equal(isProductAccepted(outcome), true);
});

test('simulation: NO_RESPONSE is structured failure not hang', async () => {
  const { create } = loadProfiles();
  const harness = createSimHarness(create);
  const r = await harness.call('preview_request', { path: '/api/hang', method: 'GET' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_RESPONSE');
});

test('simulation: invalid tool outside profile is rejected', async () => {
  const { create } = loadProfiles();
  const harness = createSimHarness(create);
  const r = await harness.call('browser_click', { selector: '#x' });
  assert.equal(r.ok, false);
});

test('source: task-sandbox attaches taskOutcome on discard path', () => {
  const src = readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(src, /attachTaskOutcome/);
  assert.match(src, /buildTaskOutcome/);
  assert.match(src, /taskOutcome/);
});

test('source: start_preview dispatched in intel tools', () => {
  const src = readFileSync(path.join(root, 'src/agent/tools/project-intel-tools.js'), 'utf8');
  assert.match(src, /runStartPreview/);
  assert.match(src, /start_preview/);
});
