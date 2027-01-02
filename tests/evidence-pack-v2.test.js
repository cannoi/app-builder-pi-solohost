import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { enrichEvidencePackV2, verifyEvidencePackHashes } from '../src/panel/evidence-pack.js';
import { requestImprovePatch } from '../src/jobs/improve-ai-cycle.js';

test('Evidence Pack v2 enriches <=40L excerpts, contentHash, anchor, changeType, mayRead, verifies hashes, and tracks outsidePackReads', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-epv2-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'ep-demo', version: '1.0.0' }), 'utf8');
  await fs.writeFile(path.join(dir, 'server.js'), 'console.log("server");\n', 'utf8');
  await fs.writeFile(path.join(dir, 'public', 'other.js'), 'export const helper = true;\n', 'utf8');

  const lines = [];
  for (let i = 1; i <= 120; i++) {
    if (i === 55) lines.push('function applyThemeColor() { return "old"; }');
    else lines.push(`// line ${i}`);
  }
  await fs.writeFile(path.join(dir, 'public', 'app.js'), lines.join('\n') + '\n', 'utf8');

  const pack = await enrichEvidencePackV2({
    sourceDir: dir,
    goal: 'Fix applyThemeColor in public/app.js',
    rootCauseHypothesis: 'applyThemeColor returns old value',
    evidencePack: {
      targets: [{ path: 'public/app.js', lines: '50-115' }], // > 40 lines requested -> bounded to <= 40 lines
    },
    recon: { knownFiles: ['package.json', 'server.js', 'public/app.js', 'public/other.js'] },
  });

  assert.equal(pack.version, 2);
  assert.equal(pack.targets.length, 1);
  const tgt = pack.targets[0];
  assert.equal(tgt.path, 'public/app.js');
  assert.ok(tgt.excerpt.split('\n').length <= 40, 'Excerpt must be bounded to <= 40 lines');
  assert.match(tgt.contentHash, /^[a-f0-9]{16}$/);
  assert.ok(tgt.anchor);
  assert.equal(tgt.changeType, 'modify');
  assert.ok(Array.isArray(pack.mayRead) && pack.mayRead.includes('public/app.js'));

  // Hash verification succeeds on unmodified file
  const okCheck = await verifyEvidencePackHashes(dir, pack);
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.mismatches.length, 0);

  // Editing target file causes verifyEvidencePackHashes to report mismatch
  lines[54] = 'function applyThemeColor() { return "changed"; }';
  await fs.writeFile(path.join(dir, 'public', 'app.js'), lines.join('\n') + '\n', 'utf8');
  const driftCheck = await verifyEvidencePackHashes(dir, pack);
  assert.equal(driftCheck.ok, false);
  assert.equal(driftCheck.mismatches[0].path, 'public/app.js');

  // Re-enrich fresh pack & test requestImprovePatch recording outsidePackReads when AI requests NEED_FILES outside mayRead
  const freshPack = await enrichEvidencePackV2({
    sourceDir: dir,
    goal: 'Fix applyThemeColor',
    evidencePack: { targets: [{ path: 'public/app.js', lines: '52-60' }] },
  });
  let callNum = 0;
  const fakeAi = {
    async completeJson() {
      callNum += 1;
      if (callNum === 1) {
        return { json: { need_files: [{ path: 'public/other.js', lines: '1-5' }] } };
      }
      return {
        json: {
          edits: [{
            path: 'public/app.js',
            search: 'function applyThemeColor() { return "changed"; }',
            replace: 'function applyThemeColor() { return "new-fixed"; }',
          }],
          explanation: 'Updated applyThemeColor',
          risk: 'low',
        },
      };
    },
  };
  const patchRes = await requestImprovePatch({
    ai: fakeAi,
    SYSTEM: 'sys',
    patchPrompt: (_p, _i, extra, fb) => `${fb}\n${extra}`,
    project: { id: 'ep1', slug: 'ep-demo', name: 'EP Demo' },
    feedback: 'Fix applyThemeColor',
    contextText: '',
    sourceDir: dir,
    evidencePack: freshPack,
  });
  assert.equal(patchRes.ok, true);
  assert.ok(Array.isArray(patchRes.outsidePackReads));
  assert.ok(patchRes.outsidePackReads.includes('public/other.js'));
});
