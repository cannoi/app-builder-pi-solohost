import test from 'node:test';
import assert from 'node:assert/strict';
import { patchDockerfileForNativeAddons } from '../src/docker/runner.js';
import { MAX_USER_RECOVERY_GRANTS } from '../src/panel/dispatcher.js';

test('alpine Dockerfile gets a C++ toolchain when a native addon is used', () => {
  const df = 'FROM node:22-alpine\nWORKDIR /app\nRUN npm ci\n';
  const out = patchDockerfileForNativeAddons(df, { dependencies: { sqlite3: '^5' } });
  assert.match(out, /FROM node:22-alpine\nRUN apk add --no-cache python3 make g\+\+\n/);
  assert.equal(patchDockerfileForNativeAddons(out, { dependencies: { sqlite3: '^5' } }), out);
  assert.equal(patchDockerfileForNativeAddons(df, { dependencies: { express: '^4' } }), df);
  assert.equal(patchDockerfileForNativeAddons('FROM node:22-bookworm\n', { dependencies: { sqlite3: '^5' } }), 'FROM node:22-bookworm\n');
});

test('user recovery grants are bounded', () => {
  assert.equal(MAX_USER_RECOVERY_GRANTS, 3);
});
