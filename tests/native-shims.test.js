import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { applyNativeShims, detectNativeDeps, patchDockerfileForVendor, removeUnusedNativeDeps } from '../src/engineering/native-shims.js';

test('native shims run SQLite CRUD on node:sqlite with sqlite3 and better-sqlite3 APIs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-shim-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { sqlite3: '^5.1.7', 'better-sqlite3': '^11.0.0' } }));
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:18-bookworm-slim\nWORKDIR /app\nCOPY . .\nRUN npm install --ignore-scripts\n');
    const result = await applyNativeShims(dir);
    assert.equal(result.changed, true);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).dependencies.sqlite3, 'file:vendor/sqlite3-shim');
    const require = createRequire(import.meta.url);
    const sqlite3 = require(path.join(dir, 'vendor/sqlite3-shim'));
    const db = new sqlite3.Database(':memory:');
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    const inserted = await new Promise((resolve, reject) => db.run('INSERT INTO items(name) VALUES (?)', ['tea'], function (err) { err ? reject(err) : resolve(this.lastID); }));
    assert.equal(inserted, 1);
    const row = await new Promise((resolve, reject) => db.get('SELECT name FROM items WHERE id = ?', [inserted], (err, value) => err ? reject(err) : resolve(value)));
    assert.equal(row.name, 'tea');
    const Better = require(path.join(dir, 'vendor/better-sqlite3-shim'));
    const sync = new Better(':memory:');
    sync.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    sync.prepare('INSERT INTO items(name) VALUES (?)').run('milk tea');
    assert.equal(sync.prepare('SELECT name FROM items').get().name, 'milk tea');
    sync.close();
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('Dockerfile vendor patch upgrades old Node tags and copies vendor before npm install', () => {
  const patched = patchDockerfileForVendor('FROM node:18-bookworm-slim\nWORKDIR /app\nRUN npm ci --ignore-scripts\n');
  assert.equal(patched.changed, true);
  assert.match(patched.text, /FROM node:22-bookworm-slim/);
  assert.ok(patched.text.indexOf('COPY vendor ./vendor') < patched.text.indexOf('RUN npm ci'));
});

test('unused native packages are removed and unshimmable packages are identified', async () => {
  assert.deepEqual(detectNativeDeps({ dependencies: { sqlite3: '^5', sharp: '^0.33' } }).unshimmable, ['sharp']);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-unused-'));
  try {
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { sqlite3: '^5', express: '^4' } }));
    await fs.writeFile(path.join(dir, 'server.js'), "import express from 'express';\n");
    await fs.writeFile(path.join(dir, 'package-lock.json'), '{}');
    const result = await removeUnusedNativeDeps(dir);
    assert.deepEqual(result.removed, ['sqlite3']);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8')).dependencies, { express: '^4' });
    await assert.rejects(fs.access(path.join(dir, 'package-lock.json')));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
