/**
 * v1.25 — separate the TECHNICAL BRIEF from the conversation.
 *
 * Conversation noise (Coordinator greetings, "Agreed direction (coordinator summary):", the meta prefix
 * "Implement the user's request using the approach accepted in the AI Panel conversation:") must never reach
 * `mission.goal`, `project.idea`, `selectRealTemplate()` or `codePrompt()`: words like "AI" and "Panel" in that
 * noise used to pull unrelated apps onto the `std-ai-agents` template.
 */

const META_PREFIX_RES = [
  /implement the user'?s request using the approach accepted in the ai panel conversation\s*:?/gi,
  /agreed direction\s*\(coordinator summary\)\s*:?/gi,
  /agreed direction\s*:?/gi,
  /(?:^|\n)\s*(?:coordinator|ai panel|panel)\s*(?:summary|says|note)\s*:?/gi,
  /(?:^|\n)\s*(?:approved plan|accepted proposal|user acceptance)\s*:?/gi,
];

const GREETING_LINE_RES = [
  /^\s*(?:hi|hello|hey|dear)\b[^\n]{0,80}$/i,
  /^\s*(?:xin chào|chào bạn|chào)\b[^\n]{0,80}$/i,
  /^\s*(?:i['’]?m|i am|this is)\s+(?:the\s+)?(?:ai\s+panel|coordinator|your\s+(?:ai\s+)?(?:assistant|coordinator))[^\n]*$/i,
  /^\s*(?:tôi là|mình là)\s+[^\n]*(?:coordinator|điều phối|trợ lý)[^\n]*$/i,
  /^\s*(?:great|sure|ok(?:ay)?|got it|understood|thanks|thank you|cảm ơn|được rồi|tuyệt vời)[!.,\s][^\n]{0,60}$/i,
  /^\s*(?:[-*•]|\d+[.)])?\s*(?:would you like|do you want|shall i|can i proceed|bạn có muốn|bạn muốn)[^\n]*\?\s*$/i,
  /^\s*(?:let me know|feel free|hãy cho (?:tôi|mình) biết)[^\n]*$/i,
];

const EVIDENCE_BLOCK_RE = /PANEL EVIDENCE PACK[\s\S]*?(?:<<<END_UNTRUSTED_DATA>>>|$)|<<<UNTRUSTED_DATA[\s\S]*?<<<END_UNTRUSTED_DATA>>>/gi;

export function stripMetaPrefix(text) {
  let out = String(text ?? '').replace(EVIDENCE_BLOCK_RE, ' ');
  for (const re of META_PREFIX_RES) out = out.replace(re, '\n');
  return out;
}

/** Remove Coordinator pleasantries, meta prefixes and evidence blocks; keep requirements. */
export function cleanBriefText(text, { maxLen = 3500 } = {}) {
  const lines = stripMetaPrefix(text).split(/\r?\n/);
  const kept = [];
  for (const raw of lines) {
    const line = raw.replace(/\s+$/g, '');
    if (!line.trim()) { if (kept.length && kept[kept.length - 1] !== '') kept.push(''); continue; }
    if (GREETING_LINE_RES.some((re) => re.test(line))) continue;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxLen);
}

const DOMAINS = [
  ['commerce-fnb', /tr[àa] s[ữu]a|milk\s*tea|boba|bubble tea|cafe|c[àa] ph[êe]|coffee|f&b|nh[àa] h[àa]ng|restaurant|th[ựu]c [đd][ơo]n|topping|menu/i],
  ['portfolio', /\bportfolio\b|nhi[ếe]p [ảa]nh|photographer|photography|b[ộo] s[ưu]u t[ậa]p [ảa]nh|photo\s*gallery|lookbook|\bshowcase\b|h[ồo] s[ơo] n[ăa]ng l[ựu]c/i],
  ['booking', /booking|appointment|reservation|[đd][ặa]t l[ịi]ch|l[ịi]ch h[ẹe]n|salon|barber|haircut|c[ắa]t t[óo]c|potong rambut|\bspa\b|clinic|ph[òo]ng kh[áa]m/i],
  ['commerce-pos', /\bpos\b|b[áa]n h[àa]ng|point of sale|cashier|thu ng[âa]n|s[ảa]n ph[ẩa]m|inventory|t[ồo]n kho|[đd][ơo]n h[àa]ng|orders?\b|cart|gi[ỏo] h[àa]ng|shop|store|c[ửu]a h[àa]ng/i],
  ['productivity', /\btodo\b|task|kanban|note|ghi ch[úu]|nh[ắa]c vi[ệe]c|c[ôo]ng vi[ệe]c/i],
  ['finance', /expense|budget|invoice|chi ti[êe]u|pengeluaran|catatan uang|h[óo]a [đd][ơo]n|k[ếe] to[áa]n|thu chi/i],
  ['education', /quiz|flashcard|course|h[ọo]c|b[àa]i gi[ảa]ng/i],
  ['health', /fitness|workout|calo|s[ứu]c kh[ỏo]e|health/i],
  ['games', /\bgame\b|tr[òo] ch[ơo]i|puzzle|leaderboard/i],
];

export function detectBriefDomain(text) {
  const s = String(text || '');
  for (const [id, re] of DOMAINS) if (re.test(s)) return id;
  return 'general';
}

/** True only when the user explicitly asks for an AI agent/chatbot/LLM product (not merely mentions "AI Panel"). */
export function hasExplicitAiAppIntent(text) {
  const s = stripMetaPrefix(text);
  return /\b(?:ai\s+(?:agent|assistant|chatbot|chat\s*bot|app)|chatbot|chat\s*bot|llm|rag|agents?)\b|tr[ợo] l[ýy] ai|tr[íi] tu[ệe] nh[âa]n t[ạa]o\s+(?:agent|chatbot)/i.test(s);
}

/**
 * Detect the primary interaction archetype so playable 2D/canvas games and POS checkout apps
 * are never trapped inside a generic CRUD admin shell.
 */
export function detectBriefArchetype(text) {
  const s = stripMetaPrefix(text);
  const isPlayableGame = /(?:b[ắa]n\s*s[úu]ng|shooter|2d\s*game|game\s*2d|top-down|side-scroller|arcade|platformer|snake|r[ắa]n\s*s[ăa]n\s*m[ồo]i|tetris|flappy|canvas\s*game|space\s*invader|galaxy|b[ắa]n\s*qu[áa]i|đua\s*xe|racing\s*game|mini\s*game)/i.test(s);
  const isLeaderboardOnly = /(?:leaderboard\s*only|only\s*leaderboard|ch[ỉi]\s*b[ảa]ng\s*x[ếe]p\s*h[ạa]ng|score\s*tracker\s*only)/i.test(s);
  if (isPlayableGame && !isLeaderboardOnly) return 'canvas-game';
  if (/\b(?:pos|point\s+of\s+sale|checkout|cashier)\b|gi[ỏo]\s*h[àa]ng|thu\s*ng[âa]n|t[íi]nh\s*ti[ềe]n\s*th[ừu]a|b[áa]n\s*h[àa]ng\s*t[ạa]i\s*qu[ầa]y/i.test(s)) {
    return 'pos-register';
  }
  if (hasExplicitAiAppIntent(s)) return 'chat-ai';
  return 'crud-admin';
}


/**
 * Structured brief extracted from the discovery conversation. Only USER-stated requirements plus the
 * cleaned coordinator bullets (features/screens/data) survive; chit-chat is dropped.
 */
export function extractStructuredBrief({ messages = [], confirmMsg = '', language = '' } = {}) {
  const rows = Array.isArray(messages) ? messages : [];
  const userLines = rows.filter((m) => m?.role === 'user').map((m) => cleanBriefText(m.content, { maxLen: 1200 })).filter(Boolean).slice(-6);
  const lastAi = [...rows].reverse().find((m) => m?.role === 'assistant' && String(m.content || '').trim().length > 40);
  const aiClean = lastAi ? cleanBriefText(lastAi.content, { maxLen: 1500 }) : '';
  const bulletRe = /^\s*(?:[-*•]|\d+[.)])\s+(.{6,200})$/;
  const questionRe = /^(?:bạn có muốn|bạn muốn|do you want|would you like|should we|can we|shall we)\b|\?\s*$/i;
  const features = [...new Set(
    aiClean
      .split('\n')
      .map((l) => l.match(bulletRe)?.[1]?.trim())
      .filter((f) => f && !questionRe.test(f)),
  )].slice(0, 16);
  const goalParts = [...userLines];
  if (features.length) goalParts.push(`Core features and screens:\n${features.map((f) => `- ${f}`).join('\n')}`);
  const goal = (goalParts.join('\n').trim() || cleanBriefText(confirmMsg)).slice(0, 3500);
  const domainText = `${userLines.join(' ')} ${features.join(' ')}`;
  return { goal, domain: detectBriefDomain(domainText), archetype: detectBriefArchetype(domainText), coreFeatures: features, uiLanguage: language || null };
}

/**
 * Standardized Brief before coding (v1.42 P2):
 * targetUsers, coreTask, dataEntities, screens, language, acceptanceCriteria,
 * plus at most 3 optional button-choice questions.
 * Never copies raw chat sentences verbatim as feature names.
 */
export function buildStandardBrief({ idea = '', answers = {}, language = 'en' } = {}) {
  const cleaned = cleanBriefText(idea, { maxLen: 1200 });
  const domain = detectBriefDomain(cleaned);
  const lc = String(language || '').toLowerCase().startsWith('vi')
    ? 'vi'
    : (String(language || '').toLowerCase().startsWith('id') ? 'id' : 'en');

  const presets = {
    'commerce-fnb': {
      targetUsers: lc === 'vi' ? 'Chủ quán và nhân viên bán hàng' : lc === 'id' ? 'Pemilik kedai & kasir' : 'Shop owner and counter staff',
      coreTask: lc === 'vi' ? 'Nhận đơn, tính tiền và xem doanh thu' : lc === 'id' ? 'Catat pesanan, hitung total, lihat omzet' : 'Take orders, calculate totals, and view sales',
      dataEntities: lc === 'vi' ? ['Món đồ uống', 'Đơn hàng', 'Topping/Size'] : lc === 'id' ? ['Menu minuman', 'Pesanan', 'Topping/Ukuran'] : ['Drinks', 'Orders', 'Options/Toppings'],
      screens: lc === 'vi' ? ['Thực đơn', 'Tạo đơn', 'Lịch sử đơn'] : lc === 'id' ? ['Menu', 'Pesanan baru', 'Riwayat'] : ['Menu', 'New order', 'Order history'],
    },
    finance: {
      targetUsers: lc === 'vi' ? 'Cá nhân hoặc gia đình' : lc === 'id' ? 'Pribadi atau keluarga' : 'Individuals or households',
      coreTask: lc === 'vi' ? 'Ghi chép thu chi và theo dõi ngân sách' : lc === 'id' ? 'Catat pemasukan/pengeluaran & pantau anggaran' : 'Log income/expenses and track budget',
      dataEntities: lc === 'vi' ? ['Khoản thu/chi', 'Danh mục', 'Ngân sách'] : lc === 'id' ? ['Transaksi', 'Kategori', 'Anggaran'] : ['Transactions', 'Categories', 'Budget'],
      screens: lc === 'vi' ? ['Tổng quan', 'Ghi thu/chi', 'Báo cáo'] : lc === 'id' ? ['Ringkasan', 'Catat', 'Laporan'] : ['Overview', 'Add entry', 'Summary'],
    },
    booking: {
      targetUsers: lc === 'vi' ? 'Chủ tiệm và khách đặt lịch' : lc === 'id' ? 'Pemilik layanan & pelanggan' : 'Service provider and clients',
      coreTask: lc === 'vi' ? 'Đặt lịch hẹn, chọn dịch vụ và tránh trùng giờ' : lc === 'id' ? 'Buat jadwal, pilih layanan, hindari bentrok' : 'Book appointments, pick services, avoid overlaps',
      dataEntities: lc === 'vi' ? ['Lịch hẹn', 'Dịch vụ', 'Khách hàng'] : lc === 'id' ? ['Jadwal', 'Layanan', 'Pelanggan'] : ['Appointments', 'Services', 'Clients'],
      screens: lc === 'vi' ? ['Lịch hôm nay', 'Đặt lịch mới', 'Dịch vụ'] : lc === 'id' ? ['Jadwal hari ini', 'Booking baru', 'Layanan'] : ['Today schedule', 'New booking', 'Services'],
    },
    productivity: {
      targetUsers: lc === 'vi' ? 'Người dùng cá nhân hoặc nhóm nhỏ' : lc === 'id' ? 'Individu atau tim kecil' : 'Individuals or small teams',
      coreTask: lc === 'vi' ? 'Tạo, cập nhật trạng thái và nhắc hạn công việc' : lc === 'id' ? 'Buat, perbarui status, dan pantau tenggat tugas' : 'Create, update status, and track task due dates',
      dataEntities: lc === 'vi' ? ['Công việc', 'Nhãn', 'Ghi chú'] : lc === 'id' ? ['Tugas', 'Label', 'Catatan'] : ['Tasks', 'Labels', 'Notes'],
      screens: lc === 'vi' ? ['Danh sách', 'Thêm việc', 'Hoàn thành'] : lc === 'id' ? ['Daftar', 'Tambah tugas', 'Selesai'] : ['Task list', 'Add task', 'Completed'],
    },
    portfolio: {
      targetUsers: lc === 'vi' ? 'Nhiếp ảnh gia / nhà thiết kế và khách xem' : lc === 'id' ? 'Fotografer / desainer dan calon klien' : 'Photographer / designer and prospective clients',
      coreTask: lc === 'vi' ? 'Trưng bày bộ sưu tập ảnh và nhận yêu cầu liên hệ đặt lịch' : lc === 'id' ? 'Tampilkan galeri karya dan terima permintaan kontak/jadwal' : 'Showcase photo gallery and collect contact/booking inquiries',
      dataEntities: lc === 'vi' ? ['Bộ sưu tập ảnh', 'Ảnh / Tác phẩm', 'Yêu cầu đặt lịch'] : lc === 'id' ? ['Galeri', 'Karya / Foto', 'Permintaan jadwal'] : ['Collections', 'Gallery Items', 'Booking Inquiries'],
      screens: lc === 'vi' ? ['Giới thiệu', 'Bộ sưu tập', 'Liên hệ đặt lịch'] : lc === 'id' ? ['Beranda', 'Galeri', 'Kontak & Jadwal'] : ['Showcase', 'Gallery', 'Contact & Booking'],
    },
    general: {
      targetUsers: lc === 'vi' ? 'Người dùng phổ thông' : lc === 'id' ? 'Pengguna umum' : 'Everyday users',
      coreTask: lc === 'vi' ? 'Thêm, xem, sửa và xóa dữ liệu đơn giản' : lc === 'id' ? 'Tambah, lihat, ubah, hapus data secara sederhana' : 'Create, view, edit, and delete records simply',
      dataEntities: lc === 'vi' ? ['Mục chính', 'Danh mục'] : lc === 'id' ? ['Data utama', 'Kategori'] : ['Records', 'Categories'],
      screens: lc === 'vi' ? ['Trang chính', 'Thêm mới', 'Chi tiết'] : lc === 'id' ? ['Beranda', 'Tambah', 'Detail'] : ['Home', 'Add item', 'Details'],
    },
  };

  const base = presets[domain] || presets.general;
  const acceptanceCriteria = lc === 'vi'
    ? [
        'Khởi động không lỗi trên máy chủ',
        'Thêm → xem → sửa → xóa dữ liệu thành công',
        'Tải lại trang dữ liệu vẫn còn',
        'Không lỗi console và dùng tốt trên màn hình 390×844',
      ]
    : lc === 'id'
      ? [
          'Aplikasi berjalan tanpa error',
          'Tambah → lihat → ubah → hapus data berhasil',
          'Data tetap tersimpan setelah dimuat ulang',
          'Tidak ada error console dan rapi di 390×844',
        ]
      : [
          'Server boots cleanly without errors',
          'Create → view → edit → delete records works',
          'Data persists after reloading the page',
          'Zero console errors and usable on 390×844 mobile',
        ];

  const optionalQuestions = lc === 'vi'
    ? [
        { id: 'storage', label: 'Lưu dữ liệu ở đâu?', options: ['Trên máy chủ (bền vững)', 'Trên điện thoại này'] },
        { id: 'theme', label: 'Giao diện ưu tiên?', options: ['Sáng dễ đọc', 'Có cả sáng và tối'] },
        { id: 'data', label: 'Có tạo sẵn dữ liệu mẫu?', options: ['Có (dễ thử)', 'Để trống'] },
      ]
    : lc === 'id'
      ? [
          { id: 'storage', label: 'Simpan data di mana?', options: ['Di server (permanen)', 'Di perangkat ini saja'] },
          { id: 'theme', label: 'Tampilan pilihan?', options: ['Terang & jelas', 'Mode terang & gelap'] },
          { id: 'data', label: 'Isi contoh data awal?', options: ['Ya (mudah dicoba)', 'Kosong'] },
        ]
      : [
          { id: 'storage', label: 'Where should data be saved?', options: ['On the server (persistent)', 'This device only'] },
          { id: 'theme', label: 'Preferred look?', options: ['Clean light theme', 'Light and dark toggle'] },
          { id: 'data', label: 'Include sample items?', options: ['Yes (easy to try)', 'Start empty'] },
        ];

  return {
    domain,
    archetype: detectBriefArchetype(cleaned),
    targetUsers: answers?.targetUsers || base.targetUsers,
    coreTask: answers?.coreTask || base.coreTask,
    dataEntities: base.dataEntities,
    screens: base.screens,
    language: lc === 'vi' ? 'Vietnamese' : lc === 'id' ? 'Indonesian' : 'English',
    acceptanceCriteria,
    optionalQuestions,
    rawIdea: cleaned.slice(0, 600),
  };
}

/**
 * Extract a machine-readable user acceptance checklist directly from the user's idea.
 * Used by the quality gate & done gate to prevent "green job, wrong app" false completion.
 */
export function extractUserAcceptanceChecklist(idea = '', { language = '' } = {}) {
  const s = cleanBriefText(idea, { maxLen: 2400 });
  const domain = detectBriefDomain(s);
  const archetype = detectBriefArchetype(s);
  const explicitCrm = /\b(?:crm|pipeline|sales\s*lead|clinic|hospital|patient|veterinary|th[úu]\s*y|ph[òo]ng\s*kh[áa]m|b[ệe]nh\s*nh[âa]n)\b/i.test(s);
  const wantsGallery = /gallery|b[ộo]\s*s[ưu]u\s*t[ậa]p|photos?|ảnh|lookbook|albums?|portfolio/i.test(s);
  const wantsBookingOrContact = /booking|contact|li[êe]n\s*h[ệe]|[đd][ặa]t\s*l[ịi]ch|inquiry|form\s*li[êe]n\s*h[ệe]/i.test(s);
  const colorMap = [
    { id: 'dark', re: /\bdark(?:\s*mode|\s*theme)?\b|t[ốo]i|n[ềe]n\s*t[ốo]i/i },
    { id: 'light', re: /\blight(?:\s*mode|\s*theme)?\b|s[áa]ng|t[ươ]i\s*s[áa]ng|kem|cream/i },
    { id: 'green', re: /\bgreen\b|\bemerald\b|\bsage\b|xanh\s*l[áa]|l[ụu]c\s*b[ảa]o/i },
    { id: 'blue', re: /\bblue\b|\bnavy\b|\bindigo\b|xanh\s*d[ươ]ng|xanh\s*bi[ểe]n/i },
    { id: 'orange', re: /\borange\b|\bamber\b|\bterracotta\b|m[àa]u\s*cam/i },
    { id: 'pink', re: /\bpink\b|\brose\b|m[àa]u\s*h[ồo]ng/i },
    { id: 'purple', re: /\bpurple\b|\bviolet\b|m[àa]u\s*t[íi]m/i },
    { id: 'red', re: /\bred\b|\bcrimson\b|m[àa]u\s*[đd][ỏo]/i },
    { id: 'gold', re: /\bgold\b|\bbronze\b|v[àa]ng\s*[đd][ồo]ng/i },
  ];
  const hexMatches = [...s.matchAll(/#[0-9a-f]{3,6}\b/gi)].map((m) => m[0].toLowerCase());
  const requestedColors = [...new Set([
    ...colorMap.filter((c) => c.re.test(s)).map((c) => c.id),
    ...hexMatches,
  ])];
  const checks = [
    {
      id: 'domain_match',
      required: true,
      expectedDomain: domain,
      forbidCrmCopy: domain === 'portfolio' && !explicitCrm,
    },
  ];
  if (wantsGallery) checks.push({ id: 'has_gallery', required: true });
  if (wantsBookingOrContact) checks.push({ id: 'has_booking_or_contact_form', required: true });
  if (requestedColors.length) checks.push({ id: 'matches_requested_color', required: false, requestedColors });
  if (language) checks.push({ id: 'matches_user_language', required: true, expectedLanguage: String(language).slice(0, 12) });
  return {
    domain,
    archetype,
    explicitCrm,
    wantsGallery,
    wantsBookingOrContact,
    requestedColors,
    language: language || null,
    checks,
  };
}


