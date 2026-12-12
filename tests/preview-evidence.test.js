import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  MAX_EVIDENCE_LINES,
  MAX_EVIDENCE_BYTES,
  MAX_BROWSER_CHECKS,
  MAX_EVIDENCE_TOKENS,
  createPreviewEvidenceRecorder,
  readPreviewEvidence,
  filterPreviewLogs,
  saveBrowserCheckReport,
  readBrowserChecks,
  extractSourceLocations,
  buildUntrustedEvidenceBundle,
} from '../src/runtime/preview-evidence.js';

async function makeTempProjectDirs() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-prev-ev-'));
  const sourceDir = path.join(root, 'source');
  const metadataDir = path.join(root, 'metadata');
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.mkdir(metadataDir, { recursive: true });
  return { root, sourceDir, metadataDir };
}

test('preview-evidence ring buffer keeps <=300 lines, scrubs secrets, and rotates 1 previous epoch', async () => {
  const { root, sourceDir, metadataDir } = await makeTempProjectDirs();
  try {
    const rec = createPreviewEvidenceRecorder({ metadataDir, sourceDir, projectSlug: 'demo-app' });
    await rec.beginEpoch({ port: 4100, runtimeId: 'rt-1' });

    for (let i = 1; i <= 340; i++) {
      const levelPart = i === 339 ? 'Authorization: Bearer super_secret_token_9999999999' : `line ${i}`;
      rec.recordLine(`boot info ${levelPart} sk-proj-abcdefghijklmnopqrstuvwxyz1234`, 'stdout');
    }
    rec.recordLine(`ReferenceError: toggleDarkMode is not defined at ${sourceDir}/public/app.js:120:11`, 'stderr');
    rec.recordLine(`ReferenceError: toggleDarkMode is not defined at ${sourceDir}/public/app.js:120:11`, 'stderr');

    await rec.endEpoch({ exitCode: 0 });
    const persisted = await readPreviewEvidence(metadataDir);

    assert.ok(persisted.epoch, 'active epoch must be persisted');
    assert.ok(persisted.epoch.lines.length <= MAX_EVIDENCE_LINES, `expected <=${MAX_EVIDENCE_LINES} lines, got ${persisted.epoch.lines.length}`);
    assert.equal(persisted.epoch.port, 4100);

    const joined = persisted.epoch.lines.map((l) => l.text).join('\n');
    assert.doesNotMatch(joined, /super_secret_token_9999999999/, 'Bearer secret must be redacted');
    assert.doesNotMatch(joined, /sk-proj-abcdefghijklmnopqrstuvwxyz1234/, 'API key must be redacted');

    assert.ok(persisted.epoch.topErrors.length >= 1, 'topErrors must record fingerprinted errors');
    const top = persisted.epoch.topErrors[0];
    assert.equal(top.count, 2);
    assert.equal(top.location, 'public/app.js:120');
    assert.ok(top.firstSeen);

    // Start epoch 2 and verify only 1 previousEpoch is kept
    await rec.beginEpoch({ port: 4101, runtimeId: 'rt-2' });
    rec.recordLine('epoch 2 started', 'stdout');
    await rec.beginEpoch({ port: 4102, runtimeId: 'rt-3' });
    await rec.flush();

    const afterRotate = await readPreviewEvidence(metadataDir);
    assert.equal(afterRotate.epoch.epochNumber, 3);
    assert.equal(afterRotate.previousEpoch.epochNumber, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('preview-evidence atomic persistence stays <= 256 KB under large lines', async () => {
  const { root, sourceDir, metadataDir } = await makeTempProjectDirs();
  try {
    const rec = createPreviewEvidenceRecorder({ metadataDir, sourceDir, projectSlug: 'heavy-app' });
    await rec.beginEpoch({ port: 4110 });
    const bigChunk = 'X'.repeat(980);
    for (let i = 0; i < 300; i++) {
      rec.recordLine(`${i}:${bigChunk}`, 'stdout');
    }
    await rec.beginEpoch({ port: 4111 });
    for (let i = 0; i < 300; i++) {
      rec.recordLine(`${i}:${bigChunk}`, 'stdout');
    }
    await rec.flush();

    const stat = await fs.stat(path.join(metadataDir, 'preview-evidence.json'));
    assert.ok(stat.size <= MAX_EVIDENCE_BYTES, `evidence file size ${stat.size} exceeded ${MAX_EVIDENCE_BYTES}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('extractSourceLocations strips sourceDir prefix and skips node_modules/node internal frames', () => {
  const hits = extractSourceLocations(
    'at Object.<anonymous> (/tmp/proj/source/src/server.js:42:5) at node:internal/modules:10:1 at /tmp/proj/source/node_modules/pkg/index.js:9:2',
    '/tmp/proj/source'
  );
  assert.deepEqual(hits, [{ file: 'src/server.js', line: 42, column: 5 }]);
});

test('saveBrowserCheckReport keeps <=5 reports, validates 4-level verdicts, and scrubs secrets', async () => {
  const { root, metadataDir } = await makeTempProjectDirs();
  try {
    const verdicts = ['VERIFIED_UI', 'VERIFIED_HTTP', 'NOT_VERIFIED', 'FAILED', 'VERIFIED_UI', 'VERIFIED_HTTP'];
    for (let i = 0; i < verdicts.length; i++) {
      await saveBrowserCheckReport({
        metadataDir,
        report: {
          url: `http://127.0.0.1:4200/?step=${i}`,
          verdict: verdicts[i],
          reason: `Check ${i} Bearer abcdefghijklmnopqrstuvwxyz12345`,
          steps: [{ step: 1, kind: 'click', selector: '#btn', ok: true, durationMs: 12 }],
          consoleErrors: [`err-${i} sk-1234567890abcdefghijklmnop`],
          screenshots: ['artifacts/ui-1.png'],
        },
      });
    }
    const { checks, latest, totalStored } = await readBrowserChecks({ metadataDir, last: 5 });
    assert.equal(totalStored, MAX_BROWSER_CHECKS);
    assert.equal(checks.length, MAX_BROWSER_CHECKS);
    assert.equal(latest.verdict, 'VERIFIED_HTTP');
    assert.doesNotMatch(latest.reason, /abcdefghijklmnopqrstuvwxyz12345/);
    assert.doesNotMatch(latest.consoleErrors[0], /sk-1234567890abcdefghijklmnop/);

    // Invalid verdict coerces safely to NOT_VERIFIED
    const coerced = await saveBrowserCheckReport({
      metadataDir,
      report: { url: 'http://127.0.0.1:4200/', verdict: 'BOGUS_STATUS' },
    });
    assert.equal(coerced.verdict, 'NOT_VERIFIED');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('buildUntrustedEvidenceBundle fences output in <<<UNTRUSTED_DATA>>> and caps <= 2500 tokens', () => {
  const hugeLines = Array.from({ length: 120 }, (_, i) => ({
    ts: '2026-01-01T00:00:00.000Z',
    level: 'info',
    text: `row ${i} ${'data_'.repeat(30)}`,
  }));
  const bundle = buildUntrustedEvidenceBundle('preview_logs', { lines: hugeLines });
  assert.match(bundle.fenced, /<<<UNTRUSTED_DATA label="preview_logs">>>/);
  assert.match(bundle.fenced, /<<<END_UNTRUSTED_DATA\b/);
  assert.equal(bundle.truncated, true);
  assert.ok(bundle.approxTokens <= MAX_EVIDENCE_TOKENS, `approxTokens=${bundle.approxTokens} exceeded ${MAX_EVIDENCE_TOKENS}`);

  const ev = { epoch: { id: 'e1', epochNumber: 1, lines: hugeLines.slice(0, 5), topErrors: [] } };
  const f = filterPreviewLogs(ev, { tail: 2 });
  assert.equal(f.lines.length, 2);
});
