/**
 * Plain-language copy & unified error translator for App Builder for Pi SoloHost v1.42.
 * Shared cleanly between server responses and browser UI fallback.
 */

export function shortLangCode(langOrLocale = 'en') {
  const s = String(langOrLocale || '').trim().toLowerCase();
  if (s.startsWith('vi') || s === 'vietnamese') return 'vi';
  if (s.startsWith('id') || s === 'indonesian' || s === 'bahasa indonesia') return 'id';
  if (s.startsWith('ko') || s === 'korean') return 'ko';
  if (s.startsWith('zh') || s === 'chinese') return 'zh';
  if (s.startsWith('ja') || s === 'japanese') return 'ja';
  if (s.startsWith('fil') || s.startsWith('tl') || s === 'tagalog') return 'fil';
  if (s.startsWith('es') || s === 'spanish' || s === 'español') return 'es';
  if (s.startsWith('fr') || s === 'french' || s === 'français') return 'fr';
  if (s.startsWith('de') || s === 'german' || s === 'deutsch') return 'de';
  if (s.startsWith('pt') || s === 'portuguese' || s === 'português') return 'pt';
  if (s.startsWith('ar') || s === 'arabic') return 'ar';
  if (s.startsWith('hi') || s === 'hindi') return 'hi';
  if (s.startsWith('tr') || s === 'turkish' || s === 'türkçe') return 'tr';
  return 'en';
}

export function getConnectAiCopy(langOrLocale = 'en') {
  const code = shortLangCode(langOrLocale);
  if (code === 'vi') {
    return {
      title: 'Kết nối AI để bắt đầu',
      body: 'Chưa có AI sẵn sàng nên tôi chưa lập kế hoạch. Ý tưởng của bạn đã được giữ nguyên — chỉ cần kết nối khóa AI là tôi tiếp tục ngay.',
      cta: 'Kết nối AI (3 bước)',
      moreLabel: 'Xem thêm',
      offlineDraftBtn: 'Xem bản nháp không có AI',
      offlineDraftNote: 'Bản nháp không có AI — không gắn tên model.',
      savedIdeaLabel: 'Ý tưởng đã giữ:',
    };
  }
  if (code === 'id') {
    return {
      title: 'Hubungkan AI untuk mulai',
      body: 'Belum ada AI yang siap, jadi rencana belum dibuat. Ide Anda sudah disimpan — cukup hubungkan kunci AI dan saya akan langsung melanjutkan.',
      cta: 'Hubungkan AI (3 langkah)',
      moreLabel: 'Lihat selengkapnya',
      offlineDraftBtn: 'Lihat draf tanpa AI',
      offlineDraftNote: 'Draf tanpa AI — tidak menggunakan nama model.',
      savedIdeaLabel: 'Ide tersimpan:',
    };
  }
  return {
    title: 'Connect AI to get started',
    body: 'No AI is ready yet, so I did not create a plan. Your idea is safely saved — connect an AI key and I will continue right away.',
    cta: 'Connect AI (3 steps)',
    moreLabel: 'More details',
    offlineDraftBtn: 'View offline draft (no AI)',
    offlineDraftNote: 'Offline draft without AI — no model attached.',
    savedIdeaLabel: 'Saved idea:',
  };
}

export function getWeakModelWarningCopy(langOrLocale = 'en', modelName = '') {
  const code = shortLangCode(langOrLocale);
  const label = modelName ? ` (${modelName})` : '';
  if (code === 'vi') {
    return {
      title: 'Hiện chỉ có model yếu',
      body: `Khóa hiện tại chỉ có model nhỏ${label} nên app phức tạp có thể dễ lỗi hoặc thiếu tính năng. Nên thêm key mạnh hơn để có kết quả tốt nhất.`,
      primaryCta: 'Thêm model mạnh hơn',
      secondaryCta: 'Làm app đơn giản',
    };
  }
  if (code === 'id') {
    return {
      title: 'Saat ini hanya model ringan yang tersedia',
      body: `Kunci saat ini hanya memiliki model kecil${label}, sehingga aplikasi rumit bisa kurang stabil. Disarankan menambahkan kunci model yang lebih kuat.`,
      primaryCta: 'Tambah model lebih kuat',
      secondaryCta: 'Buat app sederhana',
    };
  }
  return {
    title: 'Only a lightweight model is available',
    body: `Your current key only offers a small model${label}, so complex apps may be incomplete or buggy. Adding a stronger key is recommended.`,
    primaryCta: 'Add a stronger model',
    secondaryCta: 'Build a simple app',
  };
}

export function formatPendingPlanExplanation(mission, langOrLocale = 'en') {
  const code = shortLangCode(langOrLocale);
  const title = mission?.title || (code === 'vi' ? 'Ứng dụng mới' : code === 'id' ? 'Aplikasi baru' : 'New app');
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const screens = (mission?.planSpec?.screens || []).slice(0, 6);
  const storage = mission?.planSpec?.storage || '';
  const bullets = tasks.slice(0, 5).map((t, i) => `${i + 1}. ${t.title || t.displayGoal || t.goal || ''}`).join('\n');

  if (code === 'vi') {
    return [
      `Tôi chỉ trả lời câu hỏi và **giữ nguyên** kế hoạch đang chờ "${title}" (chưa chạy gì cả):`,
      bullets ? `\n**App sẽ có những việc chính sau:**\n${bullets}` : '',
      screens.length ? `\n**Màn hình dự kiến:** ${screens.join(', ')}` : '',
      storage ? `\n**Nơi lưu dữ liệu:** ${storage}` : '',
      `\nBạn có thể hỏi thêm, bảo tôi sửa kế hoạch, hoặc bấm "Tạo" khi sẵn sàng.`,
    ].filter(Boolean).join('\n');
  }
  if (code === 'id') {
    return [
      `Saya hanya menjawab pertanyaan dan **tidak mengubah** rencana "${title}" yang sedang menunggu (belum ada proses yang dijalankan):`,
      bullets ? `\n**Langkah utama aplikasi:**\n${bullets}` : '',
      screens.length ? `\n**Halaman utama:** ${screens.join(', ')}` : '',
      storage ? `\n**Penyimpanan data:** ${storage}` : '',
      `\nSilakan tanya lagi, minta ubah rencana, atau tekan "Buat" saat siap.`,
    ].filter(Boolean).join('\n');
  }
  return [
    `I am only answering your question and keeping your pending plan "${title}" unchanged (nothing is running yet):`,
    bullets ? `\n**Main steps planned:**\n${bullets}` : '',
    screens.length ? `\n**Planned screens:** ${screens.join(', ')}` : '',
    storage ? `\n**Where data is saved:** ${storage}` : '',
    `\nAsk more questions, tell me what to adjust, or tap "Create" when ready.`,
  ].filter(Boolean).join('\n');
}

export function formatEvidenceBasedAskReply({
  mission = null,
  turnReport = null,
  telemetry = null,
  acceptance = null,
  question = '',
  langOrLocale = 'en',
} = {}) {
  const code = shortLangCode(langOrLocale);
  const title = mission?.title || (code === 'vi' ? 'kế hoạch hiện tại' : code === 'id' ? 'rencana saat ini' : 'current plan');
  const filesWritten = Array.isArray(turnReport?.filesWritten)
    ? turnReport.filesWritten
    : (Array.isArray(telemetry?.files) ? telemetry.files : []);
  const stopReason = turnReport?.stopReason || telemetry?.stopReason || null;
  const model = turnReport?.model || telemetry?.model || null;
  const outcome = turnReport?.outcome || null;
  const failedCriteria = Array.isArray(acceptance?.criteria)
    ? acceptance.criteria.filter((c) => c.status === 'failed')
    : (Array.isArray(turnReport?.acceptance?.criteria)
      ? turnReport.acceptance.criteria.filter((c) => c.status === 'failed')
      : []);
  const hasEvidence = Boolean(turnReport || telemetry || acceptance);
  if (!hasEvidence) {
    return formatPendingPlanExplanation(mission, langOrLocale);
  }
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const bullets = tasks.slice(0, 4).map((t, i) => `${i + 1}. ${t.title || t.displayGoal || t.goal || ''}`).join('\n');
  if (code === 'vi') {
    const lines = [
      `Tôi đã kiểm tra dữ liệu lượt trước (và **giữ nguyên** kế hoạch đang chờ "${title}", chưa chạy job mới):`,
      `- **Tệp đã ghi ở lượt trước:** ${filesWritten.length ? `${filesWritten.length} tệp (${filesWritten.slice(0, 5).join(', ')})` : '0 tệp — chưa có thay đổi nào được ghi vào app'}.`,
      stopReason ? `- **Lý do dừng:** \`${stopReason}\`${model ? ` (model: ${model})` : ''}.` : (model ? `- **Model đã dùng:** ${model}.` : ''),
      outcome ? `- **Kết quả lượt trước:** ${outcome}.` : '',
      failedCriteria.length ? `- **Tiêu chí chưa đạt:** ${failedCriteria.slice(0, 3).map((c) => c.label || c.id).join('; ')}.` : '',
      bullets ? `\n**Kế hoạch đang chờ:**\n${bullets}` : '',
      filesWritten.length === 0
        ? `\n**Hướng xử lý tiếp theo:** Bấm **Tạo** / **Duyệt** để hệ thống chạy bằng công thức trực tiếp (L0) hoặc đổi sang vá JSON/model khác để ghi thay đổi thật.`
        : `\n**Hướng xử lý tiếp theo:** Nếu chưa thấy thay đổi trên Preview, hãy bấm **Tải lại Preview** hoặc bấm **Tạo** để áp dụng phần còn thiếu.`,
    ];
    return lines.filter(Boolean).join('\n');
  }
  if (code === 'id') {
    return [
      `Saya sudah memeriksa bukti putaran sebelumnya (dan **tidak mengubah** rencana "${title}"):`,
      `- **File yang ditulis:** ${filesWritten.length ? `${filesWritten.length} file (${filesWritten.slice(0, 5).join(', ')})` : '0 file — belum ada perubahan pada aplikasi'}.`,
      stopReason ? `- **Alasan berhenti:** \`${stopReason}\`${model ? ` (model: ${model})` : ''}.` : '',
      failedCriteria.length ? `- **Kriteria gagal:** ${failedCriteria.slice(0, 3).map((c) => c.label || c.id).join('; ')}.` : '',
      bullets ? `\n**Rencana menunggu:**\n${bullets}` : '',
      `\nTekan "Buat" untuk menerapkan perubahan atau minta penyesuaian rencana.`,
    ].filter(Boolean).join('\n');
  }
  return [
    `I checked the actual evidence from the last turn (keeping your pending plan "${title}" unchanged, no new job started):`,
    `- **Files written last turn:** ${filesWritten.length ? `${filesWritten.length} file(s) (${filesWritten.slice(0, 5).join(', ')})` : '0 files — no changes were written to the app'}.`,
    stopReason ? `- **Stop reason:** \`${stopReason}\`${model ? ` (model: ${model})` : ''}.` : (model ? `- **Model used:** ${model}.` : ''),
    outcome ? `- **Last outcome:** ${outcome}.` : '',
    failedCriteria.length ? `- **Failed checks:** ${failedCriteria.slice(0, 3).map((c) => c.label || c.id).join('; ')}.` : '',
    bullets ? `\n**Pending plan:**\n${bullets}` : '',
    filesWritten.length === 0
      ? `\n**Next step:** Tap **Create** to run with the deterministic recipe (L0) or direct patch strategy so real files are updated.`
      : `\n**Next step:** Reload the Preview or tap **Create** to apply any remaining changes.`,
  ].filter(Boolean).join('\n');
}

export function getSimpleConnectStatus(code, { retryAt = '' } = {}, langOrLocale = 'en') {
  const lang = shortLangCode(langOrLocale);
  const upper = String(code || '').toUpperCase();
  if (upper === 'OK' || upper === 'VERIFIED' || upper === 'READY') {
    return lang === 'vi' ? 'Sẵn sàng' : lang === 'id' ? 'Siap' : 'Ready';
  }
  if (upper === 'AI_AUTH' || upper === 'INVALID_CREDENTIAL' || upper === 'PERMISSION_DENIED' || upper === 'AUTH_ERROR') {
    return lang === 'vi' ? 'Sai khóa' : lang === 'id' ? 'Kunci salah' : 'Invalid key';
  }
  if (upper === 'AI_RATE_LIMIT' || upper === 'AI_QUOTA' || upper === 'RATE_LIMITED' || upper === 'QUOTA_EXHAUSTED') {
    if (retryAt) {
      return lang === 'vi'
        ? `Hết lượt, thử lại lúc ${retryAt}`
        : lang === 'id'
          ? `Kuota habis, coba lagi pukul ${retryAt}`
          : `Limit reached, try again at ${retryAt}`;
    }
    return lang === 'vi' ? 'Hết lượt, vui lòng thử lại sau' : lang === 'id' ? 'Kuota habis, coba lagi nanti' : 'Limit reached, try again later';
  }
  return lang === 'vi' ? 'Chưa kết nối được, thử lại' : lang === 'id' ? 'Belum terhubung, coba lagi' : 'Could not connect, try again';
}

/**
 * Single unified error translator for v1.42 (P1.4):
 * errorCode -> { what, dataSafe, buttonLabel, buttonAction, raw }
 */
export function translateAppError(rawError, langOrLocale = 'en') {
  const lang = shortLangCode(langOrLocale);
  const code = String(rawError?.code || rawError?.errorCode || '').toUpperCase();
  const message = String(rawError?.message || rawError || '').trim();
  const lower = `${code} ${message}`.toLowerCase();

  let bucket = 'GENERIC';
  if (/ai_auth|invalid_credential|api key is invalid|401|403|permission_denied/.test(lower)) bucket = 'AUTH';
  else if (/ai_rate_limit|ai_quota|rate[_ -]?limit|quota|429|remaining quota|too many requests/.test(lower)) bucket = 'RATE_LIMIT';
  else if (/no verified ai|no ai|not configured|ai_unavailable|connect_ai/.test(lower)) bucket = 'NO_AI';
  else if (/ai_weak_model_blocked|weak model/.test(lower)) bucket = 'WEAK_MODEL';
  else if (/syntax|err_module_not_found|typeerror|referenceerror|runtime|build fail|test fail|500/.test(lower)) bucket = 'CODE_ERROR';
  else if (/timeout|econnrefused|enotfound|network|fetch failed/.test(lower)) bucket = 'NETWORK';
  else if (/paused|stopped|cancelled|canceled/.test(lower)) bucket = 'PAUSED';

  const table = {
    vi: {
      AUTH: {
        what: 'Khóa AI hiện chưa đúng hoặc đã hết hạn.',
        dataSafe: 'Dữ liệu và dự án của bạn vẫn an toàn.',
        buttonLabel: 'Kiểm tra khóa AI',
        buttonAction: 'open_connect_ai',
      },
      RATE_LIMIT: {
        what: 'AI đang hết lượt tạm thời. Bạn có thể chờ hồi lượt hoặc dùng khóa khác.',
        dataSafe: 'Không mất dữ liệu. Tiến độ hiện tại được giữ nguyên.',
        buttonLabel: 'Tiếp tục',
        buttonAction: 'resume',
      },
      NO_AI: {
        what: 'Chưa có AI kết nối nên chưa thể tiếp tục.',
        dataSafe: 'Ý tưởng và file dự án vẫn được giữ nguyên.',
        buttonLabel: 'Kết nối AI',
        buttonAction: 'open_connect_ai',
      },
      WEAK_MODEL: {
        what: 'Tài khoản hiện chỉ có model yếu nên app phức tạp có thể dễ lỗi.',
        dataSafe: 'Dữ liệu vẫn an toàn.',
        buttonLabel: 'Thêm model mạnh hơn',
        buttonAction: 'open_connect_ai',
      },
      CODE_ERROR: {
        what: 'Ứng dụng gặp trục trặc nhỏ khi chạy thử.',
        dataSafe: 'Bản chạy tốt gần nhất vẫn được giữ lại.',
        buttonLabel: 'Để AI sửa',
        buttonAction: 'ai_fix',
      },
      NETWORK: {
        what: 'Mạng hoặc dịch vụ AI tạm gián đoạn.',
        dataSafe: 'Không mất dữ liệu. Bạn có thể thử lại ngay khi mạng ổn.',
        buttonLabel: 'Thử lại',
        buttonAction: 'retry',
      },
      PAUSED: {
        what: 'Công việc đang tạm dừng giữa chừng.',
        dataSafe: 'Các bước đã làm xong vẫn được giữ lại.',
        buttonLabel: 'Tiếp tục',
        buttonAction: 'resume',
      },
      GENERIC: {
        what: 'Có trục trặc xảy ra khi thực hiện thao tác.',
        dataSafe: 'Dữ liệu và bản chạy tốt gần nhất không bị mất.',
        buttonLabel: 'Thử lại',
        buttonAction: 'retry',
      },
    },
    id: {
      AUTH: {
        what: 'Kunci AI salah atau sudah kedaluwarsa.',
        dataSafe: 'Data dan proyek Anda tetap aman.',
        buttonLabel: 'Periksa kunci AI',
        buttonAction: 'open_connect_ai',
      },
      RATE_LIMIT: {
        what: 'Kuota AI sementara habis. Tunggu sebentar atau gunakan kunci lain.',
        dataSafe: 'Tidak ada data yang hilang. Progres tetap tersimpan.',
        buttonLabel: 'Lanjutkan',
        buttonAction: 'resume',
      },
      NO_AI: {
        what: 'Belum ada AI yang terhubung untuk melanjutkan.',
        dataSafe: 'Ide dan file proyek Anda tetap tersimpan.',
        buttonLabel: 'Hubungkan AI',
        buttonAction: 'open_connect_ai',
      },
      WEAK_MODEL: {
        what: 'Saat ini hanya model ringan yang tersedia sehingga aplikasi rumit bisa bermasalah.',
        dataSafe: 'Data tetap aman.',
        buttonLabel: 'Tambah model lebih kuat',
        buttonAction: 'open_connect_ai',
      },
      CODE_ERROR: {
        what: 'Aplikasi mengalami kendala saat dijalankan.',
        dataSafe: 'Versi terakhir yang berjalan baik tetap disimpan.',
        buttonLabel: 'Biarkan AI memperbaiki',
        buttonAction: 'ai_fix',
      },
      NETWORK: {
        what: 'Koneksi internet atau layanan AI sedang terganggu.',
        dataSafe: 'Tidak ada data yang hilang.',
        buttonLabel: 'Coba lagi',
        buttonAction: 'retry',
      },
      PAUSED: {
        what: 'Proses sedang dijeda sementara.',
        dataSafe: 'Langkah yang sudah selesai tetap tersimpan.',
        buttonLabel: 'Lanjutkan',
        buttonAction: 'resume',
      },
      GENERIC: {
        what: 'Terjadi kendala saat menjalankan tindakan ini.',
        dataSafe: 'Data dan versi baik terakhir tetap aman.',
        buttonLabel: 'Coba lagi',
        buttonAction: 'retry',
      },
    },
    en: {
      AUTH: {
        what: 'Your AI key is invalid or expired.',
        dataSafe: 'Your project and data are completely safe.',
        buttonLabel: 'Check AI key',
        buttonAction: 'open_connect_ai',
      },
      RATE_LIMIT: {
        what: 'Your AI provider hit a temporary limit. Wait a bit or add another key.',
        dataSafe: 'No data was lost. Your progress is saved.',
        buttonLabel: 'Resume',
        buttonAction: 'resume',
      },
      NO_AI: {
        what: 'No AI provider is connected yet.',
        dataSafe: 'Your idea and project files are safely kept.',
        buttonLabel: 'Connect AI',
        buttonAction: 'open_connect_ai',
      },
      WEAK_MODEL: {
        what: 'Only a lightweight model is available, so complex apps may break.',
        dataSafe: 'Your data is safe.',
        buttonLabel: 'Add a stronger model',
        buttonAction: 'open_connect_ai',
      },
      CODE_ERROR: {
        what: 'The app hit an error while running.',
        dataSafe: 'Your last working version is safely preserved.',
        buttonLabel: 'Let AI fix it',
        buttonAction: 'ai_fix',
      },
      NETWORK: {
        what: 'The network or AI service was briefly interrupted.',
        dataSafe: 'No data was lost. Try again once connected.',
        buttonLabel: 'Try again',
        buttonAction: 'retry',
      },
      PAUSED: {
        what: 'Work is paused mid-way.',
        dataSafe: 'Completed steps are safely kept.',
        buttonLabel: 'Resume',
        buttonAction: 'resume',
      },
      GENERIC: {
        what: 'Something went wrong while completing that step.',
        dataSafe: 'Your data and last working version are safe.',
        buttonLabel: 'Try again',
        buttonAction: 'retry',
      },
    },
  };

  const entry = (table[lang] || table.en)[bucket];
  return {
    code: code || bucket,
    ...entry,
    raw: message,
  };
}

/**
 * Plain-language locked-model stop notice (server-side vi/id/en; UI uses 14 locales).
 */
export function formatLockedModelMessage(err, langOrLocale = 'en') {
  const lang = shortLangCode(langOrLocale);
  const model = String(err?.lockedModelName || err?.lockedModel || 'model').trim();
  const provider = String(err?.providerName || err?.provider || '').trim();
  const label = provider && !model.includes(provider) ? `${provider} · ${model}` : model;
  const reason = String(err?.reasonCode || err?.code || '').toUpperCase();
  const isQuota = reason === 'QUOTA_EXHAUSTED' || reason === 'AI_LOCKED_MODEL_EXHAUSTED' || /quota|balance|credit|402/.test(String(err?.message || '').toLowerCase());
  const isRate = reason === 'RATE_LIMITED' || reason === 'RATE_LIMIT';
  const isAuth = reason === 'INVALID_CREDENTIAL' || reason === 'PERMISSION_DENIED' || reason === 'NO_KEY';
  const isUnavail = reason === 'MODEL_OR_ENDPOINT_UNAVAILABLE' || reason === 'MODEL_TOOL_CALLING_UNSUPPORTED';

  if (lang === 'vi') {
    const why = isRate
      ? `Model đã chọn (${label}) đang bị giới hạn tốc độ (rate limit).`
      : isQuota
        ? `Model đã chọn (${label}) đã hết lượt hoặc hết số dư (quota).`
        : isAuth
          ? `Khóa API của model đã chọn (${label}) chưa hợp lệ hoặc chưa sẵn sàng.`
          : isUnavail
            ? `Model đã chọn (${label}) hiện không khả dụng hoặc không hỗ trợ công cụ tạo app.`
            : `Model đã chọn (${label}) gặp lỗi và đã dừng an toàn.`;
    return `${why} Hệ thống KHÔNG tự chuyển sang model khác. Hãy chọn model khác hoặc chuyển về Tự động (Auto) rồi thử lại.`;
  }
  if (lang === 'id') {
    const why = isRate
      ? `Model yang dipilih (${label}) sedang terkena batas kecepatan (rate limit).`
      : isQuota
        ? `Kuota atau saldo model yang dipilih (${label}) telah habis.`
        : isAuth
          ? `Kunci API untuk model yang dipilih (${label}) tidak valid atau belum siap.`
          : isUnavail
            ? `Model yang dipilih (${label}) tidak tersedia atau tidak mendukung tool.`
            : `Model yang dipilih (${label}) mengalami error dan dihentikan dengan aman.`;
    return `${why} Sistem TIDAK berpindah ke model lain. Pilih model lain atau beralih ke Auto lalu coba lagi.`;
  }
  const why = isRate
    ? `Selected model (${label}) hit its rate limit.`
    : isQuota
      ? `Selected model (${label}) ran out of quota or balance.`
      : isAuth
        ? `The API key for selected model (${label}) is invalid or missing.`
        : isUnavail
          ? `Selected model (${label}) is unavailable or does not support required tools.`
          : `Selected model (${label}) stopped safely due to an error.`;
  return `${why} No fallback model was used. Pick another model or switch back to Auto to continue.`;
}

/**
 * Plain-language notice when Coordinator or Quick-Fix cannot start a Mission automatically.
 * Supports all 14 UI languages without exposing raw stacks or secrets.
 */
export function formatMissionSkipNotice({ code = '', error = '', activeMissionId = null } = {}, langOrLocale = 'en') {
  const lc = shortLangCode(langOrLocale);
  const safeCode = String(code || 'MISSION_SKIPPED').trim().slice(0, 64);
  const cleanErr = String(error || '')
    .replace(/\b(?:sk|AIza|gsk|xai|nvapi|ghp|hf)_[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  const isActive = safeCode === 'PROJECT_MISSION_ACTIVE' || Boolean(activeMissionId);

  const activeTemplates = {
    vi: `ℹ️ Không thể tạo tác vụ mới vì dự án đang có một kế hoạch khác đang chạy${activeMissionId ? ` (${activeMissionId})` : ''}. Hãy đợi hoàn tất hoặc tạm dừng kế hoạch hiện tại rồi thử lại.`,
    id: `ℹ️ Tugas baru tidak bisa dimulai karena masih ada rencana lain yang berjalan${activeMissionId ? ` (${activeMissionId})` : ''}. Tunggu selesai atau jeda rencana aktif lalu coba lagi.`,
    ko: `ℹ️ 프로젝트에서 다른 작업 계획${activeMissionId ? `(${activeMissionId})` : ''}이 실행 중이라 새 작업을 시작하지 못했습니다. 완료되거나 일시정지한 뒤 다시 시도하세요.`,
    zh: `ℹ️ 当前项目已有其他计划正在运行${activeMissionId ? `（${activeMissionId}）` : ''}，无法同时启动新任务。请等待完成或暂停后再试。`,
    ja: `ℹ️ このプロジェクトでは別の計画${activeMissionId ? `（${activeMissionId}）` : ''}が実行中のため、新しいタスクを開始できませんでした。完了または一時停止してから再試行してください。`,
    fil: `ℹ️ Hindi masimulan ang bagong task dahil may ibang planong tumatakbo sa proyekto${activeMissionId ? ` (${activeMissionId})` : ''}. Hintaying matapos o i-pause muna ito bago subukan ulit.`,
    es: `ℹ️ No se pudo iniciar una nueva tarea porque ya hay otro plan en ejecución${activeMissionId ? ` (${activeMissionId})` : ''}. Espera a que termine o páusalo e inténtalo de nuevo.`,
    fr: `ℹ️ Impossible de démarrer une nouvelle tâche car un autre plan est déjà en cours${activeMissionId ? ` (${activeMissionId})` : ''}. Attendez la fin ou mettez-le en pause avant de réessayer.`,
    de: `ℹ️ Es konnte keine neue Aufgabe gestartet werden, da bereits ein anderer Plan läuft${activeMissionId ? ` (${activeMissionId})` : ''}. Bitte warte, bis er abgeschlossen ist, oder pausiere ihn.`,
    pt: `ℹ️ Não foi possível iniciar uma nova tarefa porque já existe outro plano em execução${activeMissionId ? ` (${activeMissionId})` : ''}. Aguarde concluir ou pause-o antes de tentar novamente.`,
    ar: `ℹ️ تعذّر بدء مهمة جديدة لأن هناك خطة أخرى قيد التشغيل${activeMissionId ? ` (${activeMissionId})` : ''}. يُرجى الانتظار حتى تكتمل أو إيقافها مؤقتًا ثم إعادة المحاولة.`,
    hi: `ℹ️ नई कार्य योजना शुरू नहीं की जा सकी क्योंकि एक अन्य योजना पहले से चल रही है${activeMissionId ? ` (${activeMissionId})` : ''}। उसके पूरा होने या रोकने के बाद पुनः प्रयास करें।`,
    tr: `ℹ️ Bu projede başka bir plan çalışıyor${activeMissionId ? ` (${activeMissionId})` : ''} olduğu için yeni görev başlatılamadı. Tamamlanmasını bekleyin veya duraklatıp tekrar deneyin.`,
    en: `ℹ️ Could not start a new task because another plan is already running for this project${activeMissionId ? ` (${activeMissionId})` : ''}. Wait for it to finish or pause it before trying again.`,
  };

  if (isActive) return activeTemplates[lc] || activeTemplates.en;

  const detail = cleanErr ? ` (${safeCode}: ${cleanErr})` : ` (${safeCode})`;
  const genericTemplates = {
    vi: `⚠️ Chưa thể tự động tạo/chạy kế hoạch thực thi${detail}. Nội dung phân tích ở trên chỉ mang tính khảo sát; bạn có thể tạo kế hoạch trong tab Plan hoặc thử lại.`,
    id: `⚠️ Rencana eksekusi belum dapat dibuat/dijalankan otomatis${detail}. Pesan di atas baru berupa analisis; Anda dapat membuat rencana dari tab Plan atau mencoba lagi.`,
    ko: `⚠️ 실행 계획을 자동으로 생성·시작하지 못했습니다${detail}. 위 내용은 분석 결과이며 Plan 탭에서 계획을 만들거나 다시 시도할 수 있습니다.`,
    zh: `⚠️ 未能自动创建/启动执行计划${detail}。以上内容仅为分析结果；你可以在 Plan 标签页创建计划或重试。`,
    ja: `⚠️ 実行計画を自動で作成・開始できませんでした${detail}。上記は調査結果です。Plan タブから計画を作成するか再試行してください。`,
    fil: `⚠️ Hindi awtomatikong nagawa/naisimulan ang execution plan${detail}. Pagsusuri lang ang nasa itaas; maaari kang gumawa ng plano sa Plan tab o subukan ulit.`,
    es: `⚠️ No se pudo crear/iniciar el plan automáticamente${detail}. La respuesta anterior es solo un análisis; puedes crear el plan en la pestaña Plan o reintentar.`,
    fr: `⚠️ Le plan d'exécution n'a pas pu être créé/démarré automatiquement${detail}. Le message ci-dessus est uniquement une analyse ; vous pouvez créer le plan dans l'onglet Plan ou réessayer.`,
    de: `⚠️ Der Ausführungsplan konnte nicht automatisch erstellt/gestartet werden${detail}. Die obige Antwort ist nur eine Analyse; du kannst den Plan im Tab Plan erstellen oder es erneut versuchen.`,
    pt: `⚠️ Não foi possível criar/iniciar o plano automaticamente${detail}. A resposta acima é apenas uma análise; você pode criar o plano na aba Plan ou tentar novamente.`,
    ar: `⚠️ تعذّر إنشاء/تشغيل خطة التنفيذ تلقائيًا${detail}. الرد أعلاه للتحليل فقط؛ يمكنك إنشاء الخطة من تبويب الخطة أو المحاولة مرة أخرى.`,
    hi: `⚠️ निष्पादन योजना स्वतः बनाई/शुरू नहीं की जा सकी${detail}। ऊपर दिया गया उत्तर केवल विश्लेषण है; आप Plan टैब से योजना बना सकते हैं या फिर से प्रयास कर सकते हैं।`,
    tr: `⚠️ Yürütme planı otomatik olarak oluşturulamadı/başlatılamadı${detail}. Yukarıdaki yanıt yalnızca analizdir; Plan sekmesinden plan oluşturabilir veya tekrar deneyebilirsiniz.`,
    en: `⚠️ Could not automatically create/start an execution plan${detail}. The reply above is analysis only; you can create a plan from the Plan tab or try again.`,
  };
  return genericTemplates[lc] || genericTemplates.en;
}

/**
 * Honest plain-language retry notice when static syntax or HTML/JS DOM mismatch
 * triggers an in-place repair (no live browser QA ran yet).
 * Supports all 14 UI languages.
 */
export function formatStaticRetryNotice({
  kind = 'static',
  current = 1,
  max = 3,
  missingFile = '',
} = {}, langOrLocale = 'en') {
  const lc = shortLangCode(langOrLocale);
  const c = Math.max(1, Number(current) || 1);
  const m = Math.max(c, Number(max) || 3);
  const fileNote = missingFile ? ` (${String(missingFile).trim().slice(0, 64)})` : '';

  if (kind === 'dom_mismatch') {
    const templates = {
      vi: `Đang đồng bộ ID giao diện HTML/JS${fileNote} — giữ nguyên file đã viết (${c}/${m})…`,
      id: `Menyelaraskan ID antarmuka HTML/JS${fileNote} — file yang sudah ditulis tetap dipertahankan (${c}/${m})…`,
      ko: `HTML/JS UI ID를 동기화하는 중${fileNote} — 작성된 파일은 유지됩니다 (${c}/${m})…`,
      zh: `正在同步 HTML/JS 界面 ID${fileNote} — 保留已写入的文件（${c}/${m}）…`,
      ja: `HTML/JS の画面 ID を同期中${fileNote} — 作成済みファイルは保持されます（${c}/${m}）…`,
      fil: `Inaayos ang tugmang HTML/JS UI IDs${fileNote} — pinananatili ang mga bagong file (${c}/${m})…`,
      es: `Alineando IDs de interfaz HTML/JS${fileNote} — conservando los archivos escritos (${c}/${m})…`,
      fr: `Synchronisation des IDs HTML/JS${fileNote} — fichiers déjà écrits conservés (${c}/${m})…`,
      de: `HTML/JS-UI-IDs werden abgeglichen${fileNote} — geschriebene Dateien bleiben erhalten (${c}/${m})…`,
      pt: `Alinhando IDs da interface HTML/JS${fileNote} — mantendo os arquivos escritos (${c}/${m})…`,
      ar: `جارٍ مطابقة معرّفات واجهة HTML/JS${fileNote} — مع الحفاظ على الملفات المكتوبة (${c}/${m})…`,
      hi: `HTML/JS UI IDs का मिलान किया जा रहा है${fileNote} — लिखी गई फ़ाइलें सुरक्षित हैं (${c}/${m})…`,
      tr: `HTML/JS arayüz ID'leri eşleştiriliyor${fileNote} — yazılan dosyalar korunuyor (${c}/${m})…`,
      en: `Aligning HTML/JS UI IDs${fileNote} — keeping written files (${c}/${m})…`,
    };
    return templates[lc] || templates.en;
  }

  const templates = {
    vi: `Kiểm tra cú pháp tĩnh chưa đạt — đang tự sửa tại chỗ${fileNote} (${c}/${m})…`,
    id: `Pemeriksaan sintaks statis belum lolos — memperbaiki langsung di tempat${fileNote} (${c}/${m})…`,
    ko: `정적 구문 검사 실패 — 제자리에서 자동 수정 중${fileNote} (${c}/${m})…`,
    zh: `静态语法检查未通过 — 正在就地修复${fileNote}（${c}/${m}）…`,
    ja: `静的構文チェックに失敗 — その場で自動修正中${fileNote}（${c}/${m}）…`,
    fil: `Hindi pumasa ang static syntax check — inaayos agad${fileNote} (${c}/${m})…`,
    es: `La comprobación estática falló — corrigiendo en el lugar${fileNote} (${c}/${m})…`,
    fr: `Vérification statique échouée — correction sur place${fileNote} (${c}/${m})…`,
    de: `Statische Prüfung fehlgeschlagen — direkte Reparatur${fileNote} (${c}/${m})…`,
    pt: `Verificação estática falhou — corrigindo no local${fileNote} (${c}/${m})…`,
    ar: `فشل الفحص الثابت — جارٍ الإصلاح في موضعه${fileNote} (${c}/${m})…`,
    hi: `स्टैटिक जाँच विफल — सीधे ठीक किया जा रहा है${fileNote} (${c}/${m})…`,
    tr: `Statik sözdizimi denetimi başarısız — yerinde düzeltiliyor${fileNote} (${c}/${m})…`,
    en: `Static check failed — repairing in place${fileNote} (${c}/${m})…`,
  };
  return templates[lc] || templates.en;
}

