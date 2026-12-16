// Project naming helpers: never let a UI placeholder ("New app", "General"…) become a real project name.
const PLACEHOLDERS = new Set([
  'new app', 'new project', 'new', 'untitled', 'untitled app', 'app', 'my app', 'project', 'general',
  'general new app', 'ung dung moi', 'du an moi', 'app moi', 'khong ten', 'chua dat ten',
]);

export function foldText(s = '') {
  return String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function isPlaceholderName(name = '') {
  const f = foldText(name);
  return !f || PLACEHOLDERS.has(f);
}

const LEAD_RE = /^(?:(?:hay|vui long|xin|giup|please|can you|could you|i want to|i need to|toi muon|toi can|cho toi)\s+)*(?:(?:tao|xay dung|lam|thiet ke|phat trien|build|create|make|design|develop)\s+)?(?:(?:cho toi|giup toi|me)\s+)?(?:(?:mot|1|a|an|the)\s+)?(?:(?:app|ung dung|website|web|trang web|phan mem|application)\s+)?/;

/** Short readable name from an idea, keeping the original (accented) words. e.g. "Tạo app quản lý bệnh viện thú cưng" → "Quản lý bệnh viện thú cưng". */
export function nameFromIdea(idea = '', maxWords = 6) {
  const raw = String(idea || '').split(/[\n.!?;]/)[0].trim();
  if (!raw) return '';
  const words = raw.split(/\s+/);
  let cut = 0;
  for (let i = Math.min(words.length, 8); i >= 0; i -= 1) {
    const head = foldText(words.slice(0, i).join(' '));
    const m = LEAD_RE.exec(head + ' ');
    if (m && foldText(m[0]) === head) { cut = i; break; }
  }
  let rest = words.slice(cut).filter((w) => !/^(?:cho|giup|toi|please)$/i.test(w));
  rest = rest.slice(0, maxWords);
  const out = rest.join(' ').replace(/[^\p{L}\p{N}\s&'-]/gu, '').trim();
  if (!out) return '';
  return out.charAt(0).toLocaleUpperCase() + out.slice(1);
}

/** Priority: user-confirmed name → AI plan name → AI analysis name → derived from idea → 'New App'. Placeholders never win. */
export function pickProjectName({ preferred = '', planName = '', analysisName = '', idea = '' } = {}) {
  for (const c of [preferred, planName, analysisName, nameFromIdea(idea)]) {
    const v = String(c || '').trim().slice(0, 60);
    if (v && !isPlaceholderName(v)) return v;
  }
  return 'New App';
}
