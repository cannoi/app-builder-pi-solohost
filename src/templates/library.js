/**
 * App Builder template library adapter.
 * Catalog metadata is intentionally separate from executable source templates.
 * Package/reference records are recommendations only until a verified deployment
 * manifest is available; they are never installed by guessing image/ports/env.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureUpstreamMaterial } from './fetch-upstream.js';
import { stripMetaPrefix } from '../panel/brief.js';
import { renderTemplateText, checkSyntaxFiles, sanitizedVars } from './render.js';
import { isStrongTemplateMatchAllowed } from './first-run-quality.js';

const CATEGORY_LABELS = {
  'ai-agents':['AI & AI Agents','AI & Agent'],
  'business-crm':['Business & CRM','Kinh doanh & CRM'],
  'erp-admin':['ERP & Administration','ERP & Quản trị'],
  'ecommerce-marketplace':['E-commerce & Marketplace','Thương mại & Marketplace'],
  'social-community':['Social Network & Community','Mạng xã hội & Cộng đồng'],
  'chat-communication':['Chat & Communication','Chat & Giao tiếp'],
  'media-streaming':['Media & Streaming','Media & Streaming'],
  'media-gallery':['Photo Gallery & Upload','Thư viện ảnh & Tải lên'],
  'developer-api':['Developer Tools & API','Công cụ Dev & API'],
  'monitoring-analytics':['Monitoring & Analytics','Giám sát & Phân tích'],
  'storage-files':['Storage & File Management','Lưu trữ & Quản lý tệp'],
  'productivity-pm':['Productivity & Project Management','Năng suất & Quản lý dự án'],
  'education-knowledge':['Education & Knowledge Management','Giáo dục & Tri thức'],
  'cms-publishing':['Website, CMS & Publishing','Website, CMS & Xuất bản'],
  'finance-payment':['Finance & Payment','Tài chính & Thanh toán'],
  'games-entertainment':['Games & Entertainment','Game & Giải trí'],
  starter:['Starters','Mẫu khởi đầu'],
};
const FEATURE_HINTS = [
  ['business-crm',['clinic','hospital','veterinary','vet','pet','patient','patients','appointment','appointments','booking','salon','spa','phòng khám','phong kham','bệnh viện','benh vien','thú y','thu y','thú cưng','thu cung','bệnh nhân','benh nhan','lịch hẹn','lich hen','đặt lịch','dat lich','crm','customer','customers','client','clients','lead','sales','pipeline','khách hàng','khach hang','quản lý khách hàng','quan ly khach hang']],
  ['erp-admin',['quản lý','quan ly','management','manager','admin','sổ bán hàng','so ban hang','bán hàng','ban hang','nhân viên','nhan vien','employee','employees','hr','erp','inventory','stock','warehouse','kho hàng','kho hang','tồn kho','ton kho','kế toán','ke toan','accounting']],
  ['ecommerce-marketplace',['shop','store','ecommerce','e-commerce','marketplace','cart','checkout','menu','order','orders','coffee','milk tea','tea','boba','cafe','restaurant','pos','tạp hóa','tap hoa','trà sữa','tra sua','cà phê','ca phe','quán ăn','quan an','quán cafe','quan cafe','quán trà','quan tra','thực đơn','thuc don','giỏ hàng','gio hang','đặt hàng','dat hang','đặt món','dat mon','bán hàng','ban hang','sổ bán hàng','so ban hang','cửa hàng','cua hang','đơn hàng','don hang']],
  ['social-community',['community','social','forum','mạng xã hội','mang xa hoi','cộng đồng','cong dong','fediverse']],
  ['chat-communication',['chat','messaging','message','support inbox','nhắn tin','nhan tin','trò chuyện','tro chuyen','live chat']],
  ['media-gallery',['gallery','photo gallery','image upload','upload photo','upload photos','photo upload','thư viện ảnh','thu vien anh','tải ảnh','tai anh','upload ảnh','upload anh','bộ sưu tập ảnh','bo suu tap anh','album ảnh','album anh','相册','图库','上传图片']],
  ['media-streaming',['video','music','photo','media','stream','ảnh','anh','nhạc','nhac','phim']],
  ['ai-agents',['ai agent','ai assistant','ai chatbot','llm','rag','agent','agents','chatbot','trợ lý ai','tro ly ai']],
  ['monitoring-analytics',['monitor','monitoring','analytics','dashboard','uptime','giám sát','giam sat','thống kê','thong ke']],
  ['storage-files',['storage','file','drive','backup','lưu trữ','luu tru','tệp','tep']],
  ['productivity-pm',['project','task','todo','kanban','sprint','notes','note','reminder','habit','habits','habit tracker','thói quen','thoi quen','công việc','cong viec','ghi chú','ghi chu','quản lý dự án','quan ly du an']],
  ['education-knowledge',['wiki','knowledge','course','lms','education','quiz','flashcard','tri thức','tri thuc','học tập','hoc tap']],
  ['cms-publishing',['cms','blog','website','newsletter','publishing','tin tức','tin tuc','bài viết','bai viet']],
  ['finance-payment',['invoice','payment','finance','accounting','expense','budget','hóa đơn','hoa don','thanh toán','thanh toan','chi tiêu','chi tieu','thu chi','ngân sách','ngan sach']],
  ['developer-api',['git','api','devops','developer','repository','code']],
  ['games-entertainment',['game','gaming','minecraft','snake','tetris','puzzle','arcade','trò chơi','tro choi','rắn săn mồi','ran san moi','màn chơi','man choi']],
];
const TEXT_EXT = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|html|css|md|txt|ya?ml|env|example|sh|xml|svg)$/i;
const SKIP_DIR = /(^|\/)(?:\.git|node_modules|\.next|dist|coverage|\.cache)(\/|$)/i;
function shouldSkip(rel) {
  const normalized=String(rel).split(path.sep).join('/');
  const base=path.posix.basename(normalized);
  if (SKIP_DIR.test(normalized)) return true;
  if (base === '.env') return true;
  if (/^\.env\./i.test(base) && !/^\.env\.(?:example|sample|template)$/i.test(base)) return true;
  if (base === 'id_rsa' || /\.(?:pem|key|p12)$/i.test(base)) return true;
  return false;
}

function safeId(value) {
  const id=String(value||'');
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(id)) throw Object.assign(new Error('Invalid template id'),{code:'INVALID_TEMPLATE_ID'});
  return id;
}
function inside(root,candidate) {
  const r=path.resolve(root), c=path.resolve(candidate);
  return c===r || c.startsWith(r+path.sep);
}
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file,'utf8')); } catch { return null; }
}
export async function readTemplateCatalog(templatesDir) {
  const root=path.resolve(templatesDir||'./templates');
  const data=await readJson(path.join(root,'catalog','catalog.json'));
  const entries=Array.isArray(data?.templates)?data.templates:[];
  const byId=new Map();
  for (const raw of entries) {
    if (!raw?.id || !['source','package','reference'].includes(raw.kind)) continue;
    const item={...raw, tags:Array.isArray(raw.tags)?raw.tags:[], source:raw.source||{}};
    if (item.kind==='source') {
      const rel=item.source.path||item.id;
      const dir=path.resolve(root,rel);
      item.instantiable=item.internalOnly!==true && inside(root,dir) && await fs.stat(dir).then(s=>s.isDirectory()).catch(()=>false);
      item.sourcePresent=item.instantiable;
    } else {
      item.instantiable=false;
      item.sourcePresent=false;
    }
    byId.set(item.id, item);
  }
  // Merge on-disk standard SoloHost source templates & domain packs (template.json in subfolders)
  async function ingestManifestDir(dir, relPath, { isDomainPack = false } = {}) {
    const manifest = await readJson(path.join(dir, 'template.json'));
    if (!manifest?.id) return;
    const isStd = String(manifest.id).startsWith('std-');
    const item = {
      schemaVersion: 1,
      id: manifest.id,
      domain: manifest.domain || null,
      archetype: manifest.archetype || null,
      domainPack: isDomainPack || Boolean(manifest.domain),
      deprecated: manifest.deprecated ?? isStd,
      version: manifest.version || '1.0.0',
      name: manifest.name || manifest.id,
      description: manifest.description || '',
      category: manifest.category || 'starter',
      kind: 'source',
      tags: Array.isArray(manifest.tags) ? manifest.tags : [],
      capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [],
      features: Array.isArray(manifest.features) ? manifest.features : [],
      tech: Array.isArray(manifest.tech) ? manifest.tech : ['node'],
      license: manifest.license || 'MIT',
      designSystem: manifest.designSystem || null,
      qa: manifest.qa || null,
      completeSoloHostApp: Boolean(manifest.completeSoloHostApp),
      source: { type: manifest.source?.type || (manifest.fetch ? 'github' : 'local'), path: relPath, url: manifest.source?.url, ref: manifest.source?.ref || manifest.fetch?.ref },
      fetch: manifest.fetch || null,
      overlay: manifest.overlay || (manifest.thinOverlay || manifest.fetch ? { path: 'overlay' } : null),
      thinOverlay: Boolean(manifest.thinOverlay || manifest.fetch),
      compatibility: Object.assign({ solohost: true, privilegedForbidden: true, dockerSocketForbidden: true }, manifest.compatibility || { solohostStatus: (manifest.thinOverlay || manifest.fetch) ? 'overlay-ready-fetch-on-create' : 'source-standard' }),
      verified: Boolean(manifest.verified || (manifest.qa?.backendScore >= 90)),
      verification: manifest.verification || { sourcePresent: !(manifest.thinOverlay || manifest.fetch), productionReady: Boolean(manifest.qa?.backendScore >= 90) },
      instantiable: true,
      sourcePresent: !(manifest.thinOverlay || manifest.fetch),
      standardSoloHost: isStd || Boolean(manifest.standardSoloHost),
      attribution: manifest.attribution || (isDomainPack ? 'SoloHost Domain Pack (v1.24.0)' : 'Standard SoloHost template'),
    };
    const prev = byId.get(item.id);
    if (manifest.internalOnly === true || prev?.internalOnly === true) { item.internalOnly = true; item.instantiable = false; }
    byId.set(item.id, item);
  }

  try {
    const ents = await fs.readdir(root, { withFileTypes: true });
    for (const e of ents) {
      if (!e.isDirectory() || ['catalog', 'assets', 'cache', 'library', '_core'].includes(e.name)) continue;
      if (e.name === 'domains') {
        const dEnts = await fs.readdir(path.join(root, 'domains'), { withFileTypes: true }).catch(() => []);
        for (const de of dEnts) {
          if (de.isDirectory()) {
            await ingestManifestDir(path.join(root, 'domains', de.name), `domains/${de.name}`, { isDomainPack: true });
          }
        }
        continue;
      }
      await ingestManifestDir(path.join(root, e.name), e.name, { isDomainPack: false });
    }
  } catch { /* ignore scan errors */ }
  return [...byId.values()];
}
export async function listTemplateCategories(templatesDir,locale='en') {
  const items=await readTemplateCatalog(templatesDir);
  const lang=String(locale).toLowerCase().startsWith('vi')?1:0;
  const ids=[...new Set(items.map(x=>x.category))].sort();
  return ids.map(id=>({id,label:CATEGORY_LABELS[id]?.[lang]||id,count:items.filter(x=>x.category===id).length}));
}
export async function searchTemplates(templatesDir,{q='',category='',kind=''}={}) {
  const items=await readTemplateCatalog(templatesDir);
  const query=String(q||'').trim().toLowerCase();
  return items.filter(t=>{
    if(category && t.category!==category) return false;
    if(kind && t.kind!==kind) return false;
    if(!query) return true;
    const hay=[t.id,t.name,t.description,t.category,t.license,...t.tags].join(' ').toLowerCase();
    return hay.includes(query);
  });
}
export async function getTemplateById(templatesDir,id) {
  const key=safeId(id);
  return (await readTemplateCatalog(templatesDir)).find(t=>t.id===key)||null;
}
function foldVi(s) { return String(s||'').toLowerCase().replace(/đ/g,'d').normalize('NFKD').replace(/[\u0300-\u036f]/g,''); }
function hasKey(foldedText, key) {
  const k = foldVi(key).trim();
  if (!k) return false;
  const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(foldedText);
}
function words(s) { return String(s||'').toLowerCase().replace(/đ/g,'d').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').match(/[a-z0-9]+/g)||[]; }
const NON_AUTO_MATCH_TEMPLATES = new Set([
  'gitea',
  'vaultwarden',
  'uptime-kuma',
  'filebrowser',
  'changedetection',
  'homepage',
  'hello-ai-app',
  'sandbox-benchmark',
]);
function stripApprovedPlanBlock(text) {
  return String(text || '').split(/\n?\s*\[APPROVED PLAN\b/i)[0].trim();
}
export async function matchTemplates(templatesDir,query,{limit=8}={}) {
  const raw=stripMetaPrefix(stripApprovedPlanBlock(query)).trim();
  const q=raw.toLowerCase();
  const qFold=q.normalize('NFKD').replace(/[\u0300-\u036f]/g,'');
  const NOISE=new Set(['ai','panel','app','apps','builder','conversation','accepted','approach','request','implement','user','using','the','and','for','with','create','make','build','tao','ung','dung','phan','mem']);
  const tokens=[...new Set(words(raw).filter(w=>w.length>2&&!NOISE.has(w)))];
  // Whole-word matching on accent-folded text: short keys like "ai"/"git"/"pos" must not fire inside other words.
  const qFolded=foldVi(raw);
  const isPortfolioQuery = /\b(?:portfolio|photographer|photography|lookbook|photo\s*gallery)\b|nhiep anh|bo suu tap anh/.test(qFolded);
  const explicitCrmQuery = /\b(?:crm|pipeline|sales\s*lead|clinic|hospital|patient|veterinary|phong kham|benh nhan|thu y)\b/.test(qFolded);
  const hintedEntries = FEATURE_HINTS
    .filter(([cat]) => !(isPortfolioQuery && !explicitCrmQuery && (cat === 'business-crm' || cat === 'erp-admin')))
    .map(([cat, keys]) => [cat, keys.filter((k) => hasKey(qFolded, k)).length])
    .filter(([, hits]) => hits > 0);
  const hinted = hintedEntries.map(([cat]) => cat);
  const hintHitsByCat = new Map(hintedEntries);
  const items=await readTemplateCatalog(templatesDir);
  const ranked=items.map(t=>{
    const hay=words([t.id,t.name,t.description,t.category,...t.tags].join(' '));
    const set=new Set(hay); let score=0; let relevance=0; const matched=[];
    for(const token of tokens){ if(set.has(token)){score+=4;relevance+=4;matched.push(token);} }
    const catHits = hintHitsByCat.get(t.category) || 0;
    if (catHits > 0) {
      const catScore = 42 + Math.min(18, Math.max(0, catHits - 1) * 6);
      const catRel = 24 + Math.min(12, Math.max(0, catHits - 1) * 4);
      score += catScore;
      relevance += catRel;
      matched.push(`category:${t.category}`);
    }
    if(q.includes(t.id)||q.includes(t.name.toLowerCase())){score+=30;relevance+=30;matched.push('exact-name');}
    if(t.kind==='source'&&t.instantiable) score+=5;
    if(t.thinOverlay&&t.instantiable) score+=8;
    if(t.standardSoloHost||String(t.id).startsWith('std-')) score+=3;
    if(t.kind==='reference') score-=1;
    if(t.demo===true||['hello-ai-app','sandbox-benchmark'].includes(t.id)) score-=50;
    if(String(t.id).startsWith('std-')||t.thinOverlay||t.standardSoloHost||t.qualityBaseline||(t.domainPack&&t.verified)) score+=6;
    // Domain fidelity: do not treat knowledge/notes as a confident match for flashcard/vocab ideas
    try {
      if (!isStrongTemplateMatchAllowed(query, t)) {
        score = Math.min(score, 12);
        relevance = Math.min(relevance, 4);
        matched.push('domain-mismatch-penalized');
      }
    } catch {}
    // Do not auto-match infra/self-hosted server templates unless the user explicitly names them
    if (NON_AUTO_MATCH_TEMPLATES.has(t.id) && !hasKey(qFolded, t.id) && !hasKey(qFolded, t.name)) {
      score = Math.min(score, 0);
      relevance = 0;
      matched.push('infra-excluded-from-auto-match');
    }
    return {template:t,template_id:t.id,name:t.name,kind:t.kind,score:Math.min(100,score),relevance,matched_requirements:matched,missing_requirements:hinted.filter(c=>c!==t.category).map(c=>`category:${c}`),instantiable:!!t.instantiable};
  }).sort((a,b)=>b.score-a.score||a.template_id.localeCompare(b.template_id));
  let results=ranked.slice(0,Math.max(1,Math.min(Number(limit)||8,20)));
  let top=results[0];
  // When best catalog hit is package/reference, remap to standard SoloHost source std-<category>
  if (top && !top.instantiable) {
    const cat = top.template?.category;
    const sameIdThin = ranked.find((r) => r.instantiable && r.template_id === top.template_id);
    const catThin = ranked.find((r) => r.instantiable && r.template?.thinOverlay && r.template?.category === cat);
    const stdId = cat ? `std-${cat}` : null;
    const std = stdId ? ranked.find((r) => r.template_id === stdId && r.instantiable) : null;
    const anyStd = ranked.find((r) => r.instantiable && String(r.template_id).startsWith('std-') && (!cat || r.template?.category === cat));
    const pick = sameIdThin || catThin || std || anyStd;
    if (pick) {
      top = {
        ...pick,
        score: Math.max(pick.score, Math.min(95, (top.score || 0) + 10)),
        matched_requirements: [...(top.matched_requirements || []), `mapped-from:${top.template_id}`],
        missing_requirements: top.missing_requirements || [],
        mapped_from: top.template_id,
      };
      results = [top, ...results.filter((r) => r.template_id !== top.template_id)];
    }
  }
  // Confidence comes from DOMAIN relevance only; flat structural bonuses can no longer rescue an unrelated template.
  const topExcluded = top && NON_AUTO_MATCH_TEMPLATES.has(top.template_id) && !hasKey(qFolded, top.template_id) && !hasKey(qFolded, top.name);
  const confident=Boolean(top&&!topExcluded&&top.score>=55&&Number(top.relevance||0)>=16);
  return {
    query:raw,language:/[ăâđêôơưáàảãạ]/i.test(raw)?'vi':'en',
    selected_template_id:confident?top.template_id:null,
    selected:confident?{id:top.template_id,name:top.name,kind:top.kind,category:top.template.category,license:top.template.license,instantiable:top.instantiable,source:top.template.source}:null,
    match_score:confident?top.score:0,
    selection_reason:confident?(top.mapped_from?`Catalog «${top.mapped_from}» is not editable source; using standard SoloHost template «${top.template_id}».`:`Matched ${top.matched_requirements.slice(0,4).join(', ')||'application keywords'}.`):'No reliable catalog match. Start from Scratch is available.',
    matched_requirements:confident?top.matched_requirements:[],
    missing_requirements:confident?top.missing_requirements:hinted.map(c=>`category:${c}`),
    alternative_template_ids:results.slice(1,5).map(x=>x.template_id),
    results:results.map(x=>({template_id:x.template_id,name:x.name,kind:x.kind,category:x.template.category,score:x.score,matched_requirements:x.matched_requirements,missing_requirements:x.missing_requirements,instantiable:x.instantiable,license:x.template.license,sourceUrl:x.template.source?.url||x.template.homepage||null})),
  };
}
export async function copySourceTree(src,dest,vars) {
  await fs.mkdir(dest,{recursive:true});
  const files=[];
  const rendered=new Map(); // rel path -> original template text of JS files, for in-place syntax repair
  async function walk(from,rel='') {
    const ents=await fs.readdir(from,{withFileTypes:true});
    for(const ent of ents) {
      const child=rel?`${rel}/${ent.name}`:ent.name;
      if(shouldSkip(child)||['template.json','template.manifest.json','.template.json'].includes(ent.name)) continue;
      const full=path.join(from,ent.name), out=path.join(dest,child);
      if(!inside(src,full)||!inside(dest,out)) throw Object.assign(new Error('Unsafe template path'),{code:'UNSAFE_TEMPLATE_PATH'});
      const st=await fs.lstat(full);
      if(st.isSymbolicLink()) throw Object.assign(new Error(`Template symlink rejected: ${child}`),{code:'UNSAFE_TEMPLATE_SYMLINK'});
      if(st.isDirectory()){await fs.mkdir(out,{recursive:true});await walk(full,child);continue;}
      if(!st.isFile()) continue;
      await fs.mkdir(path.dirname(out),{recursive:true});
      const buf=await fs.readFile(full);
      if(TEXT_EXT.test(child)&&buf.length<2*1024*1024&&!buf.includes(0)) {
        const original=buf.toString('utf8');
        await fs.writeFile(out,renderTemplateText(original,child,vars),'utf8');
        if(/\.(?:m?js|cjs)$/i.test(child)) rendered.set(child,original);
      } else await fs.writeFile(out,buf);
      files.push(child);
    }
  }
  await walk(src);
  // v1.25: syntax gate. Any generated .js/.mjs that does not parse is re-rendered with quote-free values (patched in place)
  // BEFORE any other verification step runs; whatever still fails is reported on `files.syntaxErrors`.
  let errors=await checkSyntaxFiles(dest,files);
  if(errors.length) {
    const safe=sanitizedVars(vars);
    for(const e of errors) {
      const original=rendered.get(e.file);
      if(original!=null) await fs.writeFile(path.join(dest,e.file),renderTemplateText(original,e.file,safe),'utf8');
    }
    errors=await checkSyntaxFiles(dest,errors.map((e)=>e.file));
  }
  files.syntaxErrors=errors;
  return files;
}
export function detectRequestedAppLocale(idea = '') {
  const s = String(idea || '');
  if (/(?:tiếng\s*việt|vietnamese|\bngôn\s*ngữ[:\s]*vi)/i.test(s)) return 'vi';
  if (/(?:tiếng\s*anh|english\s+only)/i.test(s)) return 'en';
  if (/[ăâđêôơưĂÂĐÊÔƠƯáàảãạấầẩẫậắằẳẵặéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/.test(s)) return 'vi';
  return 'en';
}

export async function applyRequestedAppLanguage(dest, idea = '') {
  const lang = detectRequestedAppLocale(idea);
  if (!lang || lang === 'en') return lang;
  for (const rel of ['blueprint.json', 'metadata/blueprint.json']) {
    const bpPath = path.join(dest, rel);
    try {
      const bp = JSON.parse(await fs.readFile(bpPath, 'utf8'));
      bp.languages = [lang, ...((Array.isArray(bp.languages) ? bp.languages : []).filter((l) => l !== lang))];
      await fs.writeFile(bpPath, JSON.stringify(bp, null, 2) + '\n', 'utf8');
    } catch { /* optional */ }
  }
  const appJsPath = path.join(dest, 'public/app.js');
  try {
    const js = await fs.readFile(appJsPath, 'utf8');
    const updated = js.replace(/(\blang\s*:\s*)(['"])en\2/, `$1'${lang}'`);
    if (updated !== js) await fs.writeFile(appJsPath, updated, 'utf8');
  } catch { /* optional */ }
  const composePath = path.join(dest, 'docker-compose.yml');
  try {
    const yml = await fs.readFile(composePath, 'utf8');
    const updated = yml.replace(/DEFAULT_LANG:\s*"\$\{DEFAULT_LANG:-en\}"/, `DEFAULT_LANG: "\${DEFAULT_LANG:-${lang}}"`);
    if (updated !== yml) await fs.writeFile(composePath, updated, 'utf8');
  } catch { /* optional */ }
  const indexHtmlPath = path.join(dest, 'public/index.html');
  try {
    let html = await fs.readFile(indexHtmlPath, 'utf8');
    let modified = false;
    if (html.includes('<html lang="en"')) {
      html = html.replace('<html lang="en"', `<html lang="${lang}"`);
      modified = true;
    } else if (html.includes('<html lang=\'en\'')) {
      html = html.replace('<html lang=\'en\'', `<html lang='${lang}'`);
      modified = true;
    }
    if (lang === 'vi') {
      const replacements = [
        [/Visual Style \(Instant · 0 AI calls\)/g, 'Đổi phong cách (1 cú bấm · 0 lượt AI)'],
        [/(<span\b[^>]*\bdata-i18n=["']nav\.list["'][^>]*>)\s*Records\s*(<\/span>)/gi, '$1Danh sách$2'],
        [/(<span\b[^>]*\bdata-i18n=["']dashboard\.viewAll["'][^>]*>)\s*View all records\s*(<\/span>)/gi, '$1Xem toàn bộ$2'],
        [/(<span\b[^>]*\bdata-i18n=["']nav\.dashboard["'][^>]*>)\s*Dashboard\s*(<\/span>)/gi, '$1Tổng quan$2'],
        [/(<span\b[^>]*\bdata-i18n=["']nav\.settings["'][^>]*>)\s*Settings\s*(<\/span>)/gi, '$1Cài đặt$2'],
        [/(<span\b[^>]*\bdata-i18n=["']nav\.analytics["'][^>]*>)\s*Analytics\s*(<\/span>)/gi, '$1Phân tích$2'],
      ];
      for (const [pattern, repl] of replacements) {
        const next = html.replace(pattern, repl);
        if (next !== html) {
          html = next;
          modified = true;
        }
      }
    }
    if (modified) {
      await fs.writeFile(indexHtmlPath, html, 'utf8');
    }
  } catch { /* optional */ }
  return lang;
}

export async function syncTemplateBlueprintMetadata(destDir, { appName = '', summary = '', templateName = '' } = {}) {
  const nextName = String(appName || '').trim().slice(0, 80);
  if (!nextName) return [];
  const nextSummary = String(summary || '').trim().slice(0, 500);
  const tplNorm = String(templateName || '').trim().toLowerCase();
  const updated = [];
  for (const rel of ['blueprint.json', 'metadata/blueprint.json']) {
    const file = path.join(destDir, rel);
    try {
      const raw = await fs.readFile(file, 'utf8');
      const bp = JSON.parse(raw);
      if (!bp || typeof bp !== 'object') continue;
      let changed = false;
      const curName = String(bp.appName || '').trim();
      if (!curName || (tplNorm && curName.toLowerCase() === tplNorm) || curName === '{{APP_NAME}}') {
        bp.appName = nextName;
        changed = true;
      }
      if (nextSummary && (!bp.summary || (tplNorm && String(bp.summary).toLowerCase().startsWith(tplNorm)) || bp.summary === '{{APP_SUMMARY}}')) {
        bp.summary = nextSummary;
        changed = true;
      }
      if (changed) {
        await fs.writeFile(file, `${JSON.stringify(bp, null, 2)}\n`, 'utf8');
        updated.push(rel);
      }
    } catch { /* missing or non-JSON blueprint */ }
  }
  return updated;
}

export async function instantiateTemplateProject({templatesDir,projects,jobs=null,templateId,idea='',name=''}) {
  const tpl=await getTemplateById(templatesDir,templateId);
  if(!tpl) throw Object.assign(new Error('Template not found'),{code:'TEMPLATE_NOT_FOUND'});
  if(tpl.kind!=='source'||!tpl.instantiable) throw Object.assign(new Error('This catalog entry is not an editable source template. Package deployment is not enabled until a verified SoloHost package manifest exists.'),{code:'TEMPLATE_NOT_INSTANTIABLE'});
  const root=path.resolve(templatesDir||'./templates');
  const source=path.resolve(root,tpl.source.path||tpl.id);
  if(!inside(root,source)) throw Object.assign(new Error('Template source path is outside the template directory'),{code:'UNSAFE_TEMPLATE_PATH'});
  let current=root;
  for(const segment of path.relative(root,source).split(path.sep).filter(Boolean)) {
    current=path.join(current,segment);
    const st=await fs.lstat(current).catch(()=>null);
    if(!st||st.isSymbolicLink()) throw Object.assign(new Error('Template source directory is missing or unsafe'),{code:'TEMPLATE_SOURCE_MISSING'});
  }
  const sourceStat=await fs.lstat(source).catch(()=>null);
  if(!sourceStat?.isDirectory()) throw Object.assign(new Error('Template source directory is missing or unsafe'),{code:'TEMPLATE_SOURCE_MISSING'});
  const appName=String(name||tpl.name||'New App').trim().slice(0,80);
  const project=await projects.create({
    idea:String(idea||`Create an app from ${tpl.name}`).slice(0,4000),
    name:appName,
    analysis:{name:appName,slug:tpl.id,recommended_stack:{language:'node',framework:'express'},templateId:tpl.id},
    plan:{mode:'template-source',templateId:tpl.id,templateName:tpl.name,steps:[]},
  });
  const dest=projects.sourceDir(project.slug);
  try {
    const vars={APP_NAME:appName,APP_SLUG:project.slug,APP_SUMMARY:String(idea||tpl.description||''),APP_IDEA:String(idea||'')};
    const files=await copySourceTree(source,dest,vars);
    await syncTemplateBlueprintMetadata(dest,{appName,summary:String(idea||tpl.description||''),templateName:tpl.name});
    await applyRequestedAppLanguage(dest, idea);
    const provenance={schemaVersion:1,templateId:tpl.id,templateVersion:tpl.version||'1.0.0',templateName:tpl.name,kind:'source',license:tpl.license,upstream:tpl.source?.url||null,createdAt:new Date().toISOString(),filesWritten:files,originalTemplateUntouched:true};
    await fs.writeFile(path.join(dest,'.builder-template.json'),JSON.stringify(provenance,null,2)+'\n');
    await projects.saveMetadata(project,'template-provenance.json',provenance);
    await projects.saveMetadata(project,'template-match.json',{selected_template_id:tpl.id,match_score:100,selected:{id:tpl.id,name:tpl.name,kind:'source',instantiable:true}});
    await projects.chat(project,String(idea||`Create ${tpl.name}`),'user');
    await projects.chat(project,`Created from template: ${tpl.name}\nFiles copied: ${files.length}\nThe built-in source template remains unchanged. AI will now apply your requested changes, then you can Run and Publish.`, 'assistant',{templateId:tpl.id,templateSource:true});
    projects.setStatus(project,'READY_TO_BUILD');
    let job=null;
    if(jobs && String(idea||'').trim()) {
      try {
        job=jobs.enqueue({type:'improve',projectId:project.id,payload:{projectId:project.id,feedback:String(idea).slice(0,4000)}});
        if (job && typeof jobs.kick === 'function') {
          setImmediate(() => Promise.resolve(jobs.kick(job)).catch(() => {}));
        }
      } catch { /* project remains available; user can request Improve manually */ }
    }
    return {ok:true,projectId:project.id,projectName:project.name,template:{id:tpl.id,name:tpl.name,kind:tpl.kind},filesWritten:files.length,jobId:job?.id||null,customizationQueued:Boolean(job)};
  } catch(err) {
    await fs.rm(dest,{recursive:true,force:true}).catch(()=>{});
    throw err;
  }
}

export async function fillProjectFromTemplate({templatesDir, project, projects, templateId, idea='', snapshots=null}) {
  const tpl = await getTemplateById(templatesDir, templateId);
  if (!tpl || !tpl.instantiable) {
    return { ok:false, code:'NOT_INSTANTIABLE', message:'Template is not an editable SoloHost source.' };
  }
  const root = path.resolve(templatesDir, tpl.source?.path || tpl.id);
  const dest = projects.sourceDir(project.slug);
  await fs.mkdir(dest, { recursive: true });
  const vars = {
    APP_NAME: project.name || tpl.name,
    APP_SLUG: project.slug,
    APP_SUMMARY: String(idea || tpl.description || '').slice(0, 500),
    APP_IDEA: String(idea || ''),
  };

  let materialDir = root;
  let fetched = null;
  const needsFetch = Boolean(tpl.fetch || tpl.thinOverlay);
  if (needsFetch && tpl.fetch) {
    fetched = await ensureUpstreamMaterial({
      templatesDir,
      templateId: tpl.id,
      fetchSpec: tpl.fetch,
      source: tpl.source,
    });
    materialDir = fetched.sourceDir;
  }

  let files = await copySourceTree(materialDir, dest, vars);
  if (needsFetch) {
    const overlayDir = path.join(root, tpl.overlay?.path || 'overlay');
    try {
      const st = await fs.stat(overlayDir);
      if (st.isDirectory()) {
        const overFiles = await copySourceTree(overlayDir, dest, vars);
        files = [...new Set([...files, ...overFiles])];
      }
    } catch { /* optional overlay */ }
    for (const name of ['docker-compose.yml', 'config_options.yml', 'SOLOHOST.md']) {
      try {
        await fs.copyFile(path.join(root, name), path.join(dest, name));
        if (!files.includes(name)) files.push(name);
      } catch { /* missing ok */ }
    }
  }
  await syncTemplateBlueprintMetadata(dest, { appName: vars.APP_NAME, summary: vars.APP_SUMMARY, templateName: tpl.name });
  await applyRequestedAppLanguage(dest, idea);

  const provenance = {
    schemaVersion: 1,
    templateId: tpl.id,
    templateVersion: tpl.version || '1.0.0',
    templateName: tpl.name,
    kind: 'source',
    license: tpl.license,
    thinOverlay: Boolean(tpl.thinOverlay),
    standardSoloHost: Boolean(tpl.standardSoloHost) || String(tpl.id).startsWith('std-'),
    upstream: fetched?.github || (tpl.source?.url ? { url: tpl.source.url, ref: tpl.source.ref } : null),
    fetchedFromCache: fetched == null ? null : Boolean(fetched.fromCache),
    createdAt: new Date().toISOString(),
    filesWritten: files,
    originalTemplateUntouched: true,
    idea: String(idea || '').slice(0, 2000),
    solohost: { privilegedForbidden: true, dockerSocketForbidden: true, loopbackPorts: true },
  };
  await fs.writeFile(path.join(dest, '.builder-template.json'), JSON.stringify(provenance, null, 2) + '\n');
  await projects.saveMetadata(project, 'template-provenance.json', provenance);
  return { ok:true, templateId: tpl.id, files, provenance, fetched: Boolean(fetched) };
}

export function catalogHealth(items) {
  const ids=items.map(t=>t.id);
  return {total:items.length,uniqueIds:new Set(ids).size,duplicateIds:ids.filter((id,i)=>ids.indexOf(id)!==i),counts:{source:items.filter(t=>t.kind==='source').length,package:items.filter(t=>t.kind==='package').length,reference:items.filter(t=>t.kind==='reference').length}};
}
