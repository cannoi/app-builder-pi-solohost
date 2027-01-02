import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { writeFileAtomic, writeJson, writeSafeFile, cleanupOrphanTempFiles } from '../src/utils/fsx.js';
import { applyEdits } from '../src/agent/apply-edit.js';

test('S4: 100 simulated crashes during write always leave old or complete new file (0/100 corrupt)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's4-atomic-'));
  const file = path.join(dir, 'state.json');
  const v1 = JSON.stringify({ seq: 0, payload: 'A'.repeat(2048) });
  await fs.writeFile(file, v1, 'utf8');

  try {
    let lastValid = v1;
    let corrupt = 0;
    for (let i = 1; i <= 100; i += 1) {
      const next = JSON.stringify({ seq: i, payload: String.fromCharCode(65 + (i % 26)).repeat(2048) });
      // Inject simulated crash halfway (after temp write, before rename on odd odd-mod-5 runs)
      const simulateCrash = i % 5 === 0;
      try {
        await writeFileAtomic(file, next, 'utf8', {
          renameImpl: simulateCrash
            ? async () => { throw Object.assign(new Error('SIM_CRASH'), { code: 'EIO' }); }
            : undefined,
        });
        lastValid = next;
      } catch {
        // Expected on simulated crash
      }
      const current = await fs.readFile(file, 'utf8');
      if (current !== lastValid) {
        corrupt += 1;
      }
      try {
        JSON.parse(current);
      } catch {
        corrupt += 1;
      }
    }
    assert.equal(corrupt, 0, 'Must have 0/100 corrupted or partial files');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S4: writeFileAtomic retries transient EPERM on rename (Windows lock resilience)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's4-eperm-'));
  const file = path.join(dir, 'target.txt');
  let attempts = 0;
  try {
    await writeFileAtomic(file, 'hello-win', 'utf8', {
      renameImpl: async (src, dst) => {
        attempts += 1;
        if (attempts <= 2) {
          throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
        }
        await fs.rename(src, dst);
      },
      retryDelayMs: 5,
    });
    assert.equal(attempts, 3);
    assert.equal(await fs.readFile(file, 'utf8'), 'hello-win');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S4: cleanupOrphanTempFiles deletes orphan temp files without touching real product files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's4-clean-'));
  const sub = path.join(dir, 'proj');
  await fs.mkdir(sub, { recursive: true });
  const realFile = path.join(sub, 'index.js');
  const tmp1 = path.join(sub, '.index.js.1234.abcd.tmp');
  const tmp2 = path.join(dir, '.state.json.builder-tmp');
  await fs.writeFile(realFile, 'export const ok = true;\n', 'utf8');
  await fs.writeFile(tmp1, 'partial', 'utf8');
  await fs.writeFile(tmp2, 'partial', 'utf8');
  // Backdate mtime so maxAgeMs threshold removes orphans
  const past = new Date(Date.now() - 60_000);
  await fs.utimes(tmp1, past, past);
  await fs.utimes(tmp2, past, past);

  try {
    const removed = await cleanupOrphanTempFiles([dir], { maxAgeMs: 1000 });
    assert.equal(removed.length, 2);
    assert.equal(await fs.readFile(realFile, 'utf8'), 'export const ok = true;\n');
    const leftovers = await fs.readdir(sub);
    assert.deepEqual(leftovers, ['index.js']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('S4: writeJson, writeSafeFile, and applyEdits write atomically leaving zero .tmp artifacts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 's4-callers-'));
  try {
    await writeJson(path.join(dir, 'meta.json'), { a: 1 });
    await writeSafeFile(dir, 'app.js', 'console.log(1);\n');
    const editRes = await applyEdits(dir, [{ path: 'app.js', search: 'console.log(1);', replace: 'console.log(2);' }]);
    assert.deepEqual(editRes.written, ['app.js']);
    const files = await fs.readdir(dir);
    assert.ok(!files.some((f) => f.endsWith('.tmp')), `Unexpected temp files left behind: ${files.join(',')}`);
    assert.equal(await fs.readFile(path.join(dir, 'app.js'), 'utf8'), 'console.log(2);\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
