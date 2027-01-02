/**
 * Self-Tuning runtime mode, DATA_DIR resolution, and atomic JSON I/O.
 * Default mode is 'on' (active self-tuning; set SELF_TUNING=shadow|off to override).
 */
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export function getSelfTuningMode(envVal = process.env.SELF_TUNING) {
  const v = String(envVal ?? 'on').trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1') return 'on';
  if (v === 'off' || v === 'false' || v === '0') return 'off';
  return 'shadow';
}

export function resolveDataDir(explicitDir = null) {
  if (explicitDir) return path.resolve(String(explicitDir));
  if (process.env.DATA_DIR) return path.resolve(process.env.DATA_DIR);
  return path.resolve('./data');
}

export function selfTuneDir(dataDir = null) {
  return path.join(resolveDataDir(dataDir), 'self-tuning');
}

export async function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  await fsPromises.mkdir(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fsPromises.writeFile(tmp, content, 'utf8');
  await fsPromises.rename(tmp, filePath);
}

export async function atomicWriteJson(filePath, data) {
  return atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function safeReadJsonSync(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function safeReadJson(filePath, fallback = null) {
  try {
    const raw = await fsPromises.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export default {
  getSelfTuningMode,
  resolveDataDir,
  selfTuneDir,
  atomicWriteFile,
  atomicWriteJson,
  safeReadJsonSync,
  safeReadJson,
};
