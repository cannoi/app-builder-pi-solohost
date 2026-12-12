import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  canResumeUpgradeSession,
  markUpgradeInterrupted,
  createUpgradeSession,
  readUpgradeSession,
} from '../src/upgrade/session.js';

function memProjects(dir) {
  return {
    async readMetadata(project, file, fallback = null) {
      try {
        return JSON.parse(await fs.readFile(path.join(dir, project.id, file), 'utf8'));
      } catch {
        return fallback;
      }
    },
    async saveMetadata(project, file, data) {
      const d = path.join(dir, project.id);
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(d, file), JSON.stringify(data, null, 2));
    },
  };
}

test('canResumeUpgradeSession allows paused and stuck running', () => {
  assert.equal(canResumeUpgradeSession({ status: 'paused', resumable: true }), true);
  assert.equal(canResumeUpgradeSession({ status: 'running', resumable: true, lastError: { code: 'X' } }), true);
  assert.equal(canResumeUpgradeSession({ status: 'completed', resumable: false }), false);
  assert.equal(canResumeUpgradeSession({ status: 'completed_no_change', resumable: true }), false);
  assert.equal(canResumeUpgradeSession(null), false);
});

test('markUpgradeInterrupted forces paused + resumable', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'up-resume-'));
  const projects = memProjects(root);
  const project = { id: 'p1', slug: 'p1' };
  await createUpgradeSession(projects, project, { request: 'add dark mode' });
  const mid = await readUpgradeSession(projects, project);
  assert.equal(mid.status, 'running');
  const paused = await markUpgradeInterrupted(projects, project, 'Cancelled by user');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.resumable, true);
  assert.match(paused.lastError.message, /Cancelled/);
  assert.equal(canResumeUpgradeSession(paused), true);
});
