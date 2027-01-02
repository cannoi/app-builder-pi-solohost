/**
 * Minimal, zero-dependency MCP stdio JSON-RPC 2.0 client (G11).
 *
 * Security invariants:
 *   - Disabled by default: callers must explicitly supply `trusted: true`.
 *   - Only spawns executables present in `allowedCommands` (never uses a shell).
 *   - Enforces per-request timeouts, byte caps, and clean child teardown.
 *   - Environment is built from a minimal safe allowlist plus explicit caller `env`.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const DEFAULT_ALLOWED_COMMANDS = Object.freeze(['node', 'python3', 'python']);

function buildSafeEnv(extraEnv = {}) {
  const out = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']) {
    if (process.env[key]) out[key] = process.env[key];
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v != null) out[k] = String(v);
  }
  return out;
}

function isCommandAllowed(command, allowedCommands = DEFAULT_ALLOWED_COMMANDS) {
  const raw = String(command || '').trim();
  if (!raw || /[\0\r\n]/.test(raw)) return false;
  const base = path.basename(raw);
  const allowSet = new Set((allowedCommands || []).map((c) => String(c || '').trim()).filter(Boolean));
  return allowSet.has(raw) || allowSet.has(base);
}

/**
 * Create a stdio JSON-RPC 2.0 MCP client supporting newline-delimited JSON messages.
 * Optionally supports Content-Length framing on receive for compatibility with older servers.
 */
export function createMcpStdioClient({
  serverName = 'external',
  command,
  args = [],
  cwd = undefined,
  env = {},
  trusted = false,
  allowedCommands = DEFAULT_ALLOWED_COMMANDS,
  defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
  framing = 'jsonl',
  clientInfo = { name: 'app-builder-pi-solohost', version: '1.58.6' },
} = {}) {
  let child = null;
  let nextId = 1;
  let closed = false;
  let initialized = false;
  let buffer = Buffer.alloc(0);
  const pending = new Map();

  function rejectAll(err) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id == null) return; // notification from server
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const err = new Error(String(msg.error.message || 'MCP RPC error'));
      err.code = msg.error.code ?? 'MCP_RPC_ERROR';
      err.data = msg.error.data;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      // Detect Content-Length header framing if present
      const asAscii = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^Content-Length:\s*\d+/i.test(asAscii)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const sepLen = headerEnd >= 0 ? 4 : -1;
        const altEnd = headerEnd < 0 ? buffer.indexOf('\n\n') : -1;
        const endIdx = headerEnd >= 0 ? headerEnd : altEnd;
        const usedSep = headerEnd >= 0 ? sepLen : 2;
        if (endIdx < 0) return;
        const header = buffer.subarray(0, endIdx).toString('ascii');
        const m = header.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          buffer = buffer.subarray(endIdx + usedSep);
          continue;
        }
        const len = Number(m[1]);
        if (!Number.isFinite(len) || len < 0 || len > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          rejectAll(Object.assign(new Error('MCP frame exceeded max allowed bytes'), { code: 'MCP_FRAME_TOO_LARGE' }));
          return;
        }
        if (buffer.length < endIdx + usedSep + len) return;
        const body = buffer.subarray(endIdx + usedSep, endIdx + usedSep + len).toString('utf8');
        buffer = buffer.subarray(endIdx + usedSep + len);
        try { handleMessage(JSON.parse(body)); } catch { /* ignore malformed frame */ }
        continue;
      }

      const nl = buffer.indexOf(0x0a);
      if (nl < 0) {
        if (buffer.length > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          rejectAll(Object.assign(new Error('MCP message exceeded max allowed bytes'), { code: 'MCP_FRAME_TOO_LARGE' }));
        }
        return;
      }
      const line = buffer.subarray(0, nl).toString('utf8').trim();
      buffer = buffer.subarray(nl + 1);
      if (!line) continue;
      try { handleMessage(JSON.parse(line)); } catch { /* ignore non-JSON stdout noise */ }
    }
  }

  function writeMessage(payload) {
    if (!child || !child.stdin || child.stdin.destroyed || closed) {
      throw Object.assign(new Error(`MCP server "${serverName}" is not connected.`), { code: 'MCP_DISCONNECTED' });
    }
    const json = JSON.stringify(payload);
    if (framing === 'content-length') {
      const body = Buffer.from(json, 'utf8');
      child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      child.stdin.write(body);
    } else {
      child.stdin.write(`${json}\n`);
    }
  }

  function request(method, params = {}, { timeoutMs = defaultTimeoutMs } = {}) {
    if (!child || closed) {
      return Promise.reject(Object.assign(new Error(`MCP server "${serverName}" is not connected.`), { code: 'MCP_DISCONNECTED' }));
    }
    const id = nextId++;
    const limitMs = Math.max(50, Math.min(60_000, Number(timeoutMs) || defaultTimeoutMs));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error(`MCP request "${method}" timed out after ${limitMs}ms`), { code: 'MCP_TIMEOUT' }));
      }, limitMs);
      pending.set(id, { resolve, reject, timer });
      try {
        writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err);
      }
    });
  }

  async function connect({ timeoutMs = defaultTimeoutMs } = {}) {
    if (!trusted) {
      throw Object.assign(new Error(`MCP server "${serverName}" refused: trusted:true is required.`), { code: 'MCP_UNTRUSTED' });
    }
    if (!isCommandAllowed(command, allowedCommands)) {
      throw Object.assign(new Error(`MCP command "${command}" is not in the allowlist.`), { code: 'MCP_COMMAND_DENIED' });
    }
    if (child && initialized && !closed) return { ok: true, serverName, alreadyConnected: true };

    closed = false;
    child = spawn(command, Array.isArray(args) ? args.map(String) : [], {
      cwd,
      env: buildSafeEnv(env),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      drainBuffer();
    });
    child.on('error', (err) => {
      closed = true;
      rejectAll(Object.assign(new Error(`MCP spawn failed: ${err.message}`), { code: 'MCP_SPAWN_ERROR' }));
    });
    child.on('exit', (code, signal) => {
      closed = true;
      rejectAll(Object.assign(new Error(`MCP server "${serverName}" exited (${code ?? signal ?? 'unknown'})`), { code: 'MCP_EXITED' }));
    });

    const initResult = await request('initialize', {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo,
    }, { timeoutMs });
    try {
      writeMessage({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    } catch { /* server may not require notification */ }
    initialized = true;
    return { ok: true, serverName, serverInfo: initResult?.serverInfo || null, protocolVersion: initResult?.protocolVersion || DEFAULT_PROTOCOL_VERSION };
  }

  async function listTools({ timeoutMs = defaultTimeoutMs } = {}) {
    const res = await request('tools/list', {}, { timeoutMs });
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async function callTool(name, toolArgs = {}, { timeoutMs = defaultTimeoutMs } = {}) {
    const toolName = String(name || '').trim();
    if (!toolName) throw Object.assign(new Error('MCP callTool requires a tool name'), { code: 'MCP_INVALID_TOOL' });
    const res = await request('tools/call', { name: toolName, arguments: toolArgs && typeof toolArgs === 'object' ? toolArgs : {} }, { timeoutMs });
    return {
      ok: !res?.isError,
      content: res?.content ?? [],
      structuredContent: res?.structuredContent ?? null,
      raw: res,
    };
  }

  async function close() {
    if (closed && !child) return;
    closed = true;
    initialized = false;
    rejectAll(Object.assign(new Error(`MCP server "${serverName}" closed`), { code: 'MCP_CLOSED' }));
    const proc = child;
    child = null;
    if (proc && !proc.killed) {
      try { proc.stdin?.end(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 400);
        t.unref?.();
        proc.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  }

  return {
    serverName,
    trusted: Boolean(trusted),
    isConnected: () => Boolean(child && initialized && !closed),
    connect,
    listTools,
    callTool,
    close,
  };
}
