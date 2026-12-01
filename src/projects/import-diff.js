import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles } from '../utils/fsx.js';

const SKIP = /(^|\/)(node_modules|\.git|\.output|dist|build|coverage|\.cache|__MACOSX)(\/|$)|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|_upload\.zip|\._[^/]+)$/i;
const TEXT_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|html?|css|scss|md|txt|ya?ml|xml|svg|env(?:\.\w+)?|sh|py|go|php|rb|sql|toml|ini|conf)$/i;
const MAX_SNIPPET_BYTES = 24 * 1024;

function isTextCandidate(rel, buf) {
  const base = path.posix.basename(rel).toLowerCase();
  if (!TEXT_EXT.test(base) && base !== 'dockerfile' && !base.startsWith('.env')) return false;
  if (buf.length > MAX_SNIPPET_BYTES) return false;
  for (let i = 0; i < Math.min(buf.length, 512); i += 1) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function buildTextSnippet(oldText = '', newText = '') {
  const a = String(oldText || '').split(/\r?\n/);
  const b = String(newText || '').split(/\r?\n/);
  const aSet = new Set(a);
  const bSet = new Set(b);
  const removedLines = a.filter((line) => line.trim() && !bSet.has(line));
  const addedLines = b.filter((line) => line.trim() && !aSet.has(line));
  const sample = [
    ...removedLines.slice(0, 4).map((l) => `- ${l.slice(0, 140)}`),
    ...addedLines.slice(0, 4).map((l) => `+ ${l.slice(0, 140)}`),
  ];
  return {
    addedLines: addedLines.length,
    removedLines: removedLines.length,
    snippet: sample.join('\n'),
  };
}

export async function snapshotTree(sourceDir, { withText = false } = {}) {
  const rootResolved = path.resolve(sourceDir);
  const files = (await listFiles(rootResolved).catch(() => []))
    .map((f) => String(f).replace(/\\/g, '/'))
    .filter((f) => f && !SKIP.test(f));
  const entries = {};
  for (const rel of files) {
    try {
      const full = path.resolve(rootResolved, rel);
      if (!full.startsWith(rootResolved + path.sep)) continue;
      const buf = await fs.readFile(full);
      const entry = {
        size: buf.length,
        sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      };
      if (withText && isTextCandidate(rel, buf)) {
        entry.text = buf.toString('utf8');
      }
      entries[rel] = entry;
    } catch { /* skip unreadable */ }
  }
  return { capturedAt: new Date().toISOString(), fileCount: Object.keys(entries).length, entries };
}

export function stripSnapshotText(snapshot) {
  const cleanEntries = {};
  for (const [k, v] of Object.entries(snapshot?.entries || {})) {
    cleanEntries[k] = { size: v.size, sha256: v.sha256 };
  }
  return { capturedAt: snapshot?.capturedAt || new Date().toISOString(), fileCount: Object.keys(cleanEntries).length, entries: cleanEntries };
}

export function diffTrees(before, after) {
  const a = before?.entries || {};
  const b = after?.entries || {};
  const added = [];
  const removed = [];
  const modified = [];
  const unchanged = [];
  const all = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const rel of [...all].sort()) {
    if (!a[rel] && b[rel]) added.push({ path: rel, size: b[rel].size });
    else if (a[rel] && !b[rel]) removed.push({ path: rel, size: a[rel].size });
    else if (a[rel].sha256 !== b[rel].sha256) {
      const item = { path: rel, beforeSize: a[rel].size, afterSize: b[rel].size };
      if (typeof a[rel].text === 'string' && typeof b[rel].text === 'string') {
        const delta = buildTextSnippet(a[rel].text, b[rel].text);
        item.addedLines = delta.addedLines;
        item.removedLines = delta.removedLines;
        if (delta.snippet) item.snippet = delta.snippet;
      }
      modified.push(item);
    } else unchanged.push(rel);
  }
  return {
    added,
    removed,
    modified,
    unchangedCount: unchanged.length,
    summary: {
      added: added.length,
      removed: removed.length,
      modified: modified.length,
      unchanged: unchanged.length,
    },
  };
}

export function formatDiffBrief(diff, { locale = 'en', full = false } = {}) {
  const s = diff.summary || {};
  const cap = (arr) => (full ? arr : arr.slice(0, 8));
  if (locale === 'vi') {
    const lines = [
      `So sánh với bản trước khi import:`,
      `• Thêm: ${s.added || 0} file`,
      `• Mất: ${s.removed || 0} file`,
      `• Sửa: ${s.modified || 0} file`,
      `• Giữ nguyên: ${s.unchanged || 0} file`,
    ];
    if (diff.added?.length) lines.push(`Thêm: ${cap(diff.added).map((x) => x.path).join(', ')}`);
    if (diff.removed?.length) lines.push(`Mất: ${cap(diff.removed).map((x) => x.path).join(', ')}`);
    if (diff.modified?.length) lines.push(`Sửa: ${cap(diff.modified).map((x) => x.path).join(', ')}`);
    return lines.join('\n');
  }
  const lines = [
    `Compared to the version before this import:`,
    `• Added: ${s.added || 0} file(s)`,
    `• Removed: ${s.removed || 0} file(s)`,
    `• Modified: ${s.modified || 0} file(s)`,
    `• Unchanged: ${s.unchanged || 0} file(s)`,
  ];
  if (diff.added?.length) lines.push(`Added: ${cap(diff.added).map((x) => x.path).join(', ')}`);
  if (diff.removed?.length) lines.push(`Removed: ${cap(diff.removed).map((x) => x.path).join(', ')}`);
  if (diff.modified?.length) lines.push(`Modified: ${cap(diff.modified).map((x) => x.path).join(', ')}`);
  return lines.join('\n');
}

export default { snapshotTree, stripSnapshotText, diffTrees, formatDiffBrief };
