/**
 * Preview Environment & Launch Sanitizer
 *
 * Ensures malformed, conflicting, or container-specific environment parameters
 * and start commands (e.g. `PORT=3000 HOST=0.0.0.0 node server.js` or invalid
 * URLs/numbers in `.env`) never break live NativePreview, while letting users
 * declare and inspect key runtime parameters with short plain-language help.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { discoverRuntimeContract } from '../release/solohost.js';
import { classifyVar, isSecretName } from '../release/solohost-fields.js';

export const SECRET_MASK = '••••••••';

const PREVIEW_SYSTEM_KEYS = new Set([
  'PORT', 'HOST', 'BIND', 'HOSTNAME',
  'DATA_DIR', 'UPLOAD_DIR', 'WORKSPACE_DIR', 'PROJECTS_DIR',
  'BROWSER', 'CI', 'PREVIEW_ONLINE',
]);

const PORT_HOST_INLINE_RE = /^(PORT|HOST|BIND|HOSTNAME)$/i;
const SAFE_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SPECIFIC_GUIDES = {
  PORT: {
    type: 'port',
    what: {
      en: 'HTTP listening port used by the web server.',
      vi: 'Cổng HTTP mà máy chủ web lắng nghe.',
    },
    expectedValue: {
      en: 'Auto-assigned by Preview to avoid conflicts with App Builder.',
      vi: 'Do Preview tự động cấp phát cổng trống để không xung đột với App Builder.',
    },
    example: 'Auto',
  },
  HOST: {
    type: 'text',
    what: {
      en: 'Network interface address the app binds to.',
      vi: 'Địa chỉ mạng mà ứng dụng gắn để nhận kết nối.',
    },
    expectedValue: {
      en: 'Locked to 127.0.0.1 in Preview for local isolation.',
      vi: 'Preview tự khóa về 127.0.0.1 để chạy cô lập an toàn trên máy.',
    },
    example: '127.0.0.1',
  },
  DATA_DIR: {
    type: 'path',
    what: {
      en: 'Folder where SQLite database, keys, and runtime data are saved.',
      vi: 'Thư mục lưu cơ sở dữ liệu (SQLite), khóa và dữ liệu chạy thử.',
    },
    expectedValue: {
      en: 'Auto-mapped to the writable preview data folder.',
      vi: 'Preview tự gắn vào thư mục data có quyền ghi trong sandbox dự án.',
    },
    example: './data',
  },
  UPLOAD_DIR: {
    type: 'path',
    what: {
      en: 'Folder used to store uploaded media or user attachments.',
      vi: 'Thư mục lưu tệp ảnh, video hoặc file người dùng tải lên.',
    },
    expectedValue: {
      en: 'Auto-mapped inside the preview data folder.',
      vi: 'Tự động đặt bên trong thư mục data của bản chạy thử.',
    },
    example: './data/uploads',
  },
  MAX_UPLOAD_MB: {
    type: 'number',
    min: 1,
    max: 4096,
    what: {
      en: 'Maximum single file upload size allowed by the app (MB).',
      vi: 'Dung lượng tối đa của mỗi tệp tải lên tính bằng MB.',
    },
    expectedValue: {
      en: 'Integer from 1 to 4096 (default: 512).',
      vi: 'Số nguyên từ 1 đến 4096 (mặc định: 512).',
    },
    example: '512',
  },
  HUB_ALLOW_REGISTRATION: {
    type: 'boolean',
    what: {
      en: 'Allows new visitors to sign up for an account directly.',
      vi: 'Cho phép người dùng mới tự đăng ký tài khoản ngay trên web.',
    },
    expectedValue: {
      en: '"true" (open registration) or "false" (invite/admin only).',
      vi: '"true" (mở đăng ký) hoặc "false" (chỉ quản trị viên tạo).',
    },
    example: 'true',
  },
  HUB_PUBLIC_URL: {
    type: 'url',
    what: {
      en: 'Public web address advertised to peers and federation links.',
      vi: 'Địa chỉ web công khai dùng để chia sẻ liên kết hoặc kết nối liên trạm.',
    },
    expectedValue: {
      en: 'Full http:// or https:// URL, or leave blank for local preview.',
      vi: 'URL đầy đủ bắt đầu bằng http:// hoặc https://, hoặc để trống khi chạy thử nội bộ.',
    },
    example: 'http://127.0.0.1:8080',
  },
  PUBLIC_URL: {
    type: 'url',
    what: {
      en: 'Public base URL of the app used in links and callbacks.',
      vi: 'Địa chỉ web gốc công khai dùng trong liên kết và callback.',
    },
    expectedValue: {
      en: 'Full http:// or https:// URL, or blank for local preview.',
      vi: 'URL đầy đủ http:// hoặc https://, hoặc để trống khi chạy thử.',
    },
    example: 'http://127.0.0.1:8080',
  },
  APP_URL: {
    type: 'url',
    what: {
      en: 'External URL assigned to the running application.',
      vi: 'Địa chỉ web ngoài trỏ tới ứng dụng đang chạy.',
    },
    expectedValue: {
      en: 'Valid http:// or https:// URL; auto-filled with preview URL by default.',
      vi: 'URL http:// hoặc https:// hợp lệ; mặc định Preview tự điền địa chỉ chạy thử.',
    },
    example: 'http://127.0.0.1:8080',
  },
  HUB_SETUP_TOKEN: {
    type: 'password',
    what: {
      en: 'One-time setup token required to claim the initial admin account.',
      vi: 'Mã thiết lập ban đầu dùng để tạo tài khoản quản trị viên đầu tiên.',
    },
    expectedValue: {
      en: 'Secret string (leave blank unless you want to lock initial setup).',
      vi: 'Chuỗi bí mật tùy chọn (để trống nếu muốn tự mở hoặc cài mặc định).',
    },
    example: 'setup-secret-2026',
  },
  HUB_KEY_PASSPHRASE: {
    type: 'password',
    what: {
      en: 'Passphrase protecting the app signing keys on disk.',
      vi: 'Mật khẩu bảo vệ cặp khóa ký danh tính lưu trên ổ đĩa.',
    },
    expectedValue: {
      en: 'Optional secret passphrase; leave blank in Preview for automatic startup.',
      vi: 'Mật khẩu tùy chọn; để trống khi chạy thử để khởi động nhanh.',
    },
    example: '',
  },
  P2P_ENABLED: {
    type: 'boolean',
    what: {
      en: 'Enables decentralized peer-to-peer networking and discovery.',
      vi: 'Bật/tắt mạng ngang hàng (P2P) và tự tìm kiếm node lân cận.',
    },
    expectedValue: {
      en: '"true" (on) or "false" (off, lighter for local UI testing).',
      vi: '"true" (bật) hoặc "false" (tắt để nhẹ máy khi thử giao diện).',
    },
    example: 'true',
  },
  PRESENCE_ENABLED: {
    type: 'boolean',
    what: {
      en: 'Publishes and resolves online hub presence records.',
      vi: 'Bật/tắt đồng bộ trạng thái trực tuyến giữa các hub.',
    },
    expectedValue: {
      en: '"true" or "false".',
      vi: '"true" hoặc "false".',
    },
    example: 'true',
  },
  HUB_FEDERATION: {
    type: 'boolean',
    what: {
      en: 'Enables federation communication with remote community hubs.',
      vi: 'Bật/tắt trao đổi dữ liệu liên trạm với các hub khác.',
    },
    expectedValue: {
      en: '"true" or "false".',
      vi: '"true" hoặc "false".',
    },
    example: 'true',
  },
};

export function parseDotEnv(text = '') {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    if (DANGEROUS_KEYS.has(key)) continue;
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      // Strip inline comment after whitespace: FOO=bar # note
      val = val.replace(/\s+#.*$/, '').trim();
    }
    out[key] = val.replace(/[\0\r\n]/g, '');
  }
  return out;
}

export function tokenizeShellCommand(command = '') {
  const src = String(command || '').trim();
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  let hadShellOperators = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        cur += src[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length) {
      cur += src[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (['&', '|', ';', '>', '<', '`', '\n', '\r'].includes(ch) || (ch === '$' && (src[i + 1] === '(' || src[i + 1] === '{'))) {
      hadShellOperators = true;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  if (quote) hadShellOperators = true;
  return { tokens, hadShellOperators };
}

function unquoteAssignmentValue(raw) {
  let v = String(raw ?? '');
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  // Handle common default expression like ${VAR:-/tmp/data} cleanly
  const defMatch = v.match(/^\$\{[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}$/);
  if (defMatch) return { value: defMatch[1], expanded: true };
  if (/^\$\{?/.test(v)) return { value: '', unresolved: true };
  return { value: v, expanded: false };
}

/**
 * Sanitize a `package.json` `scripts.start` or startup command for Preview so
 * hardcoded inline `PORT=3000 HOST=0.0.0.0 ...` or conflicting CLI `--port`
 * flags never override NativePreview's allocated loopback port.
 */
export function sanitizeStartCommandForPreview(command, {
  port,
  host = '127.0.0.1',
  execPath = process.execPath,
  platform = process.platform,
} = {}) {
  const raw = String(command || '').trim();
  if (!raw) {
    return { argv: null, inlineEnv: {}, modified: false, warnings: [], hadShellOperators: false };
  }

  const warnings = [];
  const inlineEnv = {};
  const { tokens, hadShellOperators } = tokenizeShellCommand(raw);

  // Complex shell pipelines / chains: strip conflicting PORT/HOST/BIND inline env tokens
  // and execute in a shell with PORT/HOST exported cleanly before & inside each segment.
  if (hadShellOperators) {
    let cleaned = raw
      .replace(/\b(?:cross-env|env)\s+/g, '')
      .replace(/(^|[;&|]\s*)(?:(?:PORT|HOST|BIND|HOSTNAME|DATA_DIR)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)\s+)+/gi, '$1')
      .trim();
    if (!cleaned) cleaned = raw;
    const changed = cleaned !== raw;
    if (changed) {
      warnings.push({
        code: 'START_CMD_SANITIZED',
        en: `Preview overrode hardcoded port/host in start script ("${raw.slice(0, 80)}") to use isolated port ${port}.`,
        vi: `Preview đã tự thay thế PORT/HOST cố định trong lệnh khởi động để chạy cô lập trên cổng ${port}.`,
      });
    }
    const shellArgv = platform === 'win32'
      ? ['cmd.exe', '/d', '/s', '/c', cleaned]
      : ['/bin/sh', '-c', cleaned];
    return { argv: shellArgv, inlineEnv, modified: true, warnings, hadShellOperators: true };
  }

  // Peel leading `env` / `cross-env` and KEY=VALUE prefixes
  let idx = 0;
  let strippedConflict = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === 'cross-env' || tok === 'env') {
      idx += 1;
      continue;
    }
    const assign = tok.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!assign) break;
    const key = assign[1];
    const parsedVal = unquoteAssignmentValue(assign[2]);
    if (PORT_HOST_INLINE_RE.test(key) || /^(DATA_DIR|UPLOAD_DIR)$/i.test(key)) {
      strippedConflict = true;
    } else if (!DANGEROUS_KEYS.has(key) && !parsedVal.unresolved) {
      inlineEnv[key] = parsedVal.value.replace(/[\0\r\n]/g, '');
    }
    idx += 1;
  }

  const rest = tokens.slice(idx);
  if (!rest.length) {
    return { argv: null, inlineEnv, modified: strippedConflict, warnings, hadShellOperators: false };
  }

  // Rewrite conflicting CLI port/host flags if present (--port 3000, --port=3000, --host 0.0.0.0)
  const exeName = path.basename(rest[0]).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
  const isNodeExe = exeName === 'node';
  const shortPortCli = /^(vite|next|nuxt|astro|serve|http-server|uvicorn|flask|waitress-serve|php)$/i.test(exeName);
  const rewrittenArgs = [];
  let rewrittenFlag = false;

  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i];
    if (port != null && (/^--port=\d+$/i.test(arg))) {
      rewrittenArgs.push(`--port=${port}`);
      rewrittenFlag = true;
      continue;
    }
    if (port != null && (arg === '--port' || (shortPortCli && arg === '-p')) && i + 1 < rest.length && /^\d+$/.test(rest[i + 1])) {
      rewrittenArgs.push(arg, String(port));
      i += 1;
      rewrittenFlag = true;
      continue;
    }
    if (/^--(host|hostname|bind)=.+$/i.test(arg)) {
      const k = arg.split('=')[0];
      rewrittenArgs.push(`${k}=${host}`);
      rewrittenFlag = true;
      continue;
    }
    if ((arg === '--host' || arg === '--hostname' || arg === '--bind') && i + 1 < rest.length) {
      rewrittenArgs.push(arg, host);
      i += 1;
      rewrittenFlag = true;
      continue;
    }
    rewrittenArgs.push(arg);
  }

  if (strippedConflict || rewrittenFlag) {
    warnings.push({
      code: 'START_CMD_SANITIZED',
      en: `Preview replaced fixed port/host flags in start command with ${host}:${port}.`,
      vi: `Preview đã tự chuyển cổng/địa chỉ cố định trong lệnh khởi động sang ${host}:${port} để tránh xung đột.`,
    });
  }

  const modified = Boolean(strippedConflict || rewrittenFlag || Object.keys(inlineEnv).length > 0);
  const finalBin = isNodeExe ? execPath : rest[0];
  return {
    argv: [finalBin, ...rewrittenArgs],
    inlineEnv,
    modified,
    warnings,
    hadShellOperators: false,
  };
}

function humanize(name) {
  return String(name || '')
    .toLowerCase()
    .split('_')
    .map((x) => (x ? x[0].toUpperCase() + x.slice(1) : x))
    .join(' ');
}

export function inferParamType(name, defaultValue = null) {
  const u = String(name || '').toUpperCase();
  if (isSecretName(u)) return 'password';
  if (u === 'PORT' || /_PORT$/.test(u)) return 'port';
  if (/^(ENABLE|DISABLE)_|_(ENABLED|SERVE|ON|OFF)$|^HUB_(ALLOW_|FEDERATION$|TRUST_PROXY$)|^ALLOW_/i.test(u)) return 'boolean';
  if (defaultValue != null && /^(true|false)$/i.test(String(defaultValue).trim())) return 'boolean';
  if (/_(URL|ENDPOINT|ORIGIN|WEBHOOK)$|^PUBLIC_URL$|^BASE_URL$/.test(u)) return 'url';
  if (/_(DIR|PATH|FILE|FOLDER)$/.test(u)) return 'path';
  if (/_(MB|GB|KB|MS|SEC|DAYS|SECONDS|MINUTES|TIMEOUT|LIMIT|INTERVAL|MAX|MIN|THRESHOLD|TTL|QUOTA|BYTES|CHARS|CONNECTIONS|PEERS|REPLICAS|CACHE|RATE|BATCH)$|^MAX_/.test(u)) {
    return 'number';
  }
  if (defaultValue != null && /^-?\d+$/.test(String(defaultValue).trim())) return 'number';
  return 'text';
}

function buildFieldGuidance(name, { type, secret, defaultValue, customDesc, existingHelp } = {}) {
  const spec = SPECIFIC_GUIDES[name];
  if (spec) {
    return {
      what: {
        en: customDesc || spec.what.en,
        vi: customDesc || spec.what.vi,
      },
      expectedValue: {
        en: existingHelp || spec.expectedValue.en,
        vi: existingHelp || spec.expectedValue.vi,
      },
      example: spec.example ?? (defaultValue ?? ''),
    };
  }

  const def = defaultValue != null && String(defaultValue) !== '' ? String(defaultValue) : null;
  if (secret || type === 'password') {
    return {
      what: {
        en: customDesc || `Secret key or password for ${humanize(name)}.`,
        vi: customDesc || `Mật khẩu hoặc khóa bí mật dùng cho ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || 'Secret text (optional in Preview; blank keeps existing or app default).',
        vi: existingHelp || 'Chuỗi bí mật (có thể bỏ trống khi chạy thử để giữ giá trị cũ/mặc định).',
      },
      example: 'secret-value',
    };
  }
  if (type === 'port') {
    return {
      what: {
        en: customDesc || `Network port number for ${humanize(name)}.`,
        vi: customDesc || `Số cổng mạng cho ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || `Port 1–65535${def ? ` (default: ${def})` : ''}.`,
        vi: existingHelp || `Số cổng từ 1–65535${def ? ` (mặc định: ${def})` : ''}.`,
      },
      example: def || '8080',
    };
  }
  if (type === 'boolean') {
    return {
      what: {
        en: customDesc || `Turns ${humanize(name)} on or off.`,
        vi: customDesc || `Bật hoặc tắt tính năng ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || `"true" or "false"${def ? ` (default: ${def})` : ''}.`,
        vi: existingHelp || `"true" (bật) hoặc "false" (tắt)${def ? ` (mặc định: ${def})` : ''}.`,
      },
      example: def || 'true',
    };
  }
  if (type === 'url') {
    return {
      what: {
        en: customDesc || `Web address or endpoint for ${humanize(name)}.`,
        vi: customDesc || `Địa chỉ web hoặc API endpoint cho ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || `Full http:// or https:// URL${def ? ` (default: ${def})` : ''}. Invalid URLs are skipped safely in Preview.`,
        vi: existingHelp || `URL đầy đủ http:// hoặc https://${def ? ` (mặc định: ${def})` : ''}. URL sai sẽ được Preview bỏ qua an toàn.`,
      },
      example: def || 'http://127.0.0.1:8080',
    };
  }
  if (type === 'number') {
    return {
      what: {
        en: customDesc || `Numeric threshold or limit for ${humanize(name)}.`,
        vi: customDesc || `Giá trị số điều chỉnh giới hạn cho ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || `Whole number${def ? ` (default: ${def})` : ''}. Invalid numbers auto-reset safely.`,
        vi: existingHelp || `Số nguyên${def ? ` (mặc định: ${def})` : ''}. Nhập sai định dạng sẽ tự về mặc định.`,
      },
      example: def || '100',
    };
  }
  if (type === 'path') {
    return {
      what: {
        en: customDesc || `Storage directory or file path for ${humanize(name)}.`,
        vi: customDesc || `Thư mục hoặc đường dẫn lưu trữ cho ${humanize(name)}.`,
      },
      expectedValue: {
        en: existingHelp || 'Relative path inside project workspace (or auto-mapped in Preview).',
        vi: existingHelp || 'Đường dẫn tương đối trong thư mục dự án (hoặc Preview tự cấp phát).',
      },
      example: def || './data',
    };
  }
  return {
    what: {
      en: customDesc || `Configuration setting for ${humanize(name)}.`,
      vi: customDesc || `Tham số cấu hình cho ${humanize(name)}.`,
    },
    expectedValue: {
      en: existingHelp || (def ? `Text value (default: ${def}).` : 'Text value; leave blank to use app default.'),
      vi: existingHelp || (def ? `Chuỗi giá trị (mặc định: ${def}).` : 'Chuỗi giá trị; bỏ trống để dùng mặc định.'),
    },
    example: def || 'default',
  };
}

async function readOptionalFile(filePath) {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

async function readSoloHostConfigMeta(sourceDir) {
  const candidates = [
    path.join(sourceDir, 'solohost', 'config_options.yml'),
    path.join(sourceDir, 'config_options.yml'),
  ];
  const byName = {};
  for (const p of candidates) {
    const raw = await readOptionalFile(p);
    if (!raw.trim()) continue;
    try {
      const parsed = YAML.parse(raw);
      const fields = Array.isArray(parsed?.fields) ? parsed.fields : [];
      for (const f of fields) {
        if (f && f.name) {
          byName[f.name] = {
            label: f.label ? String(f.label) : null,
            help: f.help ? String(f.help) : null,
            defaultValue: f.default != null ? String(f.default) : null,
            type: f.type ? String(f.type) : null,
            options: Array.isArray(f.options) ? f.options : null,
          };
        }
      }
      const fixed = Array.isArray(parsed?.fixed_values) ? parsed.fixed_values : [];
      for (const fx of fixed) {
        if (fx && fx.name && !byName[fx.name]) {
          byName[fx.name] = { defaultValue: fx.value != null ? String(fx.value) : null };
        }
      }
      if (Object.keys(byName).length) break;
    } catch { /* ignore invalid yaml */ }
  }
  return byName;
}

/**
 * Discover runtime parameters for Preview configuration UI & validation.
 * Combines runtime contract, compose defaults, `.env.example`, `.env`,
 * `config_options.yml`, and inferred code defaults.
 */
export async function discoverPreviewParameters(sourceDir) {
  const [contract, envExampleRaw, dotEnvRaw, pkgRaw, shMeta] = await Promise.all([
    discoverRuntimeContract(sourceDir, 'placeholder:image').catch(() => ({ envVars: [], composeText: '' })),
    readOptionalFile(path.join(sourceDir, '.env.example')),
    readOptionalFile(path.join(sourceDir, '.env')),
    readOptionalFile(path.join(sourceDir, 'package.json')),
    readSoloHostConfigMeta(sourceDir),
  ]);

  const envExample = parseDotEnv(envExampleRaw);
  const dotEnv = parseDotEnv(dotEnvRaw);

  const defaults = {};
  const descriptions = {};
  // Compose ${VAR:-default}
  for (const m of String(contract.composeText || '').matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):-([^}]*)\}/g)) {
    defaults[m[1]] = m[2];
  }
  // Comments in .env.example: `# KEY: desc` or `# KEY - desc`
  for (const line of String(envExampleRaw || '').split(/\r?\n/)) {
    const cm = line.match(/^#\s*([A-Za-z_][A-Za-z0-9_]*)\s*[-:]\s*(.+)$/);
    if (cm) descriptions[cm[1]] = cm[2].trim();
  }
  for (const [k, v] of Object.entries(envExample)) {
    if (defaults[k] == null && v !== '') defaults[k] = v;
  }
  for (const [k, v] of Object.entries(shMeta)) {
    if (defaults[k] == null && v.defaultValue != null && v.defaultValue !== '') defaults[k] = v.defaultValue;
  }

  // Also grab explicit env.KEY references inside src/ or server files for non-trivial apps
  const names = new Set([
    'PORT', 'HOST', 'DATA_DIR',
    ...(contract.envVars || []),
    ...Object.keys(envExample),
    ...Object.keys(dotEnv),
    ...Object.keys(shMeta),
  ]);

  // Also scan top-level & src config files for fallback env.XYZ defaults cleanly
  for (const rel of ['server.js', 'src/config.js', 'src/server.js', 'app.js', 'index.js']) {
    const text = await readOptionalFile(path.join(sourceDir, rel));
    if (!text) continue;
    for (const m of text.matchAll(/\b(?:process\.)?env\.([A-Z][A-Z0-9_]{2,})/g)) {
      if (!DANGEROUS_KEYS.has(m[1])) names.add(m[1]);
    }
  }

  let pkgStart = '';
  try {
    const pkg = JSON.parse(pkgRaw || '{}');
    pkgStart = String(pkg?.scripts?.start || '');
  } catch { /* ignore */ }

  const fields = [];
  for (const name of [...names].filter((n) => SAFE_KEY_RE.test(n) && !/^npm_|^NODE_OPTIONS$/i.test(n))) {
    const previewAutoManaged = PREVIEW_SYSTEM_KEYS.has(name);
    const meta = shMeta[name] || {};
    const secret = isSecretName(name);
    const cls = previewAutoManaged ? 'preview_system' : classifyVar(name);
    const defaultValue = defaults[name] ?? null;
    const type = meta.type === 'number' ? 'number'
      : meta.type === 'select' ? 'select'
        : inferParamType(name, defaultValue);
    const guidance = buildFieldGuidance(name, {
      type,
      secret,
      defaultValue,
      customDesc: descriptions[name] || '',
      existingHelp: meta.help || '',
    });

    const isKeyActionable = previewAutoManaged
      || cls === 'auth'
      || Boolean(SPECIFIC_GUIDES[name])
      || (secret && defaultValue == null)
      || name in envExample
      || name in dotEnv
      || name in shMeta;

    fields.push({
      name,
      label: meta.label || humanize(name),
      category: cls,
      type,
      secret,
      previewAutoManaged,
      important: Boolean(isKeyActionable),
      defaultValue,
      currentDotEnvValue: secret ? (dotEnv[name] ? SECRET_MASK : '') : (dotEnv[name] ?? null),
      options: meta.options || (type === 'boolean' ? [{ value: 'true', label: 'true' }, { value: 'false', label: 'false' }] : null),
      example: guidance.example,
      what: guidance.what,
      expectedValue: guidance.expectedValue,
    });
  }

  // Sort: preview_system first, then important actionable fields, then alphabetical
  const catOrder = { preview_system: 0, auth: 1, credential: 2, feature: 3, tuning: 4, internal: 5 };
  fields.sort((a, b) => {
    if (a.important !== b.important) return a.important ? -1 : 1;
    const ca = catOrder[a.category] ?? 9;
    const cb = catOrder[b.category] ?? 9;
    if (ca !== cb) return ca - cb;
    return a.name.localeCompare(b.name);
  });

  return {
    fields,
    envExample,
    hasDotEnv: Boolean(dotEnvRaw.trim()),
    startScript: pkgStart,
    startScriptHasHardcodedPortHost: /\b(?:PORT|HOST|BIND)\s*=|--(?:port|host)\b/.test(pkgStart),
  };
}

/**
 * Validate & normalize a single parameter value for Preview so malformed
 * values never crash startup. Returns `{ ok, value, drop, warning }`.
 */
export function normalizeParamValue(name, rawValue, fieldInfo = {}, context = {}) {
  const key = String(name || '');
  if (!SAFE_KEY_RE.test(key) || DANGEROUS_KEYS.has(key)) {
    return { ok: false, drop: true, warning: null };
  }

  const clean = String(rawValue ?? '').replace(/[\0\r\n]/g, '').trim();
  const type = fieldInfo.type || inferParamType(key, fieldInfo.defaultValue);
  const def = fieldInfo.defaultValue != null ? String(fieldInfo.defaultValue).trim() : '';

  if (clean === '') {
    return { ok: true, value: '', empty: true, warning: null };
  }

  if (type === 'boolean') {
    if (/^(1|true|yes|on)$/i.test(clean)) return { ok: true, value: 'true', warning: null };
    if (/^(0|false|no|off)$/i.test(clean)) return { ok: true, value: 'false', warning: null };
    const fallback = /^(1|true|yes|on)$/i.test(def) ? 'true' : (def ? 'false' : '');
    return {
      ok: false,
      value: fallback,
      drop: fallback === '',
      warning: {
        key,
        code: 'INVALID_BOOLEAN',
        en: `${key}="${clean}" is not a valid boolean; using safe default${fallback ? ` (${fallback})` : ''}.`,
        vi: `${key}="${clean}" không phải giá trị true/false hợp lệ; đã tự đưa về mặc định an toàn${fallback ? ` (${fallback})` : ''}.`,
      },
    };
  }

  if (type === 'port') {
    const n = Number(clean);
    const forbiddenPorts = new Set((context.forbiddenPorts || []).map(Number).filter(Boolean));
    if (!Number.isInteger(n) || n < 1 || n > 65535 || (forbiddenPorts.has(n) && key !== 'PORT')) {
      return {
        ok: false,
        value: '',
        drop: true,
        warning: {
          key,
          code: 'INVALID_PORT',
          en: `${key}="${clean}" is invalid or conflicts with active ports; auto-skipped for Preview.`,
          vi: `${key}="${clean}" không hợp lệ hoặc trùng cổng đang chạy; Preview đã tự bỏ qua để không lỗi.`,
        },
      };
    }
    return { ok: true, value: String(n), warning: null };
  }

  if (type === 'number') {
    const n = Number(clean);
    const guide = SPECIFIC_GUIDES[key];
    const min = guide?.min ?? -Infinity;
    const max = guide?.max ?? Infinity;
    if (!Number.isFinite(n) || n < min || n > max) {
      const fallback = (def !== '' && Number.isFinite(Number(def))) ? def : '';
      return {
        ok: false,
        value: fallback,
        drop: fallback === '',
        warning: {
          key,
          code: 'INVALID_NUMBER',
          en: `${key}="${clean}" is not a valid number; reverted to safe default${fallback ? ` (${fallback})` : ''}.`,
          vi: `${key}="${clean}" sai định dạng số; đã tự đưa về mặc định an toàn${fallback ? ` (${fallback})` : ''}.`,
        },
      };
    }
    return { ok: true, value: String(Math.trunc(n) === n ? n : n), warning: null };
  }

  if (type === 'url') {
    try {
      const u = new URL(clean);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
      return { ok: true, value: clean, warning: null };
    } catch {
      const defValid = (() => { try { const u = new URL(def); return ['http:', 'https:'].includes(u.protocol) ? def : ''; } catch { return ''; } })();
      return {
        ok: false,
        value: defValid,
        drop: defValid === '',
        warning: {
          key,
          code: 'INVALID_URL',
          en: `${key}="${clean}" is not a valid http(s) URL; safely ignored for Preview.`,
          vi: `${key}="${clean}" không phải URL http(s) hợp lệ; Preview đã bỏ qua để ứng dụng không bị crash.`,
        },
      };
    }
  }

  if (type === 'path' && context.sourceDir && context.dataDir) {
    // Prevent container-only paths like /app/data or /root/secret from failing mkdir on Preview host
    const isAbs = path.isAbsolute(clean);
    if (isAbs) {
      const resolved = path.resolve(clean);
      const safeRoots = [path.resolve(context.sourceDir), path.resolve(context.dataDir)];
      const inside = safeRoots.some((r) => resolved === r || resolved.startsWith(r + path.sep));
      if (!inside) {
        return {
          ok: false,
          value: context.dataDir,
          drop: false,
          warning: {
            key,
            code: 'UNSAFE_PATH_MAPPED',
            en: `${key}="${clean}" points outside the project sandbox; mapped safely to ${context.dataDir}.`,
            vi: `${key}="${clean}" trỏ ra ngoài thư mục dự án; Preview đã tự chuyển an toàn vào ${context.dataDir}.`,
          },
        };
      }
    }
  }

  return { ok: true, value: clean, warning: null };
}

/**
 * Prepare complete sanitized Preview environment variables and diagnostics.
 * Guarantees malformed `.env`, `.env.example`, or user config never crashes Preview.
 */
export async function preparePreviewEnv({
  sourceDir,
  userValues = {},
  inlineEnv = {},
  port,
  dataDir,
  appUrl = null,
  processEnv = process.env,
} = {}) {
  const absSourceDir = path.resolve(sourceDir || '.');
  const discovery = await discoverPreviewParameters(absSourceDir).catch(() => ({
    fields: [],
    envExample: {},
    hasDotEnv: false,
  }));
  const dotEnvRaw = await readOptionalFile(path.join(absSourceDir, '.env'));
  const dotEnv = parseDotEnv(dotEnvRaw);
  const fieldByName = new Map(discovery.fields.map((f) => [f.name, f]));

  const warnings = [];
  const resolvedDataDir = path.resolve(processEnv.PREVIEW_DATA_DIR || dataDir || path.join(absSourceDir, 'data'));
  const forbiddenPorts = [Number(processEnv.PORT || 3000), Number(port)].filter(Boolean);

  const sanitized = {};

  // Merge candidate sources (lowest -> highest): .env.example (non-empty) < .env < inlineEnv < userValues
  const sources = [
    ['env.example', discovery.envExample || {}],
    ['.env', dotEnv],
    ['start_script', inlineEnv || {}],
    ['preview_config', userValues || {}],
  ];

  for (const [srcLabel, bag] of sources) {
    for (const [key, val] of Object.entries(bag || {})) {
      if (!SAFE_KEY_RE.test(key) || DANGEROUS_KEYS.has(key)) continue;
      if (val === undefined || val === null || val === SECRET_MASK) continue;

      if (PREVIEW_SYSTEM_KEYS.has(key)) {
        if ((srcLabel === '.env' || srcLabel === 'preview_config') && key === 'PORT' && String(val).trim() && Number(val) !== Number(port)) {
          warnings.push({
            key: 'PORT',
            code: 'PORT_OVERRIDDEN',
            en: `Preview overrode ${srcLabel} PORT=${val} with isolated port ${port}.`,
            vi: `Preview đã ghi đè PORT=${val} trong ${srcLabel} sang cổng cô lập ${port}.`,
          });
        }
        continue; // Preview system keys stay authoritatively managed
      }

      const info = fieldByName.get(key) || {};
      const norm = normalizeParamValue(key, val, info, {
        sourceDir: absSourceDir,
        dataDir: resolvedDataDir,
        forbiddenPorts,
      });
      if (norm.warning) warnings.push(norm.warning);
      if (norm.drop) {
        delete sanitized[key];
      } else if (!norm.empty || srcLabel === 'preview_config') {
        if (norm.value !== '') sanitized[key] = norm.value;
        else if (srcLabel === 'preview_config') delete sanitized[key];
      }
    }
  }

  // Authoritative Preview runtime locks (immune to overrides)
  const resolvedUrl = appUrl || `http://127.0.0.1:${port}`;
  const appUrlNorm = sanitized.APP_URL
    ? normalizeParamValue('APP_URL', sanitized.APP_URL, { type: 'url' })
    : { ok: false };

  const authoritative = {
    PORT: String(port),
    HOST: '127.0.0.1',
    BIND: '127.0.0.1',
    DATA_DIR: resolvedDataDir,
    UPLOAD_DIR: path.join(resolvedDataDir, 'uploads'),
    WORKSPACE_DIR: path.join(absSourceDir, 'workspace'),
    PROJECTS_DIR: path.join(absSourceDir, 'projects'),
    NODE_ENV: processEnv.NODE_ENV === 'production' ? 'development' : (processEnv.NODE_ENV || 'development'),
    PREVIEW_ONLINE: processEnv.PREVIEW_ONLINE || 'true',
    BROWSER: 'none',
    CI: '1',
    APP_URL: appUrlNorm.ok ? appUrlNorm.value : resolvedUrl,
  };

  // Deduplicate warnings by code+key
  const uniqWarnings = [];
  const seenW = new Set();
  for (const w of warnings) {
    const id = `${w.code || ''}:${w.key || ''}`;
    if (seenW.has(id)) continue;
    seenW.add(id);
    uniqWarnings.push(w);
  }

  return {
    env: { ...sanitized, ...authoritative },
    userOverrides: sanitized,
    warnings: uniqWarnings,
    discovery,
  };
}

export async function loadPreviewEnvMeta(metaDir) {
  try {
    const raw = await fs.readFile(path.join(metaDir, 'preview-env.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { values: {}, updatedAt: null };
    return {
      values: parsed.values && typeof parsed.values === 'object' ? parsed.values : {},
      updatedAt: parsed.updatedAt || null,
    };
  } catch {
    return { values: {}, updatedAt: null };
  }
}

export function maskPreviewEnvValues(values = {}, fields = []) {
  const secretSet = new Set(fields.filter((f) => f.secret).map((f) => f.name));
  const out = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (!SAFE_KEY_RE.test(k) || DANGEROUS_KEYS.has(k)) continue;
    if (secretSet.has(k) || isSecretName(k)) {
      out[k] = String(v || '').trim() ? SECRET_MASK : '';
    } else {
      out[k] = String(v ?? '');
    }
  }
  return out;
}

export async function savePreviewEnvMeta(metaDir, sourceDir, incomingValues = {}) {
  const existing = await loadPreviewEnvMeta(metaDir);
  const discovery = await discoverPreviewParameters(sourceDir).catch(() => ({ fields: [] }));
  const fieldByName = new Map(discovery.fields.map((f) => [f.name, f]));
  const forbiddenPorts = [Number(process.env.PORT || 3000)].filter(Boolean);
  const dataDir = path.join(sourceDir, 'data');

  const nextValues = {};
  const warnings = [];

  for (const [rawKey, rawVal] of Object.entries(incomingValues || {})) {
    const key = String(rawKey || '').trim();
    if (!SAFE_KEY_RE.test(key) || DANGEROUS_KEYS.has(key)) continue;
    if (PREVIEW_SYSTEM_KEYS.has(key)) {
      if (rawVal !== undefined && String(rawVal).trim() !== '') {
        warnings.push({
          key,
          code: 'PREVIEW_MANAGED_KEY',
          en: `${key} is automatically managed by Preview to prevent port/path conflicts.`,
          vi: `${key} do Preview tự động quản lý để tránh xung đột cổng và thư mục.`,
        });
      }
      continue;
    }

    const secret = isSecretName(key) || fieldByName.get(key)?.secret;
    const strVal = String(rawVal ?? '');
    if (secret) {
      if (strVal === SECRET_MASK) {
        if (existing.values[key]) nextValues[key] = existing.values[key];
      } else if (strVal.trim() !== '') {
        nextValues[key] = strVal.replace(/[\0\r\n]/g, '').trim();
      }
      continue;
    }

    if (strVal.trim() === '') continue; // Blank -> let app use default

    const norm = normalizeParamValue(key, strVal, fieldByName.get(key) || {}, {
      sourceDir,
      dataDir,
      forbiddenPorts,
    });
    if (norm.warning) warnings.push(norm.warning);
    if (!norm.drop && norm.value !== '') {
      nextValues[key] = norm.value;
    }
  }

  await fs.mkdir(metaDir, { recursive: true });
  const record = {
    values: nextValues,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(path.join(metaDir, 'preview-env.json'), JSON.stringify(record, null, 2), 'utf8');

  return {
    savedCount: Object.keys(nextValues).length,
    maskedValues: maskPreviewEnvValues(nextValues, discovery.fields),
    warnings,
    updatedAt: record.updatedAt,
  };
}

const IGNORED_LOG_TOKENS = new Set([
  'NODE', 'JSON', 'HTTP', 'HTTPS', 'HTML', 'CSS', 'URL', 'SQLITE', 'SQL',
  'ENOENT', 'EACCES', 'EROFS', 'EPERM', 'EADDRINUSE', 'ECONNREFUSED', 'ECONNRESET',
  'PROCESS_EXITED', 'STARTUP_TIMEOUT', 'PORT_CONFLICT', 'ERR_INVALID_URL',
  'NULL', 'TRUE', 'FALSE', 'UNDEFINED', 'ERROR', 'WARNING', 'FATAL',
  'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OK', 'UTF8',
  'LOCALHOST', 'IPV4', 'IPV6', 'SIGINT', 'SIGTERM', 'SIGKILL', 'SIGABRT',
]);

function isPlausibleEnvKey(key, knownKeys) {
  if (!key || !SAFE_KEY_RE.test(key) || DANGEROUS_KEYS.has(key) || IGNORED_LOG_TOKENS.has(key)) return false;
  if (knownKeys?.has(key)) return true;
  if (key.includes('_') && key.length >= 4) return true;
  return /^(SECRET|TOKEN|PASSPHRASE|ORIGIN|ENDPOINT|WEBHOOK|REALM|AUDIENCE|ISSUER|DOMAIN|DATABASE_URL|REDIS_URL)$/i.test(key);
}

function synthesizeSafePreviewValue(key, { port = 3000, dataDir, fieldInfo = {}, altPort = null } = {}) {
  const type = fieldInfo.type || inferParamType(key, fieldInfo.defaultValue);
  const u = key.toUpperCase();
  const def = fieldInfo.defaultValue != null ? String(fieldInfo.defaultValue).trim() : '';

  if (type === 'url' || /_(?:URL|ENDPOINT|ORIGIN|WEBHOOK)$|^PUBLIC_URL$|^BASE_URL$|^APP_URL$|^ORIGIN$/i.test(u)) {
    return `http://127.0.0.1:${port}`;
  }
  if (type === 'port' || (u !== 'PORT' && /_PORT$/i.test(u))) {
    return String(altPort || (Number(port) + 1));
  }
  if (isSecretName(u) || /(?:SECRET|TOKEN|KEY|PASSWORD|PASSPHRASE|SALT)$/i.test(u)) {
    return crypto.randomBytes(32).toString('hex');
  }
  if (type === 'path' || /_(?:DIR|FOLDER|PATH|FILE|DB)$/i.test(u)) {
    const base = dataDir || path.join(os.tmpdir(), 'preview-data');
    if (/(?:FILE|PATH|DB|SQLITE)$/i.test(u) && !/(?:DIR|FOLDER)$/i.test(u)) {
      const ext = /JSON/i.test(u) ? '.json' : '.db';
      return path.join(base, `${u.toLowerCase()}${ext}`);
    }
    return path.join(base, u.toLowerCase());
  }
  if (type === 'boolean') {
    return /^(DISABLE_|NO_|SKIP_)/i.test(u) ? 'false' : 'true';
  }
  if (type === 'number') {
    if (def && Number.isFinite(Number(def)) && Number(def) > 0) return def;
    return '100';
  }
  return def || 'preview-default';
}

/**
 * Automatically diagnose config/env-caused Preview startup errors from logs
 * and propose safe in-memory Preview env overrides for immediate retry.
 * Never modifies user source files and never masks real code bugs or hardcoded port errors.
 */
export async function autoHealPreviewConfigFromError({
  sourceDir,
  logs = '',
  reasonCode = '',
  currentEnv = {},
  currentOverrides = {},
  healedTags = null,
  port = 3000,
  dataDir = null,
  discovery = null,
  allocateAltPort = null,
} = {}) {
  const text = String(logs || '');
  const nextOverrides = { ...(currentOverrides || {}) };
  if (!text.trim() && reasonCode !== 'PORT_CONFLICT') {
    return { changed: false, envOverrides: nextOverrides, warnings: [] };
  }

  const tags = healedTags instanceof Set ? healedTags : new Set();
  const warnings = [];
  let changed = false;
  const resolvedDataDir = dataDir || (sourceDir ? path.join(sourceDir, 'data') : path.join(os.tmpdir(), 'preview-data'));
  const fieldByName = new Map((discovery?.fields || []).map((f) => [f.name, f]));
  const knownKeys = new Set([...Object.keys(currentEnv || {}), ...fieldByName.keys()]);

  // 1. Missing required or placeholder-rejected env variables
  const missingPatterns = [
    /Missing required env(?:ironment)?(?:\s+var(?:iable)?)?[:\s]+['"`]?([A-Z][A-Z0-9_]{2,})['"`]?/gi,
    /Environment variable\s+['"`]?([A-Z][A-Z0-9_]{2,})['"`]?\s+(?:is\s+required|is\s+missing|must\s+be\s+set|not\s+found|cannot\s+be\s+empty)/gi,
    /\b([A-Z][A-Z0-9_]{2,})\s+(?:env(?:ironment)?\s+var(?:iable)?\s+)?(?:is\s+required|must\s+be\s+set|cannot\s+be\s+empty|is\s+not\s+set|missing\s+or\s+empty|is\s+still\s+a\s+placeholder|too\s+short|must\s+be\s+at\s+least\s+\d+)/gi,
    /KeyError:\s*['"]([A-Z][A-Z0-9_]{2,})['"]/g,
    /Please set\s+(?:the\s+)?['"`]?([A-Z][A-Z0-9_]{2,})['"`]?/gi,
  ];
  const detectedMissing = new Set();
  for (const re of missingPatterns) {
    for (const m of text.matchAll(re)) {
      const key = String(m[1] || '').trim();
      if (isPlausibleEnvKey(key, knownKeys) && !PREVIEW_SYSTEM_KEYS.has(key)) detectedMissing.add(key);
    }
  }
  for (const key of detectedMissing) {
    const tag = `fill:${key}`;
    if (tags.has(tag)) continue;
    tags.add(tag);
    const info = fieldByName.get(key) || {};
    const isPort = (info.type || inferParamType(key, info.defaultValue)) === 'port';
    const altPort = isPort && typeof allocateAltPort === 'function' ? await allocateAltPort().catch(() => null) : null;
    const val = synthesizeSafePreviewValue(key, { port, dataDir: resolvedDataDir, fieldInfo: info, altPort });
    if (/DIR|FOLDER|PATH|FILE|DB/i.test(key)) {
      const targetDir = /(?:FILE|PATH|DB|SQLITE)$/i.test(key) && !/(?:DIR|FOLDER)$/i.test(key) ? path.dirname(val) : val;
      await fs.mkdir(targetDir, { recursive: true }).catch(() => {});
    }
    nextOverrides[key] = val;
    changed = true;
    warnings.push({
      key,
      code: 'AUTO_FILLED_REQUIRED_ENV',
      en: `Auto-configured missing setting ${key} so Preview could start cleanly.`,
      vi: `Preview đã tự bổ sung tham số còn thiếu (${key}) để ứng dụng khởi động bình thường.`,
    });
  }

  // 2. Invalid / empty URL crash (ERR_INVALID_URL)
  if (/ERR_INVALID_URL|Invalid URL/i.test(text) && !tags.has('invalid-url')) {
    tags.add('invalid-url');
    const badM = text.match(/Invalid URL(?::\s*['"]?([^\s'"`]+))?/i);
    const badVal = badM?.[1] || '';
    const candidateKeys = [];
    for (const k of knownKeys) {
      if (PREVIEW_SYSTEM_KEYS.has(k) || !SAFE_KEY_RE.test(k) || DANGEROUS_KEYS.has(k)) continue;
      const t = fieldByName.get(k)?.type || inferParamType(k);
      if (t === 'url' || (badVal && currentEnv[k] === badVal)) candidateKeys.push(k);
    }
    if (candidateKeys.length) {
      for (const k of candidateKeys) nextOverrides[k] = `http://127.0.0.1:${port}`;
      changed = true;
      const list = candidateKeys.slice(0, 3).join(', ');
      warnings.push({
        key: candidateKeys[0],
        code: 'AUTO_FIXED_INVALID_URL',
        en: `Auto-adjusted URL setting (${list}) to loopback address for Preview.`,
        vi: `Preview đã tự sửa tham số URL (${list}) sang địa chỉ chạy thử cục bộ.`,
      });
    }
  }

  // 3. Explicit invalid env param mentioned in logs
  for (const m of text.matchAll(/(?:Invalid|Malformed|Bad|Unsupported|Unexpected)\s+(?:value\s+(?:for\s+)?)?['"`]?([A-Z][A-Z0-9_]{2,})['"`]?/gi)) {
    const key = String(m[1] || '').trim();
    const tag = `fix:${key}`;
    if (!isPlausibleEnvKey(key, knownKeys) || PREVIEW_SYSTEM_KEYS.has(key) || tags.has(tag)) continue;
    tags.add(tag);
    const info = fieldByName.get(key) || {};
    const isPort = (info.type || inferParamType(key, info.defaultValue)) === 'port';
    const altPort = isPort && typeof allocateAltPort === 'function' ? await allocateAltPort().catch(() => null) : null;
    nextOverrides[key] = synthesizeSafePreviewValue(key, { port, dataDir: resolvedDataDir, fieldInfo: info, altPort });
    changed = true;
    warnings.push({
      key,
      code: 'AUTO_FIXED_INVALID_PARAM',
      en: `Auto-adjusted invalid setting ${key} so Preview could continue.`,
      vi: `Preview đã tự điều chỉnh tham số chưa hợp lệ (${key}) để tiếp tục chạy thử.`,
    });
  }

  // 4. Unwritable or missing directory / file path (EACCES, EROFS, EPERM, ENOENT mkdir/open/scandir)
  const permMatch = text.match(/(?:EACCES|EROFS|EPERM).{0,160}(?:mkdir|open|chmod|write|scandir|sqlite|\/app|\/data|\/var|\/root)/i);
  const enoentMatch = text.match(/ENOENT:\s*no such file or directory,\s*(?:mkdir|open|scandir)\s*'([^']+)'/i);
  if ((permMatch || enoentMatch) && !tags.has('storage-paths')) {
    tags.add('storage-paths');
    let fixedStorage = false;
    if (enoentMatch?.[1] && sourceDir) {
      const rawP = enoentMatch[1];
      const absP = path.isAbsolute(rawP) ? path.resolve(rawP) : path.resolve(sourceDir, rawP);
      const rootSrc = path.resolve(sourceDir);
      const rootData = path.resolve(resolvedDataDir);
      if (absP.startsWith(rootSrc + path.sep) || absP.startsWith(rootData + path.sep)) {
        const dirToMake = /\.[a-z0-9]{1,8}$/i.test(absP) ? path.dirname(absP) : absP;
        await fs.mkdir(dirToMake, { recursive: true }).catch(() => {});
        fixedStorage = true;
      }
    }
    await fs.mkdir(resolvedDataDir, { recursive: true }).catch(() => {});
    const tmpSub = path.join(resolvedDataDir, 'tmp');
    await fs.mkdir(tmpSub, { recursive: true }).catch(() => {});
    for (const k of knownKeys) {
      if (PREVIEW_SYSTEM_KEYS.has(k) || !SAFE_KEY_RE.test(k) || DANGEROUS_KEYS.has(k)) continue;
      const t = fieldByName.get(k)?.type || inferParamType(k);
      if (t === 'path' || /^(DB_PATH|SQLITE_PATH|DATABASE_PATH|STORAGE_DIR|STATE_DIR|CACHE_DIR|KEYS_DIR|LOGS_DIR|TMPDIR|HOME)$/i.test(k)) {
        const mapped = synthesizeSafePreviewValue(k, { port, dataDir: resolvedDataDir, fieldInfo: fieldByName.get(k) || { type: 'path' } });
        const mkTarget = /(?:FILE|PATH|DB|SQLITE)$/i.test(k) && !/(?:DIR|FOLDER)$/i.test(k) ? path.dirname(mapped) : mapped;
        await fs.mkdir(mkTarget, { recursive: true }).catch(() => {});
        nextOverrides[k] = mapped;
        fixedStorage = true;
      }
    }
    nextOverrides.TMPDIR = tmpSub;
    nextOverrides.XDG_DATA_HOME = resolvedDataDir;
    if (fixedStorage) {
      changed = true;
      warnings.push({
        key: 'DATA_DIR',
        code: 'AUTO_HEALED_STORAGE_PATH',
        en: 'Prepared writable Preview storage folders automatically so the app can run.',
        vi: 'Preview đã tự chuyển đường dẫn lưu trữ sang thư mục có quyền ghi để chạy thử thành công.',
      });
    }
  }

  // 5. Auxiliary port conflict (secondary *_PORT env var or background P2P listener)
  if (reasonCode === 'PORT_CONFLICT' || /EADDRINUSE|address already in use/i.test(text)) {
    const busyM = text.match(/address already in use\s+(?:[^\s:]+:)?(\d{2,5})/i);
    const busyPort = busyM?.[1] ? Number(busyM[1]) : null;
    let fixedAux = false;
    if (busyPort && typeof allocateAltPort === 'function') {
      for (const k of knownKeys) {
        if (k === 'PORT' || !/_PORT$/i.test(k) && fieldByName.get(k)?.type !== 'port') continue;
        if (Number(currentEnv[k]) === busyPort && !tags.has(`port:${k}`)) {
          tags.add(`port:${k}`);
          const fresh = await allocateAltPort().catch(() => null);
          if (fresh) {
            nextOverrides[k] = String(fresh);
            changed = true;
            fixedAux = true;
            warnings.push({
              key: k,
              code: 'AUTO_REASSIGNED_AUX_PORT',
              en: `Reassigned ${k} from busy port ${busyPort} to free port ${fresh}.`,
              vi: `Preview đã tự đổi ${k} từ cổng bận ${busyPort} sang cổng trống ${fresh}.`,
            });
          }
        }
      }
    }
    if (!fixedAux && /(?:libp2p|p2p|swarm|dht|mdns|webrtc)/i.test(text) && currentEnv.P2P_ENABLED !== 'false' && !tags.has('disable-p2p')) {
      tags.add('disable-p2p');
      nextOverrides.P2P_ENABLED = 'false';
      changed = true;
      warnings.push({
        key: 'P2P_ENABLED',
        code: 'AUTO_DISABLED_P2P_CONFLICT',
        en: 'Temporarily paused background P2P listener in Preview due to local port conflict.',
        vi: 'Preview đã tạm tắt dịch vụ P2P nền do trùng cổng cục bộ để giữ phiên chạy thử ổn định.',
      });
    }
  }

  // 6. Strict HTTPS/TLS required in local HTTP Preview
  if (/(?:HTTPS|TLS|SSL)\s+(?:is\s+)?required|must use https|certificate.*not found/i.test(text) && !tags.has('disable-tls')) {
    const tlsKeys = [...knownKeys].filter((k) => /^(?:REQUIRE_HTTPS|FORCE_HTTPS|ENABLE_TLS|TLS_ENABLED|SSL_ENABLED|HTTPS)$/i.test(k));
    if (tlsKeys.length) {
      tags.add('disable-tls');
      for (const k of tlsKeys) nextOverrides[k] = 'false';
      changed = true;
      warnings.push({
        key: tlsKeys[0],
        code: 'AUTO_DISABLED_TLS_PREVIEW',
        en: `Temporarily disabled strict HTTPS/TLS (${tlsKeys[0]}) for local Preview.`,
        vi: `Preview đã tạm tắt chế độ bắt buộc HTTPS/TLS (${tlsKeys[0]}) để chạy thử cục bộ.`,
      });
    }
  }

  return { changed, envOverrides: nextOverrides, warnings };
}

export default {
  SECRET_MASK,
  parseDotEnv,
  tokenizeShellCommand,
  sanitizeStartCommandForPreview,
  inferParamType,
  discoverPreviewParameters,
  normalizeParamValue,
  preparePreviewEnv,
  autoHealPreviewConfigFromError,
  loadPreviewEnvMeta,
  savePreviewEnvMeta,
  maskPreviewEnvValues,
};
