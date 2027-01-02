export const PRIMARY_LOCALES = ['en', 'vi', 'id', 'fil', 'es', 'pt-BR', 'hi', 'ar', 'tr'];
export const SECONDARY_LOCALES = ['zh', 'ja', 'ko', 'fr', 'de'];
export const SUPPORTED_UI_LOCALES = [...PRIMARY_LOCALES, ...SECONDARY_LOCALES];
export const RTL_LOCALES = new Set(['ar', 'he', 'fa', 'ur']);

export const LOCALE_TO_LANGUAGE = {
  en: 'English',
  vi: 'Vietnamese',
  id: 'Indonesian',
  in: 'Indonesian',
  fil: 'Filipino',
  tl: 'Filipino',
  es: 'Spanish',
  'pt-br': 'Portuguese',
  pt: 'Portuguese',
  hi: 'Hindi',
  ar: 'Arabic',
  tr: 'Turkish',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  nl: 'Dutch',
  ms: 'Malay',
  pl: 'Polish',
  uk: 'Ukrainian',
  ru: 'Russian',
  he: 'Hebrew',
  el: 'Greek',
  th: 'Thai',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
};

export const LANGUAGE_TO_LOCALE = {
  english: 'en',
  vietnamese: 'vi',
  indonesian: 'id',
  filipino: 'fil',
  tagalog: 'fil',
  spanish: 'es',
  portuguese: 'pt-BR',
  hindi: 'hi',
  arabic: 'ar',
  turkish: 'tr',
  chinese: 'zh',
  japanese: 'ja',
  korean: 'ko',
  french: 'fr',
  german: 'de',
  italian: 'it',
  dutch: 'nl',
  malay: 'ms',
  polish: 'pl',
  ukrainian: 'uk',
  russian: 'ru',
  hebrew: 'he',
  persian: 'fa',
  farsi: 'fa',
  urdu: 'ur',
  greek: 'el',
  thai: 'th',
  bengali: 'bn',
  tamil: 'ta',
  telugu: 'te',
};

export function normalizeUiLocale(code = '') {
  const raw = String(code || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return '';
  if (raw === 'tl' || raw.startsWith('tl-') || raw === 'fil' || raw.startsWith('fil-')) return 'fil';
  if (raw === 'pt' || raw === 'pt-br' || raw.startsWith('pt-')) return 'pt-BR';
  if (raw === 'in' || raw === 'id' || raw.startsWith('id-')) return 'id';
  const primary = raw.split('-')[0];
  const exact = SUPPORTED_UI_LOCALES.find((l) => l.toLowerCase() === raw);
  if (exact) return exact;
  const byPrimary = SUPPORTED_UI_LOCALES.find((l) => l.toLowerCase() === primary);
  return byPrimary || '';
}

export function localeFromLanguage(languageOrLocale = 'English') {
  const raw = String(languageOrLocale || '').trim();
  if (!raw || /^other$/i.test(raw)) return 'en';
  const asLocale = normalizeUiLocale(raw);
  if (asLocale) return asLocale;
  const byLang = LANGUAGE_TO_LOCALE[raw.toLowerCase()];
  if (byLang) return byLang;
  return 'en';
}

export function isRtlLocale(localeOrLang = 'en') {
  const raw = String(localeOrLang || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw) return false;
  const primary = raw.split('-')[0];
  if (RTL_LOCALES.has(primary)) return true;
  const mapped = LANGUAGE_TO_LOCALE[raw];
  if (mapped && RTL_LOCALES.has(mapped.split('-')[0].toLowerCase())) return true;
  const loc = localeFromLanguage(localeOrLang).split('-')[0].toLowerCase();
  return RTL_LOCALES.has(loc);
}

// 1. Non-Latin scripts (checked first — Japanese kana BEFORE Chinese Hanzi)
const SCRIPT_PATTERNS = [
  ['Japanese', /[\u3040-\u30ff\u31f0-\u31ff]/u],
  ['Korean', /[\uac00-\ud7af\u1100-\u11ff]/u],
  ['Chinese', /[\u3400-\u9fff]/u],
  ['Ukrainian', /[іїєґІЇЄҐ]/u],
  ['Russian', /[А-Яа-яЁё]/u],
  ['Arabic', /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff]/u],
  ['Hebrew', /[\u0590-\u05ff]/u],
  ['Greek', /[\u0370-\u03ff]/u],
  ['Thai', /[\u0e00-\u0e7f]/u],
  ['Hindi', /[\u0900-\u097f]/u],
  ['Bengali', /[\u0980-\u09ff]/u],
  ['Tamil', /[\u0b80-\u0bff]/u],
  ['Telugu', /[\u0c00-\u0c7f]/u],
];

// 2. Diacritic-distinctive Latin languages (checked before generic ASCII stopwords)
const DIACRITIC_PATTERNS = [
  ['Vietnamese', /[ăâđêôơưĂÂĐÊÔƠƯ\u1ea0-\u1ef9]/u],
  ['Turkish', /[ğışİçÇöÖüÜ]/u],
  ['Polish', /[ąćęłńśźżĄĆĘŁŃŚŹŻ]/u],
  ['German', /[ß]/u],
  ['Spanish', /[ñÑ¿¡]/u],
  ['Portuguese', /[ãõÃÕ]/u],
];

// 3. Phrase/stopword scoring for Latin-script messages (ASCII \b fails around accented letters like ứ, ạ, ñ, so use Unicode letter boundaries via wordMatchCount)
const LATIN_STOPWORDS = [
  ['Vietnamese', 'tôi|bạn|mình|hãy|tạo|sửa|lỗi|ứng dụng|giúp|với|của|cho|và|không|được|này|làm|chơi|trò chơi|chi tiêu|quản lý|chạy|xem|trên|nhé|nha|vui lòng|xin chào|bấm|nút|ung dung|tao app|tao ung|tao giup|sua loi|sua giup|bi loi|khong|duoc|giup minh|giup toi|giup em|giup anh|lam giup|lam on|xin chao|chao|cam on|vui long|dang nhap|dang ky|chi tieu|quan ly|chay thu|giao dien|nut bam|them nut|chuc nang|them chuc nang|xoa du lieu|luu du lieu|tai xuong|mo app|doi mau|trang chu|co the|gia dinh|ghi chu|ban hang|bam duoc|cho toi|cho minh|cua toi|may tinh|dien thoai|cai dat|tai sao|nhu the nao|bao cao|thong ke|tim kiem|cong viec|nguoi dung'],
  ['Indonesian', 'halo|selamat|terima kasih|saya|aku|kamu|anda|ingin|mau|butuh|aplikasi|bantuan|tolong|bagaimana|untuk|dengan|yang|tidak|bisa|ini|itu|buat|bikin|perbaiki|kesalahan|tombol|halaman|gagal|ubah'],
  ['Filipino', 'kumusta|kamusta|salamat|mahal|gusto|kailangan|gawin|ayusin|aplikasyon|tulong|paano|para|sa|ng|mga|ang|hindi|ito|iyan|pakiusap|palitan|kulay|pindutin|ayaw|gumana|sira|gumawa'],
  ['Turkish', 'merhaba|teşekkürler|teşekkür|ben|sen|istiyorum|gerekiyor|uygulama|yardım|nasıl|için|ile|bu|şu|yap|oluştur|düzelt|hata|çalışmıyor|ekle|buton|düğme|değiştir|rengi|tema|lütfen'],
  ['Spanish', 'hola|gracias|por favor|quiero|necesito|aplicación|ayuda|cómo|para|con|una|los|las|crear|arreglar|error|juego|hacer|no funciona|botón|cambiar'],
  ['Portuguese', 'olá|oi|obrigado|obrigada|por favor|quero|preciso|aplicativo|ajuda|como|para|com|uma|não|criar|corrigir|erro|jogo|fazer|botão|funciona|mudar'],
  ['French', 'bonjour|salut|merci|avec|pour|dans|une|des|les|est|sont|veux|besoin|application|aide|comment|faire|créer|modifier|corriger|erreur|jeu|bouton|ne marche pas'],
  ['German', 'hallo|danke|bitte|ich|möchte|brauche|anwendung|hilfe|wie|für|mit|eine|der|die|das|ist|erstellen|fehler|beheben|spiel|knopf|funktioniert nicht'],
  ['Italian', 'ciao|grazie|per favore|voglio|bisogno|applicazione|aiuto|come|per|con|una|non|creare|errore|gioco'],
  ['Dutch', 'hallo|dank|alsjeblieft|ik|wil|nodig|applicatie|help|hoe|voor|met|een|het|niet|maken|fout'],
  ['Malay', 'saya|mahu|ingin|perlukan|aplikasi|bantuan|tolong|bagaimana|untuk|dengan|yang|tidak|ini|cipta|baiki'],
  ['English', 'i|you|please|hello|hi|want|need|build|create|make|fix|help|how|what|where|when|why|with|for|the|this|that|can|could|would|should|error|broken|button|game|run|preview|change|add'],
].map(([language, words]) => [
  language,
  new RegExp(`(?:^|[^\\p{L}])(?:${words})(?=$|[^\\p{L}])`, 'giu'),
]);

/**
 * Returns detected language name, or null when the text has no recognizable letters/signals
 * (e.g. digits/punctuation like "12345 ???").
 */
export function detectMessageLanguage(text = '') {
  const value = String(text || '').trim();
  if (!value || !/\p{L}/u.test(value)) return null;

  for (const [language, pattern] of SCRIPT_PATTERNS) {
    if (pattern.test(value)) return language;
  }

  // Score Latin diacritics + stopwords together so French/German/Portuguese ç/ö/ü never falsely triggers Turkish
  const scores = new Map();
  for (const [language, pattern] of DIACRITIC_PATTERNS) {
    const globalPat = new RegExp(pattern.source, 'gu');
    const hits = value.match(globalPat);
    if (hits && hits.length > 0) {
      const perHit = language === 'Turkish' && !/[ğışİ]/u.test(value) ? 0.5 : 2.5;
      const bonus = Math.min(hits.length, 4) * perHit;
      scores.set(language, (scores.get(language) || 0) + bonus);
    }
  }
  for (const [language, pattern] of LATIN_STOPWORDS) {
    const matches = value.match(pattern);
    const count = matches ? matches.length : 0;
    if (count > 0) {
      const weighted = language === 'English' ? count : count * 1.35;
      scores.set(language, (scores.get(language) || 0) + weighted);
    }
  }

  let bestLang = null;
  let bestScore = 0;
  for (const [lang, score] of scores.entries()) {
    if (score > bestScore) {
      bestScore = score;
      bestLang = lang;
    }
  }
  return bestLang;
}

export function detectUserLanguage(text = '') {
  const detected = detectMessageLanguage(text);
  if (detected && detected !== 'Other') return detected;
  return 'English';
}

export function detectLanguageFromLocale(locale = '') {
  const raw = String(locale || '').trim().toLowerCase().replace(/_/g, '-');
  if (!raw || raw === 'other') return null;
  const primary = raw.split('-')[0];
  return LOCALE_TO_LANGUAGE[raw] || LOCALE_TO_LANGUAGE[primary] || null;
}

export function detectLanguageFromHeaders(acceptLanguage = '') {
  const header = String(acceptLanguage || '').trim();
  if (!header) return null;
  const parts = header
    .split(',')
    .map((item) => item.split(';')[0].trim())
    .filter(Boolean);
  for (const tag of parts) {
    const detected = detectLanguageFromLocale(tag);
    if (detected) return detected;
  }
  return null;
}

/**
 * Strict 3-tier language resolution priority:
 * 1. Language of the user's request/prompt message (only when message carries real language signal)
 * 2. Language selected in the UI (selectedLocale / uiLocale)
 * 3. Location / browser language (Accept-Language header)
 * Never returns "Other" or empty string.
 */
export function resolveEffectiveLanguage({
  message = '',
  selectedLocale = '',
  uiLocale = '',
  acceptLanguage = '',
  fallback = 'English',
} = {}) {
  const rawMessage = String(message || '').trim();
  if (rawMessage) {
    const strictDetected = detectMessageLanguage(rawMessage);
    if (strictDetected && strictDetected !== 'Other') return strictDetected;
  }
  const fromSelection = detectLanguageFromLocale(selectedLocale || uiLocale);
  if (fromSelection) return fromSelection;
  const fromLocation = detectLanguageFromHeaders(acceptLanguage);
  if (fromLocation) return fromLocation;
  const cleanFallback = String(fallback || 'English').trim();
  return !cleanFallback || /^other$/i.test(cleanFallback) ? 'English' : cleanFallback;
}

export function languageInstruction(text = '', options = {}) {
  const language = (options && (options.selectedLocale || options.uiLocale || options.acceptLanguage || options.fallback))
    ? resolveEffectiveLanguage({ message: text, ...options })
    : detectUserLanguage(text);
  return languageInstructionFor(language);
}

export function languageInstructionFor(language = 'English') {
  const raw = String(language || 'English').trim();
  const value = !raw || /^other$/i.test(raw) ? 'English' : raw;
  const rtlNote = isRtlLocale(value) ? ' Include RTL support (dir="rtl" on root HTML).' : '';
  return `LANGUAGE RULE (STRICT PRIORITY — NON-NEGOTIABLE):
1) User prompt language first, 2) Selected UI language second, 3) Location/browser language third.
Effective target language: ${value}.
- Every user-facing assistant sentence must be in ${value}. Do not switch to English unless the user wrote in English or explicitly asked for English.
- Do not mix languages in one reply (no English labels inside a ${value} paragraph).
- Generated product application UI (page title, headings, navigation, buttons, placeholders, form labels, status & empty/error messages, tooltips, and README intro) MUST ALSO be written in ${value} so non-technical users can use the product immediately in that language.${rtlNote}
- JSON "reply" / "explanation" / "summary" fields that are shown to the user must be in ${value}.`;
}
