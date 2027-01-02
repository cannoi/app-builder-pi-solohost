/**
 * Plain-language "What can your app do?" generator (P2).
 *
 * Inspects REAL source code files in a project directory (HTML screens, server routes,
 * storage mechanisms, auth/security guards) and produces a friendly everyday summary
 * in Vietnamese, Indonesian, or English — never guessing unverified features.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { shortLangCode } from '../shared/everyday-copy.js';

async function safeRead(filePath, maxBytes = 64000) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return raw.slice(0, maxBytes);
  } catch {
    return '';
  }
}

export async function explainProjectInPlainLanguage(sourceDir, { language = 'en', projectName = '' } = {}) {
  const lang = shortLangCode(language);
  const candidates = [
    'public/index.html',
    'index.html',
    'public/app.js',
    'src/server.js',
    'server.js',
    'package.json',
  ];
  const contents = {};
  for (const rel of candidates) {
    const txt = await safeRead(path.join(sourceDir, rel));
    if (txt) contents[rel] = txt;
  }

  const combined = Object.values(contents).join('\n');
  const html = contents['public/index.html'] || contents['index.html'] || '';
  const server = contents['src/server.js'] || contents['server.js'] || '';

  // Real extracted title
  const titleMatch = html.match(/<title[^>]*>([^<]{1,80})<\/title>/i);
  const appName = (titleMatch?.[1] || projectName || 'App').replace(/\s+/g, ' ').trim();

  // Real routes
  const routeMatches = [...server.matchAll(/(?:app|router)\.(get|post|put|patch|delete)\(\s*['"](\/api\/[^'"]+)['"]/gi)];
  const routes = [...new Set(routeMatches.map((m) => `${m[1].toUpperCase()} ${m[2]}`))].slice(0, 12);

  // Real screens / tabs from HTML headings or buttons
  const headingMatches = [...html.matchAll(/<h[1-3][^>]*>([^<]{2,50})<\/h[1-3]>/gi)];
  const navMatches = [...html.matchAll(/<(?:button|a)[^>]+(?:data-tab|data-view|role="tab")[^>]*>([^<]{2,36})<\/(?:button|a)>/gi)];
  const screens = [...new Set([...navMatches, ...headingMatches].map((m) => m[1].replace(/\s+/g, ' ').trim()).filter((x) => x.length >= 2 && !/^[<{]/.test(x)))].slice(0, 8);

  // Real storage detection
  const hasSqlite = /sqlite|DatabaseSync|better-sqlite3/i.test(combined);
  const hasJsonFile = /writeFile.*data\/|items\.json|db\.json/i.test(combined);
  const hasLocalStorage = /localStorage\.(setItem|getItem)/i.test(combined);

  // Real capabilities from code
  const capabilities = [];
  const hasCreate = /\.(post)\(\s*['"]\/api\//i.test(server) || /method:\s*['"]POST['"]/i.test(combined);
  const hasEdit = /\.(put|patch)\(\s*['"]\/api\//i.test(server) || /method:\s*['"](?:PUT|PATCH)['"]/i.test(combined);
  const hasDelete = /\.(delete)\(\s*['"]\/api\//i.test(server) || /method:\s*['"]DELETE['"]/i.test(combined);
  const hasDarkMode = /dark[-_ ]?mode|theme[-_ ]?toggle|data-theme|classList\.toggle\(\s*['"]dark['"]/i.test(combined);
  const hasSearch = /search|filter|tìm kiếm|cari/i.test(html);
  const hasExport = /export|download|csv|json/i.test(combined);
  const hasAuth = /login|password|bcrypt|scrypt|session/i.test(server);

  if (lang === 'vi') {
    if (hasCreate) capabilities.push('Thêm mới dữ liệu qua biểu mẫu.');
    if (hasEdit) capabilities.push('Chỉnh sửa thông tin đã lưu.');
    if (hasDelete) capabilities.push('Xóa mục không còn dùng.');
    if (hasSearch) capabilities.push('Tìm kiếm và lọc nhanh.');
    if (hasDarkMode) capabilities.push('Chuyển đổi chế độ sáng/tối.');
    if (hasExport) capabilities.push('Xuất hoặc tải dữ liệu.');
    const storage = hasSqlite
      ? 'Lưu trong cơ sở dữ liệu SQLite ngay trên máy chủ (tải lại trang không mất).'
      : hasJsonFile
        ? 'Lưu trong tệp dữ liệu cục bộ trên máy chủ (tải lại trang không mất).'
        : hasLocalStorage
          ? 'Lưu trong bộ nhớ trình duyệt (localStorage — chỉ có trên thiết bị hiện tại).'
          : 'Chưa phát hiện nơi lưu trữ bền vững trong mã nguồn.';
    const limits = [];
    if (!hasAuth) limits.push('Chưa có đăng nhập/phân quyền nhiều tài khoản.');
    if (!hasSqlite && !hasJsonFile) limits.push('Dữ liệu chưa đồng bộ giữa nhiều thiết bị.');
    if (limits.length === 0) limits.push('Chạy độc lập trên Pi SoloHost, chưa kết nối cổng thanh toán bên ngoài.');
    return {
      appName,
      title: 'App của bạn làm được gì?',
      features: capabilities.length ? capabilities : ['Hiển thị giao diện chính từ mã nguồn hiện có.'],
      screens,
      storage,
      limits,
      routesCount: routes.length,
    };
  }

  if (lang === 'id') {
    if (hasCreate) capabilities.push('Menambah data baru lewat formulir.');
    if (hasEdit) capabilities.push('Mengubah data yang sudah tersimpan.');
    if (hasDelete) capabilities.push('Menghapus data yang tidak diperlukan.');
    if (hasSearch) capabilities.push('Mencari dan menyaring data.');
    if (hasDarkMode) capabilities.push('Mengganti mode terang/gelap.');
    if (hasExport) capabilities.push('Mengekspor atau mengunduh data.');
    const storage = hasSqlite
      ? 'Disimpan di database SQLite di server (tetap ada saat dimuat ulang).'
      : hasJsonFile
        ? 'Disimpan di file data lokal di server (tetap ada saat dimuat ulang).'
        : hasLocalStorage
          ? 'Disimpan di browser (localStorage — hanya di perangkat ini).'
          : 'Belum ditemukan penyimpanan permanen di kode.';
    const limits = [];
    if (!hasAuth) limits.push('Belum memiliki login atau multi-pengguna.');
    if (!hasSqlite && !hasJsonFile) limits.push('Data belum tersinkronisasi antar perangkat.');
    if (limits.length === 0) limits.push('Berjalan mandiri tanpa gateway pembayaran eksternal.');
    return {
      appName,
      title: 'Apa yang bisa dilakukan aplikasi Anda?',
      features: capabilities.length ? capabilities : ['Menampilkan halaman utama dari kode saat ini.'],
      screens,
      storage,
      limits,
      routesCount: routes.length,
    };
  }

  if (hasCreate) capabilities.push('Add new records through forms.');
  if (hasEdit) capabilities.push('Edit saved records.');
  if (hasDelete) capabilities.push('Delete unused records.');
  if (hasSearch) capabilities.push('Search and filter items.');
  if (hasDarkMode) capabilities.push('Switch between light and dark mode.');
  if (hasExport) capabilities.push('Export or download data.');
  const storage = hasSqlite
    ? 'Saved in a SQLite database on the server (persists after reload).'
    : hasJsonFile
      ? 'Saved in a local data file on the server (persists after reload).'
      : hasLocalStorage
        ? 'Saved in browser storage (localStorage — this device only).'
        : 'No persistent storage detected in the source code yet.';
  const limits = [];
  if (!hasAuth) limits.push('No login or multi-user roles configured.');
  if (!hasSqlite && !hasJsonFile) limits.push('Data does not sync across devices yet.');
  if (limits.length === 0) limits.push('Runs standalone without external payment gateways.');
  return {
    appName,
    title: 'What can your app do?',
    features: capabilities.length ? capabilities : ['Displays the main screen from the current code.'],
    screens,
    storage,
    limits,
    routesCount: routes.length,
  };
}
