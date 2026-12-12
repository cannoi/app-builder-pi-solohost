// Native-module shims: make generated apps run WITHOUT a C++ toolchain / prebuilt bindings.
// Builder installs with --ignore-scripts (security) and GHCR images are often Alpine, so packages such as
// sqlite3 / better-sqlite3 fail with "Could not locate the bindings file". Instead of asking the AI to rewrite
// the app, we deterministically swap the dependency for a pure-JS / built-in equivalent (node:sqlite, bcryptjs, sass).
import fs from 'node:fs/promises';
import path from 'node:path';

const SQLITE3_INDEX = String.raw`'use strict';
// sqlite3 (callback API) compatibility layer on top of Node's built-in node:sqlite. No native bindings.
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');

function splitArgs(args) {
  const a = [...args];
  let cb = null;
  if (typeof a[a.length - 1] === 'function') cb = a.pop();
  let params = [];
  if (a.length === 1 && Array.isArray(a[0])) params = a[0];
  else if (a.length === 1 && a[0] && typeof a[0] === 'object') params = [a[0]];
  else params = a;
  return { params, cb };
}
function later(fn) { setImmediate(fn); }
const plain = (r) => (r && typeof r === 'object' ? { ...r } : r);

class Statement {
  constructor(db, sql) { this._db = db; this._sql = sql; this._stmt = null; this._err = null; try { this._stmt = db._raw.prepare(sql); } catch (e) { this._err = e; } }
  run(...args) { const { params, cb } = splitArgs(args); return this._exec('run', params, cb); }
  get(...args) { const { params, cb } = splitArgs(args); return this._exec('get', params, cb); }
  all(...args) { const { params, cb } = splitArgs(args); return this._exec('all', params, cb); }
  each(...args) {
    const a = [...args]; let done = null; let rowCb = null;
    if (typeof a[a.length - 1] === 'function') { const last = a.pop(); if (typeof a[a.length - 1] === 'function') { rowCb = a.pop(); done = last; } else rowCb = last; }
    const { params } = splitArgs(a);
    let err = this._err; let rows = [];
    if (!err) { try { rows = this._stmt.all(...params).map(plain); } catch (e) { err = e; } }
    later(() => {
      if (err) { if (rowCb) rowCb(err); return; }
      rows.forEach((r) => rowCb && rowCb(null, r)); if (done) done(null, rows.length);
    });
    return this;
  }
  bind() { return this; }
  reset(cb) { if (cb) later(() => cb(null)); return this; }
  finalize(cb) { if (cb) later(() => cb(null)); }
  _exec(kind, params, cb) {
    // Work happens synchronously (keeps statement order like serialize()), callbacks fire asynchronously like sqlite3.
    let err = this._err; let out;
    if (!err) { try { out = this._stmt[kind](...params); if (kind === 'get') out = plain(out); else if (kind === 'all') out = out.map(plain); } catch (e) { err = e; } }
    later(() => {
      if (err) { if (cb) cb.call(this, err); else this._db.emit('error', err); return; }
      if (kind === 'run') { const ctx = { lastID: Number(out.lastInsertRowid), changes: Number(out.changes) }; if (cb) cb.call(ctx, null); }
      else if (cb) cb.call(this, null, out);
    });
    return this;
  }
}

class Database extends EventEmitter {
  constructor(filename = ':memory:', mode, cb) {
    super();
    if (typeof mode === 'function') { cb = mode; mode = undefined; }
    this.filename = filename;
    let err = null;
    try {
      if (filename && filename !== ':memory:' && !String(filename).startsWith('file:')) fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
      this._raw = new DatabaseSync(filename || ':memory:');
    } catch (e) { err = e; }
    later(() => { if (err) { if (cb) cb.call(this, err); else this.emit('error', err); } else { this.emit('open'); if (cb) cb.call(this, null); } });
  }
  _guard(cb) { if (!this._raw) { const e = new Error('SQLITE_MISUSE: Database is closed'); if (cb) later(() => cb(e)); return e; } return null; }
  run(sql, ...args) { const { params, cb } = splitArgs(args); if (this._guard(cb)) return this; new Statement(this, sql)._exec('run', params, cb); return this; }
  get(sql, ...args) { const { params, cb } = splitArgs(args); if (this._guard(cb)) return this; new Statement(this, sql)._exec('get', params, cb); return this; }
  all(sql, ...args) { const { params, cb } = splitArgs(args); if (this._guard(cb)) return this; new Statement(this, sql)._exec('all', params, cb); return this; }
  each(sql, ...args) { new Statement(this, sql).each(...args); return this; }
  exec(sql, cb) { let err = null; try { this._raw.exec(sql); } catch (e) { err = e; } later(() => { if (err) { if (cb) cb.call(this, err); else this.emit('error', err); } else if (cb) cb.call(this, null); }); return this; }
  prepare(sql, ...args) { const st = new Statement(this, sql); const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null; if (cb) later(() => cb.call(st, st._err || null)); return st; }
  serialize(fn) { if (typeof fn === 'function') fn(); return this; }
  parallelize(fn) { if (typeof fn === 'function') fn(); return this; }
  configure() { return this; }
  loadExtension(_p, cb) { if (cb) later(() => cb(new Error('loadExtension is not supported'))); return this; }
  close(cb) { later(() => { try { if (this._raw) this._raw.close(); this._raw = null; if (cb) cb(null); } catch (e) { if (cb) cb(e); } }); }
}

const sqlite3 = { Database, Statement, OPEN_READONLY: 1, OPEN_READWRITE: 2, OPEN_CREATE: 4, OPEN_FULLMUTEX: 0x10000, OPEN_URI: 0x40, OPEN_SHAREDCACHE: 0x20000, OPEN_PRIVATECACHE: 0x40000, cached: { Database(...a) { return new Database(...a); }, objects: {} }, verbose() { return sqlite3; } };
module.exports = sqlite3;
`;

const BETTER_SQLITE3_INDEX = String.raw`'use strict';
// better-sqlite3 (sync API) compatibility layer on top of Node's built-in node:sqlite. No native bindings.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

class SqliteError extends Error { constructor(message, code) { super(message); this.name = 'SqliteError'; this.code = code || 'SQLITE_ERROR'; } }
const wrap = (e) => (e instanceof SqliteError ? e : Object.assign(new SqliteError(e.message, e.code || 'SQLITE_ERROR'), { cause: e }));

class Statement {
  constructor(raw, sql) { this._s = raw.prepare(sql); this.source = sql; this._pluck = false; this._raw = false; this.reader = /^\s*(select|pragma|with|values|explain)/i.test(sql) || /\breturning\b/i.test(sql); }
  _args(a) { return a.length === 1 && Array.isArray(a[0]) ? a[0] : a; }
  run(...a) { try { const r = this._s.run(...this._args(a)); return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }; } catch (e) { throw wrap(e); } }
  _shape(row) { if (!row) return row; if (this._pluck) return Object.values(row)[0]; if (this._raw) return Object.values(row); return { ...row }; }
  get(...a) { try { return this._shape(this._s.get(...this._args(a))); } catch (e) { throw wrap(e); } }
  all(...a) { try { return this._s.all(...this._args(a)).map((r) => this._shape(r)); } catch (e) { throw wrap(e); } }
  iterate(...a) { return this.all(...a)[Symbol.iterator](); }
  pluck(on = true) { this._pluck = on; return this; }
  raw(on = true) { this._raw = on; return this; }
  expand() { return this; }
  safeIntegers() { return this; }
  bind() { return this; }
  columns() { return typeof this._s.columns === 'function' ? this._s.columns() : []; }
}

class Database {
  constructor(filename = ':memory:', options = {}) {
    this.name = filename; this.memory = !filename || filename === ':memory:'; this.readonly = Boolean(options?.readonly); this.open = false; this.inTransaction = false;
    try {
      if (!this.memory) fs.mkdirSync(path.dirname(path.resolve(filename)), { recursive: true });
      this._db = new DatabaseSync(this.memory ? ':memory:' : filename);
      this.open = true;
    } catch (e) { throw wrap(e); }
  }
  prepare(sql) { try { return new Statement(this._db, sql); } catch (e) { throw wrap(e); } }
  exec(sql) { try { this._db.exec(sql); return this; } catch (e) { throw wrap(e); } }
  pragma(text, opts = {}) {
    try {
      const rows = this._db.prepare('PRAGMA ' + text).all();
      if (opts && opts.simple) { const first = rows[0]; return first ? Object.values(first)[0] : undefined; }
      return rows;
    } catch (e) { throw wrap(e); }
  }
  transaction(fn) {
    const run = (mode) => (...args) => {
      if (this.inTransaction) return fn.apply(this, args);
      this._db.exec('BEGIN ' + mode); this.inTransaction = true;
      try { const out = fn.apply(this, args); this._db.exec('COMMIT'); return out; }
      catch (e) { try { this._db.exec('ROLLBACK'); } catch { /* already rolled back */ } throw e; }
      finally { this.inTransaction = false; }
    };
    const t = run('DEFERRED');
    t.deferred = t; t.immediate = run('IMMEDIATE'); t.exclusive = run('EXCLUSIVE');
    return t;
  }
  function() { throw new SqliteError('db.function() is not supported by the built-in SQLite shim', 'SQLITE_MISUSE'); }
  aggregate() { throw new SqliteError('db.aggregate() is not supported by the built-in SQLite shim', 'SQLITE_MISUSE'); }
  backup() { return Promise.reject(new SqliteError('db.backup() is not supported by the built-in SQLite shim', 'SQLITE_MISUSE')); }
  close() { if (this.open) { this._db.close(); this.open = false; } return this; }
}
module.exports = Database;
module.exports.default = Database;
module.exports.Database = Database;
module.exports.SqliteError = SqliteError;
`;

/** package → how to replace it. kind 'vendor' = local shim package, 'alias' = npm alias to a pure-JS package. */
const SHIMS = {
  sqlite3: { kind: 'vendor', dir: 'vendor/sqlite3-shim', index: SQLITE3_INDEX, note: 'node:sqlite' },
  'better-sqlite3': { kind: 'vendor', dir: 'vendor/better-sqlite3-shim', index: BETTER_SQLITE3_INDEX, note: 'node:sqlite' },
  bcrypt: { kind: 'alias', spec: 'npm:bcryptjs@^2.4.3', note: 'bcryptjs (pure JS, same API)' },
  'node-sass': { kind: 'alias', spec: 'npm:sass@^1.77.0', note: 'sass (Dart Sass, pure JS)' },
};

/** Native packages we cannot swap automatically; reported so the AI/user can choose a pure-JS alternative. */
const UNSHIMMABLE = /^(sharp|canvas|node-canvas|argon2|sodium-native|leveldown|better-sqlite|re2|bufferutil|utf-8-validate|node-pty|serialport|usb|robotjs|nodegit|grpc|libpq|pg-native|oracledb|ibm_db|odbc|sqlite)$/i;

export function detectNativeDeps(pkg = {}) {
  const all = { ...(pkg.optionalDependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.dependencies || {}) };
  const names = Object.keys(all);
  return {
    shimmable: names.filter((n) => Object.prototype.hasOwnProperty.call(SHIMS, n) && !String(all[n]).startsWith('file:vendor/') && !String(all[n]).startsWith('npm:')),
    unshimmable: names.filter((n) => UNSHIMMABLE.test(n) && !Object.prototype.hasOwnProperty.call(SHIMS, n)),
  };
}

/** Insert `COPY vendor ./vendor` before the first dependency install so `file:vendor/...` resolves inside Docker builds. */
export function patchDockerfileForVendor(text = '') {
  if (!text) return { text, changed: false };
  const lines = text.split('\n');
  let changed = false;
  // node:sqlite is available in supported Node 22 releases. Preserve the distro tag.
  const fromIndex = lines.findIndex((l) => /^\s*FROM\s+node:(?:1[0-9]|20|22)(?:[.-]|\s|$)/i.test(l));
  if (fromIndex >= 0 && /^\s*FROM\s+node:(?:1[0-9]|20)(?=[.-]|\s|$)/i.test(lines[fromIndex])) {
    lines[fromIndex] = lines[fromIndex].replace(/node:(?:1[0-9]|20)(?=[.-]|\s|$)/i, 'node:22');
    changed = true;
  }
  const idx = lines.findIndex((l) => /^\s*RUN\s+.*\b(npm|pnpm|yarn)\b.*\b(install|ci|i)\b/i.test(l));
  if (idx >= 0 && !/COPY\s+vendor\b/i.test(lines.slice(0, idx).join('\n'))) {
    lines.splice(idx, 0, 'COPY vendor ./vendor');
    changed = true;
  }
  return { text: changed ? lines.join('\n') : text, changed };
}

/**
 * Swap shimmable native dependencies for pure-JS / built-in equivalents. Idempotent, never throws.
 * Returns { changed, files, replaced:[{name,with}], unshimmable:[names] }.
 */
export async function applyNativeShims(sourceDir) {
  const result = { changed: false, files: [], replaced: [], unshimmable: [], error: null };
  try {
    const pkgPath = path.join(sourceDir, 'package.json');
    const raw = await fs.readFile(pkgPath, 'utf8').catch(() => '');
    if (!raw) return result;
    const pkg = JSON.parse(raw);
    const { shimmable, unshimmable } = detectNativeDeps(pkg);
    result.unshimmable = unshimmable;
    if (!shimmable.length) return result;
    let needVendor = false;
    for (const name of shimmable) {
      const shim = SHIMS[name];
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        if (pkg[section] && Object.prototype.hasOwnProperty.call(pkg[section], name)) {
          pkg[section][name] = shim.kind === 'vendor' ? `file:${shim.dir}` : shim.spec;
        }
      }
      if (shim.kind === 'vendor') {
        needVendor = true;
        const dir = path.join(sourceDir, shim.dir);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'package.json'), `${JSON.stringify({ name, version: '0.0.0-shim', description: `Pure-JS compatibility shim for ${name} (built on node:sqlite). Generated by App Builder.`, main: 'index.js', license: 'MIT', engines: { node: '>=22.5.0' } }, null, 2)}\n`);
        await fs.writeFile(path.join(dir, 'index.js'), shim.index);
        result.files.push(`${shim.dir}/package.json`, `${shim.dir}/index.js`);
      }
      result.replaced.push({ name, with: shim.note });
    }
    await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    result.files.push('package.json');
    if (needVendor) {
      // install-links copies file: deps (no symlinks) so multi-stage Docker copies of node_modules keep working.
      const npmrc = path.join(sourceDir, '.npmrc');
      const cur = await fs.readFile(npmrc, 'utf8').catch(() => '');
      if (!/install-links\s*=/.test(cur)) { await fs.writeFile(npmrc, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}install-links=true\n`); result.files.push('.npmrc'); }
      const dockerfile = path.join(sourceDir, 'Dockerfile');
      const dtext = await fs.readFile(dockerfile, 'utf8').catch(() => '');
      if (dtext) {
        const patched = patchDockerfileForVendor(dtext);
        if (patched.changed) { await fs.writeFile(dockerfile, patched.text); result.files.push('Dockerfile'); }
      }
    }
    // A lockfile that still pins the removed native package would make `npm ci` fail; npm install regenerates it.
    for (const lock of ['package-lock.json', 'npm-shrinkwrap.json']) {
        if (await fs.stat(path.join(sourceDir, lock)).then(() => true, () => false)) { await fs.rm(path.join(sourceDir, lock), { force: true }); result.files.push(lock); }
    }
    result.changed = true;
  } catch (error) { result.error = String(error?.message || error).slice(0, 300); }
  return result;
}

/** Remove native packages declared in the manifest but never referenced by app source. */
export async function removeUnusedNativeDeps(sourceDir) {
  const result = { changed: false, removed: [], error: null };
  try {
    const pkgPath = path.join(sourceDir, 'package.json');
    if (!(await fs.stat(pkgPath).then(() => true, () => false))) return result;
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
    const files = await walkSource(sourceDir);
    const source = (await Promise.all(files.map((f) => fs.readFile(f, 'utf8').catch(() => '')))).join('\n');
    for (const name of Object.keys(SHIMS)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const used = new RegExp(`(?:from\\s*|require\\s*\\(\\s*|import\\s*\\(\\s*)['\"]${escaped}['\"]`).test(source);
      if (used) continue;
      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        if (pkg[section] && Object.hasOwn(pkg[section], name)) {
          delete pkg[section][name];
          result.removed.push(name);
        }
      }
    }
    if (result.removed.length) {
      await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
      result.changed = true;
      result.files = ['package.json'];
      for (const lock of ['package-lock.json', 'npm-shrinkwrap.json']) {
        if (await fs.stat(path.join(sourceDir, lock)).then(() => true, () => false)) {
          await fs.rm(path.join(sourceDir, lock), { force: true });
          result.files.push(lock);
        }
      }
    }
  } catch (error) { result.error = String(error?.message || error).slice(0, 300); }
  return result;
}

export async function prepareNativeDependencies(sourceDir) {
  const pkgPath = path.join(sourceDir, 'package.json');
  if (!(await fs.stat(pkgPath).then(() => true, () => false))) return { changed: false, files: [], removed: [], replaced: [], unshimmable: [], error: null };
  const unused = await removeUnusedNativeDeps(sourceDir);
  const shim = await applyNativeShims(sourceDir);
  return {
    changed: Boolean(unused.changed || shim.changed),
    files: [...new Set([...(unused.files || []), ...(shim.files || [])])],
    removed: unused.removed || [],
    replaced: shim.replaced || [],
    unshimmable: shim.unshimmable || [],
    error: unused.error || shim.error || null,
  };
}

async function walkSource(root) {
  const out = [];
  async function visit(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'vendor' || entry.name === 'dist' || entry.name === 'build') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (/\.(?:[cm]?js|jsx|ts|tsx)$/i.test(entry.name)) out.push(full);
    }
  }
  await visit(root);
  return out;
}

/** True when text looks like a missing-native-bindings / native build failure (environmental, not a code bug). */
export function isNativeBindingFailure(text = '') {
  return /could not locate the bindings file|node-gyp|gyp ERR!|NATIVE_DEPENDENCY_BUILD_FAILURE|better_sqlite3\.node|node_sqlite3\.node|invalid ELF header|Error loading shared library|was compiled against a different Node\.js version|NODE_MODULE_VERSION/i.test(String(text || ''));
}
