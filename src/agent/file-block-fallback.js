import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Fallback "file-block" protocol (P1.6).
 * Used ONLY after 2 strong tool-calling models failed to execute native tool calling.
 * Parses responses shaped like:
 *   === FILE: public/index.html ===
 *   ```html
 *   ...
 *   ```
 * or:
 *   ```html:public/index.html
 *   ...
 *   ```
 * and writes files safely within the sandbox directory.
 */

export const FILE_BLOCK_INSTRUCTIONS = `FILE-BLOCK FALLBACK FORMAT (since native tool calls failed):
Return each file inside its own labeled block headed by its relative path. Do NOT return JSON.
Example:
=== FILE: package.json ===
\`\`\`json
{ ... }
\`\`\`
=== FILE: src/server.js ===
\`\`\`js
...
\`\`\`
Write complete, runnable files with no placeholders or "...".`;

function sanitizeRelPath(raw = '') {
  const clean = String(raw || '').trim().replace(/^['"`]|['"`]$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || clean.split('/').some((p) => !p || p === '.' || p === '..')) return null;
  if (/(?:^|\/)(?:\.env(?:\.(?!example|sample|template).*)?|\.git|node_modules|\.ssh)(?:\/|$)/i.test(clean)) return null;
  return clean;
}

export function parseFileBlocks(text = '') {
  const src = String(text || '');
  const out = [];
  const seen = new Map();
  const push = (rawPath, content) => {
    const p = sanitizeRelPath(rawPath);
    if (!p) return;
    const body = String(content || '').replace(/\r\n/g, '\n');
    if (seen.has(p)) {
      out[seen.get(p)].content = body;
    } else {
      seen.set(p, out.length);
      out.push({ path: p, content: body });
    }
  };

  // Format 1: === FILE: path/to/file === followed by fenced block
  const reHeader = /===\s*FILE:\s*([^\n=]+?)\s*===\s*\r?\n```[^\n]*\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = reHeader.exec(src))) push(m[1], m[2]);

  // Format 1b: === FILE: path/to/file === ... === END FILE === (un-fenced markers)
  if (!out.length) {
    const reEndFile = /===\s*FILE:\s*([^\n=]+?)\s*===\s*\r?\n([\s\S]*?)\r?\n===\s*END\s+FILE\s*===/gi;
    while ((m = reEndFile.exec(src))) push(m[1], m[2]);
  }

  // Format 2: ```lang:path/to/file ... ```
  if (!out.length) {
    const reFencePath = /```[a-z0-9_-]*:([^\n`]+?)\r?\n([\s\S]*?)```/gi;
    while ((m = reFencePath.exec(src))) push(m[1], m[2]);
  }

  // Format 3: **path/to/file** or `path/to/file` line followed by fenced block
  if (!out.length) {
    const reLabelFence = /(?:^|\n)(?:###?\s*)?[`*]{0,2}([a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)+)[`*]{0,2}\s*:?\s*\r?\n```[^\n]*\r?\n([\s\S]*?)```/g;
    while ((m = reLabelFence.exec(src))) push(m[1], m[2]);
  }

  return out;
}

export async function writeFileBlocksToSandbox(destDir, blocks = []) {
  const written = [];
  const root = path.resolve(destDir);
  for (const b of blocks) {
    const rel = sanitizeRelPath(b?.path);
    if (!rel) continue;
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) continue;
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, String(b.content || ''), 'utf8');
    written.push(rel);
  }
  return written;
}
