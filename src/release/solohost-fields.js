/**
 * SoloHost install-form field inventory and policy (keep | fixed | omit).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const AUTH_RE = /ADMIN|PASSWORD|LOGIN|ACCESS|USERNAME|^USER$|AUTH|GATEWAY.*TOKEN|ACCESS_TOKEN|BUILDER_ACCESS/i;
const CRED_RE = /API_KEY|TOKEN|SECRET|CREDENTIAL|PRIVATE_KEY|MASTER_KEY/i;
const FEATURE_RE = /ENABLE|DISABLE|PROVIDER|MODEL|MODE|FEATURE|FLAG/i;
const TUNING_RE = /TIMEOUT|LIMIT|INTERVAL|CONCURRENT|RATE|LOG|DEBUG|RETRY|TTL|PARALLEL|CTX|PREDICT/i;
const INTERNAL_RE = /^(PORT|HOST|HOSTNAME|HOME|PATH|PWD|NODE_ENV|DATA_DIR|SERVICE_NAME|npm_|SHLVL|_)/i;

export function classifyVar(name) {
  const n = String(name || '');
  if (INTERNAL_RE.test(n)) return 'internal';
  if (AUTH_RE.test(n)) return 'auth';
  if (CRED_RE.test(n)) return 'credential';
  if (FEATURE_RE.test(n)) return 'feature';
  if (TUNING_RE.test(n)) return 'tuning';
  return 'feature';
}

export function isSecretName(name) {
  return /PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE|CREDENTIAL|MASTER_KEY/i.test(String(name || ''));
}

function explainVar(name, cls, secret, defaultValue, customDesc) {
  const u = String(name || '').toUpperCase();
  const defText = defaultValue != null && String(defaultValue) !== '' ? String(defaultValue) : null;

  if (cls === 'auth' || /PASSWORD|PASSCODE|LOGIN|ADMIN/.test(u)) {
    return {
      what: {
        en: customDesc || 'Password or login credential used to unlock admin/app access.',
        vi: customDesc || 'Mật khẩu hoặc thông tin đăng nhập để bảo vệ quyền truy cập ứng dụng.',
      },
      expectedValue: {
        en: defText ? `A strong password (min 8 chars). Leave blank to keep/use default (${defText}).` : 'A strong password (min 8 chars). Leave blank if optional or set on first launch.',
        vi: defText ? `Chuỗi mật khẩu bảo mật (từ 8 ký tự). Bỏ trống để dùng mặc định (${defText}).` : 'Chuỗi mật khẩu bảo mật (từ 8 ký tự). Có thể bỏ trống nếu ứng dụng tự tạo mặc định.',
      },
      example: defText || 'MyStrongPass#2026',
    };
  }
  if (cls === 'credential' || /API_KEY|TOKEN|SECRET|PRIVATE_KEY|MASTER_KEY/.test(u)) {
    return {
      what: {
        en: customDesc || 'Secret API key or token for external service / signing.',
        vi: customDesc || 'Khóa API hoặc token bí mật để kết nối dịch vụ ngoài / mã hóa phiên.',
      },
      expectedValue: {
        en: 'Paste the secret key/token issued by the provider (or keep prompt so you enter it safely at launch).',
        vi: 'Dán API key / token lấy từ dịch vụ ngoài (nên để Khai báo khi bật app để bảo mật).',
      },
      example: 'sk-...',
    };
  }
  if (/DATABASE|DB_|SQLITE|REDIS|MONGO|POSTGRES/.test(u)) {
    return {
      what: {
        en: customDesc || 'Database connection string or local storage path.',
        vi: customDesc || 'Địa chỉ kết nối cơ sở dữ liệu hoặc đường dẫn lưu tệp dữ liệu.',
      },
      expectedValue: {
        en: defText ? `Connection URL or file path (default: ${defText}).` : 'URL (e.g. sqlite:///app/data/app.db) or file path.',
        vi: defText ? `Đường dẫn tệp hoặc URL cơ sở dữ liệu (mặc định: ${defText}).` : 'URL hoặc đường dẫn tệp dữ liệu (ví dụ: /app/data/app.db).',
      },
      example: defText || '/app/data/app.db',
    };
  }
  if (/^(ENABLE|DISABLE)_/.test(u) || /FEATURE|FLAG|DEBUG/.test(u)) {
    return {
      what: {
        en: customDesc || 'Feature switch turning an app capability on or off.',
        vi: customDesc || 'Công tắc bật hoặc tắt một tính năng của ứng dụng.',
      },
      expectedValue: {
        en: `Boolean flag: "true" or "false"${defText ? ` (default: ${defText})` : ''}.`,
        vi: `Giá trị "true" (bật) hoặc "false" (tắt)${defText ? ` (mặc định: ${defText})` : ''}.`,
      },
      example: defText || 'false',
    };
  }
  if (/MODEL|PROVIDER/.test(u)) {
    return {
      what: {
        en: customDesc || 'AI model or service provider name used by the app.',
        vi: customDesc || 'Tên nhà cung cấp hoặc model AI mặc định mà ứng dụng sử dụng.',
      },
      expectedValue: {
        en: defText ? `Provider/model ID (default: ${defText}).` : 'Provider or model name (e.g. gemini-2.5-flash).',
        vi: defText ? `Tên provider/model (mặc định: ${defText}).` : 'Tên provider/model hợp lệ (ví dụ: gemini-2.5-flash).',
      },
      example: defText || 'gemini-2.5-flash',
    };
  }
  if (/URL|DOMAIN|ORIGIN|WEBHOOK|ENDPOINT/.test(u)) {
    return {
      what: {
        en: customDesc || 'Public web address or external endpoint URL.',
        vi: customDesc || 'Địa chỉ web công khai hoặc đường dẫn API/Webhook liên kết.',
      },
      expectedValue: {
        en: defText ? `Full HTTP/HTTPS URL (default: ${defText}).` : 'Full URL starting with http:// or https://.',
        vi: defText ? `Địa chỉ bắt đầu bằng http:// hoặc https:// (mặc định: ${defText}).` : 'URL đầy đủ bắt đầu bằng http:// hoặc https://.',
      },
      example: defText || 'http://127.0.0.1:8080',
    };
  }
  if (/TIMEOUT|LIMIT|INTERVAL|RATE|TTL|PORT|RETRY|CONCURRENT|MAX_/.test(u)) {
    return {
      what: {
        en: customDesc || 'Numeric performance limit, timeout (ms/s), or port.',
        vi: customDesc || 'Thông số số học điều chỉnh giới hạn, thời gian chờ hoặc cổng kết nối.',
      },
      expectedValue: {
        en: defText ? `Positive integer (default: ${defText}).` : 'Positive integer number.',
        vi: defText ? `Số nguyên dương (mặc định: ${defText}).` : 'Số nguyên dương (ví dụ: 30000).',
      },
      example: defText || '30000',
    };
  }
  return {
    what: {
      en: customDesc || `Application configuration for ${humanize(name)}.`,
      vi: customDesc || `Tham số cấu hình cho ${humanize(name)}.`,
    },
    expectedValue: {
      en: defText ? `Text/value (default: ${defText}).` : 'Text value; leave default if unsure.',
      vi: defText ? `Giá trị văn bản (mặc định: ${defText}).` : 'Giá trị chuỗi/cài đặt; giữ mặc định nếu chưa cần đổi.',
    },
    example: defText || 'default',
  };
}

export function inventoryFields(envVars = [], extras = {}) {
  const defaults = extras.defaults || {};
  const descriptions = extras.descriptions || {};
  return [...new Set(envVars)].filter(Boolean).sort().map((name) => {
    const cls = classifyVar(name);
    const secret = isSecretName(name);
    const defaultValue = defaults[name] ?? null;
    const core = cls === 'credential' && (defaultValue == null || defaultValue === '');
    const customDesc = descriptions[name] || '';
    const note = explainVar(name, cls, secret, defaultValue, customDesc);
    return {
      name,
      class: cls,
      secret,
      core: !!core,
      required: cls === 'auth',
      defaultValue,
      description: customDesc || humanize(name),
      what: note.what,
      expectedValue: note.expectedValue,
      example: note.example,
      source: extras.sources?.[name] || 'compose',
      confidence: 'heuristic',
    };
  });
}

function humanize(name) {
  return String(name).toLowerCase().split('_').map((x) => (x ? x[0].toUpperCase() + x.slice(1) : x)).join(' ');
}

/**
 * Suggest policy. Internal never appears as keep in the form.
 * Returns { mode, fields, fixedValues, needs_confirmation? }
 */
export function suggestPolicy(inventory, mode = 'full') {
  const fields = {};
  const fixedValues = {};
  const needs_confirmation = [];

  for (const item of inventory) {
    const n = item.name;
    if (item.class === 'internal') {
      if (item.defaultValue != null && !item.secret) {
        fields[n] = 'fixed';
        fixedValues[n] = String(item.defaultValue);
      } else {
        fields[n] = 'omit';
      }
      continue;
    }

    if (mode === 'full') {
      fields[n] = 'keep';
    } else if (mode === 'defaults') {
      fields[n] = 'omit';
    } else if (mode === 'auth') {
      if (item.class === 'auth') fields[n] = 'keep';
      else if (item.core) {
        fields[n] = 'omit';
        needs_confirmation.push({
          name: n,
          reason: 'core_credential',
          messageKey: 'solohost.fields.confirm_core_credential',
          params: { name: n },
        });
      } else fields[n] = 'omit';
    } else {
      // custom suggestions
      if (item.class === 'auth' || item.class === 'credential') fields[n] = 'keep';
      else if (item.class === 'tuning') fields[n] = 'omit';
      else fields[n] = 'keep';
    }

    if (item.secret && fixedValues[n]) delete fixedValues[n];
    if (item.secret && fields[n] === 'fixed') fields[n] = 'keep';
  }

  const out = { mode, fields, fixedValues };
  if (needs_confirmation.length) out.needs_confirmation = needs_confirmation;
  return out;
}

export function applyPolicyToVars(envVars, policy) {
  const mode = policy?.mode || 'full';
  const map = policy?.fields || {};
  const fixedValues = { ...(policy?.fixedValues || {}) };
  const keep = [];
  const fixed = [];
  const omit = [];

  for (const name of envVars) {
    let treatment = map[name];
    if (!treatment) {
      if (INTERNAL_RE.test(name)) treatment = 'omit';
      else if (mode === 'full') treatment = 'keep';
      else if (mode === 'defaults') treatment = 'omit';
      else if (mode === 'auth') treatment = AUTH_RE.test(name) ? 'keep' : 'omit';
      else treatment = 'keep';
    }
    // internal never keep as form field
    if (INTERNAL_RE.test(name) && treatment === 'keep') treatment = 'omit';

    if (treatment === 'keep') keep.push(name);
    else if (treatment === 'fixed') {
      fixed.push(name);
      if (isSecretName(name)) {
        delete fixedValues[name];
        keep.push(name); // demote to keep
      }
    } else {
      omit.push(name);
    }
  }
  for (const k of Object.keys(fixedValues)) {
    if (isSecretName(k)) delete fixedValues[k];
  }
  return { keep, fixed, omit, fixedValues, mode };
}

export function policyHash(inventory) {
  const names = inventory.map((i) => i.name).sort().join(',');
  return crypto.createHash('sha256').update(names).digest('hex').slice(0, 16);
}

export async function loadFieldPolicy(metaDir) {
  try {
    const raw = await fs.readFile(path.join(metaDir, 'solohost-field-policy.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function saveFieldPolicy(metaDir, policy) {
  await fs.mkdir(metaDir, { recursive: true });
  await fs.writeFile(path.join(metaDir, 'solohost-field-policy.json'), JSON.stringify(policy, null, 2));
}

export function validatePolicyBody(body) {
  const mode = String(body?.mode || 'full');
  if (!['full', 'defaults', 'auth', 'custom'].includes(mode)) {
    throw new Error('mode must be full|defaults|auth|custom');
  }
  const fields = body?.fields || {};
  for (const [k, v] of Object.entries(fields)) {
    if (!['keep', 'fixed', 'omit'].includes(v)) {
      throw new Error(`Invalid treatment for ${k}: ${v}`);
    }
  }
  const fixedValues = body?.fixedValues || {};
  for (const k of Object.keys(fixedValues)) {
    if (isSecretName(k)) throw new Error(`Secrets cannot be fixed: ${k}`);
  }
  return { mode, fields, fixedValues };
}

export default {
  classifyVar,
  inventoryFields,
  suggestPolicy,
  applyPolicyToVars,
  policyHash,
  loadFieldPolicy,
  saveFieldPolicy,
  isSecretName,
  validatePolicyBody,
};
