import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PROVIDER_SECRET_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-(?:proj-|ant-|or-v1-)?[0-9A-Za-z_-]{16,}\b/g,
  /\bgsk_[0-9A-Za-z_-]{16,}\b/g,
  /\bnvapi-[0-9A-Za-z_-]{16,}\b/g,
  /\bcsk-[0-9A-Za-z_-]{16,}\b/g,
  /\bpplx-[0-9A-Za-z_-]{16,}\b/g,
  /\bfw_[0-9A-Za-z_-]{16,}\b/g,
  /\bhf_[0-9A-Za-z_-]{16,}\b/g,
  /\bcfut_[0-9A-Za-z_-]{16,}\b/g,
  /\bxai-[0-9A-Za-z_-]{16,}\b/g,
  /\br8_[0-9A-Za-z_-]{16,}\b/g,
  /\b(?:ghp|gho|ghs)_[0-9A-Za-z]{20,}\b/g,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g,
  /\bxox[abpr]-[0-9A-Za-z-]{10,}\b/g,
  /\bnpm_[0-9A-Za-z]{20,}\b/g,
  /(Bearer\s+)[0-9A-Za-z._~+\/-]{16,}/gi,
  /(X-Personal-AI-Key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
];

export function redactProviderSecrets(input) {
  let text = String(input ?? '');
  for (const re of PROVIDER_SECRET_PATTERNS) {
    if (re.source.startsWith('(Bearer') || re.source.startsWith('(X-Personal')) {
      text = text.replace(re, '$1[REDACTED]');
    } else {
      text = text.replace(re, '[REDACTED]');
    }
  }
  return text;
}

function deriveKeyFromSecret(raw) {
  const s = String(raw || '').trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  try {
    const b = Buffer.from(s, 'base64');
    if (b.length === 32 && b.toString('base64') === s) return b;
  } catch {}
  return crypto.scryptSync(s, 'pi-solohost-ai-hub-v1', 32);
}

export class CredentialVault {
  constructor(dataDir, opts = {}) {
    this.dir = dataDir || './data';
    fs.mkdirSync(this.dir, { recursive: true });
    this.keyPath = opts.keyFile || process.env.AI_HUB_KEY_FILE || path.join(this.dir, 'ai-provider-hub.key');
    this.filePath = path.join(this.dir, 'ai-provider-hub.credentials.json');
    this.keySource = 'colocated-file';
    this.keyStorageWarning = false;
    this.key = this.loadOrCreateKey(opts);
    this.state = this.load();
  }

  loadOrCreateKey(opts = {}) {
    const envMaster = opts.masterKey || process.env.AI_HUB_MASTER_KEY || '';
    if (envMaster) {
      this.keySource = 'env-master-key';
      this.keyStorageWarning = false;
      return deriveKeyFromSecret(envMaster);
    }
    const extKeyFile = opts.keyFile || process.env.AI_HUB_KEY_FILE || '';
    const colocatedPath = path.join(this.dir, 'ai-provider-hub.key');
    const isExternal = Boolean(extKeyFile && path.resolve(extKeyFile) !== path.resolve(colocatedPath));

    if (fs.existsSync(this.keyPath)) {
      const buf = Buffer.from(fs.readFileSync(this.keyPath, 'utf8').trim(), 'base64');
      if (buf.length === 32) {
        this.keySource = isExternal ? 'external-key-file' : 'colocated-file';
        this.keyStorageWarning = !isExternal;
        return buf;
      }
    }
    if (isExternal && fs.existsSync(colocatedPath)) {
      // Backward-compatible migration: copy existing key to external path without losing saved credentials.
      const legacyBuf = Buffer.from(fs.readFileSync(colocatedPath, 'utf8').trim(), 'base64');
      if (legacyBuf.length === 32) {
        fs.mkdirSync(path.dirname(this.keyPath), { recursive: true });
        fs.writeFileSync(this.keyPath, legacyBuf.toString('base64'), { mode: 0o600 });
        try { fs.chmodSync(this.keyPath, 0o600); } catch {}
        this.keySource = 'external-key-file';
        this.keyStorageWarning = false;
        return legacyBuf;
      }
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(this.keyPath), { recursive: true });
    fs.writeFileSync(this.keyPath, key.toString('base64'), { mode: 0o600 });
    try { fs.chmodSync(this.keyPath, 0o600); } catch {}
    this.keySource = isExternal ? 'external-key-file' : 'colocated-file';
    this.keyStorageWarning = !isExternal;
    return key;
  }

  storageInfo() {
    return {
      keySource: this.keySource,
      keyStorageWarning: this.keyStorageWarning,
      credentialCount: Object.keys(this.state || {}).length,
    };
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  persist() {
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, this.filePath);
  }

  encrypt(value, keyBuf = this.key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
    const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${ciphertext.toString('base64')}`;
  }

  decrypt(value, keyBuf = this.key) {
    const [ivB64, tagB64, dataB64] = String(value).split('.');
    if (!ivB64 || !tagB64 || !dataB64) return '';
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
  }

  set(ref, value) {
    if (!ref || !value) return;
    this.state[String(ref)] = this.encrypt(value);
    this.persist();
  }

  get(ref) {
    const value = this.state[String(ref)];
    if (!value) return '';
    try { return this.decrypt(value); } catch { return ''; }
  }

  remove(ref) {
    delete this.state[String(ref)];
    this.persist();
  }

  has(ref) {
    return Boolean(this.state[String(ref)]);
  }

  /**
   * Export encrypted backup of vault entries + optional hub metadata using a user passphrase.
   * Never outputs plaintext API keys.
   */
  exportEncryptedBackup(passphrase, metadata = {}) {
    const pw = String(passphrase || '');
    if (pw.length < 8) {
      throw new Error('Backup passphrase must be at least 8 characters.');
    }
    const entries = {};
    for (const ref of Object.keys(this.state || {})) {
      const val = this.get(ref);
      if (val) entries[ref] = val;
    }
    const salt = crypto.randomBytes(16);
    const derived = crypto.scryptSync(pw, salt, 32);
    const payload = JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      entries,
      metadata,
    });
    const cipher = this.encrypt(payload, derived);
    return {
      format: 'pi-solohost-ai-vault-backup-v1',
      kdf: 'scrypt',
      salt: salt.toString('base64'),
      data: cipher,
      entryCount: Object.keys(entries).length,
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Restore encrypted vault backup using the original passphrase.
   */
  importEncryptedBackup(backup, passphrase, { merge = true } = {}) {
    const pw = String(passphrase || '');
    if (!pw) throw new Error('Passphrase is required to restore backup.');
    if (!backup || backup.format !== 'pi-solohost-ai-vault-backup-v1' || !backup.salt || !backup.data) {
      throw new Error('Invalid backup format.');
    }
    const salt = Buffer.from(String(backup.salt), 'base64');
    const derived = crypto.scryptSync(pw, salt, 32);
    let decoded;
    try {
      decoded = JSON.parse(this.decrypt(String(backup.data), derived));
    } catch {
      throw new Error('Wrong passphrase or corrupted backup file.');
    }
    if (!decoded || typeof decoded.entries !== 'object') {
      throw new Error('Backup payload is missing credentials.');
    }
    if (!merge) this.state = {};
    let imported = 0;
    for (const [ref, secret] of Object.entries(decoded.entries)) {
      if (ref && secret) {
        this.state[String(ref)] = this.encrypt(String(secret));
        imported += 1;
      }
    }
    this.persist();
    return { ok: true, imported, metadata: decoded.metadata || {} };
  }
}
