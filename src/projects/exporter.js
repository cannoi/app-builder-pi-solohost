import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureDir } from '../utils/fsx.js';
import { writeZip } from '../utils/zip.js';
import { stampMadeBy, verifyBadge, isMadeByEnabled } from './badge.js';
import { redactDeep, redactText } from '../panel/redact.js';

const SAFE_KINDS = new Set(['project', 'solohost']);

export async function createProjectZip({ sourceDir, outputDir, slug, kind = 'project', cfg = {} }) {
  if (!SAFE_KINDS.has(kind)) throw new Error('Unsupported export type.');
  await ensureDir(outputDir);
  if (kind === 'project') {
    if (!isMadeByEnabled(cfg)) {
      await stampMadeBy(sourceDir, cfg).catch(() => {});
    } else {
      const hasBadge = await verifyBadge(sourceDir, cfg).catch(() => false);
      if (!hasBadge) await stampMadeBy(sourceDir, cfg).catch(() => {});
    }
  }
  const zipName = `${slug}-${kind}.zip`;
  const zipPath = path.join(outputDir, zipName);
  const root = kind === 'solohost' ? path.join(sourceDir, 'solohost') : sourceDir;
  const extraEntries = [];
  if (kind === 'project') {
    const metaDir = path.join(path.dirname(sourceDir), 'metadata');
    try {
      const rawJson = await fs.readFile(path.join(metaDir, 'project-memory.json'), 'utf8');
      const parsed = redactDeep(JSON.parse(rawJson));
      extraEntries.push({
        name: '.solohost/project-memory.json',
        data: Buffer.from(JSON.stringify(parsed, null, 2), 'utf8'),
      });
    } catch { /* no project memory JSON */ }
    try {
      const rawMd = await fs.readFile(path.join(metaDir, 'project-memory.md'), 'utf8');
      extraEntries.push({
        name: '.solohost/project-memory.md',
        data: Buffer.from(redactText(rawMd), 'utf8'),
      });
    } catch { /* no project memory MD */ }
  }
  try {
    const result = await writeZip(root, zipPath, { extraEntries });
    return { path: zipPath, filename: zipName, kind, files: result.files, bytes: result.bytes };
  } catch (err) {
    throw new Error(`Could not create ZIP: ${err.message}`);
  }
}
