/* Agent module v1.41 — live diff stream + UI annotator. Self-contained, no dependencies, additive:
   it never touches existing DOM except to append its own widgets and (on request) add a note to the chat composer. */
(function () {
  'use strict';
  if (window.__agentModuleLoaded) return;
  window.__agentModuleLoaded = true;

  var T = {
    en: { title: 'Live changes', annotate: 'Point at something to change', empty: 'No edits yet. Changes appear here as the builder writes them.', created: 'new', clear: 'Clear', close: 'Close', note: 'What should change here?', add: 'Add to message', cancel: 'Cancel', added: 'Added to your message', hint: 'Click the element you mean · Esc to stop' },
    vi: { title: 'Thay đổi trực tiếp', annotate: 'Chỉ vào chỗ cần sửa', empty: 'Chưa có chỉnh sửa. Thay đổi sẽ hiện ở đây khi Builder ghi file.', created: 'mới', clear: 'Xóa', close: 'Đóng', note: 'Cần đổi gì ở đây?', add: 'Thêm vào tin nhắn', cancel: 'Hủy', added: 'Đã thêm vào tin nhắn', hint: 'Bấm vào phần bạn muốn · Esc để dừng' },
    id: { title: 'Perubahan langsung', annotate: 'Tunjuk bagian yang diubah', empty: 'Belum ada perubahan. Perubahan muncul di sini saat Builder menulis.', created: 'baru', clear: 'Hapus', close: 'Tutup', note: 'Apa yang perlu diubah di sini?', add: 'Tambah ke pesan', cancel: 'Batal', added: 'Ditambahkan ke pesan', hint: 'Klik elemen yang dimaksud · Esc untuk berhenti' },
    fil: { title: 'Mga live na pagbabago', annotate: 'Ituro ang babaguhin', empty: 'Wala pang pagbabago. Lalabas dito habang sinusulat ng Builder.', created: 'bago', clear: 'Burahin', close: 'Isara', note: 'Ano ang dapat baguhin dito?', add: 'Idagdag sa mensahe', cancel: 'Kanselahin', added: 'Naidagdag sa mensahe', hint: 'I-click ang elemento · Esc para tumigil' },
    es: { title: 'Cambios en vivo', annotate: 'Señala qué cambiar', empty: 'Aún no hay cambios. Aparecerán aquí mientras el Builder escribe.', created: 'nuevo', clear: 'Borrar', close: 'Cerrar', note: '¿Qué debe cambiar aquí?', add: 'Añadir al mensaje', cancel: 'Cancelar', added: 'Añadido a tu mensaje', hint: 'Haz clic en el elemento · Esc para salir' },
    'pt-BR': { title: 'Mudanças ao vivo', annotate: 'Aponte o que mudar', empty: 'Nenhuma edição ainda. As mudanças aparecem aqui conforme o Builder escreve.', created: 'novo', clear: 'Limpar', close: 'Fechar', note: 'O que deve mudar aqui?', add: 'Adicionar à mensagem', cancel: 'Cancelar', added: 'Adicionado à mensagem', hint: 'Clique no elemento · Esc para sair' },
    hi: { title: 'लाइव बदलाव', annotate: 'बदलने की जगह चुनें', empty: 'अभी कोई बदलाव नहीं। Builder के लिखते ही यहाँ दिखेंगे।', created: 'नया', clear: 'साफ़ करें', close: 'बंद करें', note: 'यहाँ क्या बदलना है?', add: 'संदेश में जोड़ें', cancel: 'रद्द करें', added: 'संदेश में जोड़ा गया', hint: 'तत्व पर क्लिक करें · रोकने के लिए Esc' },
    ar: { title: 'التغييرات المباشرة', annotate: 'أشِر إلى ما تريد تغييره', empty: 'لا توجد تعديلات بعد. ستظهر هنا أثناء كتابة Builder.', created: 'جديد', clear: 'مسح', close: 'إغلاق', note: 'ما الذي يجب تغييره هنا؟', add: 'أضف إلى الرسالة', cancel: 'إلغاء', added: 'تمت الإضافة إلى رسالتك', hint: 'انقر على العنصر · Esc للإيقاف' },
    tr: { title: 'Canlı değişiklikler', annotate: 'Değişecek yeri göster', empty: 'Henüz düzenleme yok. Builder yazdıkça burada görünür.', created: 'yeni', clear: 'Temizle', close: 'Kapat', note: 'Burada ne değişmeli?', add: 'Mesaja ekle', cancel: 'İptal', added: 'Mesajına eklendi', hint: 'Öğeye tıkla · Durdurmak için Esc' },
    zh: { title: '实时改动', annotate: '指出要修改的地方', empty: '还没有改动。Builder 写入文件时会显示在这里。', created: '新', clear: '清除', close: '关闭', note: '这里需要改什么？', add: '加入消息', cancel: '取消', added: '已加入你的消息', hint: '点击目标元素 · 按 Esc 退出' },
    ja: { title: 'ライブ変更', annotate: '変更したい箇所を指す', empty: '変更はまだありません。Builder が書き込むとここに表示されます。', created: '新規', clear: 'クリア', close: '閉じる', note: 'ここをどう変えますか？', add: 'メッセージに追加', cancel: 'キャンセル', added: 'メッセージに追加しました', hint: '対象をクリック · Esc で終了' },
    ko: { title: '실시간 변경', annotate: '바꿀 곳을 가리키기', empty: '아직 변경이 없습니다. Builder가 쓰는 대로 여기에 표시됩니다.', created: '새 파일', clear: '지우기', close: '닫기', note: '여기를 어떻게 바꿀까요?', add: '메시지에 추가', cancel: '취소', added: '메시지에 추가됨', hint: '요소를 클릭 · Esc로 종료' },
    fr: { title: 'Modifications en direct', annotate: 'Désigner ce qu’il faut changer', empty: 'Aucune modification. Elles apparaissent ici pendant l’écriture.', created: 'nouveau', clear: 'Effacer', close: 'Fermer', note: 'Que faut-il changer ici ?', add: 'Ajouter au message', cancel: 'Annuler', added: 'Ajouté à votre message', hint: 'Cliquez sur l’élément · Échap pour arrêter' },
    de: { title: 'Live-Änderungen', annotate: 'Auf die Änderung zeigen', empty: 'Noch keine Änderungen. Sie erscheinen hier, während der Builder schreibt.', created: 'neu', clear: 'Leeren', close: 'Schließen', note: 'Was soll sich hier ändern?', add: 'Zur Nachricht hinzufügen', cancel: 'Abbrechen', added: 'Zur Nachricht hinzugefügt', hint: 'Element anklicken · Esc zum Beenden' }
  };
  function locale() {
    var cands = [window.__BUILDER_LOCALE__, document.documentElement.getAttribute('lang'), (function () { try { return localStorage.getItem('locale') || localStorage.getItem('uiLocale'); } catch (e) { return ''; } })(), navigator.language];
    for (var i = 0; i < cands.length; i++) {
      var c = String(cands[i] || ''); if (!c) continue;
      if (T[c]) return c; var b = c.split('-')[0]; if (c.toLowerCase() === 'pt-br') return 'pt-BR'; if (T[b]) return b;
    }
    return 'en';
  }
  function t(k) { var L = T[locale()] || T.en; return L[k] || T.en[k] || k; }

  var css = '' +
    '#agm-btn,#agm-ann{position:fixed;left:14px;z-index:2147483000;width:42px;height:42px;border-radius:50%;border:1px solid rgba(255,255,255,.18);background:#1d2230;color:#e8eef6;font:600 16px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.35)}' +
    '#agm-btn{bottom:118px}#agm-ann{bottom:166px}#agm-btn:hover,#agm-ann:hover{background:#2a3146}#agm-ann.on{background:#5b4dff}' +
    '#agm-badge{position:absolute;top:-4px;right:-4px;min-width:18px;height:18px;border-radius:9px;background:#ff5d5d;color:#fff;font:700 11px/18px system-ui;text-align:center;padding:0 4px;display:none}' +
    '#agm-panel{position:fixed;left:14px;bottom:214px;z-index:2147483000;width:min(460px,calc(100vw - 28px));max-height:52vh;display:none;flex-direction:column;background:#141824;color:#e8eef6;border:1px solid rgba(255,255,255,.14);border-radius:14px;box-shadow:0 10px 34px rgba(0,0,0,.5);font:13px system-ui,sans-serif}' +
    '#agm-panel.open{display:flex}#agm-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.1)}' +
    '#agm-head b{flex:1;font-size:14px}#agm-head button{background:transparent;color:#9fb0c8;border:0;cursor:pointer;font:inherit}' +
    '#agm-list{overflow:auto;padding:8px 10px;display:flex;flex-direction:column;gap:8px}.agm-empty{color:#8fa0b8;padding:14px 4px}' +
    '.agm-card{border:1px solid rgba(255,255,255,.1);border-radius:10px;background:#1a2030;overflow:hidden}' +
    '.agm-card>summary{cursor:pointer;padding:8px 10px;display:flex;gap:8px;align-items:center;list-style:none}.agm-card>summary::-webkit-details-marker{display:none}' +
    '.agm-path{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,monospace;font-size:12px}' +
    '.agm-add{color:#52d273;font-weight:700}.agm-del{color:#ff7a7a;font-weight:700}.agm-new{background:#5b4dff;color:#fff;border-radius:6px;padding:1px 6px;font-size:11px}' +
    '.agm-diff{margin:0;padding:8px 10px;max-height:240px;overflow:auto;background:#0f131d;font:12px/1.45 ui-monospace,monospace;white-space:pre}' +
    '.agm-diff .p{color:#52d273;background:rgba(82,210,115,.10)}.agm-diff .m{color:#ff7a7a;background:rgba(255,122,122,.10)}.agm-diff .h{color:#8fa0b8}' +
    '#agm-hl{position:fixed;z-index:2147482999;pointer-events:none;border:2px solid #5b4dff;background:rgba(91,77,255,.15);border-radius:4px;display:none}' +
    '#agm-hint{position:fixed;left:50%;top:12px;transform:translateX(-50%);z-index:2147483001;background:#5b4dff;color:#fff;border-radius:20px;padding:6px 14px;font:13px system-ui;display:none}' +
    '#agm-pop{position:fixed;z-index:2147483002;width:min(320px,calc(100vw - 24px));background:#141824;color:#e8eef6;border:1px solid rgba(255,255,255,.2);border-radius:12px;padding:10px;display:none;font:13px system-ui;box-shadow:0 10px 30px rgba(0,0,0,.5)}' +
    '#agm-pop textarea{width:100%;box-sizing:border-box;min-height:64px;margin:6px 0;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:#0f131d;color:inherit;padding:6px;font:inherit}' +
    '#agm-pop .row{display:flex;gap:8px;justify-content:flex-end}#agm-pop button{border-radius:8px;border:0;padding:6px 12px;font:inherit;cursor:pointer}' +
    '#agm-pop .ok{background:#5b4dff;color:#fff}#agm-pop .no{background:#2a3146;color:#e8eef6}#agm-pop code{display:block;color:#9fb0c8;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '#agm-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483003;background:#1d2230;color:#e8eef6;border-radius:10px;padding:8px 14px;font:13px system-ui;display:none}' +
    '@media (prefers-reduced-motion:no-preference){#agm-panel,#agm-pop{transition:opacity .15s}}';

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    for (var k in (attrs || {})) { if (k === 'text') n.textContent = attrs[k]; else if (k === 'class') n.className = attrs[k]; else n.setAttribute(k, attrs[k]); }
    (kids || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }

  function mount() {
    var style = el('style'); style.textContent = css; document.head.appendChild(style);
    var rtl = /^(ar|he|fa|ur)/.test(locale());
    var badge = el('span', { id: 'agm-badge' });
    var btn = el('button', { id: 'agm-btn', type: 'button', title: t('title'), 'aria-label': t('title'), text: 'Δ' }, [badge]);
    var ann = el('button', { id: 'agm-ann', type: 'button', title: t('annotate'), 'aria-label': t('annotate'), text: '✎' });
    var list = el('div', { id: 'agm-list' });
    var clearBtn = el('button', { type: 'button', text: t('clear') });
    var closeBtn = el('button', { type: 'button', text: '✕', 'aria-label': t('close') });
    var panel = el('div', { id: 'agm-panel', role: 'dialog', 'aria-label': t('title'), dir: rtl ? 'rtl' : 'ltr' }, [el('div', { id: 'agm-head' }, [el('b', { text: t('title') }), clearBtn, closeBtn]), list]);
    var hl = el('div', { id: 'agm-hl' });
    var hint = el('div', { id: 'agm-hint', text: t('hint') });
    var toast = el('div', { id: 'agm-toast' });
    var note = el('textarea', { placeholder: t('note') });
    var sel = el('code');
    var okB = el('button', { class: 'ok', type: 'button', text: t('add') });
    var noB = el('button', { class: 'no', type: 'button', text: t('cancel') });
    var pop = el('div', { id: 'agm-pop', dir: rtl ? 'rtl' : 'ltr' }, [sel, note, el('div', { class: 'row' }, [noB, okB])]);
    [btn, ann, panel, hl, hint, toast, pop].forEach(function (n) { document.body.appendChild(n); });

    var unread = 0, lastId = 0, opened = false;
    function setBadge() { badge.style.display = unread ? 'block' : 'none'; badge.textContent = unread > 99 ? '99+' : String(unread); }
    function emptyState() { list.textContent = ''; list.appendChild(el('div', { class: 'agm-empty', text: t('empty') })); }
    emptyState();

    function renderDiff(text) {
      var pre = el('pre', { class: 'agm-diff' });
      String(text || '').split('\n').forEach(function (line, i, arr) {
        var cls = line.charAt(0) === '+' && line.indexOf('+++') !== 0 ? 'p' : line.charAt(0) === '-' && line.indexOf('---') !== 0 ? 'm' : line.indexOf('@@') === 0 || line.indexOf('+++') === 0 || line.indexOf('---') === 0 ? 'h' : '';
        pre.appendChild(el('span', cls ? { class: cls, text: line } : { text: line }));
        if (i < arr.length - 1) pre.appendChild(document.createTextNode('\n'));
      });
      return pre;
    }
    function addDiff(ev) {
      if (!ev || ev.id <= lastId) return; lastId = ev.id;
      if (list.firstChild && list.firstChild.className === 'agm-empty') list.textContent = '';
      var sum = el('summary', null, [el('span', { class: 'agm-path', text: ev.path, title: ev.path })]);
      if (ev.created) sum.appendChild(el('span', { class: 'agm-new', text: t('created') }));
      sum.appendChild(el('span', { class: 'agm-add', text: '+' + ev.added }));
      sum.appendChild(el('span', { class: 'agm-del', text: '−' + ev.removed }));
      var card = el('details', { class: 'agm-card' }, [sum, renderDiff(ev.diff)]);
      list.insertBefore(card, list.firstChild);
      while (list.children.length > 60) list.removeChild(list.lastChild);
      if (!panel.classList.contains('open')) { unread += 1; setBadge(); }
      if (!opened) { opened = true; panel.classList.add('open'); unread = 0; setBadge(); }
    }
    btn.addEventListener('click', function () { panel.classList.toggle('open'); if (panel.classList.contains('open')) { unread = 0; setBadge(); } });
    closeBtn.addEventListener('click', function () { panel.classList.remove('open'); });
    clearBtn.addEventListener('click', emptyState);

    // --- realtime: SSE first, polling fallback ---
    var pollTimer = null;
    function poll() {
      fetch('/api/agent/diffs?since=' + lastId).then(function (r) { return r.ok ? r.json() : { diffs: [] }; }).then(function (j) { (j.diffs || []).forEach(addDiff); }).catch(function () {});
    }
    function startPolling() { if (!pollTimer) pollTimer = setInterval(function () { if (!document.hidden) poll(); }, 2000); }
    try {
      var es = new EventSource('/api/agent/diffs/stream?since=' + lastId);
      es.addEventListener('diff', function (m) { try { addDiff(JSON.parse(m.data)); } catch (e) {} });
      es.onerror = function () { startPolling(); };
    } catch (e) { startPolling(); }

    // --- annotator ---
    var annotating = false, target = null, targetDoc = null, frameOffset = { x: 0, y: 0 };
    function cssPath(node) {
      var parts = [];
      while (node && node.nodeType === 1 && parts.length < 4) {
        var s = node.nodeName.toLowerCase();
        if (node.id) { parts.unshift(s + '#' + node.id); break; }
        var tid = node.getAttribute && (node.getAttribute('data-testid') || node.getAttribute('aria-label'));
        if (tid) { parts.unshift(s + '[' + (node.getAttribute('data-testid') ? 'data-testid' : 'aria-label') + '="' + String(tid).slice(0, 40) + '"]'); break; }
        var sib = node, n = 1; while ((sib = sib.previousElementSibling)) { if (sib.nodeName === node.nodeName) n += 1; }
        parts.unshift(s + (n > 1 ? ':nth-of-type(' + n + ')' : ''));
        node = node.parentElement;
      }
      return parts.join(' > ');
    }
    function isOurs(n) { return n && n.closest && n.closest('#agm-btn,#agm-ann,#agm-panel,#agm-pop,#agm-hint,#agm-toast,#agm-hl'); }
    function move(e) {
      var n = e.target; if (isOurs(n) || !n.getBoundingClientRect) return;
      target = n; targetDoc = n.ownerDocument;
      var r = n.getBoundingClientRect();
      hl.style.display = 'block'; hl.style.left = r.left + frameOffset.x + 'px'; hl.style.top = r.top + frameOffset.y + 'px'; hl.style.width = r.width + 'px'; hl.style.height = r.height + 'px';
    }
    function click(e) {
      if (!annotating || isOurs(e.target)) return;
      e.preventDefault(); e.stopPropagation();
      target = e.target; targetDoc = e.target.ownerDocument;
      var r = target.getBoundingClientRect();
      var where = targetDoc === document ? location.pathname : (function () { try { return targetDoc.location.pathname; } catch (x) { return 'preview'; } })();
      sel.textContent = cssPath(target);
      pop.dataset.where = where; pop.dataset.text = (target.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      pop.style.display = 'block';
      var x = Math.min(window.innerWidth - 332, Math.max(8, r.left + frameOffset.x)), y = Math.min(window.innerHeight - 190, r.bottom + frameOffset.y + 8);
      pop.style.left = x + 'px'; pop.style.top = Math.max(8, y) + 'px';
      note.value = ''; note.focus();
    }
    function frames() { return Array.prototype.slice.call(document.querySelectorAll('iframe')).map(function (f) { try { return f.contentDocument ? { f: f, d: f.contentDocument } : null; } catch (e) { return null; } }).filter(Boolean); }
    function listen(doc, offsetFn, on) {
      var m = function (e) { var o = offsetFn(); frameOffset = o; move(e); };
      var c = function (e) { frameOffset = offsetFn(); click(e); };
      var m2 = on ? 'addEventListener' : 'removeEventListener';
      doc[m2]('mousemove', m, true); doc[m2]('click', c, true);
      return { m: m, c: c };
    }
    var bound = [];
    function setAnnotate(on) {
      annotating = on; ann.classList.toggle('on', on); hint.style.display = on ? 'block' : 'none';
      bound.forEach(function (b) { b.doc.removeEventListener('mousemove', b.m, true); b.doc.removeEventListener('click', b.c, true); }); bound = [];
      if (!on) { hl.style.display = 'none'; pop.style.display = 'none'; return; }
      var zero = function () { return { x: 0, y: 0 }; };
      var h = listen(document, zero, true); bound.push({ doc: document, m: h.m, c: h.c });
      frames().forEach(function (fr) {
        var off = function () { var r = fr.f.getBoundingClientRect(); return { x: r.left, y: r.top }; };
        var hh = listen(fr.d, off, true); bound.push({ doc: fr.d, m: hh.m, c: hh.c });
      });
    }
    ann.addEventListener('click', function () { setAnnotate(!annotating); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && annotating) setAnnotate(false); });
    noB.addEventListener('click', function () { pop.style.display = 'none'; });
    function composer() {
      var tas = Array.prototype.slice.call(document.querySelectorAll('textarea')).filter(function (x) { return !isOurs(x) && x.offsetParent !== null; });
      return tas.length ? tas[tas.length - 1] : null;
    }
    function say(msg) { toast.textContent = msg; toast.style.display = 'block'; setTimeout(function () { toast.style.display = 'none'; }, 2200); }
    okB.addEventListener('click', function () {
      var line = '[UI] ' + (pop.dataset.where || '') + ' → ' + sel.textContent + (pop.dataset.text ? ' "' + pop.dataset.text + '"' : '') + ' — ' + note.value.trim();
      var c = composer();
      if (c) { c.value = (c.value ? c.value.replace(/\s*$/, '\n') : '') + line; c.dispatchEvent(new Event('input', { bubbles: true })); c.focus(); say(t('added')); }
      else if (navigator.clipboard) { navigator.clipboard.writeText(line).then(function () { say(t('added')); }); }
      pop.style.display = 'none'; setAnnotate(false);
    });
    window.__agentModule = { addDiff: addDiff, setAnnotate: setAnnotate, cssPath: cssPath };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
