import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { PREVIEW_MIME as MIME } from './preview-mime.js';
import { resolveUpstream, listPreviewSessions } from './runtime/preview-gateway.js';
import { computeProjectPreviewReadiness } from './projects/preview-readiness.js';

const AUTO_START_FAIL_COOLDOWN_MS = 15_000;
const AUTO_START_WAIT_API_MS = 25_000;
const AUTO_START_WAIT_PAGE_MS = 4_000;

export function isApiPreviewPath(targetPath = '') {
  const clean = String(targetPath || '/').split('?')[0];
  return /^\/(?:api|trpc|graphql|health|ready)(?:\/|$)/i.test(clean);
}


/** i18n for preview backend banners (server-side; no DOM i18n runtime). */
const PREVIEW_I18N = {
  en: {
    offline: 'Backend stopped responding · Tap ↻ Run again to restart the server (this is not a UI-only issue).',
    offlineShort: 'Preview backend stopped responding. Please retry in a moment.',
    starting: 'Preview backend is starting automatically. Please retry in a moment.',
    startingBanner: 'Starting preview backend automatically… API data will be ready in a moment.',
    notRunning: 'Preview backend is not running. Tap Run again to start the full API/server.',
    staticBanner: 'Static UI preview (backend not running) · Tap ↻ Run again for full API/server.',
    draftBanner: 'Draft UI preview · Type “continue” in chat to finish building.',
  },
  vi: {
    offline: 'Backend vừa ngừng phản hồi · Bấm ↻ Chạy lại để khởi động lại server (không phải lỗi giao diện).',
    offlineShort: 'Backend xem trước vừa ngừng phản hồi. Vui lòng thử lại sau vài giây.',
    starting: 'Backend xem trước đang tự khởi động. Vui lòng thử lại sau vài giây.',
    startingBanner: 'Đang tự khởi động backend xem trước… dữ liệu API sẽ sẵn sàng sau vài giây.',
    notRunning: 'Backend xem trước chưa chạy. Bấm Chạy lại để bật API/server đầy đủ.',
    staticBanner: 'Xem trước giao diện tĩnh (backend chưa chạy) · Bấm ↻ Chạy lại để bật API/server đầy đủ.',
    draftBanner: 'Xem trước bản nháp giao diện · Bấm “Tiếp tục tạo app” để hoàn thiện.',
  },
  zh: {
    offline: '后端已停止响应 · 点击 ↻ 重新运行以重启服务器（不是界面问题）。',
    offlineShort: '预览后端已停止响应。请稍后再试。',
    starting: '预览后端正在自动启动。请稍后再试。',
    startingBanner: '正在自动启动预览后端… API 数据即将就绪。',
    notRunning: '预览后端未运行。点击重新运行以启动完整 API/服务器。',
    staticBanner: '静态界面预览（后端未运行）· 点击 ↻ 重新运行以启用完整 API/服务器。',
    draftBanner: '草稿界面预览 · 在聊天中输入“继续”以完成构建。',
  },
  fil: {
    offline: 'Huminto ang backend · Pindutin ang ↻ Run again para i-restart ang server (hindi ito UI-only issue).',
    offlineShort: 'Huminto ang preview backend. Subukan ulit sa ilang segundo.',
    starting: 'Awtomatikong nagsisimula ang preview backend. Subukan ulit sa ilang segundo.',
    startingBanner: 'Nagsisimula ang preview backend… Magiging handa ang API data sa ilang segundo.',
    notRunning: 'Hindi tumatakbo ang preview backend. Pindutin ang Run again para simulan ang buong API/server.',
    staticBanner: 'Static UI preview (hindi tumatakbo ang backend) · Pindutin ang ↻ Run again para sa buong API/server.',
    draftBanner: 'Draft UI preview · I-type ang “continue” sa chat para tapusin ang build.',
  },
  id: {
    offline: 'Backend berhenti merespons · Ketuk ↻ Jalankan lagi untuk memulai ulang server (bukan masalah UI saja).',
    offlineShort: 'Backend pratinjau berhenti merespons. Coba lagi sebentar.',
    starting: 'Backend pratinjau sedang mulai otomatis. Coba lagi sebentar.',
    startingBanner: 'Memulai backend pratinjau… Data API akan siap sebentar lagi.',
    notRunning: 'Backend pratinjau belum berjalan. Ketuk Jalankan lagi untuk API/server penuh.',
    staticBanner: 'Pratinjau UI statis (backend belum jalan) · Ketuk ↻ Jalankan lagi untuk API/server penuh.',
    draftBanner: 'Pratinjau draf UI · Ketik “lanjut” di chat untuk menyelesaikan build.',
  },
  ja: {
    offline: 'バックエンドが応答を停止しました · ↻ 再実行でサーバーを再起動（UIのみの問題ではありません）。',
    offlineShort: 'プレビュー用バックエンドが応答していません。しばらくして再試行してください。',
    starting: 'プレビュー用バックエンドを自動起動中です。しばらくして再試行してください。',
    startingBanner: 'プレビュー用バックエンドを起動しています… APIデータはまもなく利用可能です。',
    notRunning: 'プレビュー用バックエンドが起動していません。再実行で完全なAPI/サーバーを起動してください。',
    staticBanner: '静的UIプレビュー（バックエンド未起動）· ↻ 再実行で完全なAPI/サーバーを有効化。',
    draftBanner: '下書きUIプレビュー · チャットで「続ける」と入力してビルドを完了。',
  },
  ko: {
    offline: '백엔드 응답이 중단됨 · ↻ 다시 실행으로 서버를 재시작하세요 (UI 전용 문제가 아닙니다).',
    offlineShort: '미리보기 백엔드가 응답하지 않습니다. 잠시 후 다시 시도하세요.',
    starting: '미리보기 백엔드가 자동으로 시작 중입니다. 잠시 후 다시 시도하세요.',
    startingBanner: '미리보기 백엔드를 시작하는 중… API 데이터가 곧 준비됩니다.',
    notRunning: '미리보기 백엔드가 실행 중이 아닙니다. 다시 실행하여 전체 API/서버를 시작하세요.',
    staticBanner: '정적 UI 미리보기(백엔드 미실행) · ↻ 다시 실행으로 전체 API/서버를 켜세요.',
    draftBanner: '초안 UI 미리보기 · 채팅에 “계속”을 입력해 빌드를 완료하세요.',
  },
  es: {
    offline: 'El backend dejó de responder · Pulsa ↻ Ejecutar de nuevo para reiniciar el servidor (no es solo un problema de UI).',
    offlineShort: 'El backend de vista previa dejó de responder. Reintenta en un momento.',
    starting: 'El backend de vista previa se está iniciando. Reintenta en un momento.',
    startingBanner: 'Iniciando el backend de vista previa… Los datos de la API estarán listos en un momento.',
    notRunning: 'El backend de vista previa no está en marcha. Pulsa Ejecutar de nuevo para la API/servidor completo.',
    staticBanner: 'Vista previa estática (backend apagado) · Pulsa ↻ Ejecutar de nuevo para API/servidor completo.',
    draftBanner: 'Vista previa de borrador · Escribe “continuar” en el chat para terminar.',
  },
  fr: {
    offline: 'Le backend ne répond plus · Appuyez sur ↻ Relancer pour redémarrer le serveur (ce n’est pas un simple problème d’interface).',
    offlineShort: 'Le backend de prévisualisation ne répond plus. Réessayez dans un instant.',
    starting: 'Le backend de prévisualisation démarre automatiquement. Réessayez dans un instant.',
    startingBanner: 'Démarrage du backend de prévisualisation… Les données API seront bientôt prêtes.',
    notRunning: 'Le backend de prévisualisation n’est pas démarré. Relancez pour l’API/serveur complet.',
    staticBanner: 'Aperçu UI statique (backend arrêté) · ↻ Relancer pour l’API/serveur complet.',
    draftBanner: 'Aperçu brouillon · Tapez « continuer » dans le chat pour terminer.',
  },
  de: {
    offline: 'Backend antwortet nicht mehr · Tippen Sie ↻ Erneut ausführen, um den Server neu zu starten (kein reines UI-Problem).',
    offlineShort: 'Vorschau-Backend antwortet nicht. Bitte gleich erneut versuchen.',
    starting: 'Vorschau-Backend startet automatisch. Bitte gleich erneut versuchen.',
    startingBanner: 'Vorschau-Backend wird gestartet… API-Daten sind gleich bereit.',
    notRunning: 'Vorschau-Backend läuft nicht. Erneut ausführen für vollständige API/Server.',
    staticBanner: 'Statische UI-Vorschau (Backend aus) · ↻ Erneut ausführen für volle API/Server.',
    draftBanner: 'Entwurfs-UI-Vorschau · Tippen Sie „weiter“ im Chat, um den Build abzuschließen.',
  },
  pt: {
    offline: 'O backend parou de responder · Toque em ↻ Executar novamente para reiniciar o servidor (não é só um problema de UI).',
    offlineShort: 'O backend de pré-visualização parou de responder. Tente novamente em breve.',
    starting: 'O backend de pré-visualização está iniciando. Tente novamente em breve.',
    startingBanner: 'Iniciando o backend de pré-visualização… Os dados da API ficarão prontos em breve.',
    notRunning: 'O backend de pré-visualização não está em execução. Execute novamente para API/servidor completo.',
    staticBanner: 'Pré-visualização estática (backend parado) · ↻ Execute novamente para API/servidor completo.',
    draftBanner: 'Pré-visualização de rascunho · Digite “continuar” no chat para concluir.',
  },
  'pt-BR': {
    offline: 'O backend parou de responder · Toque em ↻ Executar novamente para reiniciar o servidor (não é só um problema de UI).',
    offlineShort: 'O backend de pré-visualização parou de responder. Tente novamente em breve.',
    starting: 'O backend de pré-visualização está iniciando. Tente novamente em breve.',
    startingBanner: 'Iniciando o backend de pré-visualização… Os dados da API ficarão prontos em breve.',
    notRunning: 'O backend de pré-visualização não está em execução. Execute novamente para API/servidor completo.',
    staticBanner: 'Pré-visualização estática (backend parado) · ↻ Execute novamente para API/servidor completo.',
    draftBanner: 'Pré-visualização de rascunho · Digite “continuar” no chat para concluir.',
  },
  ar: {
    offline: 'توقف الخادم عن الاستجابة · اضغط ↻ تشغيل مرة أخرى لإعادة تشغيل الخادم (ليست مشكلة واجهة فقط).',
    offlineShort: 'توقف خادم المعاينة عن الاستجابة. أعد المحاولة بعد لحظات.',
    starting: 'خادم المعاينة قيد التشغيل تلقائيًا. أعد المحاولة بعد لحظات.',
    startingBanner: 'جاري تشغيل خادم المعاينة… ستكون بيانات API جاهزة قريبًا.',
    notRunning: 'خادم المعاينة غير قيد التشغيل. شغّل مرة أخرى لتشغيل API/الخادم بالكامل.',
    staticBanner: 'معاينة واجهة ثابتة (الخادم متوقف) · ↻ تشغيل مرة أخرى لـ API/الخادم الكامل.',
    draftBanner: 'معاينة مسودة · اكتب «متابعة» في الدردشة لإكمال البناء.',
  },
  hi: {
    offline: 'बैकएंड ने जवाब देना बंद कर दिया · सर्वर पुनः शुरू करने के लिए ↻ फिर चलाएँ दबाएँ (केवल UI समस्या नहीं)।',
    offlineShort: 'प्रीव्यू बैकएंड ने जवाब देना बंद कर दिया। थोड़ी देर बाद पुनः प्रयास करें।',
    starting: 'प्रीव्यू बैकएंड स्वतः शुरू हो रहा है। थोड़ी देर बाद पुनः प्रयास करें।',
    startingBanner: 'प्रीव्यू बैकएंड शुरू हो रहा है… API डेटा जल्द तैयार होगा।',
    notRunning: 'प्रीव्यू बैकएंड नहीं चल रहा। पूर्ण API/सर्वर के लिए फिर चलाएँ।',
    staticBanner: 'स्थिर UI प्रीव्यू (बैकएंड बंद) · पूर्ण API/सर्वर के लिए ↻ फिर चलाएँ।',
    draftBanner: 'ड्राफ्ट UI प्रीव्यू · बिल्ड पूरा करने के लिए चैट में “जारी रखें” लिखें।',
  },
  tr: {
    offline: 'Backend yanıt vermeyi bıraktı · Sunucuyu yeniden başlatmak için ↻ Yeniden çalıştır (yalnızca UI sorunu değil).',
    offlineShort: 'Önizleme backend’i yanıt vermiyor. Biraz sonra yeniden deneyin.',
    starting: 'Önizleme backend’i otomatik başlıyor. Biraz sonra yeniden deneyin.',
    startingBanner: 'Önizleme backend’i başlatılıyor… API verileri birazdan hazır olacak.',
    notRunning: 'Önizleme backend’i çalışmıyor. Tam API/sunucu için yeniden çalıştırın.',
    staticBanner: 'Statik UI önizlemesi (backend kapalı) · Tam API/sunucu için ↻ Yeniden çalıştırın.',
    draftBanner: 'Taslak UI önizlemesi · Derlemeyi bitirmek için sohbete “devam” yazın.',
  },
};

function previewMsg(lang, key) {
  const code = String(lang || 'en').toLowerCase().slice(0, 5);
  const table = PREVIEW_I18N[code] || PREVIEW_I18N[code.split('-')[0]] || PREVIEW_I18N.en;
  return table[key] || PREVIEW_I18N.en[key] || key;
}

function isRunnableBackendDir(sourceDir) {
  if (!sourceDir) return false;
  try {
    const pkgPath = path.join(sourceDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.scripts?.start || pkg?.scripts?.dev || pkg?.main) return true;
    }
    if (['src/server.js', 'server.js', 'src/index.js', 'app.js', 'app.py', 'main.py', 'requirements.txt'].some((f) => fs.existsSync(path.join(sourceDir, f)))) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function waitWithTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.then((value) => ({ done: true, value })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ done: false, value: null }), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function safeJson(res, status, payload, headOnly = false, extraHeaders = {}) {
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : buf);
}

export function createPreviewHandler({ projects, runner = null, log = null, autoStartEnabled = true } = {}) {
  const autoStartInFlight = new Map();
  const autoStartCooldown = new Map();

  async function ensureBackendUpstream(project, runtime, { waitMs = AUTO_START_WAIT_API_MS } = {}) {
    if (!autoStartEnabled || !runner || typeof runner.runApp !== 'function') return { ok: false, state: 'stopped' };
    const slug = project.slug;
    const sourceDir = projects.sourceDir(slug);
    if (!isRunnableBackendDir(sourceDir)) return { ok: false, state: 'stopped' };
    if (String(runtime?.status || '').toLowerCase() === 'building') return { ok: false, state: 'starting' };

    const existing = resolveUpstream(slug);
    if (existing) {
      try {
        const u = new URL(existing);
        return { ok: true, upstream: { host: u.hostname, port: Number(u.port) } };
      } catch { /* fall through */ }
    }

    const cd = autoStartCooldown.get(slug);
    if (cd && Date.now() < cd.until) {
      return { ok: false, state: 'crashed', reason: cd.reason || '' };
    }

    let p = autoStartInFlight.get(slug);
    if (!p) {
      p = (async () => {
        try {
          if (typeof runner.appStatus === 'function') {
            const st = await runner.appStatus({ projectSlug: slug }).catch(() => null);
            if (st?.status === 'running' && st?.hostPort) {
              return { ok: true, upstream: { host: '127.0.0.1', port: Number(st.hostPort) } };
            }
          }
          log?.info?.('[preview] auto-starting backend on demand', { slug });
          const started = await runner.runApp({
            sourcePath: sourceDir,
            projectSlug: slug,
            timeout: 60,
            keepRunning: true,
            skipVerification: true,
          });
          if (started?.status === 'passed' && started?.hostPort) {
            autoStartCooldown.delete(slug);
            return { ok: true, upstream: { host: '127.0.0.1', port: Number(started.hostPort) } };
          }
          const reason = String(started?.error || started?.reasonCode || 'Backend failed to start').slice(0, 260);
          autoStartCooldown.set(slug, { until: Date.now() + AUTO_START_FAIL_COOLDOWN_MS, reason });
          log?.warn?.('[preview] auto-start backend failed', { slug, reason });
          return { ok: false, state: 'crashed', reason };
        } catch (err) {
          const reason = String(err?.message || err).slice(0, 260);
          autoStartCooldown.set(slug, { until: Date.now() + AUTO_START_FAIL_COOLDOWN_MS, reason });
          log?.warn?.('[preview] auto-start backend error', { slug, reason });
          return { ok: false, state: 'crashed', reason };
        } finally {
          autoStartInFlight.delete(slug);
        }
      })();
      autoStartInFlight.set(slug, p);
    }

    if (waitMs <= 0) return { ok: false, state: 'starting' };
    const raced = await waitWithTimeout(p, waitMs);
    if (!raced.done) return { ok: false, state: 'starting' };
    return raced.value || { ok: false, state: 'crashed' };
  }

  return async function preview(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean);
    const slug = parts[1];
    if (!slug) {
      const lang = detectPreviewLang(req, url, null);
      safeHtml(res, 404, page('Missing app', 'This preview link is incomplete.', null, { lang, state: 'missing' }));
      return true;
    }
    const project = projects.get(slug) || projects.list().find((p) => p.slug === slug);
    const lang = detectPreviewLang(req, url, project);
    if (!project) {
      safeHtml(res, 404, page('App not found', 'This preview link does not match a Builder project.', null, { lang, state: 'missing' }));
      return true;
    }
    const restParts = parts.slice(2);
    const isChrome = restParts.length === 0 || (restParts.length === 1 && restParts[0] === '');
    const rel = '/' + restParts.filter((p) => p !== '__app__').join('/');
    const targetPath = (rel === '/' ? '/' : rel) + url.search;
    const isApiReq = isApiPreviewPath(rel);
    const rawPreviewRequested = url.searchParams.get('raw') === '1' || url.searchParams.get('debug') === '1';

    if ((isChrome || (!isApiReq && rel === '/')) && !rawPreviewRequested && (req.method === 'GET' || req.method === 'HEAD')) {
      const readiness = computeProjectPreviewReadiness(project, { projects });
      const isIncompleteBackend = readiness.previewStatus === 'incomplete_backend';
      const blockedPreview = readiness.originalTemplateUntouched
        || readiness.previewStatus === 'uncustomized_template'
        || readiness.previewStatus === 'build_failed'
        || isIncompleteBackend
        || readiness.previewReason === 'static_failed'
        || readiness.previewReason === 'runtime_failed';
      if (blockedPreview) {
        const isBuildFailed = readiness.previewStatus === 'build_failed'
          || readiness.previewReason === 'static_failed'
          || readiness.previewReason === 'runtime_failed';
        const summary = isBuildFailed
          ? (lang === 'vi'
            ? `Bản Preview sản phẩm đang tạm khóa vì kiểm tra build thất bại (${readiness.previewReason || 'build_failed'}). Dùng ?debug=1 nếu bạn muốn xem bản gỡ lỗi.`
            : `Product preview is gated because build verification failed (${readiness.previewReason || 'build_failed'}). Add ?debug=1 only to inspect the broken debug output.`)
          : isIncompleteBackend
            ? (lang === 'vi'
              ? `Bản Preview sản phẩm đang tạm khóa vì backend chưa hoàn thiện theo yêu cầu nghiệp vụ (${readiness.previewReason || 'incomplete_backend'}). Dùng ?debug=1 để xem bản đang xây dở.`
              : `Product preview is gated because the backend is missing required domain routes (${readiness.previewReason || 'incomplete_backend'}). Add ?debug=1 to inspect the work-in-progress app.`)
            : (lang === 'vi'
              ? 'Mẫu khởi tạo chưa được tùy biến thành ứng dụng thực tế. Preview chỉ mở khi mã nguồn đã được tùy biến và kiểm tra build hợp lệ.'
              : 'Starter template is not customized yet. Preview opens once customized code is written and passes build verification.');
        res.setHeader('X-Preview-Status', readiness.previewStatus || 'blocked');
        res.setHeader('X-Preview-Reason', readiness.previewReason || 'not_ready');
        safeHtml(
          res,
          isChrome ? 200 : 503,
          statusPage(project, {
            state: isBuildFailed ? 'failed' : 'starting',
            lang,
            summary,
          }),
          req.method === 'HEAD',
        );
        return true;
      }
    }

    if (isChrome && (req.method === 'GET' || req.method === 'HEAD')) {
      const runtime = await projects.readMetadata(project, 'runtime.json', {}).catch(() => ({}));
      if (!resolveUpstream(project.slug) && isRunnableBackendDir(projects.sourceDir(project.slug))) {
        ensureBackendUpstream(project, runtime, { waitMs: 0 }).catch(() => {});
      }
      safeHtml(res, 200, chromePage(project, lang), req.method === 'HEAD');
      return true;
    }
    const runtime = await projects.readMetadata(project, 'runtime.json', {}).catch(() => ({}));
    const target = resolvePreviewUpstream(runtime);

    const appMarker = `/preview/${encodeURIComponent(project.slug)}/__app__/`;
    const rawAppPath = url.pathname.startsWith(appMarker) ? url.pathname.slice(appMarker.length) : '';
    const external = decodePreviewExternalUrl(rawAppPath ? `/${rawAppPath}` : targetPath);
    if (external) {
      const proxiedExternal = await proxyExternal(req, res, external, project);
      if (proxiedExternal) return true;
      safeHtml(res, 502, page(
        lang === 'vi' ? 'Không mở được trang ngoài' : 'External page unavailable',
        lang === 'vi'
          ? `Không thể tải <code>${escapeHtml(external)}</code> qua cổng xem trước an toàn.`
          : `The preview Internet gateway could not load <code>${escapeHtml(external)}</code>.`,
        project,
        { lang, state: 'error' },
      ));
      return true;
    }
    if (url.pathname.startsWith(`/preview/${encodeURIComponent(project.slug)}/__web__`)) {
      const requested = String(url.searchParams.get('url') || '');
      const safeExternal = validateExternalUrl(requested);
      if (!safeExternal) {
        safeJson(res, 400, { error: 'Only public http/https URLs are allowed.' });
        return true;
      }
      const proxiedExternal = await proxyExternal(req, res, safeExternal, project);
      if (proxiedExternal) return true;
      safeJson(res, 502, { error: 'External page could not be loaded by the safe preview gateway.' });
      return true;
    }

    // 1) Live session registry first (set by the preview engine), then runtime.json.
    const live = resolveUpstream(project.slug);
    let upstream = null;
    let upstreamFromLive = false;
    if (live) {
      try { const u = new URL(live); upstream = { host: u.hostname, port: Number(u.port) }; upstreamFromLive = true; } catch { upstream = null; }
    }
    if (!upstream && runtime.status === 'passed') upstream = target;
    if (upstream) {
      const proxied = await proxy(req, res, upstream.host, upstream.port, targetPath, project);
      if (proxied.ok) return true;
      // Stale runtime.json port from an earlier run is NOT a live crash: fall through to auto-start!
      if (!upstreamFromLive) upstream = null;
      else {
        try {
          const { unregisterPreviewSession } = await import('./runtime/preview-gateway.js');
          unregisterPreviewSession(project.slug, { state: 'crashed', reason: proxied?.error || 'Upstream preview port unreachable' });
        } catch { /* ignore */ }
        if (isApiReq) {
          safeJson(res, 503, {
            ok: false,
            code: 'PREVIEW_BACKEND_OFFLINE',
            state: 'crashed',
            retryable: true,
            error: previewMsg(lang, 'offlineShort'),
          }, req.method === 'HEAD', { 'Retry-After': '2' });
          return true;
        }
        const fallbackDir = resolveStaticPreviewRoot(projects, project);
        if (fallbackDir.dir && serveProjectFile(fallbackDir.dir, targetPath, res, project.slug, {
          headOnly: req.method === 'HEAD',
          staticNotice: { lang, fromDraft: fallbackDir.fromDraft, reason: 'offline', slug: project.slug },
        })) return true;
        const summary = summarizeRuntimeLogs(runtime);
        safeHtml(res, 503, statusPage(project, { state: 'crashed', lang, summary }), req.method === 'HEAD');
        return true;
      }
    }
    let bootInfo = null;
    if (!upstream) {
      const sourceDir = projects.sourceDir(project.slug);
      if (isRunnableBackendDir(sourceDir)) {
        bootInfo = await ensureBackendUpstream(project, runtime, {
          waitMs: isApiReq ? AUTO_START_WAIT_API_MS : AUTO_START_WAIT_PAGE_MS,
        });
        if (bootInfo?.ok && bootInfo.upstream) upstream = bootInfo.upstream;
      }
    }
    if (upstream) {
      const proxied = await proxy(req, res, upstream.host, upstream.port, targetPath, project);
      if (proxied.ok) return true;
      try {
        const { unregisterPreviewSession } = await import('./runtime/preview-gateway.js');
        unregisterPreviewSession(project.slug, { state: 'crashed', reason: proxied?.error || 'Upstream preview port unreachable' });
      } catch { /* ignore */ }
      if (isApiReq) {
        safeJson(res, 503, {
          ok: false,
          code: 'PREVIEW_BACKEND_OFFLINE',
          state: 'crashed',
          retryable: true,
          error: previewMsg(lang, 'offlineShort'),
        }, req.method === 'HEAD', { 'Retry-After': '2' });
        return true;
      }
      const fallbackDir = resolveStaticPreviewRoot(projects, project);
      if (fallbackDir.dir && serveProjectFile(fallbackDir.dir, targetPath, res, project.slug, {
        headOnly: req.method === 'HEAD',
        staticNotice: { lang, fromDraft: fallbackDir.fromDraft, reason: 'offline', slug: project.slug },
      })) return true;
      const summary = summarizeRuntimeLogs(runtime);
      safeHtml(res, 503, statusPage(project, { state: 'crashed', lang, summary }), req.method === 'HEAD');
      return true;
    }

    if (isApiReq) {
      const rtStatus = String(runtime?.status || '').toLowerCase();
      const state = bootInfo?.state
        || ((rtStatus === 'running' || rtStatus === 'starting' || rtStatus === 'building')
          ? 'starting'
          : (rtStatus === 'failed' || runtime?.error)
            ? 'crashed'
            : 'stopped');
      const code = state === 'starting'
        ? 'PREVIEW_BACKEND_STARTING'
        : state === 'crashed'
          ? 'PREVIEW_BACKEND_CRASHED'
          : 'PREVIEW_BACKEND_OFFLINE';
      safeJson(res, 503, {
        ok: false,
        code,
        state,
        retryable: state !== 'crashed',
        error: bootInfo?.reason
          || (state === 'starting'
            ? previewMsg(lang, 'starting')
            : previewMsg(lang, 'notRunning')),
      }, req.method === 'HEAD', state === 'starting' ? { 'Retry-After': '2' } : {});
      return true;
    }

    // 2) Nothing running: serve static UI from source/ (even for Node/Express apps) or newest valid draft.
    const fallback = resolveStaticPreviewRoot(projects, project);
    if (fallback.dir) {
      const isPureStatic = !fs.existsSync(path.join(fallback.dir, 'package.json')) && !fs.existsSync(path.join(fallback.dir, 'Dockerfile'));
      const noticeReason = bootInfo?.state === 'starting' ? 'starting' : (bootInfo?.state === 'crashed' ? 'offline' : 'stopped');
      if (serveProjectFile(fallback.dir, targetPath, res, project.slug, {
        headOnly: req.method === 'HEAD',
        staticNotice: isPureStatic && !fallback.fromDraft ? null : { lang, fromDraft: fallback.fromDraft, reason: noticeReason, slug: project.slug },
      })) return true;
    }
    const sourceDir = projects.sourceDir(project.slug);
    const hasAnyFiles = hasSourceFiles(sourceDir) || Boolean(fallback.dir);
    if (!hasAnyFiles) {
      safeHtml(res, 503, statusPage(project, { state: 'empty', lang, summary: '' }), req.method === 'HEAD');
      return true;
    }
    const rtStatus = String(runtime?.status || '').toLowerCase();
    const state = bootInfo?.state
      || ((rtStatus === 'running' || rtStatus === 'starting' || rtStatus === 'building')
        ? 'starting'
        : (rtStatus === 'failed' || runtime?.error)
          ? 'crashed'
          : 'stopped');
    const summary = summarizeRuntimeLogs(runtime) || bootInfo?.reason || '';
    safeHtml(res, 503, statusPage(project, { state, lang, summary }), req.method === 'HEAD');
    return true;
  };
}

function detectPreviewLang(req, url, project) {
  const supported = new Set(['en','vi','ko','zh','ja','id','fil','es','fr','de','pt','ar','hi','tr']);
  const normalize = (raw) => {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) return '';
    if (s.startsWith('zh')) return 'zh';
    if (s.startsWith('pt')) return 'pt';
    if (s.startsWith('fil') || s.startsWith('tl')) return 'fil';
    const two = s.slice(0, 2);
    return supported.has(two) ? two : '';
  };
  // 1) Explicit query from Builder iframe (?lang=ko)
  const q = normalize(url?.searchParams?.get('lang') || url?.searchParams?.get('uiLocale') || '');
  if (q) return q;
  // 2) Builder headers (preferred over browser OS language)
  const headerLang = normalize(
    req?.headers?.['x-ui-locale']
    || req?.headers?.['x-paf-ui-locale']
    || req?.headers?.['x-builder-locale']
  );
  if (headerLang) return headerLang;
  // 3) Cookie set by Builder UI
  try {
    const cookie = String(req?.headers?.cookie || '');
    const m = cookie.match(/(?:^|;\s*)(?:paf_ui_locale|uiLocale|locale)=([^;]+)/i);
    if (m) {
      const c = normalize(decodeURIComponent(m[1]));
      if (c) return c;
    }
  } catch { /* ignore */ }
  // 4) Project preferred language metadata
  const projLang = normalize(
    project?.uiLocale
    || project?.language
    || project?.manifest?.language
    || project?.settings?.uiLocale
  );
  if (projLang) return projLang;
  // 5) Accept-Language — first supported tag (not vi-only bias)
  const al = String(req?.headers?.['accept-language'] || '').toLowerCase();
  for (const part of al.split(',')) {
    const tag = normalize(part.split(';')[0]);
    if (tag) return tag;
  }
  // 6) Weak heuristic on idea text (last resort only)
  const idea = String(project?.idea || project?.name || '');
  if (/[가-힣]/.test(idea)) return 'ko';
  if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(idea)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(idea) && !/[ăâđêôơư]/i.test(idea)) return 'zh';
  if (/[ăâđêôơưàáạảãèéẹẻẽìíịỉĩòóọỏõùúụủũỳýỵỷỹ]/i.test(idea)) return 'vi';
  return 'en';
}

function hasSourceFiles(sourceDir) {
  try {
    const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
    return entries.some((e) => !e.name.startsWith('.') && e.name !== 'node_modules');
  } catch {
    return false;
  }
}

function findLatestValidDraftDir(projectDir) {
  const draftsDir = path.join(projectDir, 'metadata', 'drafts');
  try {
    const names = fs.readdirSync(draftsDir);
    const candidates = [];
    for (const name of names) {
      const full = path.join(draftsDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isDirectory()) continue;
        const entries = fs.readdirSync(full);
        if (entries.includes('.gitea') || entries.includes('.air.toml')) continue;
        if (!findProjectAsset(full, '/')) continue;
        candidates.push({ full, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
    candidates.sort((a, b) => b.mtime - a.mtime);
    return candidates[0]?.full || null;
  } catch {
    return null;
  }
}

function resolveStaticPreviewRoot(projects, project) {
  const sourceDir = projects.sourceDir(project.slug);
  if (hasSourceFiles(sourceDir) && findProjectAsset(sourceDir, '/')) {
    return { dir: sourceDir, fromDraft: false };
  }
  try {
    const pDir = typeof projects.projectDir === 'function' ? projects.projectDir(project) : path.dirname(sourceDir);
    const draft = findLatestValidDraftDir(pDir);
    if (draft) return { dir: draft, fromDraft: true };
  } catch { /* ignore */ }
  return { dir: null, fromDraft: false };
}

function summarizeRuntimeLogs(runtime = {}) {
  const raw = [runtime?.error, runtime?.stderr, runtime?.diagnosticLogs?.stderrTail].filter(Boolean).join('\n');
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\s*at\s+/.test(l))
    .slice(0, 5)
    .map((l) => l.slice(0, 160));
  return lines.join('\n');
}

function chromePage(project, lang = 'en') {
  const home = builderHome(project);
  const stamp = Date.now().toString(36);
  const frame = `/preview/${encodeURIComponent(project.slug)}/__app__/?v=${stamp}`;
  const L = {
    en: { back: '← Back to Builder', reload: '↻ Reload', preview: 'Preview' },
    vi: { back: '← Quay lại', reload: '↻ Tải lại', preview: 'Xem trước' },
    ko: { back: '← 빌더로', reload: '↻ 새로고침', preview: '미리보기' },
    zh: { back: '← 返回构建器', reload: '↻ 重新加载', preview: '预览' },
    ja: { back: '← ビルダーへ', reload: '↻ 再読み込み', preview: 'プレビュー' },
    id: { back: '← Kembali ke Builder', reload: '↻ Muat ulang', preview: 'Pratinjau' },
    fil: { back: '← Bumalik sa Builder', reload: '↻ I-reload', preview: 'Preview' },
  };
  const pack = L[lang] || L[String(lang||'').slice(0,2)] || L.en;
  const backLabel = pack.back;
  const reloadLabel = pack.reload;
  const titleLabel = escapeHtml(project?.name || pack.preview);
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${titleLabel}</title>
<style>
html,body{margin:0;height:100%;display:flex;flex-direction:column;background:#f8fafc;color:#0f172a;font:600 15px system-ui,-apple-system,sans-serif;overflow:hidden}
#bar{flex:0 0 auto;z-index:2147483647;display:flex;align-items:center;gap:12px;padding:10px 16px;background:#ffffff;border-bottom:1px solid #e2e8f0}
#bar a{color:#2563eb;text-decoration:none;font-weight:700}
#bar .name{color:#334155;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#bar button{margin-left:auto;background:#f1f5f9;color:#0f172a;border:1px solid #cbd5e1;border-radius:10px;padding:8px 14px;font:600 14px system-ui,sans-serif;cursor:pointer}
#bar button:hover{background:#e2e8f0}
iframe{flex:1 1 auto;width:100%;height:100%;border:0;background:#ffffff}
</style></head><body>
<div id="bar"><a href="${home}">${backLabel}</a><span class="name">${titleLabel}</span><button type="button" id="reloadPreviewBtn">${reloadLabel}</button></div>
<iframe id="app" src="${frame}" title="App preview"></iframe>
<script>
(function(){
  var baseFrame = ${JSON.stringify(`/preview/${encodeURIComponent(project.slug)}/__app__/`)};
  var frame = document.getElementById('app');
  var reloadBtn = document.getElementById('reloadPreviewBtn');
  if (reloadBtn) reloadBtn.addEventListener('click', function(){ frame.src = baseFrame + '?v=' + Date.now().toString(36); });
  window.addEventListener('message', function(ev){
    if (!ev || !ev.data || ev.data.type !== 'paf-preview-action') return;
    if (window.parent && window.parent !== window) window.parent.postMessage(ev.data, window.location.origin);
    else if (ev.data.url) window.location.href = ev.data.url;
  });
})();
</script>
</body></html>`;
}


const EXTERNAL_MAX_BYTES = 8 * 1024 * 1024;
const EXTERNAL_TIMEOUT_MS = 10000;
const EXTERNAL_MAX_REDIRECTS = 5;

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

function validateExternalUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || u.username || u.password) return null;
    return u.href;
  } catch { return null; }
}

async function assertPublicHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || net.isIP(host) && isPrivateIp(host)) throw new Error('Private network address blocked');
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records.length || records.some((r) => isPrivateIp(r.address))) throw new Error('Private network address blocked');
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a,b,c] = ip.split('.').map(Number);
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a === 0 || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80:') || x.startsWith('ff');
  }
  return true;
}

function externalAssetUrl(value, baseUrl, slug) {
  try {
    const raw = String(value || '').trim();
    if (!raw || raw.startsWith('#') || /^(?:data:|blob:|javascript:|mailto:|tel:)/i.test(raw)) return raw;
    const u = new URL(raw, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return raw;
    return `/preview/${encodeURIComponent(slug)}/__web__?url=${encodeURIComponent(u.href)}`;
  } catch { return value; }
}

function rewriteExternalHtml(html, baseUrl, slug) {
  let out = String(html || '');
  out = out.replace(/\b(href|src|poster|action)=(['"])(.*?)\2/gi, (m, attr, q, value) => `${attr}=${q}${externalAssetUrl(value, baseUrl, slug)}${q}`);
  out = out.replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (m, q, value) => `url(${q}${externalAssetUrl(value, baseUrl, slug)}${q})`);
  out = out.replace(/<base\b[^>]*>/gi, '');
  return out;
}

async function proxyExternal(req, res, externalUrl, project, redirects = 0) {
  const safe = validateExternalUrl(externalUrl);
  if (!safe || redirects > EXTERNAL_MAX_REDIRECTS) return false;
  const u = new URL(safe);
  try { await assertPublicHost(u.hostname); } catch { return false; }
  const transport = u.protocol === 'https:' ? await import('node:https') : await import('node:http');
  return await new Promise((resolve) => {
    const client = transport.default || transport;
    const request = client.get(u, { headers: { 'user-agent': 'Pi-App-Factory-Sandbox/1.4', accept: req.headers.accept || '*/*' }, timeout: EXTERNAL_TIMEOUT_MS }, (up) => {
      const status = up.statusCode || 502;
      const location = up.headers.location;
      if (status >= 300 && status < 400 && location) {
        up.resume();
        proxyExternal(req, res, new URL(location, u).href, project, redirects + 1).then(resolve);
        return;
      }
      let bytes = 0; const chunks = [];
      up.on('data', (c) => { bytes += c.length; if (bytes <= EXTERNAL_MAX_BYTES) chunks.push(c); else request.destroy(); });
      up.on('end', () => {
        if (bytes > EXTERNAL_MAX_BYTES || status >= 400) { resolve(false); return; }
        const headers = { ...up.headers };
        for (const k of ['content-length','content-encoding','x-frame-options','content-security-policy','set-cookie']) delete headers[k];
        const type = String(headers['content-type'] || '');
        let body = Buffer.concat(chunks);
        if (type.includes('text/html')) body = Buffer.from(rewriteExternalHtml(body.toString('utf8'), u.href, project.slug), 'utf8');
        res.writeHead(status, { ...headers, 'cache-control': 'no-store' }); res.end(body); resolve(true);
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(false));
  });
}

export function decodePreviewExternalUrl(targetPath) {
  const raw = String(targetPath || '');
  const match = raw.match(/^\/(https?:\/\/[^\s]+)$/i);
  if (!match) return null;
  try {
    const u = new URL(match[1]);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
  } catch {
    return null;
  }
}

export function previewAssetPrefix(slug) {
  return `/preview/${encodeURIComponent(slug)}/__app__`;
}

export function rewriteRootAssetUrls(html, slug) {
  const prefix = previewAssetPrefix(slug);
  return String(html || '')
    .replace(/\s(href|src|poster|action)=(["'])\/(?!\/|preview\/|\?)/gi, ` $1=$2${prefix}/`)
    .replace(/url\(\s*(['"]?)\/(?!\/|preview\/)/gi, `url($1${prefix}/`);
}

export function rewriteCssRootUrls(css, slug) {
  const prefix = previewAssetPrefix(slug);
  return String(css || '').replace(/url\(\s*(['"]?)\/(?!\/|preview\/)/gi, `url($1${prefix}/`);
}

export function rewriteModuleRootUrls(js, slug) {
  const prefix = previewAssetPrefix(slug);
  return String(js || '')
    // ES module static imports/exports: import ... from "/src/main.jsx" or import "/@vite/client"
    .replace(/(\b(?:from|import)\s*)(["'])\/(?!\/|preview\/)/g, `$1$2${prefix}/`)
    // Dynamic imports: import("/src/App.jsx")
    .replace(/(\bimport\s*\(\s*)(["'])\/(?!\/|preview\/)/g, `$1$2${prefix}/`)
    // Source map / vite client base comments or direct "/@..." Vite virtual paths
    .replace(/(["'])\/(@vite\/|@react-refresh|@fs\/|@id\/|node_modules\/|src\/)/g, `$1${prefix}/$2`);
}

export function injectPreviewBridge(html, slug) {
  const prefix = previewAssetPrefix(slug);
  const bridge = `(function(){
var p=${JSON.stringify(prefix)};
function fix(u){if(typeof u!=='string')return u;if(!u||u.charAt(0)!=='/')return u;if(u.indexOf(p)===0||u.indexOf('/preview/')===0||u.indexOf('/?')===0)return u;return p+u;}
var f=window.fetch;window.fetch=function(i,n){if(typeof i==='string')i=fix(i);else if(i&&i.url)i=new Request(fix(i.url),i);return f.call(this,i,n);};
var o=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){if(typeof u==='string')arguments[1]=fix(u);return o.apply(this,arguments);};
if(window.EventSource){var ES=window.EventSource;window.EventSource=function(u,c){return new ES(typeof u==='string'?fix(u):u,c);};window.EventSource.prototype=ES.prototype;}
var inspectOn=false,box=null,lbl=null,lastEl=null,touchStart=null,lastSelectAt=0;
function post(msg){
  try{
    if(!window.parent||window.parent===window)return;
    var target='*';
    try{var po=window.parent.location.origin;if(po&&po!=='null')target=po;}catch(_){}
    window.parent.postMessage(msg,target);
  }catch(_){}
}
function ensureOverlay(){
  if(box&&box.isConnected&&lbl&&lbl.isConnected)return;
  box=document.createElement('div');
  box.setAttribute('data-paf-inspect','1');
  box.style.cssText='position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #8b7cff;background:rgba(139,124,255,0.18);box-shadow:0 0 0 2px rgba(139,124,255,0.22);border-radius:6px;transition:left 50ms ease,top 50ms ease,width 50ms ease,height 50ms ease;display:none';
  lbl=document.createElement('div');
  lbl.setAttribute('data-paf-inspect','1');
  lbl.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;background:#6d5cff;color:#fff;font:600 12px/1.25 system-ui,-apple-system,sans-serif;padding:4px 8px;border-radius:7px;box-shadow:0 4px 12px rgba(0,0,0,0.3);white-space:nowrap;max-width:min(280px,86vw);overflow:hidden;text-overflow:ellipsis;display:none';
  document.documentElement.appendChild(box);
  document.documentElement.appendChild(lbl);
}
function cssPath(el){
  if(!el||el.nodeType!==1)return '';
  if(el.id)return '#'+el.id;
  var parts=[];var cur=el;
  while(cur&&cur.nodeType===1&&parts.length<4){
    var seg=cur.tagName.toLowerCase();
    var cls=(typeof cur.className==='string'?cur.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[]);
    if(cls.length)seg+='.'+cls.join('.');
    var par=cur.parentElement;
    if(par&&!cur.id){
      var sibs=Array.prototype.filter.call(par.children,function(c){return c.tagName===cur.tagName;});
      if(sibs.length>1)seg+=':nth-of-type('+(sibs.indexOf(cur)+1)+')';
    }
    parts.unshift(seg);
    if(par&&par.id){parts.unshift('#'+par.id);break;}
    cur=par;
  }
  return parts.join(' > ');
}
function pickText(el){
  var raw=(el.getAttribute('aria-label')||el.getAttribute('placeholder')||el.getAttribute('alt')||el.getAttribute('title')||el.innerText||el.value||'').replace(/\\s+/g,' ').trim();
  return raw.slice(0,160);
}
function friendlyKind(el){
  var t=el.tagName.toLowerCase();
  if(t==='button'||el.getAttribute('role')==='button'||(t==='input'&&/^(submit|button|reset)$/.test(el.type)))return 'button';
  if(t==='a')return 'link';
  if(t==='input'||t==='textarea'||t==='select')return 'input';
  if(t==='img'||t==='svg'||t==='canvas'||t==='video')return 'image';
  if(/^h[1-6]$/.test(t))return 'heading';
  if(t==='header'||t==='nav')return 'header';
  if(t==='footer')return 'footer';
  if(t==='form')return 'form';
  if(t==='table'||t==='tr'||t==='td'||t==='th')return 'table';
  if(t==='p'||t==='span'||t==='label'||t==='li')return 'text';
  return 'section';
}
function paint(el){
  if(!el||el.nodeType!==1||el.getAttribute('data-paf-inspect')||el===document.documentElement)return;
  ensureOverlay();lastEl=el;
  var r=el.getBoundingClientRect();
  if(r.width===0&&r.height===0)return;
  box.style.display='block';
  box.style.left=r.left+'px';box.style.top=r.top+'px';
  box.style.width=Math.max(r.width,2)+'px';box.style.height=Math.max(r.height,2)+'px';
  var txt=pickText(el);
  var badge=friendlyKind(el)+(txt?': '+txt.slice(0,36):(el.id?' #'+el.id:''));
  lbl.textContent=badge;
  lbl.style.display='block';
  var topPos=r.top>=30?r.top-28:Math.min(window.innerHeight-30,r.bottom+6);
  lbl.style.left=Math.max(6,Math.min(window.innerWidth-200,r.left))+'px';
  lbl.style.top=Math.max(6,topPos)+'px';
}
function hide(){if(box)box.style.display='none';if(lbl)lbl.style.display='none';lastEl=null;touchStart=null;}
function setInspect(on){
  inspectOn=Boolean(on);
  if(document.body)document.body.style.cursor=inspectOn?'crosshair':'';
  if(!inspectOn)hide();
  post({type:'paf-inspect-state',enabled:inspectOn});
}
window.__pafSetInspect=setInspect;
function targetAt(x,y){
  var el=document.elementFromPoint(x,y);
  if(!el||el.getAttribute('data-paf-inspect'))return null;
  if(el===document.body||el===document.documentElement)return null;
  return el;
}
function swallow(e){
  e.preventDefault();e.stopPropagation();
  if(e.stopImmediatePropagation)e.stopImmediatePropagation();
}
function pickAttrs(el){
  var out={};
  var keys=['data-testid','data-id','aria-label','name','placeholder','type','role','href','alt','title'];
  for(var i=0;i<keys.length;i++){
    var k=keys[i];
    var v=el.getAttribute&&el.getAttribute(k);
    if(v){out[k]=String(v).replace(/\\s+/g,' ').trim().slice(0,140);}
  }
  return Object.keys(out).length?out:null;
}
function pickComputed(el){
  try{
    var cs=window.getComputedStyle(el);
    if(!cs)return null;
    return {
      color:cs.color||'',
      backgroundColor:cs.backgroundColor||'',
      fontSize:cs.fontSize||'',
      fontWeight:cs.fontWeight||'',
      display:cs.display||'',
      padding:cs.padding||''
    };
  }catch(_){return null;}
}
function selectElement(el){
  var now=Date.now();
  if(now-lastSelectAt<400)return;
  lastSelectAt=now;
  var r=el.getBoundingClientRect();
  var cls=typeof el.className==='string'?el.className.replace(/\\s+/g,' ').trim().slice(0,240):'';
  var parentEl=el.parentElement&&el.parentElement!==document.body&&el.parentElement!==document.documentElement?el.parentElement:null;
  var rawHtml='';
  try{rawHtml=String(el.outerHTML||'').replace(/\\s+/g,' ').trim().slice(0,280);}catch(_){}
  var w=Math.round(r.width),h=Math.round(r.height);
  var payload={
    tag:el.tagName.toLowerCase(),
    kind:friendlyKind(el),
    id:el.id||'',
    className:cls,
    classes:cls,
    selector:cssPath(el),
    parentSelector:parentEl?cssPath(parentEl):'',
    text:pickText(el),
    route:(window.location.pathname||'')+(window.location.search||'')+(window.location.hash||''),
    rect:{x:Math.round(r.left),y:Math.round(r.top),width:w,height:h,w:w,h:h},
    attributes:pickAttrs(el),
    computed:pickComputed(el),
    htmlSnippet:rawHtml||null
  };
  setInspect(false);
  post({type:'paf-element-selected',element:payload});
}
function onMove(e){
  if(!inspectOn)return;
  if(e.type==='touchmove'&&touchStart&&e.touches&&e.touches[0]){
    var dx=Math.abs(e.touches[0].clientX-touchStart.x);
    var dy=Math.abs(e.touches[0].clientY-touchStart.y);
    if(dx>10||dy>10)touchStart.moved=true;
  }
  var pt=e.touches&&e.touches[0]?e.touches[0]:e;
  var el=targetAt(pt.clientX,pt.clientY)||e.target;
  if(el&&el.nodeType===1&&!el.getAttribute('data-paf-inspect'))paint(el);
}
function onBlockEvent(e){
  if(!inspectOn)return;
  var el=e.target;
  if(!el||el.nodeType!==1||el.getAttribute('data-paf-inspect'))return;
  if(e.type==='touchstart'&&e.touches&&e.touches[0]){
    var tEl=targetAt(e.touches[0].clientX,e.touches[0].clientY)||el;
    touchStart={el:tEl,x:e.touches[0].clientX,y:e.touches[0].clientY,moved:false};
    paint(tEl);
  }
  swallow(e);
}
function onTouchEnd(e){
  if(!inspectOn||!touchStart)return;
  var ts=touchStart;touchStart=null;
  if(ts.moved||!ts.el)return;
  swallow(e);
  selectElement(ts.el);
}
function onSelect(e){
  if(!inspectOn)return;
  var el=e.target;
  if(!el||el.nodeType!==1||el.getAttribute('data-paf-inspect'))return;
  swallow(e);
  selectElement(el);
}
function onRepaint(){if(inspectOn&&lastEl)paint(lastEl);}
function onKey(e){if(inspectOn&&e.key==='Escape'){swallow(e);setInspect(false);}}
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;
  if(!d||d.type!=='paf-inspect-toggle')return;
  setInspect(Boolean(d.enabled));
});
document.addEventListener('mousemove',onMove,true);
document.addEventListener('touchmove',onMove,{capture:true,passive:true});
document.addEventListener('pointerdown',onBlockEvent,true);
document.addEventListener('mousedown',onBlockEvent,true);
document.addEventListener('touchstart',onBlockEvent,{capture:true,passive:false});
document.addEventListener('touchend',onTouchEnd,{capture:true,passive:false});
document.addEventListener('click',onSelect,true);
document.addEventListener('scroll',onRepaint,true);
window.addEventListener('resize',onRepaint);
document.addEventListener('keydown',onKey,true);
if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',function(){post({type:'paf-bridge-ready'});});}
else{post({type:'paf-bridge-ready'});}
})();`.replace(/\n\s*/g, '');
  const snippet = `<base href="${prefix}/"><script data-paf-bridge="1">${bridge}</script>`;
  let text = rewriteRootAssetUrls(String(html || ''), slug);
  if (/data-paf-bridge/.test(text)) return text;
  if (/<head[^>]*>/i.test(text)) return text.replace(/<head[^>]*>/i, (m) => `${m}${snippet}`);
  return `${snippet}${text}`;
}

export function findProjectAsset(sourceDir, targetPath) {
  const clean = decodeURIComponent(String(targetPath || '/').split('?')[0] || '/');
  const rel = (clean === '/' ? 'index.html' : clean.replace(/^\/+/, '')).replace(/\\/g, '/');
  const roots = ['public', 'dist', 'www', 'static', 'assets', ''];
  for (const dir of roots) {
    const root = path.resolve(sourceDir, dir);
    const file = path.normalize(path.join(root, rel));
    if (file.startsWith(root) && fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  const wanted = rel.toLowerCase();
  const stack = [sourceDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        stack.push(full);
      } else {
        const relFound = path.relative(sourceDir, full).replace(/\\/g, '/');
        if (relFound === rel || relFound.toLowerCase() === wanted || relFound.endsWith(`/${rel}`) || relFound.endsWith(`/${path.basename(rel)}`)) {
          if (path.basename(relFound).toLowerCase() === path.basename(rel).toLowerCase()) return full;
        }
      }
    }
  }
  return null;
}

function injectStaticFallbackBanner(html, notice) {
  if (!notice || /data-paf-static-banner/.test(html)) return html;
  const lang = notice.lang || 'en';
  const reason = String(notice.reason || 'stopped');
  const slug = notice.slug ? encodeURIComponent(String(notice.slug)) : '';
  let msg;
  if (notice.fromDraft) {
    msg = previewMsg(lang, 'draftBanner');
  } else if (reason === 'starting') {
    msg = previewMsg(lang, 'startingBanner');
  } else if (reason === 'offline') {
    msg = previewMsg(lang, 'offline');
  } else {
    msg = previewMsg(lang, 'staticBanner');
  }
  const autoClearScript = (!notice.fromDraft && reason === 'starting' && slug)
    ? `<script>(function(){var n=0,t=setInterval(function(){n++;fetch('/preview/${slug}/__app__/health',{cache:'no-store'}).then(function(r){if(r.ok){clearInterval(t);var el=document.querySelector('[data-paf-static-banner]');if(el)el.remove();}}).catch(function(){});if(n>=8)clearInterval(t);},1000);})();</script>`
    : '';
  const bar = `<div data-paf-static-banner="1" style="position:fixed;left:12px;bottom:12px;z-index:2147483645;background:rgba(15,23,42,.88);color:#f8fafc;padding:7px 12px;border-radius:10px;font:500 12px/1.35 system-ui,-apple-system,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.22);display:flex;align-items:center;gap:8px;max-width:calc(100vw - 24px)"><span>${escapeHtml(msg)}</span><button type="button" onclick="this.parentElement.remove()" style="background:transparent;border:0;color:#cbd5e1;cursor:pointer;font-size:14px;padding:0 2px" aria-label="Close">×</button></div>${autoClearScript}`;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${bar}</body>`);
  return `${html}${bar}`;
}

function serveProjectFile(sourceDir, targetPath, res, slug, { headOnly = false, staticNotice = null } = {}) {
  const candidate = findProjectAsset(sourceDir, targetPath);
  if (!candidate) return false;
  try {
    let data = fs.readFileSync(candidate);
    const type = MIME[path.extname(candidate).toLowerCase()] || 'application/octet-stream';
    if (type.includes('text/html') && slug) {
      let html = injectPreviewBridge(data.toString('utf8'), slug);
      if (staticNotice) html = injectStaticFallbackBanner(html, staticNotice);
      data = Buffer.from(html, 'utf8');
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
      'Expires': '0',
    });
    res.end(headOnly ? undefined : data);
    return true;
  } catch {
    return false;
  }
}

function proxy(req, res, hostname, port, targetPath, project) {
  return new Promise((resolve) => {
    const headers = { host: `${hostname}:${port}`, 'accept-encoding': 'identity' };
    const isWriteMethod = req.method !== 'GET' && req.method !== 'HEAD';
    const hasTransferEncoding = Boolean(req.headers?.['transfer-encoding']);
    for (const [k, v] of Object.entries(req.headers || {})) {
      const key = k.toLowerCase();
      if (['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'accept-encoding', 'if-none-match', 'if-modified-since'].includes(key)) continue;
      if (key === 'content-length' && (!isWriteMethod || hasTransferEncoding)) continue;
      headers[k] = v;
    }
    const incoming = http.request({
      hostname,
      port,
      path: targetPath || '/',
      method: req.method,
      headers,
      timeout: 60000,
      agent: false, // loopback: no pooled sockets left behind when an app stops
    }, (up) => {
      const status = up.statusCode || 502;
      const hop = {};
      for (const [k, v] of Object.entries(up.headers || {})) {
        const lower = k.toLowerCase();
        if ([
          'connection',
          'keep-alive',
          'x-frame-options',
          'content-security-policy',
          'content-security-policy-report-only',
          'cross-origin-opener-policy',
          'cross-origin-resource-policy',
          'cross-origin-embedder-policy',
        ].includes(lower)) continue;
        hop[k] = v;
      }
      try { res.removeHeader?.('X-Frame-Options'); } catch {}
      if (hop.location && typeof hop.location === 'string' && hop.location.startsWith('/') && !hop.location.startsWith('//') && !hop.location.startsWith('/preview/') && project?.slug) {
        hop.location = `${previewAssetPrefix(project.slug)}${hop.location}`;
      }
      const ctype = String(hop['content-type'] || hop['Content-Type'] || '').toLowerCase();
      const slug = project?.slug;
      const isHtml = ctype.includes('text/html');
      const isJs = ctype.includes('javascript') || ctype.includes('ecmascript');
      const isCss = ctype.includes('text/css');
      const isJson = ctype.includes('application/json') || ctype.includes('+json');
      for (const k of Object.keys(hop)) {
        if (['cache-control', 'pragma', 'expires', 'etag', 'last-modified'].includes(k.toLowerCase())) {
          delete hop[k];
        }
      }
      hop['cache-control'] = 'no-store';
      hop['pragma'] = 'no-cache';
      hop['expires'] = '0';
      if (slug && (isHtml || isJs || isCss)) {
        const chunks = [];
        up.on('data', (c) => chunks.push(c));
        up.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            const out = isHtml
              ? injectPreviewBridge(raw, slug)
              : isJs
                ? rewriteModuleRootUrls(raw, slug)
                : rewriteCssRootUrls(raw, slug);
            delete hop['content-length'];
            res.writeHead(status, hop);
            res.end(out);
            resolve({ ok: true, status });
          } catch {
            resolve({ ok: false, status });
          }
        });
        return;
      }
      try {
        res.writeHead(status, hop);
        up.pipe(res);
        up.on('error', () => {
          if (res.headersSent) { try { res.end(); } catch {} resolve({ ok: true, status }); }
          else resolve({ ok: false, status });
        });
        up.on('end', () => resolve({ ok: true, status }));
      } catch {
        resolve({ ok: false, status });
      }
    });
    incoming.on('timeout', () => incoming.destroy());
    incoming.on('error', () => {
      if (res.headersSent) { try { res.end(); } catch { /* */ } resolve({ ok: true, status: 0 }); return; }
      resolve({ ok: false, status: 0 });
    });
    if (req.method === 'GET' || req.method === 'HEAD') incoming.end();
    else req.pipe(incoming);
  });
}

function builderHome(project) {
  const id = encodeURIComponent(project?.id || '');
  return id ? `/?p=${id}` : '/';
}

function statusPage(project, { state = 'stopped', lang = 'en', summary = '' } = {}) {
  const isVi = lang === 'vi';
  const copy = {
    empty: {
      icon: '📄',
      title: isVi ? 'Chưa có file' : 'No app files yet',
      body: isVi
        ? 'Ứng dụng này chưa tạo xong file nào. Hãy bấm “Chạy lại” hoặc quay lại trò chuyện để tạo app.'
        : 'App is not running yet because there are no files. Go back to chat to finish creating it.',
    },
    starting: {
      icon: '⏳',
      title: isVi ? 'App đang khởi động' : 'App is starting',
      body: isVi
        ? 'Vui lòng chờ vài giây rồi bấm “Chạy lại” để mở giao diện.'
        : 'Please wait a moment and tap “Try again” to open the app.',
    },
    crashed: {
      icon: '⚠️',
      title: isVi ? 'App bị lỗi khi chạy' : 'App stopped due to an error',
      body: isVi
        ? 'Ứng dụng gặp trục trặc khi khởi động. Bạn có thể bấm “Tự sửa lỗi” để hệ thống sửa giúp.'
        : 'The app encountered an issue while starting. Tap “Auto-fix” to repair it.',
    },
    stopped: {
      icon: '⏸️',
      title: isVi ? 'App chưa chạy' : 'App is not running',
      body: isVi
        ? 'Hãy bấm “Chạy lại” để khởi động ứng dụng.'
        : 'Tap “Try again” to start the app preview.',
    },
  }[state] || (isVi
    ? { icon: '⚠️', title: 'App bị lỗi khi chạy', body: 'Hãy bấm “Chạy lại” hoặc “Tự sửa lỗi”.' }
    : { icon: '⚠️', title: 'App is not running', body: 'Tap “Try again” or “Auto-fix”.' });

  return page(copy.title, copy.body, project, { lang, state, icon: copy.icon, summary });
}

function page(title, body, project, { lang = 'en', icon = 'ℹ️', summary = '' } = {}) {
  const isVi = lang === 'vi';
  const id = encodeURIComponent(project?.id || '');
  const home = builderHome(project);
  const runUrl = id ? `/?p=${id}&action=run` : '/';
  const fixUrl = id ? `/?p=${id}&action=autofix` : '/';
  const fixLabel = isVi ? 'Tự sửa lỗi' : 'Auto-fix';
  const retryLabel = isVi ? 'Chạy lại' : 'Try again';
  const backLabel = isVi ? '← Quay lại trò chuyện' : '← Back to App Builder';
  const summaryLabel = isVi ? 'Tóm tắt lỗi:' : 'Error summary:';
  const logBlock = summary
    ? `<div class="log"><div class="log-title">${escapeHtml(summaryLabel)}</div><pre>${escapeHtml(summary)}</pre></div>`
    : '';
  const actionButtons = project
    ? `<div class="actions">
        <button type="button" class="btn primary" data-action="autofix" data-url="${fixUrl}">${escapeHtml(fixLabel)}</button>
        <button type="button" class="btn secondary" data-action="run" data-url="${runUrl}">${escapeHtml(retryLabel)}</button>
      </div>`
    : '';
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;color:#0f172a;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:20px;padding:32px;box-shadow:0 8px 30px rgba(15,23,42,.06);text-align:center}
.icon{font-size:44px;line-height:1;margin-bottom:14px}
h1{font-size:26px;line-height:1.25;margin:0 0 12px;color:#0f172a}
p.desc{font-size:17px;line-height:1.55;margin:0 0 22px;color:#334155}
.log{text-align:left;background:#f1f5f9;border:1px solid #cbd5e1;border-radius:14px;padding:14px 16px;margin:0 0 22px}
.log-title{font-size:14px;font-weight:700;color:#475569;margin-bottom:6px}
.log pre{margin:0;font:14px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word;color:#0f172a}
.actions{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-bottom:18px}
.btn{min-height:48px;padding:12px 22px;border-radius:12px;font-size:17px;font-weight:700;border:0;cursor:pointer}
.btn.primary{background:#2563eb;color:#ffffff}
.btn.primary:hover{background:#1d4ed8}
.btn.secondary{background:#e2e8f0;color:#0f172a}
.btn.secondary:hover{background:#cbd5e1}
a.back{color:#2563eb;text-decoration:none;font-size:16px;font-weight:600}
</style>
</head><body><main class="card"><div class="icon">${icon}</div><h1>${escapeHtml(title)}</h1><p class="desc">${body}</p>${logBlock}${actionButtons}<p><a class="back" href="${home}">${escapeHtml(backLabel)}</a></p></main>
<script>
document.querySelectorAll('[data-action]').forEach(function(btn){
  btn.addEventListener('click', function(){
    var action = btn.getAttribute('data-action');
    var url = btn.getAttribute('data-url');
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'paf-preview-action', action: action, projectId: ${JSON.stringify(project?.id || '')}, url: url }, window.location.origin);
    } else if (url) {
      window.location.href = url;
    }
  });
});
</script>
</body></html>`;
}

function safeHtml(res, status, html, headOnly = false) {
  if (res.headersSent) {
    try { res.end(); } catch {}
    return;
  }
  const buf = Buffer.from(String(html || ''), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  });
  res.end(headOnly ? undefined : buf);
}

export function previewPath(slug) {
  return `/preview/${encodeURIComponent(slug)}/`;
}

export function resolvePreviewUpstream(runtime = {}) {
  const host = String(runtime.proxyHost || runtime.containerIp || '127.0.0.1');
  const port = Number(runtime.proxyPort || runtime.hostPort);
  if (!Number.isFinite(port) || port <= 0) return null;
  const builderPort = Number(process.env.PORT || 3000);
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (loopback && port === builderPort) return null;
  return { host, port };
}


/**
 * WebSocket / HMR passthrough.
 *  - /preview/<slug>/__app__/<path>  → upstream <path>
 *  - Vite's HMR client connects to "/" with the "vite-hmr" subprotocol: when exactly one
 *    Vite preview is live it is routed there (no ambiguity), otherwise it is refused.
 */
export function createPreviewUpgradeHandler() {
  return function onUpgrade(req, socket, head) {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const m = url.pathname.match(/^\/preview\/([^/]+)\/__app__(\/.*)?$/);
      let upstreamUrl = null;
      let targetPath = '/';
      if (m) {
        upstreamUrl = resolveUpstream(decodeURIComponent(m[1]));
        targetPath = (m[2] || '/') + url.search;
      } else if (/vite-hmr/i.test(String(req.headers['sec-websocket-protocol'] || ''))) {
        const vite = listPreviewSessions().filter((x) => x.upstream);
        if (vite.length === 1) { upstreamUrl = vite[0].upstream; targetPath = url.pathname + url.search; }
      }
      if (!upstreamUrl) { socket.destroy(); return; }
      const u = new URL(upstreamUrl);
      const upstream = net.connect(Number(u.port), u.hostname, () => {
        const lines = [`${req.method} ${targetPath} HTTP/1.1`];
        for (const [k, v] of Object.entries(req.headers)) {
          lines.push(`${k}: ${String(k).toLowerCase() === 'host' ? `${u.hostname}:${u.port}` : (Array.isArray(v) ? v.join(', ') : v)}`);
        }
        upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head?.length) upstream.write(head);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      const close = () => { try { socket.destroy(); } catch { /* */ } try { upstream.destroy(); } catch { /* */ } };
      upstream.on('error', close);
      socket.on('error', close);
      socket.on('close', close);
    } catch {
      try { socket.destroy(); } catch { /* */ }
    }
  };
}
