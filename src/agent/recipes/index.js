import fs from 'node:fs/promises';
import path from 'node:path';

const MARKER_THEME_CSS = '/* PAF_RECIPE_THEME_START */';
const MARKER_THEME_CSS_END = '/* PAF_RECIPE_THEME_END */';
const MARKER_FONT_CSS = '/* PAF_RECIPE_FONT_START */';
const MARKER_FONT_CSS_END = '/* PAF_RECIPE_FONT_END */';
const MARKER_I18N_CSS = '/* PAF_RECIPE_I18N_START */';
const MARKER_I18N_CSS_END = '/* PAF_RECIPE_I18N_END */';
const MARKER_THEME_JS = '<!-- PAF_RECIPE_THEME_JS_START -->';
const MARKER_THEME_JS_END = '<!-- PAF_RECIPE_THEME_JS_END -->';
const MARKER_I18N_JS = '<!-- PAF_RECIPE_I18N_JS_START -->';
const MARKER_I18N_JS_END = '<!-- PAF_RECIPE_I18N_JS_END -->';

async function readIfExists(absPath) {
  try { return await fs.readFile(absPath, 'utf8'); } catch { return null; }
}

function replaceBlock(source, startMarker, endMarker, block) {
  const re = new RegExp(`${startMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${endMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm');
  if (re.test(source)) return source.replace(re, block);
  return null;
}

async function resolveFrontendFiles(sourceDir) {
  const candidates = [
    { html: 'public/index.html', css: 'public/styles.css', altCss: 'public/style.css' },
    { html: 'index.html', css: 'styles.css', altCss: 'style.css' },
  ];
  for (const c of candidates) {
    const htmlAbs = path.join(sourceDir, c.html);
    const html = await readIfExists(htmlAbs);
    if (html != null) {
      let cssRel = c.css;
      let css = await readIfExists(path.join(sourceDir, c.css));
      if (css == null) {
        const alt = await readIfExists(path.join(sourceDir, c.altCss));
        if (alt != null) {
          cssRel = c.altCss;
          css = alt;
        }
      }
      return { htmlRel: c.html, htmlAbs, html, cssRel, cssAbs: path.join(sourceDir, cssRel), css };
    }
  }
  return null;
}

function ensureCssLinked(html, cssRel) {
  const cssFileName = path.basename(cssRel);
  if (new RegExp(`href\\s*=\\s*["'][^"']*${cssFileName.replace(/\./g, '\\.')}`, 'i').test(html)) return html;
  const linkTag = `  <link rel="stylesheet" href="./${cssFileName}">\n`;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${linkTag}</head>`);
  return `${linkTag}${html}`;
}

export async function applyThemeRecipe({ sourceDir, spec } = {}) {
  const fe = await resolveFrontendFiles(sourceDir);
  if (!fe) return { ok: false, applied: false, recipe: 'theme', reason: 'No index.html found' };
  const c = spec?.colorHint || { name: 'purple', primary: '#7c3aed', primaryHover: '#6d28d9', bg: '#f6f3ff', surface: '#ffffff', text: '#24143d', accent: '#a78bfa' };
  const applyImmediately = spec?.chosen?.mode === 'apply';
  const changedFiles = [];

  const cssBlock = [
    MARKER_THEME_CSS,
    `:root[data-theme="${c.name}"], body[data-theme="${c.name}"] {`,
    `  --paf-primary: ${c.primary};`,
    `  --paf-primary-hover: ${c.primaryHover};`,
    `  --paf-bg: ${c.bg};`,
    `  --paf-surface: ${c.surface};`,
    `  --paf-text: ${c.text};`,
    `  --paf-accent: ${c.accent};`,
    `  background-color: ${c.bg};`,
    `  color: ${c.text};`,
    `}`,
    `body[data-theme="${c.name}"] { background: ${c.bg} !important; color: ${c.text} !important; }`,
    `body[data-theme="${c.name}"] header, body[data-theme="${c.name}"] .card, body[data-theme="${c.name}"] main { border-color: ${c.accent} !important; }`,
    `body[data-theme="${c.name}"] button.primary, body[data-theme="${c.name}"] button[type="submit"], body[data-theme="${c.name}"] .btn-primary { background-color: ${c.primary} !important; border-color: ${c.primary} !important; color: #ffffff !important; }`,
    `body[data-theme="${c.name}"] button.primary:hover, body[data-theme="${c.name}"] button[type="submit"]:hover { background-color: ${c.primaryHover} !important; }`,
    `#paf-theme-toggle { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; border: 1px solid ${c.accent}; background: ${c.surface}; color: ${c.text}; font-size: 13px; font-weight: 600; cursor: pointer; margin-left: auto; }`,
    `#paf-theme-toggle:hover { background: ${c.primary}; color: #ffffff; }`,
    MARKER_THEME_CSS_END,
  ].join('\n');

  const prevCss = fe.css ?? '';
  const nextCss = replaceBlock(prevCss, MARKER_THEME_CSS, MARKER_THEME_CSS_END, cssBlock) ?? `${prevCss.trimEnd()}\n\n${cssBlock}\n`;
  if (nextCss !== prevCss || fe.css == null) {
    await fs.writeFile(fe.cssAbs, nextCss, 'utf8');
    changedFiles.push(fe.cssRel);
  }

  let nextHtml = ensureCssLinked(fe.html, fe.cssRel);
  const labelText = spec?.language?.toLowerCase?.().startsWith('vi') ? `Giao diện ${c.name === 'purple' ? 'Tím' : c.name}` : `${c.name.charAt(0).toUpperCase()}${c.name.slice(1)} theme`;
  const toggleSnippet = [
    MARKER_THEME_JS,
    `<script>`,
    `(function(){`,
    `  var KEY='paf_theme_choice';`,
    `  var THEME=${JSON.stringify(c.name)};`,
    `  var APPLY_DEFAULT=${applyImmediately ? 'true' : 'false'};`,
    `  function applyTheme(t){`,
    `    var active=t===THEME;`,
    `    if(active){document.documentElement.setAttribute('data-theme',THEME);if(document.body)document.body.setAttribute('data-theme',THEME);}`,
    `    else{document.documentElement.removeAttribute('data-theme');if(document.body)document.body.removeAttribute('data-theme');}`,
    `    var btn=document.getElementById('paf-theme-toggle');`,
    `    if(btn){btn.setAttribute('aria-pressed',active?'true':'false');btn.textContent=(active?'✓ ':'🎨 ')+${JSON.stringify(labelText)};}`,
    `  }`,
    `  function mount(){`,
    `    var saved=null;try{saved=localStorage.getItem(KEY);}catch(_){}`,
    `    var initial=saved||(APPLY_DEFAULT?THEME:'default');`,
    `    if(!document.getElementById('paf-theme-toggle')){`,
    `      var btn=document.createElement('button');btn.id='paf-theme-toggle';btn.type='button';btn.setAttribute('data-paf-theme-toggle','1');`,
    `      btn.addEventListener('click',function(){`,
    `        var next=document.documentElement.getAttribute('data-theme')===THEME?'default':THEME;`,
    `        try{localStorage.setItem(KEY,next);}catch(_){}`,
    `        applyTheme(next);`,
    `      });`,
    `      var host=document.querySelector('header, nav, .header, .topbar, [role="banner"]')||document.body;`,
    `      if(host)host.appendChild(btn);`,
    `    }`,
    `    applyTheme(initial);`,
    `  }`,
    `  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();`,
    `})();`,
    `</script>`,
    MARKER_THEME_JS_END,
  ].join('\n');

  const replacedHtml = replaceBlock(nextHtml, MARKER_THEME_JS, MARKER_THEME_JS_END, toggleSnippet);
  if (replacedHtml != null) {
    nextHtml = replacedHtml;
  } else if (/<\/body>/i.test(nextHtml)) {
    nextHtml = nextHtml.replace(/<\/body>/i, `${toggleSnippet}\n</body>`);
  } else {
    nextHtml = `${nextHtml}\n${toggleSnippet}\n`;
  }

  if (nextHtml !== fe.html) {
    await fs.writeFile(fe.htmlAbs, nextHtml, 'utf8');
    changedFiles.push(fe.htmlRel);
  }

  return {
    ok: changedFiles.length > 0,
    applied: changedFiles.length > 0,
    recipe: 'theme',
    changedFiles,
    summary: `Applied deterministic ${c.name} theme recipe (${changedFiles.join(', ')}) with saved switcher #paf-theme-toggle.`,
    returnReport: { changedFiles, assumptions: [applyImmediately ? 'Applied theme immediately' : 'Added toggle button defaulting to light until clicked'], unverified: [] },
  };
}

export async function applyFontRecipe({ sourceDir, spec, selectedElement = null } = {}) {
  const fe = await resolveFrontendFiles(sourceDir);
  if (!fe) return { ok: false, applied: false, recipe: 'font', reason: 'No index.html found' };
  const font = spec?.fontHint || { style: 'calligraphy', family: '"Palatino Linotype", "Book Antiqua", Georgia, "Times New Roman", serif', italic: true, letterSpacing: '0.02em' };
  const rawSelector = String(selectedElement?.selector || spec?.chosen?.selector || 'h1').trim();
  const safeSelector = rawSelector && !/[{};<>]/.test(rawSelector) ? rawSelector : 'h1';
  const changedFiles = [];

  const cssBlock = [
    MARKER_FONT_CSS,
    `${safeSelector} {`,
    `  font-family: ${font.family} !important;`,
    font.italic ? `  font-style: italic !important;` : `  font-style: normal !important;`,
    font.letterSpacing && font.letterSpacing !== '0' ? `  letter-spacing: ${font.letterSpacing} !important;` : '',
    `}`,
    MARKER_FONT_CSS_END,
  ].filter(Boolean).join('\n');

  const prevCss = fe.css ?? '';
  const nextCss = replaceBlock(prevCss, MARKER_FONT_CSS, MARKER_FONT_CSS_END, cssBlock) ?? `${prevCss.trimEnd()}\n\n${cssBlock}\n`;
  if (nextCss !== prevCss || fe.css == null) {
    await fs.writeFile(fe.cssAbs, nextCss, 'utf8');
    changedFiles.push(fe.cssRel);
  }

  const nextHtml = ensureCssLinked(fe.html, fe.cssRel);
  if (nextHtml !== fe.html) {
    await fs.writeFile(fe.htmlAbs, nextHtml, 'utf8');
    changedFiles.push(fe.htmlRel);
  }

  return {
    ok: changedFiles.length > 0,
    applied: changedFiles.length > 0,
    recipe: 'font',
    changedFiles,
    summary: `Applied deterministic ${font.style} font recipe to "${safeSelector}" (${changedFiles.join(', ')}).`,
    returnReport: { changedFiles, assumptions: ['Used safe offline system font stack (no external CDN)'], unverified: [] },
  };
}

const POPULAR_LOCALES = [
  { code: 'vi', label: 'Tiếng Việt', htmlLang: 'vi' },
  { code: 'en', label: 'English', htmlLang: 'en' },
  { code: 'zh', label: '中文', htmlLang: 'zh' },
  { code: 'ja', label: '日本語', htmlLang: 'ja' },
  { code: 'ko', label: '한국어', htmlLang: 'ko' },
  { code: 'es', label: 'Español', htmlLang: 'es' },
  { code: 'fr', label: 'Français', htmlLang: 'fr' },
  { code: 'de', label: 'Deutsch', htmlLang: 'de' },
  { code: 'pt', label: 'Português', htmlLang: 'pt' },
  { code: 'id', label: 'Bahasa Indonesia', htmlLang: 'id' },
  { code: 'hi', label: 'हिन्दी', htmlLang: 'hi' },
  { code: 'ar', label: 'العربية', htmlLang: 'ar' },
  { code: 'tr', label: 'Türkçe', htmlLang: 'tr' },
  { code: 'fil', label: 'Filipino', htmlLang: 'fil' },
];

const COMMON_PHRASES = [
  {
    match: /^(?:add|thêm|tạo|mới|create|new)$/i,
    tr: { vi: 'Thêm', en: 'Add', zh: '添加', ja: '追加', ko: '추가', es: 'Añadir', fr: 'Ajouter', de: 'Hinzufügen', pt: 'Adicionar', id: 'Tambah', hi: 'जोड़ें', ar: 'إضافة', tr: 'Ekle', fil: 'Idagdag' },
  },
  {
    match: /^(?:save|lưu|lưu lại)$/i,
    tr: { vi: 'Lưu', en: 'Save', zh: '保存', ja: '保存', ko: '저장', es: 'Guardar', fr: 'Enregistrer', de: 'Speichern', pt: 'Salvar', id: 'Simpan', hi: 'सहेजें', ar: 'حفظ', tr: 'Kaydet', fil: 'I-save' },
  },
  {
    match: /^(?:delete|xóa|remove)$/i,
    tr: { vi: 'Xóa', en: 'Delete', zh: '删除', ja: '削除', ko: '삭제', es: 'Eliminar', fr: 'Supprimer', de: 'Löschen', pt: 'Excluir', id: 'Hapus', hi: 'हटाएं', ar: 'حذف', tr: 'Sil', fil: 'Tanggalin' },
  },
  {
    match: /^(?:cancel|hủy|close|đóng)$/i,
    tr: { vi: 'Hủy', en: 'Cancel', zh: '取消', ja: 'キャンセル', ko: '취소', es: 'Cancelar', fr: 'Annuler', de: 'Abbrechen', pt: 'Cancelar', id: 'Batal', hi: 'रद्द करें', ar: 'إلغاء', tr: 'İptal', fil: 'Kanselahin' },
  },
  {
    match: /^(?:search|tìm|tìm kiếm)$/i,
    tr: { vi: 'Tìm kiếm', en: 'Search', zh: '搜索', ja: '検索', ko: '검색', es: 'Buscar', fr: 'Rechercher', de: 'Suchen', pt: 'Pesquisar', id: 'Cari', hi: 'खोजें', ar: 'بحث', tr: 'Ara', fil: 'Maghanap' },
  },
  {
    match: /^(?:settings|cài đặt)$/i,
    tr: { vi: 'Cài đặt', en: 'Settings', zh: '设置', ja: '設定', ko: '설정', es: 'Ajustes', fr: 'Paramètres', de: 'Einstellungen', pt: 'Configurações', id: 'Pengaturan', hi: 'सेटिंग्स', ar: 'الإعدادات', tr: 'Ayarlar', fil: 'Mga Setting' },
  },
  {
    match: /^(?:total|tổng|tổng cộng)$/i,
    tr: { vi: 'Tổng cộng', en: 'Total', zh: '总计', ja: '合計', ko: '합계', es: 'Total', fr: 'Total', de: 'Gesamt', pt: 'Total', id: 'Total', hi: 'कुल', ar: 'الإجمالي', tr: 'Toplam', fil: 'Kabuuan' },
  },
  {
    match: /^(?:income|thu nhập)$/i,
    tr: { vi: 'Thu nhập', en: 'Income', zh: '收入', ja: '収入', ko: '수입', es: 'Ingresos', fr: 'Revenus', de: 'Einnahmen', pt: 'Receita', id: 'Pemasukan', hi: 'आय', ar: 'الدخل', tr: 'Gelir', fil: 'Kita' },
  },
  {
    match: /^(?:expense|expenses|chi tiêu)$/i,
    tr: { vi: 'Chi tiêu', en: 'Expenses', zh: '支出', ja: '支出', ko: '지출', es: 'Gastos', fr: 'Dépenses', de: 'Ausgaben', pt: 'Despesas', id: 'Pengeluaran', hi: 'खर्च', ar: 'المصروفات', tr: 'Giderler', fil: 'Gastos' },
  },
  {
    match: /^(?:export|xuất|xuất csv|download|tải về)$/i,
    tr: { vi: 'Xuất dữ liệu', en: 'Export', zh: '导出', ja: 'エクスポート', ko: '내보내기', es: 'Exportar', fr: 'Exporter', de: 'Exportieren', pt: 'Exportar', id: 'Ekspor', hi: 'निर्यात', ar: 'تصدير', tr: 'Dışa aktar', fil: 'I-export' },
  },
  {
    match: /^(?:balance|số dư)$/i,
    tr: { vi: 'Số dư', en: 'Balance', zh: '余额', ja: '残高', ko: '잔액', es: 'Saldo', fr: 'Solde', de: 'Saldo', pt: 'Saldo', id: 'Saldo', hi: 'शेष', ar: 'الرصيد', tr: 'Bakiye', fil: 'Balanse' },
  },
  {
    match: /^(?:language|ngôn ngữ)$/i,
    tr: { vi: 'Ngôn ngữ', en: 'Language', zh: '语言', ja: '言語', ko: '언어', es: 'Idioma', fr: 'Langue', de: 'Sprache', pt: 'Idioma', id: 'Bahasa', hi: 'भाषा', ar: 'اللغة', tr: 'Dil', fil: 'Wika' },
  },
];

const LANG_LABEL_WORDS = {
  vi: 'Ngôn ngữ', en: 'Language', zh: '语言', ja: '言語', ko: '언어',
  es: 'Idioma', fr: 'Langue', de: 'Sprache', pt: 'Idioma', id: 'Bahasa',
  hi: 'भाषा', ar: 'اللغة', tr: 'Dil', fil: 'Wika',
};

const APP_SUFFIX_WORDS = {
  vi: 'Bảng điều khiển', en: 'Dashboard', zh: '仪表板', ja: 'ダッシュボード', ko: '대시보드',
  es: 'Panel', fr: 'Tableau de bord', de: 'Übersicht', pt: 'Painel', id: 'Dasbor',
  hi: 'डैशबोर्ड', ar: 'لوحة التحكم', tr: 'Panel', fil: 'Dashboard',
};

export async function applyI18nRecipe({ sourceDir, spec } = {}) {
  const fe = await resolveFrontendFiles(sourceDir);
  if (!fe) return { ok: false, applied: false, recipe: 'i18n', reason: 'No index.html found' };
  const langCount = Math.min(14, Math.max(2, Number(spec?.langCount || 7)));
  const locales = POPULAR_LOCALES.slice(0, langCount);
  const changedFiles = [];

  const cssBlock = [
    MARKER_I18N_CSS,
    `#paf-lang-wrap { display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; font-size: 13px; }`,
    `#lang-switcher { padding: 5px 10px; border-radius: 8px; border: 1px solid rgba(100,116,139,.45); background: #fff; color: #0f172a; font-size: 13px; font-weight: 600; cursor: pointer; }`,
    MARKER_I18N_CSS_END,
  ].join('\n');

  const prevCss = fe.css ?? '';
  const nextCss = replaceBlock(prevCss, MARKER_I18N_CSS, MARKER_I18N_CSS_END, cssBlock) ?? `${prevCss.trimEnd()}\n\n${cssBlock}\n`;
  if (nextCss !== prevCss || fe.css == null) {
    await fs.writeFile(fe.cssAbs, nextCss, 'utf8');
    changedFiles.push(fe.cssRel);
  }

  let nextHtml = ensureCssLinked(fe.html, fe.cssRel);
  const dictObj = {};
  for (const loc of locales) {
    dictObj[loc.code] = {
      __langLabel: LANG_LABEL_WORDS[loc.code] || 'Language',
      __appSubtitle: APP_SUFFIX_WORDS[loc.code] || 'Dashboard',
      phrases: {},
    };
    for (const p of COMMON_PHRASES) {
      const k = p.tr.en;
      dictObj[loc.code].phrases[k] = p.tr[loc.code] || k;
    }
  }

  const phraseMatchers = COMMON_PHRASES.map((p) => ({
    key: p.tr.en,
    source: p.match.source,
    flags: p.match.flags,
  }));

  const i18nSnippet = [
    MARKER_I18N_JS,
    `<script>`,
    `(function(){`,
    `  var KEY='paf_app_lang';`,
    `  var LOCALES=${JSON.stringify(locales)};`,
    `  var DICT=${JSON.stringify(dictObj)};`,
    `  var MATCHERS=${JSON.stringify(phraseMatchers)}.map(function(m){return {key:m.key,re:new RegExp(m.source,m.flags)};});`,
    `  function captureNodes(){`,
    `    var nodes=document.querySelectorAll('h1,h2,h3,button,a,label,th,span');`,
    `    for(var i=0;i<nodes.length;i++){`,
    `      var el=nodes[i];`,
    `      if(el.closest('#lang-switcher')||el.children.length>0)continue;`,
    `      var txt=(el.textContent||'').trim();`,
    `      if(!txt||txt.length>48)continue;`,
    `      if(!el.getAttribute('data-paf-i18n-key')){`,
    `        for(var j=0;j<MATCHERS.length;j++){`,
    `          if(MATCHERS[j].re.test(txt)){el.setAttribute('data-paf-i18n-key',MATCHERS[j].key);break;}`,
    `        }`,
    `      }`,
    `    }`,
    `  }`,
    `  function applyLang(code){`,
    `    var pack=DICT[code]||DICT[LOCALES[0].code];if(!pack)return;`,
    `    document.documentElement.setAttribute('lang',code);`,
    `    var lbl=document.getElementById('paf-lang-label');if(lbl)lbl.textContent=pack.__langLabel;`,
    `    var sub=document.getElementById('paf-lang-subtitle');if(sub)sub.textContent=pack.__appSubtitle;`,
    `    var nodes=document.querySelectorAll('[data-paf-i18n-key]');`,
    `    for(var i=0;i<nodes.length;i++){`,
    `      var k=nodes[i].getAttribute('data-paf-i18n-key');`,
    `      if(pack.phrases&&pack.phrases[k])nodes[i].textContent=pack.phrases[k];`,
    `    }`,
    `    var sel=document.getElementById('lang-switcher');if(sel&&sel.value!==code)sel.value=code;`,
    `  }`,
    `  function mount(){`,
    `    captureNodes();`,
    `    if(!document.getElementById('lang-switcher')){`,
    `      var wrap=document.createElement('div');wrap.id='paf-lang-wrap';`,
    `      var lbl=document.createElement('label');lbl.id='paf-lang-label';lbl.setAttribute('for','lang-switcher');lbl.textContent='Ngôn ngữ';`,
    `      var sel=document.createElement('select');sel.id='lang-switcher';sel.setAttribute('aria-label','Language');`,
    `      for(var i=0;i<LOCALES.length;i++){var o=document.createElement('option');o.value=LOCALES[i].code;o.textContent=LOCALES[i].label;o.setAttribute('data-lang',LOCALES[i].code);sel.appendChild(o);}`,
    `      var badge=document.createElement('span');badge.id='paf-lang-subtitle';badge.style.fontSize='12px';badge.style.opacity='.78';`,
    `      sel.addEventListener('change',function(){var v=sel.value;try{localStorage.setItem(KEY,v);}catch(_){}applyLang(v);});`,
    `      wrap.appendChild(lbl);wrap.appendChild(sel);wrap.appendChild(badge);`,
    `      var host=document.querySelector('header, nav, .header, .topbar, [role="banner"]')||document.body;`,
    `      if(host)host.appendChild(wrap);`,
    `    }`,
    `    var saved=null;try{saved=localStorage.getItem(KEY);}catch(_){}`,
    `    var initial=saved&&DICT[saved]?saved:LOCALES[0].code;`,
    `    applyLang(initial);`,
    `  }`,
    `  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount);else mount();`,
    `})();`,
    `</script>`,
    MARKER_I18N_JS_END,
  ].join('\n');

  const replacedHtml = replaceBlock(nextHtml, MARKER_I18N_JS, MARKER_I18N_JS_END, i18nSnippet);
  if (replacedHtml != null) {
    nextHtml = replacedHtml;
  } else if (/<\/body>/i.test(nextHtml)) {
    nextHtml = nextHtml.replace(/<\/body>/i, `${i18nSnippet}\n</body>`);
  } else {
    nextHtml = `${nextHtml}\n${i18nSnippet}\n`;
  }

  if (nextHtml !== fe.html) {
    await fs.writeFile(fe.htmlAbs, nextHtml, 'utf8');
    changedFiles.push(fe.htmlRel);
  }

  return {
    ok: changedFiles.length > 0,
    applied: changedFiles.length > 0,
    recipe: 'i18n',
    changedFiles,
    summary: `Applied deterministic ${langCount}-language switcher recipe (#lang-switcher) with saved localStorage choice (${changedFiles.join(', ')}).`,
    returnReport: {
      changedFiles,
      assumptions: [`Mounted real ${langCount}-language dictionary for common UI labels + header selector`],
      unverified: ['App-specific custom phrases may be enriched further by AI if needed'],
    },
  };
}

export async function tryApplyDeterministicRecipe({ sourceDir, spec, selectedElement = null } = {}) {
  if (!sourceDir || !spec?.kind) return { ok: false, applied: false, skipped: true };
  if (spec.kind === 'theme') return applyThemeRecipe({ sourceDir, spec });
  if (spec.kind === 'font') return applyFontRecipe({ sourceDir, spec, selectedElement });
  if (spec.kind === 'language') return applyI18nRecipe({ sourceDir, spec });
  return { ok: false, applied: false, skipped: true };
}
