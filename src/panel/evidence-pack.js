/**
 * Evidence Pack v2 Builder & Verifier:
 * Enriches targets with real line ranges, bounded excerpts (<=40 lines),
 * normalized 16-char SHA256 content hashes, semantic anchors, changeType/why/howToEdit,
 * plus relatedFiles and bounded mayRead allowlist so AI Builder avoids whole-repo scans.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildFileOutline, getProjectIndex, isSafeRelPathSegments } from '../services/project-index.js';
import { redactDeep, redactText } from './redact.js';

export function computeContentHash(text = '') {
  const normalized = String(text || '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

function parseLineRange(spec = '', totalLines = 1) {
  const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(String(spec || '').trim());
  if (!m) return { start: 1, end: Math.min(totalLines, 40) };
  const start = Math.max(1, Math.min(totalLines, Number(m[1]) || 1));
  const rawEnd = Number(m[2]) || start;
  const end = Math.max(start, Math.min(totalLines, Math.min(start + 39, rawEnd)));
  return { start, end };
}

function findNearestAnchor(outline = [], targetLine = 1, fileText = '') {
  let best = '';
  let bestLine = -1;
  for (const sym of outline || []) {
    const s = String(sym || '');
    const m = /^L?(\d+)[:\s-]+(.+)$/.exec(s) || /^(.+?)\s*\(L(\d+)\)/.exec(s);
    if (!m) continue;
    const lineNum = Number(/^\d+$/.test(m[1]) ? m[1] : m[2]);
    const label = String(/^\d+$/.test(m[1]) ? m[2] : m[1]).trim();
    if (Number.isFinite(lineNum) && lineNum <= targetLine && lineNum >= bestLine) {
      bestLine = lineNum;
      best = label.slice(0, 120);
    }
  }
  if (best) return best;
  const lines = String(fileText || '').split('\n');
  for (let i = Math.max(0, Math.min(lines.length - 1, targetLine - 1)); i >= 0 && i >= targetLine - 25; i--) {
    const ln = lines[i].trim();
    if (/^(?:export\s+)?(?:async\s+)?(?:function|class|const|let|app\.(?:get|post|put|delete)|r\.(?:get|post|put|delete)|#[a-zA-Z0-9_-]+|\.[a-zA-Z0-9_-]+)/.test(ln)) {
      return ln.slice(0, 120);
    }
  }
  return `line:${targetLine}`;
}

export async function enrichEvidencePackV2({
  sourceDir = '',
  evidencePack = null,
  evidenceLedger = [],
  recon = null,
  goal = '',
  rootCauseHypothesis = '',
  planTasks = [],
} = {}) {
  const base = evidencePack && typeof evidencePack === 'object' ? { ...evidencePack } : {};
  const rawTargets = Array.isArray(base.targets) ? [...base.targets] : [];
  const seen = new Set(rawTargets.map((t) => String(t?.path || '').trim()).filter(Boolean));

  for (const t of planTasks || []) {
    for (const tgt of (t.targets || t.spec?.targets || [])) {
      const p = String(tgt?.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
      if (p && !seen.has(p)) {
        seen.add(p);
        rawTargets.push({ ...tgt, path: p });
      }
    }
  }

  let index = null;
  if (sourceDir) {
    index = await getProjectIndex(sourceDir).catch(() => null);
  }
  const knownFiles = Array.isArray(base.knownFiles) && base.knownFiles.length
    ? base.knownFiles
    : (Array.isArray(recon?.knownFiles) && recon.knownFiles.length
      ? recon.knownFiles
      : (index?.files || []).map((f) => f.path));
  const knownSet = new Set(knownFiles.map((f) => String(f).replace(/\\/g, '/').replace(/^\/+/, '')));

  const enrichedTargets = [];
  const relatedSet = new Set(Array.isArray(base.relatedFiles) ? base.relatedFiles : []);
  const mayReadSet = new Set(Array.isArray(base.mayRead) ? base.mayRead : []);

  for (const raw of rawTargets.slice(0, 10)) {
    const rel = String(raw?.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || !isSafeRelPathSegments(rel)) continue;
    const isCreate = Boolean(raw.create) || (knownSet.size > 0 && !knownSet.has(rel));
    mayReadSet.add(rel);

    if (isCreate || !sourceDir) {
      enrichedTargets.push({
        path: rel,
        lines: raw.lines ? String(raw.lines) : '1-1',
        excerpt: redactText(String(raw.excerpt || '')).split('\n').slice(0, 40).join('\n'),
        contentHash: raw.contentHash || computeContentHash(raw.excerpt || rel),
        anchor: raw.anchor || (isCreate ? 'new_file' : 'line:1'),
        changeType: raw.changeType || (isCreate ? 'add' : 'modify'),
        why: redactText(String(raw.why || base.rootCauseHypothesis || goal || 'Scoped target file')).slice(0, 220),
        howToEdit: redactText(String(raw.howToEdit || (isCreate ? `Create ${rel} as specified.` : `Apply minimal anchored diff inside ${rel}.`))).slice(0, 260),
        ...(isCreate ? { create: true } : {}),
      });
      continue;
    }

    const fullPath = path.join(sourceDir, rel);
    const body = await fs.readFile(fullPath, 'utf8').catch(() => null);
    if (body == null) {
      enrichedTargets.push({
        path: rel,
        lines: raw.lines ? String(raw.lines) : '1-1',
        excerpt: redactText(String(raw.excerpt || '')).split('\n').slice(0, 40).join('\n'),
        contentHash: raw.contentHash || computeContentHash(raw.excerpt || ''),
        anchor: raw.anchor || 'new_file',
        changeType: raw.changeType || 'add',
        why: redactText(String(raw.why || goal || 'Create missing file')).slice(0, 220),
        howToEdit: redactText(String(raw.howToEdit || `Create ${rel}.`)).slice(0, 260),
        create: true,
      });
      continue;
    }

    const linesArr = body.replace(/\r\n/g, '\n').split('\n');
    const totalLines = Math.max(1, linesArr.length);
    let range = parseLineRange(raw.lines, totalLines);
    // If lines wasn't explicitly set and we have an evidenceLedger entry with a line match, prefer it
    if (!raw.lines && Array.isArray(evidenceLedger)) {
      const ev = evidenceLedger.find((e) => e?.path === rel && e?.lines);
      if (ev?.lines) range = parseLineRange(ev.lines, totalLines);
    }
    const excerptLines = linesArr.slice(range.start - 1, range.end).slice(0, 40);
    const excerptRaw = excerptLines.join('\n');
    const actualEnd = range.start + excerptLines.length - 1;
    const outline = buildFileOutline(rel, body);
    const anchor = raw.anchor || findNearestAnchor(outline, range.start, body);
    const contentHash = computeContentHash(excerptRaw);

    enrichedTargets.push({
      path: rel,
      lines: `${range.start}-${Math.max(range.start, actualEnd)}`,
      excerpt: redactText(excerptRaw).slice(0, 3500),
      contentHash,
      anchor,
      changeType: ['add', 'modify', 'remove'].includes(raw.changeType) ? raw.changeType : 'modify',
      why: redactText(String(raw.why || base.rootCauseHypothesis || rootCauseHypothesis || goal || 'Identified by AI Panel recon')).slice(0, 220),
      howToEdit: redactText(String(raw.howToEdit || `Inspect lines ${range.start}-${Math.max(range.start, actualEnd)} around "${anchor}" and patch minimally.`)).slice(0, 260),
    });

    // Discover related files via import/href/src references if index available
    if (index?.served?.servedAssets?.length) {
      for (const asset of index.served.servedAssets.slice(0, 8)) {
        if (asset !== rel) relatedSet.add(asset);
      }
    }
    if (index?.served?.entryPoint && index.served.entryPoint !== rel) {
      relatedSet.add(index.served.entryPoint);
    }
  }

  for (const r of relatedSet) {
    if (mayReadSet.size < 16) mayReadSet.add(r);
  }
  if (knownSet.has('package.json') && mayReadSet.size < 16) mayReadSet.add('package.json');
  for (const rel of (recon?.relevantFiles || []).slice(0, 6)) {
    if (mayReadSet.size < 16 && (!knownSet.size || knownSet.has(rel))) mayReadSet.add(rel);
  }

  return redactDeep({
    ...base,
    version: 2,
    targets: enrichedTargets,
    relatedFiles: [...relatedSet].slice(0, 12),
    mayRead: [...mayReadSet].slice(0, 16),
    sourceHash: base.sourceHash || recon?.sourceHash || index?.sourceHash || null,
    rootCauseHypothesis: redactText(String(base.rootCauseHypothesis || rootCauseHypothesis || '')).slice(0, 900),
  });
}

export async function verifyEvidencePackHashes(sourceDir, evidencePack) {
  if (!sourceDir || !evidencePack || !Array.isArray(evidencePack.targets)) {
    return { ok: true, mismatches: [] };
  }
  const mismatches = [];
  for (const t of evidencePack.targets) {
    if (!t?.path || t.create || !t.contentHash) continue;
    const body = await fs.readFile(path.join(sourceDir, t.path), 'utf8').catch(() => null);
    if (body == null) {
      mismatches.push({ path: t.path, reason: 'missing_file' });
      continue;
    }
    const lines = body.replace(/\r\n/g, '\n').split('\n');
    const range = parseLineRange(t.lines, Math.max(1, lines.length));
    const slice = lines.slice(range.start - 1, range.end).slice(0, 40).join('\n');
    const currentHash = computeContentHash(slice);
    if (currentHash !== t.contentHash) {
      mismatches.push({ path: t.path, expected: t.contentHash, actual: currentHash, lines: t.lines });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

export default {
  computeContentHash,
  enrichEvidencePackV2,
  verifyEvidencePackHashes,
};
