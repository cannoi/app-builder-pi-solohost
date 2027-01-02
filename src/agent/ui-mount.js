/**
 * Mounts the unified Agent API surface (v1.40.0): live diff stream + status API.
 * UI integration lives directly inside the redesigned unified workspace & split-view Preview.
 */
import { listDiffs, subscribeDiffs } from './diff-stream.js';
import { agentMode } from './agent-mode.js';
import { AGENT_TOOL_CATALOG } from '../ai/agent-tools.js';

export const AGENT_MODULE_URL = '/agent-module/agent-module.js';

export function injectAgentModule(html) {
  return String(html || '');
}

export function mountAgentUi(app, { log } = {}) {
  app.get('/api/agent/status', (req, res) => {
    res.json({ ...agentMode(), nativeToolCalling: true, tools: AGENT_TOOL_CATALOG.map((t) => t.name) });
  });

  app.get('/api/agent/diffs', (req, res) => {
    res.json({ diffs: listDiffs({ since: req.query.since, projectId: req.query.projectId || null, jobId: req.query.jobId || null, limit: req.query.limit }) });
  });

  app.get('/api/agent/diffs/stream', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const projectId = req.query.projectId || null;
    let closed = false;
    const isGone = () => closed || res.destroyed || res.writableEnded || res.closed || req.aborted || Boolean(req.socket?.destroyed);
    const safeWrite = (chunk) => {
      if (isGone()) return false;
      try {
        res.write(chunk);
        return true;
      } catch {
        done();
        return false;
      }
    };
    const send = (ev) => {
      if (!projectId || ev.projectId === projectId) {
        safeWrite(`id: ${ev.id}\nevent: diff\ndata: ${JSON.stringify(ev)}\n\n`);
      }
    };
    let off = () => {};
    const ping = setInterval(() => {
      if (!safeWrite(': ping\n\n')) done();
    }, 20_000);
    ping.unref?.();
    const done = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      try { off(); } catch { /* ignore */ }
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch { /* closed */ }
      }
    };
    for (const ev of listDiffs({ since: req.query.since, projectId, limit: 50 })) {
      if (isGone()) break;
      send(ev);
    }
    safeWrite(': ready\n\n');
    off = subscribeDiffs(send);
    res.once('close', done);
    res.once('error', done);
    req.once('aborted', done);
  });
  log?.info?.('Agent UI mounted', { diffs: '/api/agent/diffs', module: AGENT_MODULE_URL });
}
