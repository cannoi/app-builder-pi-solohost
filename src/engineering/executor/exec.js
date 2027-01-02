/**
 * Controlled process executor (v1.10.0, D-02) — the ONLY place toolkit code spawns processes.
 *
 * - structured named commands (policy.js), no shell, no parent env (allowlist only)
 * - NODE_ENV=development for install/test/build (devDependencies install), production only for start
 * - FIFO queue with bounded wait instead of "executor busy" failures (one heavy job at a time)
 * - output redacted (provider keys, GitHub tokens, Feedback token/hub id) and kept as a TAIL ring buffer
 * - process-group cleanup in finally (SIGTERM → grace → SIGKILL), timeout + AbortSignal cancel
 * - classification through testing/classify-failure.js (ENV_* ⇒ NOT_TESTED, never an AI-repair trigger)
 * - every call appended to engineering-audit.jsonl (redacted, rotated at 1 MB, 3 files kept)
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgv, resolveNamedCommand, buildChildEnv } from './policy.js';
import { STATUS } from '../validation/status.js';
import { redactText } from '../redact.js';
import { classifyFailure } from '../../testing/classify-failure.js';

export const MAX_TAIL_BYTES = 64 * 1024;
const DEFAULT_QUEUE_WAIT_MS = Number(process.env.ENGINEERING_EXEC_QUEUE_MS || 120_000);
const KILL_GRACE_MS = 1500;

let cachedNodePermission = null;
export function supportsNodePermission() {
  if (cachedNodePermission !== null) return cachedNodePermission;
  try {
    execFileSync(process.execPath, ['--permission', `--allow-fs-read=${process.cwd()}`, '-e', '1'], {
      env: { PATH: process.env.PATH || '' },
      stdio: 'ignore',
      timeout: 3000,
    });
    cachedNodePermission = true;
  } catch {
    cachedNodePermission = false;
  }
  return cachedNodePermission;
}

const BRING_UP_LO_SHELL = `
PATH="$PATH:/sbin:/usr/sbin:/bin:/usr/bin"
if command -v ip >/dev/null 2>&1; then
  ip link set lo up 2>/dev/null || true
elif command -v ifconfig >/dev/null 2>&1; then
  ifconfig lo 127.0.0.1 up 2>/dev/null || true
elif command -v python3 >/dev/null 2>&1; then
  python3 -c "import socket,fcntl,struct;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);fcntl.ioctl(s.fileno(),0x8914,struct.pack('16sH22x',b'lo',0x49))" 2>/dev/null || true
fi
`.trim();

let cachedLinuxNsSandbox = null;
export function supportsLinuxNamespaceSandbox() {
  if (cachedLinuxNsSandbox !== null) return cachedLinuxNsSandbox;
  if (process.platform !== 'linux') {
    cachedLinuxNsSandbox = false;
    return false;
  }
  if (process.env.ENGINEERING_OS_SANDBOX === '0') {
    cachedLinuxNsSandbox = false;
    return false;
  }
  try {
    const probeScript = `${BRING_UP_LO_SHELL}
d=$(mktemp -d); mount -t tmpfs -o size=4m tmpfs "$d" || exit 1
umount "$d" 2>/dev/null || true; rmdir "$d" 2>/dev/null || true
${shQuote(process.execPath)} -e "const n=require('node:net');let ok=false;const s=n.createServer((sock)=>{sock.resume();sock.end()});s.listen(0,'127.0.0.1',()=>{const c=n.connect(s.address().port,'127.0.0.1',()=>{ok=true;c.destroy();s.close(()=>{console.log('OK');process.exit(0)})});c.on('error',()=>{if(!ok)process.exit(1)})});s.on('error',()=>process.exit(1));"`;
    const out = execFileSync(
      'unshare',
      ['-r', '-m', '-n', '--', '/bin/sh', '-c', probeScript],
      { env: { PATH: `${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}:/sbin:/usr/sbin` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 },
    );
    cachedLinuxNsSandbox = String(out || '').trim().endsWith('OK');
  } catch {
    cachedLinuxNsSandbox = false;
  }
  return cachedLinuxNsSandbox;
}

function shQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`;
}

async function writeLinuxNamespaceWrapper({ homeDir, projectRoot, cwd, cacheDir = null }) {
  const rootfs = path.join(homeDir, '.rootfs');
  const bindDirs = uniqueRealRoots([projectRoot, cwd, homeDir, cacheDir]);
  const sysDirs = ['/bin', '/sbin', '/usr', '/lib', '/lib64', '/etc'];
  // If Node lives outside standard RO system dirs (e.g. ~/.nvm), bind its prefix RO.
  const execPrefix = path.dirname(path.dirname(process.execPath));
  if (execPrefix && execPrefix !== '/' && !sysDirs.some((d) => execPrefix === d || execPrefix.startsWith(`${d}/`))) {
    sysDirs.push(execPrefix);
  }
  const sysLines = sysDirs
    .filter((d) => fs.existsSync(d))
    .map((d) => [
      `if [ -d ${shQuote(d)} ]; then`,
      `  mkdir -p ${shQuote(`${rootfs}${d}`)}`,
      `  mount --rbind ${shQuote(d)} ${shQuote(`${rootfs}${d}`)}`,
      `  mount -o remount,ro,bind ${shQuote(`${rootfs}${d}`)} 2>/dev/null || true`,
      'fi',
    ].join('\n'))
    .join('\n');
  const rwBindLines = bindDirs
    .filter((d) => fs.existsSync(d))
    .map((d) => [
      `mkdir -p ${shQuote(`${rootfs}${d}`)}`,
      `mount --bind ${shQuote(d)} ${shQuote(`${rootfs}${d}`)}`,
    ].join('\n'))
    .join('\n');
  const script = `#!/bin/sh
set -e
${BRING_UP_LO_SHELL}
ROOT=${shQuote(rootfs)}
mkdir -p "$ROOT"
mount -t tmpfs -o size=64m tmpfs "$ROOT"
${sysLines}
mkdir -p "$ROOT/proc" "$ROOT/dev" "$ROOT/tmp" "$ROOT/run" "$ROOT/root" "$ROOT/home"
mount -t proc proc "$ROOT/proc" 2>/dev/null || mount --rbind /proc "$ROOT/proc"
mount --rbind /dev "$ROOT/dev"
mount -t tmpfs -o mode=1777,size=256m tmpfs "$ROOT/tmp"
mount -t tmpfs -o mode=0700,size=16m tmpfs "$ROOT/root"
mount -t tmpfs -o mode=0755,size=16m tmpfs "$ROOT/home"
${rwBindLines}
exec chroot "$ROOT" /bin/sh -c 'cd "$1" && shift && exec "$@"' -- ${shQuote(cwd || projectRoot)} "$@"
`;
  const wrapperPath = path.join(homeDir, 'paf-ns-sandbox.sh');
  await fsp.writeFile(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

function uniqueRealRoots(dirs = []) {
  const out = [];
  const seen = new Set();
  for (const d of dirs.filter(Boolean)) {
    const abs = path.resolve(d);
    if (!seen.has(abs)) { seen.add(abs); out.push(abs); }
    try {
      const real = fs.realpathSync(abs);
      if (real && !seen.has(real)) { seen.add(real); out.push(real); }
    } catch { /* missing */ }
  }
  return out;
}

export function buildNodePermissionArgs({ command, projectRoot, cwd, homeDir = null, writable = true, allowChildProcess = false, extraReadPaths = [] } = {}) {
  if (process.env.ENGINEERING_NODE_PERMISSION === '0') return [];
  const isolatedCommands = new Set(['node.start', 'node.check', 'node.test', 'npm.test', 'npm.build', 'npm.run', 'npm.start']);
  if (!isolatedCommands.has(command)) return [];
  if (!supportsNodePermission()) return [];
  const nm = path.join(projectRoot, 'node_modules');
  const readRoots = uniqueRealRoots([projectRoot, cwd, homeDir, fs.existsSync(nm) ? nm : null, ...extraReadPaths]);
  const args = ['--permission', ...readRoots.map((r) => `--allow-fs-read=${r}`)];
  if (writable && command !== 'node.check') {
    const writeRoots = uniqueRealRoots([projectRoot, cwd, homeDir]);
    args.push(...writeRoots.map((r) => `--allow-fs-write=${r}`));
  }
  if (allowChildProcess && (command === 'node.start' || command === 'node.test' || command === 'npm.test')) {
    args.push('--allow-child-process');
  }
  return args;
}

function buildNetworkDenyPreloadSource() {
  return `'use strict';
if (!globalThis.__PAF_NET_GUARD_INSTALLED__) {
globalThis.__PAF_NET_GUARD_INSTALLED__ = true;
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const dgram = require('node:dgram');
const dns = require('node:dns');
const ownPorts = new Set();
const portsFile = process.env.PAF_NET_GUARD_PORTS_FILE || '';
function recordOwnPort(port) {
  if (!Number.isInteger(port) || port <= 0) return;
  ownPorts.add(port);
  if (portsFile) {
    try { fs.appendFileSync(portsFile, String(port) + '\\n'); } catch {}
  }
}
function isOwnPort(port) {
  if (ownPorts.has(port)) return true;
  if (portsFile) {
    try {
      const lines = fs.readFileSync(portsFile, 'utf8').split(/\\r?\\n/);
      for (const line of lines) {
        const n = Number(line.trim());
        if (Number.isInteger(n) && n > 0) ownPorts.add(n);
      }
      if (ownPorts.has(port)) return true;
    } catch {}
  }
  return false;
}
const origListen = net.Server.prototype.listen;
net.Server.prototype.listen = function(...args) {
  this.once('listening', () => {
    try {
      const addr = this.address();
      if (addr && typeof addr === 'object' && Number.isInteger(addr.port)) recordOwnPort(addr.port);
    } catch {}
  });
  return origListen.apply(this, args);
};
function normalizeTarget(args) {
  const first = args[0];
  if (first && typeof first === 'object') {
    if (Array.isArray(first)) return normalizeTarget(first);
    const opt = first.options || first;
    return { port: Number(opt.port || 0), host: String(opt.host || opt.localAddress || 'localhost').toLowerCase(), path: opt.path || null };
  }
  if (typeof first === 'number') {
    return { port: first, host: typeof args[1] === 'string' ? args[1].toLowerCase() : 'localhost', path: null };
  }
  if (typeof first === 'string') return { port: 0, host: '', path: first };
  return { port: 0, host: '', path: null };
}
function isLoopbackHost(h) {
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '::ffff:127.0.0.1';
}
function assertAllowedTarget(args) {
  const target = normalizeTarget(args);
  if (target.path) throw Object.assign(new Error('Sandbox policy blocks UNIX socket/pipe access'), { code: 'ERR_SANDBOX_NETWORK_DENIED' });
  if (target.port > 0 && isOwnPort(target.port) && isLoopbackHost(target.host)) return;
  throw Object.assign(new Error('Sandbox policy blocks outbound network connections'), { code: 'ERR_SANDBOX_NETWORK_DENIED' });
}
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function(...args) {
  assertAllowedTarget(args);
  return origConnect.apply(this, args);
};
const origTlsConnect = tls.connect;
tls.connect = function(...args) {
  assertAllowedTarget(args);
  return origTlsConnect.apply(this, args);
};
dgram.createSocket = function() {
  throw Object.assign(new Error('Sandbox policy blocks UDP sockets'), { code: 'ERR_SANDBOX_NETWORK_DENIED' });
};
if (dns && dns.promises) {
  const blockDns = async () => { throw Object.assign(new Error('Sandbox policy blocks external DNS resolution'), { code: 'ERR_SANDBOX_NETWORK_DENIED' }); };
  dns.promises.resolve = blockDns;
  dns.promises.resolve4 = blockDns;
  dns.promises.resolve6 = blockDns;
}
}
`;
}

function tryUnwrapDirectNodeScript(resolved, projectRoot) {
  if (!['npm.test', 'npm.build', 'npm.run'].includes(resolved.name) || !projectRoot) return null;
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')); } catch { return null; }
  const scriptName = resolved.name === 'npm.test' ? 'test' : (resolved.name === 'npm.build' ? 'build' : resolved.argv[2]);
  if (!scriptName || pkg?.scripts?.[`pre${scriptName}`] || pkg?.scripts?.[`post${scriptName}`]) return null;
  const body = String(pkg?.scripts?.[scriptName] || '').trim();
  if (!body || /[|&;<>`$()]/.test(body)) return null;
  const tokens = body.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^["']|["']$/g, '')) || [];
  if (!tokens.length || tokens[0] !== 'node') return null;
  const extraPassthrough = resolved.name === 'npm.test' && resolved.argv.includes('--')
    ? resolved.argv.slice(resolved.argv.indexOf('--') + 1)
    : [];
  const nodeArgs = [...tokens.slice(1), ...extraPassthrough];
  if (nodeArgs.includes('--test') && !nodeArgs.some((a) => a.startsWith('--experimental-test-isolation'))) {
    nodeArgs.unshift('--experimental-test-isolation=none');
  }
  return ['node', ...nodeArgs];
}

function formatNodeOptionsToken(arg) {
  const s = String(arg || '');
  return /[\s"']/.test(s) ? `"${s.replace(/(["\\])/g, '\\$1')}"` : s;
}

// ---------------------------------------------------------------- FIFO queue
let running = false;
const waiters = [];

function acquire({ waitMs = DEFAULT_QUEUE_WAIT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('cancelled before start'), { code: 'CANCELLED' }));
    if (!running) { running = true; return resolve(release); }
    const entry = { resolve: null, reject: null, timer: null };
    const cleanup = () => {
      clearTimeout(entry.timer);
      const i = waiters.indexOf(entry);
      if (i >= 0) waiters.splice(i, 1);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => { cleanup(); reject(Object.assign(new Error('cancelled while queued'), { code: 'CANCELLED' })); };
    entry.resolve = () => { cleanup(); resolve(release); };
    entry.reject = reject;
    entry.timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error(`executor queue wait exceeded ${waitMs} ms`), { code: 'QUEUE_TIMEOUT' })); }, waitMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    waiters.push(entry);
  });
}

function release() {
  const next = waiters.shift();
  if (next) next.resolve();
  else running = false;
}

export function isExecutorBusy() { return running; }
export function executorQueueLength() { return waiters.length; }

// ---------------------------------------------------------------- tail buffer
export function createTail(max = MAX_TAIL_BYTES) {
  let chunks = [];
  let size = 0;
  let total = 0;
  return {
    push(buf) {
      const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
      total += b.length;
      chunks.push(b);
      size += b.length;
      while (size > max && chunks.length) {
        const over = size - max;
        if (chunks[0].length <= over) { size -= chunks[0].length; chunks.shift(); }
        else { chunks[0] = chunks[0].subarray(over); size -= over; }
      }
    },
    text() { return Buffer.concat(chunks).toString('utf8'); },
    get total() { return total; },
    get truncated() { return total > size; },
  };
}

// ---------------------------------------------------------------- audit log
function auditDir() {
  return process.env.ENGINEERING_AUDIT_DIR || (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(os.tmpdir(), 'paf-engineering'));
}
export function auditFile() { return path.join(auditDir(), 'engineering-audit.jsonl'); }

export async function appendAudit(entry, { maxBytes = 1024 * 1024, keep = 3 } = {}) {
  try {
    const file = auditFile();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const st = await fsp.stat(file).catch(() => null);
    if (st && st.size >= maxBytes) {
      for (let i = keep - 1; i >= 1; i -= 1) await fsp.rename(`${file}.${i}`, `${file}.${i + 1}`).catch(() => {});
      await fsp.rename(file, `${file}.1`).catch(() => {});
      await fsp.rm(`${file}.${keep + 1}`, { force: true }).catch(() => {});
    }
    await fsp.appendFile(file, `${redactText(JSON.stringify({ at: new Date().toISOString(), ...entry }))}\n`);
  } catch { /* auditing must never break a job */ }
}

// ---------------------------------------------------------------- process helpers
function groupAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0);
    return true;
  } catch { return false; }
}

function killWindowsTree(pid, force = false) {
  if (!pid) return;
  const args = ['/PID', String(pid), '/T'];
  if (force) args.push('/F');
  try {
    // Use the fixed Windows process-tree utility without a shell; PID is numeric and owned by this executor.
    execFileSync('taskkill', args, { stdio: 'ignore', windowsHide: true, timeout: 5000 });
  } catch { /* process already exited or taskkill unavailable */ }
}

export async function killGroup(pid, graceMs = KILL_GRACE_MS) {
  if (!pid) return;
  if (process.platform === 'win32') {
    killWindowsTree(pid);
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ }
    const until = Date.now() + graceMs;
    while (Date.now() < until && groupAlive(pid)) await new Promise((r) => setTimeout(r, 50));
    if (groupAlive(pid)) {
      killWindowsTree(pid, true);
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ }
  const until = Date.now() + graceMs;
  while (Date.now() < until && groupAlive(pid)) await new Promise((r) => setTimeout(r, 50));
  if (groupAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
}

function npmCacheDir(homeDir, network = false) {
  const base = process.env.ENGINEERING_NPM_CACHE
    || (network && process.env.DATA_DIR ? path.join(path.resolve(process.env.DATA_DIR), 'npm-cache') : path.join(homeDir || os.tmpdir(), 'npm-cache'));
  try { fs.mkdirSync(base, { recursive: true }); } catch { /* */ }
  return base;
}

export function resolveNpmCliPath() {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ...pathDirs.map((dir) => path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ];
  for (const dir of pathDirs) {
    const shim = path.join(dir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
    try {
      const target = fs.realpathSync(shim);
      if (path.extname(target).toLowerCase() === '.js') candidates.push(target);
    } catch { /* npm may not be installed in this PATH directory */ }
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch { /* try the next standard npm installation location */ }
  }
  throw new Error('npm CLI not found; ensure npm is installed alongside Node.js.');
}

function commandArgsFor(argv, permissionArgs, extraPreloadArgs = []) {
  if (argv[0] === 'npm') return [resolveNpmCliPath(), ...argv.slice(1)];
  const rest = [...argv.slice(1)];
  if (argv[0] === 'node' && rest.includes('--test') && !rest.some((a) => a.startsWith('--experimental-test-isolation'))) {
    rest.unshift('--experimental-test-isolation=none');
  }
  return [...permissionArgs, ...extraPreloadArgs, ...rest];
}

function binaryFor(argv0) {
  return argv0 === 'node' || argv0 === 'npm' ? process.execPath : argv0;
}

function finish({ name, argv, exitCode, signal, timedOut, cancelled, spawnError, durationMs, out, err }) {
  const stdoutTail = redactText(out.text());
  const stderrTail = redactText(err.text());
  let status;
  let classification = null;
  if (spawnError) {
    status = /ENOENT/.test(spawnError) ? STATUS.NOT_AVAILABLE : STATUS.FAIL;
    classification = { class: status === STATUS.NOT_AVAILABLE ? 'ENV_MISSING_BINARY' : 'UNKNOWN', aiRepair: false };
  } else if (timedOut) {
    status = STATUS.NOT_TESTED;
    classification = { ...classifyFailure('timed out'), class: 'ENV_TIMEOUT', aiRepair: false };
  } else if (cancelled) {
    status = STATUS.NOT_TESTED;
    classification = { class: 'ENV_CANCELLED', aiRepair: false, userEn: 'Cancelled.', userVi: 'Đã hủy.' };
  } else if (exitCode === 0) {
    status = STATUS.PASS;
  } else {
    classification = classifyFailure(`${stderrTail}\n${stdoutTail}`.slice(-8000));
    status = /^ENV_/.test(classification.class) ? STATUS.NOT_TESTED : STATUS.FAIL;
  }
  const origin = status === STATUS.PASS
    ? null
    : (/^ENV_/.test(String(classification?.class || '')) || (String(name || '').startsWith('npm') && /ENOTFOUND|EAI_AGAIN|ECONN|network/i.test(`${stderrTail}\n${stdoutTail}`))
      ? 'env'
      : (timedOut ? 'tool' : (exitCode != null ? 'product' : 'tool')));
  return {
    ok: status === STATUS.PASS,
    status,
    ...(origin ? { origin } : {}),
    command: name,
    argv: argv.map((a) => redactText(a)),
    exitCode: exitCode ?? null,
    signal: signal || null,
    timedOut: Boolean(timedOut),
    cancelled: Boolean(cancelled),
    durationMs,
    stdoutTail,
    stderrTail,
    stdoutTruncated: out.truncated,
    stderrTruncated: err.truncated,
    classification,
    error: spawnError || (timedOut ? 'timeout' : cancelled ? 'cancelled' : exitCode === 0 ? null : `exit ${exitCode}`),
    // compat aliases
    stdout: stdoutTail,
    stderr: stderrTail,
  };
}

/**
 * Run a resolved command to completion.
 */
async function runResolved(resolved, { projectRoot, cwd, timeoutMs = 60_000, signal, port = null, extraEnv = {}, input = null, queueWaitMs, allowChildProcess = false } = {}) {
  let releaseFn = null;
  try {
    // Only heavy commands (install/test/build) share the FIFO queue; node --check is light.
    if (resolved.heavy) releaseFn = await acquire({ waitMs: queueWaitMs ?? DEFAULT_QUEUE_WAIT_MS, signal });
  } catch (e) {
    const out = createTail(); const err = createTail();
    const r = finish({ name: resolved.name, argv: resolved.argv, exitCode: null, cancelled: e.code === 'CANCELLED', timedOut: false, spawnError: e.code === 'CANCELLED' ? null : String(e.message), durationMs: 0, out, err });
    if (e.code === 'QUEUE_TIMEOUT') { r.status = STATUS.NOT_TESTED; r.classification = { class: 'ENV_QUEUE_TIMEOUT', aiRepair: false }; }
    await appendAudit({ command: resolved.name, argv: resolved.argv, status: r.status, error: r.error });
    return r;
  }
  const started = Date.now();
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paf-exec-home-'));
  const out = createTail();
  const err = createTail();
  let child = null;
  let timedOut = false;
  let cancelled = false;
  let spawnError = null;
  let exitCode = null;
  let exitSignal = null;
  let timer = null;
  let onAbort = null;
  let streamsClosed = Promise.resolve();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const effectiveProjectRoot = projectRoot || cwd;
  if (process.env.ENGINEERING_REQUIRE_SANDBOX === '1' && !resolved.network && !supportsNodePermission()) {
    return rejected('sandbox isolation required (Node --permission unavailable)', resolved.name);
  }
  const directNodeArgv = tryUnwrapDirectNodeScript(resolved, effectiveProjectRoot);
  const effectiveArgv = directNodeArgv || resolved.argv;
  const useNetGuard = !resolved.network && process.env.ENGINEERING_DISABLE_NET_GUARD !== '1' && ['npm.test', 'npm.build', 'npm.run', 'node.test', 'node.check', 'node.start'].includes(resolved.name);
  let netGuardPath = null;
  let portsFilePath = null;
  let scriptShellPath = null;
  if (useNetGuard) {
    netGuardPath = path.join(homeDir, 'paf-net-guard.cjs');
    portsFilePath = path.join(homeDir, 'paf-ports.txt');
    await fsp.writeFile(netGuardPath, buildNetworkDenyPreloadSource(), { mode: 0o644 });
  }
  const requestedChildProc = Boolean(allowChildProcess && ['node.start', 'node.test', 'npm.test'].includes(resolved.name));
  const useOsNamespaceSandbox = !resolved.network && requestedChildProc && supportsLinuxNamespaceSandbox();
  if (!resolved.network && requestedChildProc && !useOsNamespaceSandbox && process.env.PAF_ALLOW_UNISOLATED_CHILD_PROCESS !== '1') {
    await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => {});
    releaseFn?.();
    await appendAudit({ command: resolved.name, argv: resolved.argv, status: 'REJECTED', reason: 'os_sandbox_unavailable_for_child_process' });
    return {
      ...rejected('OS-level namespace sandbox unavailable for allowChildProcess (set PAF_ALLOW_UNISOLATED_CHILD_PROCESS=1 only inside an already-isolated container)', resolved.name),
      status: STATUS.NOT_TESTED,
      reasonCode: 'ENV_SANDBOX_UNAVAILABLE',
      classification: {
        class: 'ENV_SANDBOX_UNAVAILABLE',
        aiRepair: false,
        userEn: 'OS-level sandbox is unavailable on this host; isolated child-process tests could not run.',
        userVi: 'Sandbox cấp hệ điều hành không khả dụng trên máy chủ này; kiểm thử tiến trình con cô lập chưa thể chạy.',
      },
    };
  }
  let nsWrapperPath = null;
  const cacheDir = npmCacheDir(homeDir, resolved.network);
  if (useOsNamespaceSandbox) {
    nsWrapperPath = await writeLinuxNamespaceWrapper({ homeDir, projectRoot: effectiveProjectRoot, cwd, cacheDir });
  }
  const permArgs = buildNodePermissionArgs({
    command: resolved.name,
    projectRoot: effectiveProjectRoot,
    cwd,
    homeDir,
    writable: resolved.name !== 'node.check',
    allowChildProcess: requestedChildProc,
    extraReadPaths: netGuardPath ? [netGuardPath] : [],
  });
  const preloadArgs = netGuardPath && (effectiveArgv[0] === 'node') ? ['-r', netGuardPath] : [];
  let spawnArgv = effectiveArgv;
  if (effectiveArgv[0] === 'npm' && ['npm.test', 'npm.build', 'npm.run', 'npm.start'].includes(resolved.name)) {
    const childNodeOpts = [...permArgs, ...(netGuardPath ? ['-r', netGuardPath] : [])].map(formatNodeOptionsToken).join(' ');
    if (process.platform !== 'win32' && childNodeOpts) {
      scriptShellPath = path.join(homeDir, 'paf-script-shell.sh');
      await fsp.writeFile(
        scriptShellPath,
        `#!/bin/sh\nexport NODE_OPTIONS=${JSON.stringify(childNodeOpts)}\nexec /bin/sh "$@"\n`,
        { mode: 0o755 },
      );
      spawnArgv = [...effectiveArgv, `--script-shell=${scriptShellPath}`];
    }
  }
  try {
    const env = buildChildEnv({
      nodeEnv: resolved.nodeEnv,
      homeDir,
      cacheDir,
      port,
      extraEnv: {
        TMPDIR: homeDir,
        ...(portsFilePath ? { PAF_NET_GUARD_PORTS_FILE: portsFilePath } : {}),
        ...(useOsNamespaceSandbox ? { PAF_OS_SANDBOX: 'unshare-chroot' } : {}),
        ...extraEnv,
      },
    });
    if (allowChildProcess && effectiveArgv[0] === 'node' && (permArgs.length || netGuardPath)) {
      const childNodeOpts = [...permArgs, ...(netGuardPath ? ['-r', netGuardPath] : [])].map(formatNodeOptionsToken).join(' ');
      if (childNodeOpts) env.NODE_OPTIONS = childNodeOpts;
    }
    await new Promise((resolve) => {
      try {
        const innerBin = binaryFor(spawnArgv[0]);
        const innerArgs = commandArgsFor(spawnArgv, permArgs, preloadArgs);
        const launchBin = nsWrapperPath ? 'unshare' : innerBin;
        const launchArgs = nsWrapperPath
          ? ['-r', '-m', '-n', '--', '/bin/sh', nsWrapperPath, innerBin, ...innerArgs]
          : innerArgs;
        child = spawn(launchBin, launchArgs, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { spawnError = String(e.message || e); return resolve(); }
      child.stdout.on('data', (b) => out.push(b));
      child.stderr.on('data', (b) => err.push(b));
      streamsClosed = Promise.all([
        new Promise((r) => child.stdout.once('close', r)),
        new Promise((r) => child.stderr.once('close', r)),
      ]);
      child.on('error', (e) => { spawnError = String(e.message || e); resolve(); });
      child.on('exit', (code, sig) => { exitCode = code; exitSignal = sig; resolve(); });
      if (input != null) child.stdin.write(String(input));
      child.stdin.end();
      timer = setTimeout(() => { timedOut = true; killGroup(child.pid).catch(() => {}); }, timeoutMs);
      if (signal) {
        onAbort = () => { cancelled = true; killGroup(child.pid).catch(() => {}); };
        if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  } finally {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener?.('abort', onAbort);
    // Let buffered output drain, then ALWAYS clean the whole process group — grandchildren must
    // never outlive the call (they could also hold the pipes open forever).
    await Promise.race([streamsClosed, sleep(300)]);
    if (child?.pid) await killGroup(child.pid, 500);
    await Promise.race([streamsClosed, sleep(500)]);
    await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => {});
    releaseFn?.();
  }
  const result = finish({ name: resolved.name, argv: resolved.argv, exitCode, signal: exitSignal, timedOut, cancelled, spawnError, durationMs: Date.now() - started, out, err });
  await appendAudit({ command: resolved.name, argv: result.argv, cwd: path.basename(String(cwd || '')), status: result.status, exitCode: result.exitCode, signal: result.signal, timedOut: result.timedOut, cancelled: result.cancelled, durationMs: result.durationMs, class: result.classification?.class || null });
  return result;
}

function rejected(reason, name = null) {
  return {
    ok: false, status: STATUS.FAIL, command: name, argv: [], exitCode: null, signal: null, timedOut: false, cancelled: false,
    durationMs: 0, stdoutTail: '', stderrTail: '', stdout: '', stderr: '', classification: { class: 'POLICY_REJECTED', aiRepair: false },
    error: `policy: ${reason}`, policyRejected: true,
  };
}

/** Run a named command, e.g. execNamed('npm.test', [], { projectRoot }). */
export async function execNamed(name, args = [], opts = {}) {
  const projectRoot = opts.projectRoot || opts.cwd;
  if (!projectRoot) return rejected('projectRoot required', name);
  const resolved = resolveNamedCommand(name, args, { projectRoot });
  if (!resolved.ok) {
    await appendAudit({ command: name, args, status: 'REJECTED', reason: resolved.reason });
    return rejected(resolved.reason, name);
  }
  const cwd = opts.cwd || projectRoot;
  const r = path.resolve(projectRoot);
  if (path.resolve(cwd) !== r && !path.resolve(cwd).startsWith(r + path.sep)) return rejected('cwd outside project root', name);
  return runResolved(resolved, { ...opts, projectRoot, cwd });
}

/** Back-compat entry: raw argv is parsed into a named command (and rejected if it does not map). */
export async function execControlled(argv, { cwd, projectRoot, timeoutMs = 60_000, env = {}, input = null, signal, port, queueWaitMs, allowChildProcess = false } = {}) {
  const parsed = parseArgv(argv);
  if (!parsed.ok) {
    await appendAudit({ argv: Array.isArray(argv) ? argv : [], status: 'REJECTED', reason: parsed.reason });
    return rejected(parsed.reason);
  }
  return execNamed(parsed.name, parsed.args, { cwd, projectRoot: projectRoot || cwd, timeoutMs, extraEnv: env, input, signal, port, queueWaitMs, allowChildProcess });
}

// ---------------------------------------------------------------- long-running app processes
const liveApps = new Set();
let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => { for (const h of liveApps) { try { process.kill(-h.pid, 'SIGKILL'); } catch { /* */ } } });
}

/**
 * Start an app (node.start / npm.start) as a tracked process group. Not queued: the caller holds it
 * only while probing and must call stop(). Returns { ok, handle | error }.
 */
export async function startControlled(name, args = [], { projectRoot, cwd, port, extraEnv = {}, signal, allowChildProcess = false } = {}) {
  if (!['node.start', 'npm.start'].includes(name)) return rejected('only node.start / npm.start may run as an app', name);
  const resolved = resolveNamedCommand(name, args, { projectRoot });
  if (!resolved.ok) return rejected(resolved.reason, name);
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'paf-app-home-'));
  const env = buildChildEnv({ nodeEnv: 'production', homeDir, cacheDir: npmCacheDir(homeDir, false), port, extraEnv: { HOST: '0.0.0.0', TMPDIR: homeDir, ...extraEnv } });
  const permArgs = buildNodePermissionArgs({ command: name, projectRoot, cwd: cwd || projectRoot, homeDir, writable: true, allowChildProcess });
  const effectiveArgs = commandArgsFor(resolved.argv, permArgs);
  const out = createTail();
  const err = createTail();
  let child;
  try {
    child = spawn(binaryFor(resolved.argv[0]), effectiveArgs, { cwd: cwd || projectRoot, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => {});
    return { ...rejected(String(e.message || e), name), status: STATUS.NOT_AVAILABLE };
  }
  const started = Date.now();
  let exited = null;
  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, sig) => { exited = { code, signal: sig, at: Date.now() }; resolve(exited); });
    child.on('error', (e) => { exited = { code: null, signal: null, error: String(e.message || e), at: Date.now() }; resolve(exited); });
  });
  child.stdout.on('data', (b) => out.push(b));
  child.stderr.on('data', (b) => err.push(b));
  const handle = {
    pid: child.pid,
    port,
    name,
    startedAt: started,
    get exited() { return exited; },
    exitPromise,
    logs() { return { stdoutTail: redactText(out.text()), stderrTail: redactText(err.text()) }; },
    async stop() {
      liveApps.delete(handle);
      await killGroup(child.pid);
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1000))]);
      // A grandchild may still hold the pipes open; never let them keep the Builder's event loop alive.
      try { child.stdout?.destroy(); child.stderr?.destroy(); child.unref(); } catch { /* */ }
      await fsp.rm(homeDir, { recursive: true, force: true }).catch(() => {});
      await appendAudit({ command: name, argv: resolved.argv, event: 'stop', durationMs: Date.now() - started, exit: exited });
      return { stopped: true, alive: groupAlive(child.pid) };
    },
  };
  liveApps.add(handle);
  installExitHook();
  if (signal) signal.addEventListener('abort', () => { handle.stop().catch(() => {}); }, { once: true });
  await appendAudit({ command: name, argv: resolved.argv, event: 'start', port });
  return { ok: true, status: STATUS.PASS, handle };
}

export function liveAppCount() { return liveApps.size; }
export async function stopAllApps() { for (const h of [...liveApps]) await h.stop().catch(() => {}); }
export { groupAlive };
