/**
 * Unified PreviewRuntimeManager (P0-C) — single source of truth for per-slug live preview state.
 *
 * Tracks: { slug, state, sourceRevision, port, pid, startedAt, lastHealthAt, lastExit, logsTail, verification }
 * Honest states: 'idle' | 'starting' | 'running' | 'crashed' | 'static_only' | 'stopped'
 * Never hides verification/startup errors behind a toggle.
 */
const DEFAULT_STATES = new Set(['idle', 'starting', 'running', 'crashed', 'static_only', 'stopped']);

function normSlug(slug) {
  return String(slug || '').trim().toLowerCase();
}

export class PreviewRuntimeManager {
  constructor() {
    this._entries = new Map();
  }

  _ensure(slug) {
    const key = normSlug(slug);
    if (!key) return null;
    if (!this._entries.has(key)) {
      this._entries.set(key, {
        slug: key,
        state: 'idle',
        sourceRevision: 0,
        port: null,
        url: null,
        pid: null,
        engine: null,
        startedAt: null,
        lastHealthAt: null,
        lastExit: null,
        logsTail: [],
        verification: { status: 'NOT_TESTED', reasons: [] },
      });
    }
    return this._entries.get(key);
  }

  bumpRevision(slug, reason = 'source_changed') {
    const entry = this._ensure(slug);
    if (!entry) return 0;
    entry.sourceRevision = Number(entry.sourceRevision || 0) + 1;
    entry.lastRevisionReason = String(reason || 'source_changed');
    return entry.sourceRevision;
  }

  markRunning(slug, { port = null, url = null, pid = null, engine = 'native-preview', verification = null, sourceRevision = null } = {}) {
    const entry = this._ensure(slug);
    if (!entry) return null;
    entry.state = 'running';
    entry.port = Number(port) > 0 ? Number(port) : entry.port;
    entry.url = url || (entry.port ? `http://127.0.0.1:${entry.port}` : entry.url);
    if (pid != null) entry.pid = Number(pid) || null;
    if (engine) entry.engine = String(engine);
    entry.startedAt = new Date().toISOString();
    entry.lastHealthAt = entry.startedAt;
    entry.lastExit = null;
    if (Number.isInteger(sourceRevision) && sourceRevision > entry.sourceRevision) {
      entry.sourceRevision = sourceRevision;
    } else if (!entry.sourceRevision) {
      entry.sourceRevision = 1;
    }
    if (verification && typeof verification === 'object') {
      entry.verification = {
        status: String(verification.status || 'NOT_TESTED'),
        reasons: Array.isArray(verification.reasons) ? verification.reasons.map(String).slice(0, 8) : [],
      };
    }
    return this.get(slug);
  }

  markState(slug, state, { reason = '', reasons = null, exitCode = null, signal = null, verificationStatus = null } = {}) {
    const entry = this._ensure(slug);
    if (!entry) return null;
    entry.state = DEFAULT_STATES.has(state) ? state : entry.state;
    if (state === 'crashed' || state === 'stopped' || state === 'static_only') {
      if (state === 'crashed' || state === 'stopped') {
        entry.port = null;
        entry.url = null;
        entry.pid = null;
      }
      entry.lastExit = {
        at: new Date().toISOString(),
        code: exitCode,
        signal,
        reason: String(reason || '').slice(0, 300),
      };
    }
    if (Array.isArray(reasons) || verificationStatus) {
      entry.verification = {
        status: verificationStatus || entry.verification.status,
        reasons: Array.isArray(reasons) ? reasons.map(String).slice(0, 8) : (reason ? [String(reason).slice(0, 260)] : entry.verification.reasons),
      };
    } else if (reason && state === 'static_only') {
      entry.verification = {
        status: 'WARNING',
        reasons: [String(reason).slice(0, 260)],
      };
    }
    return this.get(slug);
  }

  recordLog(slug, line) {
    const entry = this._ensure(slug);
    if (!entry || !line) return;
    entry.logsTail.push(String(line).slice(0, 500));
    if (entry.logsTail.length > 40) entry.logsTail.splice(0, entry.logsTail.length - 40);
  }

  recordHealth(slug, ok = true) {
    const entry = this._ensure(slug);
    if (!entry) return;
    if (ok) entry.lastHealthAt = new Date().toISOString();
  }

  get(slug) {
    const entry = this._entries.get(normSlug(slug));
    if (!entry) return null;
    return {
      ...entry,
      logsTail: [...entry.logsTail],
      verification: { ...entry.verification, reasons: [...entry.verification.reasons] },
      lastExit: entry.lastExit ? { ...entry.lastExit } : null,
    };
  }

  list() {
    return [...this._entries.keys()].map((k) => this.get(k)).filter(Boolean);
  }

  unregister(slug) {
    const key = normSlug(slug);
    if (!key) return false;
    return this._entries.delete(key);
  }

  clear() {
    const n = this._entries.size;
    this._entries.clear();
    return n;
  }

  /**
   * Format an honest user-facing banner describing the live preview state in Vietnamese or English.
   */
  formatBanner(slug, lang = 'en') {
    const st = this.get(slug);
    const vi = String(lang || '').toLowerCase().startsWith('vi');
    if (!st || st.state === 'idle' || st.state === 'stopped') {
      return { state: st?.state || 'stopped', text: vi ? 'Chưa chạy xem trước.' : 'Preview is not running.', reasons: st?.verification?.reasons || [] };
    }
    if (st.state === 'starting') {
      return { state: 'starting', text: vi ? 'Đang khởi động ứng dụng…' : 'Starting app preview…', reasons: [] };
    }
    if (st.state === 'crashed') {
      const code = st.lastExit?.code != null ? ` (mã ${st.lastExit.code})` : '';
      const codeEn = st.lastExit?.code != null ? ` (exit code ${st.lastExit.code})` : '';
      return {
        state: 'crashed',
        text: vi ? `App dừng đột ngột${code}.` : `App exited unexpectedly${codeEn}.`,
        reasons: st.verification?.reasons?.length ? st.verification.reasons : (st.lastExit?.reason ? [st.lastExit.reason] : []),
      };
    }
    if (st.state === 'static_only') {
      const reason = st.verification?.reasons?.[0] || st.lastExit?.reason || (vi ? 'máy chủ chưa khởi động được' : 'server could not start');
      return {
        state: 'static_only',
        text: vi ? `Chỉ có giao diện tĩnh vì ${reason}.` : `Static UI only because ${reason}.`,
        reasons: st.verification?.reasons || [reason],
      };
    }
    return {
      state: 'running',
      text: vi ? 'Ứng dụng đang chạy.' : 'App is running.',
      reasons: st.verification?.reasons || [],
    };
  }
}

export const previewRuntimeManager = new PreviewRuntimeManager();
export default previewRuntimeManager;
