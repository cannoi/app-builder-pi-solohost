/**
 * Persistent staging for user-uploaded chat attachments (A6).
 * Preserves raw binary/text files on disk across General -> Created Project attachment
 * so files uploaded before a project exists are never silently dropped.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function sanitizeAttachmentFilename(name = '', fallbackIndex = 0) {
  const base = path.basename(String(name || `attachment-${fallbackIndex + 1}.bin`).replace(/\\/g, '/'));
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return clean || `attachment-${fallbackIndex + 1}.bin`;
}

export function sanitizeStagingId(stagingId = '') {
  const clean = String(stagingId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return clean.length >= 6 ? clean : '';
}

export async function stageUploadedFiles(dataDir, files = [], digestText = '') {
  if (!dataDir || !Array.isArray(files) || files.length === 0) return null;
  const stagingId = `stg_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const stagedDir = path.join(path.resolve(dataDir), 'staged-attachments', stagingId);
  await fs.mkdir(stagedDir, { recursive: true });

  const usedNames = new Set();
  const manifestItems = [];
  for (let i = 0; i < files.length; i += 1) {
    const f = files[i] || {};
    const rawName = f.name || f.originalname || '';
    let safeName = sanitizeAttachmentFilename(rawName, i);
    if (usedNames.has(safeName)) {
      safeName = `${i + 1}_${safeName}`;
    }
    usedNames.add(safeName);
    const destPath = path.join(stagedDir, safeName);
    let buf = null;
    if (typeof f.base64 === 'string' && f.base64.trim()) {
      const b64 = f.base64.includes(',') ? f.base64.split(',').pop() : f.base64;
      buf = Buffer.from(b64, 'base64');
    } else if (Buffer.isBuffer(f.buffer)) {
      buf = f.buffer;
    } else if (typeof f.text === 'string') {
      buf = Buffer.from(f.text, 'utf8');
    }
    if (buf) {
      await fs.writeFile(destPath, buf);
    }
    manifestItems.push({
      originalName: String(rawName || safeName).slice(0, 180),
      stagedName: safeName,
      mime: String(f.mime || f.mimetype || f.type || 'application/octet-stream').slice(0, 120),
      size: buf ? buf.length : Number(f.size || 0),
    });
  }

  await fs.writeFile(
    path.join(stagedDir, 'manifest.json'),
    JSON.stringify({
      stagingId,
      createdAt: new Date().toISOString(),
      digestText: String(digestText || '').slice(0, 8000),
      items: manifestItems,
    }, null, 2),
    'utf8',
  );
  return stagingId;
}

export async function transferStagedAttachments(dataDir, stagingId, projects = null, project = null) {
  const safeId = sanitizeStagingId(stagingId);
  if (!dataDir || !safeId || !project) return { ok: false, transferred: 0 };
  const stagedDir = path.join(path.resolve(dataDir), 'staged-attachments', safeId);
  let manifest = null;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(stagedDir, 'manifest.json'), 'utf8'));
  } catch {
    return { ok: false, transferred: 0 };
  }

  const projectRoot = projects?.projectDir?.(project)
    || (project.slug && projects?.sourceDir ? path.dirname(projects.sourceDir(project.slug)) : null);
  if (!projectRoot) return { ok: false, transferred: 0 };

  const attachDir = path.join(projectRoot, 'attachments');
  await fs.mkdir(attachDir, { recursive: true });
  const copied = [];
  for (const item of (manifest.items || [])) {
    const safeName = sanitizeAttachmentFilename(item.stagedName || item.originalName, copied.length);
    const srcFile = path.join(stagedDir, safeName);
    const dstFile = path.join(attachDir, safeName);
    if (!dstFile.startsWith(path.resolve(attachDir) + path.sep)) continue;
    try {
      await fs.copyFile(srcFile, dstFile);
      copied.push({ ...item, path: `attachments/${safeName}` });
    } catch { /* skip missing staged file */ }
  }

  const metaPayload = {
    stagingId: safeId,
    transferredAt: new Date().toISOString(),
    files: copied,
  };
  try {
    if (typeof projects?.saveMetadata === 'function') {
      await projects.saveMetadata(project, 'attachments-staged.json', metaPayload);
    } else {
      const metaDir = path.join(projectRoot, 'metadata');
      await fs.mkdir(metaDir, { recursive: true });
      await fs.writeFile(path.join(metaDir, 'attachments-staged.json'), JSON.stringify(metaPayload, null, 2), 'utf8');
    }
  } catch { /* non-fatal */ }

  return { ok: true, stagingId: safeId, transferred: copied.length, files: copied };
}
