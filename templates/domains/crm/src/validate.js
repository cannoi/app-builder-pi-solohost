/**
 * Unified Schema Validator for Core Scaffold:
 * Returns consistent { error: { code, message, fields } } on 400 validation errors.
 */
export function validatePayload(entity = {}, payload = {}, { partial = false } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_JSON',
        message: 'Expected a JSON object body.',
        fields: { _body: 'Expected object' },
      },
    };
  }
  const fieldsErr = {};
  const fields = Array.isArray(entity?.fields) ? entity.fields : [];

  for (const f of fields) {
    const val = payload[f.name];
    const isEmpty = val === undefined || val === null || String(val).trim() === '';
    if (f.required && !partial && isEmpty) {
      fieldsErr[f.name] = `${f.label || f.name} is required`;
      continue;
    }
    if (isEmpty) continue;
    if ((f.type === 'number' || f.type === 'currency') && !Number.isFinite(Number(val))) {
      fieldsErr[f.name] = `${f.label || f.name} must be a valid number`;
    } else if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val).trim())) {
      fieldsErr[f.name] = `${f.label || f.name} must be a valid email`;
    } else if (f.type === 'enum' && Array.isArray(f.options) && f.options.length && !f.options.includes(String(val))) {
      fieldsErr[f.name] = `${f.label || f.name} must be one of: ${f.options.join(', ')}`;
    }
  }

  if (Object.keys(fieldsErr).length > 0) {
    return {
      ok: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: Object.values(fieldsErr)[0],
        fields: fieldsErr,
      },
    };
  }
  return { ok: true, error: null };
}
