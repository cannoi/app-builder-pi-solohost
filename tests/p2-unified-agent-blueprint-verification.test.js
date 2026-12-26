import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { partitionBlueprintWork, applyVerifiedBlueprintDrafts, computeSha256_16 } from '../src/agent/blueprint-reuse.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';

test('P2 Blueprint Reuse & Hash Verification: applies ready_to_write drafts deterministically and rejects drifted hashes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-bp-reuse-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src/app.js'), 'console.log("old");\n', 'utf8');

  const oldHash = computeSha256_16('console.log("old");\n');
  const blueprint = {
    fileDraftsOrPatches: [
      {
        path: 'src/app.js',
        draftStatus: 'ready_to_write',
        baseFileHash: oldHash,
        content: 'console.log("new verified draft");\n',
      },
      {
        path: 'src/drifted.js',
        draftStatus: 'ready_to_write',
        baseFileHash: 'abcd1234abcd1234',
        content: 'should not apply due to drift\n',
      },
    ],
  };

  const partition = await partitionBlueprintWork({
    sourceDir: dir,
    implementationBlueprint: blueprint,
    targetPaths: ['src/app.js', 'src/drifted.js'],
  });

  assert.equal(partition.readyDrafts.length, 1);
  assert.equal(partition.readyDrafts[0].path, 'src/app.js');
  assert.equal(partition.driftedDrafts.length, 1);
  assert.equal(partition.driftedDrafts[0].path, 'src/drifted.js');

  const applied = await applyVerifiedBlueprintDrafts({
    sourceDir: dir,
    readyDrafts: partition.readyDrafts,
  });

  assert.equal(applied.ok, true);
  assert.deepEqual(applied.appliedFiles, ['src/app.js']);

  const updatedContent = await fs.readFile(path.join(dir, 'src/app.js'), 'utf8');
  assert.match(updatedContent, /new verified draft/);
});

test('P2 Verification Verdict (Principle 7): verify tasks with skipped checks never report PASS', () => {
  const evalOut = deterministicEvaluate(
    { id: 't_verify', kind: 'verify', title: 'Verify UI' },
    {
      status: 'passed',
      filesChanged: [],
      checks: [{ name: 'browser', pass: false, skipped: true }],
      summary: 'Skipped browser check',
    },
  );
  assert.equal(evalOut.resolved, false);
  assert.equal(evalOut.verificationStatus, 'NOT_VERIFIED');
  assert.equal(evalOut.unverified, true);
});
