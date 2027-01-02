import path from 'node:path';

const OPEN = /^<builder-(write|delete|cmd)\b([^>]*)>$/i;
const CLOSE = { write: '</builder-write>', delete: '</builder-delete>', cmd: '</builder-cmd>' };
const ATTR = /([a-z][a-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const TAG_PREFIX = '<builder-';

function safePath(raw) {
  const value = String(raw || '').trim().replace(/\\/g, '/');
  if (!value || value.startsWith('/') || /^[a-z]:/i.test(value) || value.split('/').some((p) => !p || p === '.' || p === '..')) return null;
  if (/(?:^|\/)(?:\.env(?:\.|$)|\.git|node_modules|\.ssh)(?:\/|$)/i.test(value)) return null;
  return value;
}

function attrsOf(raw) {
  const attrs = {};
  let m;
  while ((m = ATTR.exec(raw))) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  ATTR.lastIndex = 0;
  return attrs;
}

/**
 * Incremental parser for builder-write/delete/cmd tags. It never writes files.
 * Incomplete blocks are explicitly rejected by finish(); only diff_ready artifacts can be applied.
 */
export class IncrementalBlockParser {
  constructor({ maxBufferChars = 2_000_000 } = {}) {
    this.maxBufferChars = maxBufferChars;
    this.decoder = new TextDecoder();
    this.buffer = '';
    this.state = 'PROSE';
    this.current = null;
    this.artifacts = [];
    this.closed = false;
  }

  push(chunk) {
    if (this.closed) throw new Error('Parser is already closed');
    this.buffer += (typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true }));
    if (this.buffer.length > this.maxBufferChars) throw new Error('Incremental block parser buffer limit exceeded');
    return this.#drain(false);
  }

  #drain(final) {
    const events = [];
    while (this.buffer) {
      if (!this.current) {
        const at = this.buffer.toLowerCase().indexOf(TAG_PREFIX);
        if (at < 0) {
          const keep = final ? 0 : Math.min(TAG_PREFIX.length - 1, this.buffer.length);
          const emit = this.buffer.slice(0, this.buffer.length - keep);
          if (emit) events.push({ type: 'prose', text: emit });
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          this.state = this.buffer ? 'OPEN_TAG' : 'PROSE';
          break;
        }
        if (at > 0) events.push({ type: 'prose', text: this.buffer.slice(0, at) });
        this.buffer = this.buffer.slice(at);
        const end = this.buffer.indexOf('>');
        if (end < 0) { this.state = 'OPEN_TAG'; break; }
        const tagText = this.buffer.slice(0, end + 1);
        const match = OPEN.exec(tagText);
        if (!match) {
          events.push({ type: 'prose', text: this.buffer.slice(0, 1) });
          this.buffer = this.buffer.slice(1);
          this.state = 'PROSE';
          continue;
        }
        const kind = match[1].toLowerCase();
        const attrs = attrsOf(match[2]);
        const filePath = kind === 'cmd' ? null : safePath(attrs.path);
        if (kind !== 'cmd' && !filePath) {
          events.push({ type: 'error', code: 'INVALID_ARTIFACT_PATH', message: 'Unsafe or missing builder artifact path.' });
          this.buffer = this.buffer.slice(end + 1);
          continue;
        }
        this.current = { id: `artifact-${this.artifacts.length + 1}`, kind, path: filePath, content: '', status: 'streaming' };
        this.artifacts.push(this.current);
        this.buffer = this.buffer.slice(end + 1);
        this.state = 'IN_BLOCK';
        events.push({ type: 'artifact', artifact: { ...this.current } });
        continue;
      }
      const close = CLOSE[this.current.kind];
      const at = this.buffer.toLowerCase().indexOf(close);
      if (at < 0) {
        const keep = final ? 0 : Math.max(0, close.length - 1);
        const take = this.buffer.length - keep;
        if (take > 0) {
          this.current.content += this.buffer.slice(0, take);
          this.buffer = this.buffer.slice(take);
          events.push({ type: 'artifact_delta', id: this.current.id, delta: this.current.content.slice(-take) });
        }
        this.state = final ? 'INCOMPLETE' : 'IN_BLOCK';
        break;
      }
      if (at > 0) {
        const delta = this.buffer.slice(0, at);
        this.current.content += delta;
        events.push({ type: 'artifact_delta', id: this.current.id, delta });
      }
      this.buffer = this.buffer.slice(at + close.length);
      this.current.status = 'diff_ready';
      events.push({ type: 'artifact', artifact: { ...this.current } });
      this.current = null;
      this.state = 'CLOSED_BLOCK';
    }
    return events;
  }

  finish() {
    if (this.closed) return [];
    this.buffer += this.decoder.decode();
    const events = this.#drain(true);
    if (this.current) {
      this.current.status = 'error';
      this.current.error = 'Stream ended before the closing builder tag; artifact was not made applicable.';
      events.push({ type: 'artifact', artifact: { ...this.current } });
      this.current = null;
      this.state = 'INCOMPLETE';
    }
    if (this.buffer) { events.push({ type: 'prose', text: this.buffer }); this.buffer = ''; }
    this.closed = true;
    return events;
  }

  previewDiff() {
    return this.artifacts.filter((a) => a.status === 'diff_ready').map((a) => ({ id: a.id, type: a.kind, path: a.path, content: a.content }));
  }
}

/** Explicit apply stage. Writes are sequential and atomic; commands are returned for a later executor. */
export async function applyArtifactPreview(rootDir, artifacts, { fs, allowDelete = false } = {}) {
  if (!fs?.mkdir || !fs?.writeFile || !fs?.rename) throw new TypeError('A promise-based fs implementation is required');
  const root = path.resolve(rootDir);
  await fs.mkdir(root, { recursive: true });
  const rootReal = await fs.realpath(root);
  const applied = [];
  const commands = [];
  for (const artifact of artifacts || []) {
    if (artifact?.status && artifact.status !== 'diff_ready') throw new Error(`Artifact ${artifact.id || ''} is not ready to apply`);
    const kind = artifact.kind || artifact.type;
    if (kind === 'cmd') { commands.push(String(artifact.content || '')); continue; }
    const rel = safePath(artifact.path);
    if (!rel) throw new Error('Unsafe artifact path rejected');
    const target = path.resolve(rootReal, rel);
    if (!target.startsWith(rootReal + path.sep)) throw new Error('Artifact path escapes project root');
    const parent = path.dirname(target);
    await fs.mkdir(parent, { recursive: true });
    const parentReal = await fs.realpath(parent);
    if (parentReal !== rootReal && !parentReal.startsWith(rootReal + path.sep)) throw new Error('Artifact path resolves through a symlink outside project root');
    if (kind === 'delete') {
      if (!allowDelete) throw new Error('Delete artifacts require explicit allowDelete approval');
      const existing = await fs.lstat(target);
      if (existing.isSymbolicLink()) throw new Error('Refusing to delete a symbolic link');
      await fs.unlink(target);
      applied.push({ path: rel, action: 'deleted' });
      continue;
    }
    if (kind !== 'write') throw new Error(`Unsupported artifact kind: ${kind}`);
    const existing = await fs.lstat(target).catch(() => null);
    if (existing?.isSymbolicLink()) throw new Error('Refusing to replace a symbolic link');
    const tmp = `${target}.builder-${process.pid}-${applied.length}.tmp`;
    try {
      await fs.writeFile(tmp, String(artifact.content || ''), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fs.rename(tmp, target);
    } catch (error) {
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
    applied.push({ path: rel, action: 'written' });
  }
  return { applied, commands };
}

export function parseBuilderArtifacts(text) {
  const parser = new IncrementalBlockParser();
  const events = [...parser.push(String(text || '')), ...parser.finish()];
  return { events, artifacts: parser.previewDiff(), rejected: parser.artifacts.filter((a) => a.status === 'error') };
}
