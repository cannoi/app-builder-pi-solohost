/**
 * Cross-platform ZIP extract (Windows-safe). Prefer pure Node (yauzl optional),
 * fallback to system unzip only when available — never hard-require `unzip`.
 */
import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';

const execFileAsync = promisify(execFile);

async function systemUnzipAvailable() {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [process.platform === 'win32' ? 'unzip.exe' : 'unzip'], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Minimal ZIP reader using only Node builtins (store + deflate).
 * Supports common zip structures used by project imports / attachments.
 */
export async function extractZip(zipPath, destDir, { timeoutMs = 60_000 } = {}) {
  await fs.mkdir(destDir, { recursive: true });
  // Try undici-free pure path via zlib for DEFLATE entries
  try {
    await extractZipPure(zipPath, destDir);
    return { method: 'node-pure' };
  } catch (pureErr) {
    if (await systemUnzipAvailable()) {
      try {
        await execFileAsync('unzip', ['-o', '-qq', zipPath, '-d', destDir], { timeout: timeoutMs });
        return { method: 'system-unzip' };
      } catch (e) {
        const err = new Error(`ZIP extract failed (node + unzip): ${e.message || pureErr.message}`);
        err.code = 'UNZIP_FAILED';
        throw err;
      }
    }
    const err = new Error(`ZIP extract failed: ${pureErr.message}. Install "unzip" or use a standard ZIP archive.`);
    err.code = 'UNZIP_FAILED';
    throw err;
  }
}

export async function listZip(zipPath, { timeoutMs = 15_000 } = {}) {
  try {
    return await listZipPure(zipPath);
  } catch {
    if (await systemUnzipAvailable()) {
      try {
        const { stdout } = await execFileAsync('unzip', ['-Z', '-1', zipPath], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
        return String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      } catch {
        const { stdout } = await execFileAsync('unzip', ['-l', zipPath], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
        return String(stdout || '').split(/\r?\n/).map((l) => {
          const m = l.trim().match(/\s(\S+\.\S+|\S+\/\S*)\s*$/);
          return m ? m[1] : '';
        }).filter(Boolean);
      }
    }
    return [];
  }
}

async function listZipPure(zipPath) {
  const { entries } = await readCentralDirectory(zipPath);
  return entries.map((e) => e.fileName).filter(Boolean);
}

async function extractZipPure(zipPath, destDir) {
  const { entries, fd } = await readCentralDirectory(zipPath);
  const fh = await fs.open(zipPath, 'r');
  try {
    for (const e of entries) {
      if (!e.fileName || e.fileName.endsWith('/')) {
        await fs.mkdir(path.join(destDir, e.fileName), { recursive: true });
        continue;
      }
      // Zip-slip guard
      const target = path.resolve(destDir, e.fileName);
      if (!target.startsWith(path.resolve(destDir) + path.sep) && target !== path.resolve(destDir)) {
        throw new Error(`Illegal zip path: ${e.fileName}`);
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      const buf = Buffer.alloc(e.compressedSize);
      await fh.read(buf, 0, e.compressedSize, e.localDataOffset);
      let out;
      if (e.compression === 0) out = buf;
      else if (e.compression === 8) {
        const zlib = await import('node:zlib');
        out = zlib.inflateRawSync(buf);
      } else {
        throw new Error(`Unsupported compression ${e.compression} for ${e.fileName}`);
      }
      await fs.writeFile(target, out);
    }
  } finally {
    await fh.close();
  }
}

async function readCentralDirectory(zipPath) {
  const st = await fs.stat(zipPath);
  const fh = await fs.open(zipPath, 'r');
  try {
    const tailSize = Math.min(st.size, 22 + 65535 + 20);
    const tail = Buffer.alloc(tailSize);
    await fh.read(tail, 0, tailSize, st.size - tailSize);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('EOCD not found');
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    let off = 0;
    while (off + 46 <= cd.length) {
      if (cd.readUInt32LE(off) !== 0x02014b50) break;
      const compression = cd.readUInt16LE(off + 10);
      const compressedSize = cd.readUInt32LE(off + 20);
      const fileNameLen = cd.readUInt16LE(off + 28);
      const extraLen = cd.readUInt16LE(off + 30);
      const commentLen = cd.readUInt16LE(off + 32);
      const localHeaderOffset = cd.readUInt32LE(off + 42);
      const fileName = cd.slice(off + 46, off + 46 + fileNameLen).toString('utf8');
      // local header is 30 + name + extra; data starts after that
      const local = Buffer.alloc(30);
      await fh.read(local, 0, 30, localHeaderOffset);
      const localNameLen = local.readUInt16LE(26);
      const localExtraLen = local.readUInt16LE(28);
      const localDataOffset = localHeaderOffset + 30 + localNameLen + localExtraLen;
      entries.push({ fileName, compression, compressedSize, localDataOffset });
      off += 46 + fileNameLen + extraLen + commentLen;
    }
    return { entries, fd: fh };
  } finally {
    await fh.close();
  }
}

export default { extractZip, listZip };
