/**
 * Real consumer for agentLifecycleHooks (v1.58.7, P2).
 *
 * Writes secret-redacted, bounded, rotated JSONL entries for tool, file,
 * recovery, task, stage, checkpoint, and verification lifecycle events.
 * Hooks remain strictly observational and never grant permissions.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AGENT_LIFECYCLE_EVENTS, agentLifecycleHooks } from './lifecycle-hooks.js';
import { redactDeep, redactText } from '../engineering/redact.js';

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_KEEP_FILES = 3;

function defaultAuditPath(dataDir = null) {
  const dir = dataDir
    || process.env.AGENT_AUDIT_DIR
    || (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(os.tmpdir(), 'paf-agent-audit'));
  return path.join(dir, 'agent-lifecycle-audit.jsonl');
}

function summarizePayload(payload = {}) {
  const safe = redactDeep(payload);
  const out = {};
  for (const [k, v] of Object.entries(safe || {})) {
    if (v === undefined || k === 'event') continue;
    if (typeof v === 'string') out[k] = v.slice(0, 320);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 12);
    else out[k] = String(v).slice(0, 160);
  }
  return out;
}

export function installHooksAuditLogger({
  hooks = agentLifecycleHooks,
  filePath = null,
  dataDir = null,
  events = AGENT_LIFECYCLE_EVENTS,
  maxBytes = DEFAULT_MAX_BYTES,
  keep = DEFAULT_KEEP_FILES,
} = {}) {
  const target = filePath ? path.resolve(filePath) : defaultAuditPath(dataDir);
  const disposers = [];
  let writeChain = Promise.resolve();

  const appendLine = async (entry) => {
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      const st = await fsp.stat(target).catch(() => null);
      if (st && st.size >= maxBytes) {
        for (let i = keep - 1; i >= 1; i -= 1) {
          await fsp.rename(`${target}.${i}`, `${target}.${i + 1}`).catch(() => {});
        }
        await fsp.rename(target, `${target}.1`).catch(() => {});
        await fsp.rm(`${target}.${keep + 1}`, { force: true }).catch(() => {});
      }
      const line = `${redactText(JSON.stringify(entry))}\n`;
      await fsp.appendFile(target, line, 'utf8');
    } catch {
      /* audit logging must never break runtime execution */
    }
  };

  for (const evt of events) {
    if (!AGENT_LIFECYCLE_EVENTS.includes(evt)) continue;
    const dispose = hooks.on(
      evt,
      (payload) => {
        const entry = {
          at: new Date().toISOString(),
          event: evt,
          ...summarizePayload(payload),
        };
        writeChain = writeChain.then(() => appendLine(entry));
        return { logged: true };
      },
      { id: `audit_logger:${evt}`, priority: -100, timeoutMs: 1000 },
    );
    disposers.push(dispose);
  }

  return {
    filePath: target,
    eventCount: disposers.length,
    async flush() {
      await writeChain;
    },
    uninstall() {
      for (const fn of disposers) {
        try { fn(); } catch { /* ignore */ }
      }
      disposers.length = 0;
    },
  };
}
