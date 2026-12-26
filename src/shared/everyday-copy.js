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
  if (s.startsWith('es')) return 'es';
  if (s.startsWith('fr')) return 'fr';
  if (s.startsWith('de')) return 'de';
  if (s.startsWith('pt')) return 'pt';
  if (s.startsWith('ar')) return 'ar';
  if (s.startsWith('hi')) return 'hi';
  if (s.startsWith('tr')) return 'tr';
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

