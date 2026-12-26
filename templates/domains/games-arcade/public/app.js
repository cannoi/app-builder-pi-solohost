import { hydrateIcons } from '/vendor/icons.js';

const BASE_DICT = {
  en: {
    score: 'Score', shield: 'Shield', wave: 'Wave', pause: 'Pause', resume: 'Resume',
    readyTitle: 'Ready for Launch', controlsHint: 'Arrow Keys / WASD to Move · Space to Fire',
    startGame: 'Start Mission', fire: 'Fire', leaderboard: 'Leaderboard', saveScore: 'Save',
    addPi9: '🌐 +9 Pi Languages', gameOver: 'Mission Over', emptyScores: 'No high scores yet.',
  },
  vi: {
    score: 'Điểm', shield: 'Khiên', wave: 'Đợt', pause: 'Tạm dừng', resume: 'Tiếp tục',
    readyTitle: 'Sẵn sàng xuất kích', controlsHint: 'Phím mũi tên / WASD để di chuyển · Space để bắn',
    startGame: 'Bắt đầu chơi', fire: 'Bắn', leaderboard: 'Bảng xếp hạng', saveScore: 'Lưu điểm',
    addPi9: '🌐 +9 Ngôn ngữ Pi', gameOver: 'Kết thúc màn', emptyScores: 'Chưa có kỷ lục nào.',
  },
};

const PI9_EXTRA = {
  id: { score: 'Skor', shield: 'Perisai', wave: 'Gelombang', pause: 'Jeda', resume: 'Lanjut', readyTitle: 'Siap Meluncur', controlsHint: 'Panah / WASD · Spasi untuk Tembak', startGame: 'Mulai', fire: 'Tembak', leaderboard: 'Papan Skor', saveScore: 'Simpan', addPi9: '9 Bahasa Pi', gameOver: 'Selesai', emptyScores: 'Belum ada skor.' },
  fil: { score: 'Puntos', shield: 'Kalasag', wave: 'Alon', pause: 'I-pause', resume: 'Ituloy', readyTitle: 'Handa na', controlsHint: 'Arrow / WASD · Space para bumaril', startGame: 'Simulan', fire: 'Bumaril', leaderboard: 'Leaderboard', saveScore: 'I-save', addPi9: '9 Wika ng Pi', gameOver: 'Tapos na', emptyScores: 'Wala pang puntos.' },
  es: { score: 'Puntos', shield: 'Escudo', wave: 'Oleada', pause: 'Pausa', resume: 'Seguir', readyTitle: 'Listo', controlsHint: 'Flechas / WASD · Espacio para disparar', startGame: 'Jugar', fire: 'Disparar', leaderboard: 'Clasificación', saveScore: 'Guardar', addPi9: '9 Idiomas Pi', gameOver: 'Fin del juego', emptyScores: 'Sin puntuaciones aún.' },
  'pt-BR': { score: 'Pontos', shield: 'Escudo', wave: 'Onda', pause: 'Pausar', resume: 'Continuar', readyTitle: 'Pronto', controlsHint: 'Setas / WASD · Espaço para atirar', startGame: 'Iniciar', fire: 'Atirar', leaderboard: 'Placar', saveScore: 'Salvar', addPi9: '9 Idiomas Pi', gameOver: 'Fim de jogo', emptyScores: 'Sem pontuações.' },
  hi: { score: 'स्कोर', shield: 'ढाल', wave: 'लहर', pause: 'रोकें', resume: 'जारी रखें', readyTitle: 'तैयार', controlsHint: 'तीर / WASD · स्पेस से फायर करें', startGame: 'शुरू करें', fire: 'फायर', leaderboard: 'लीडरबोर्ड', saveScore: 'सहेजें', addPi9: '9 Pi भाषाएं', gameOver: 'खेल समाप्त', emptyScores: 'अभी कोई स्कोर नहीं।' },
  ar: { score: 'النقاط', shield: 'الدرع', wave: 'الموجة', pause: 'إيقاف', resume: 'متابعة', readyTitle: 'جاهز للإقلاع', controlsHint: 'الأسهم / WASD · مسافة للإطلاق', startGame: 'ابدأ اللعب', fire: 'إطلاق', leaderboard: 'لوحة الصدارة', saveScore: 'حفظ', addPi9: '9 لغات Pi', gameOver: 'انتهت المهمة', emptyScores: 'لا توجد نتائج بعد.' },
  tr: { score: 'Puan', shield: 'Kalkan', wave: 'Dalga', pause: 'Duraklat', resume: 'Devam', readyTitle: 'Kalkışa Hazır', controlsHint: 'Oklar / WASD · Ateş için Boşluk', startGame: 'Başla', fire: 'Ateş', leaderboard: 'Skor Tablosu', saveScore: 'Kaydet', addPi9: '9 Pi Dili', gameOver: 'Oyun Bitti', emptyScores: 'Henüz skor yok.' },
};

let lang = localStorage.getItem('sh_lang') || (navigator.language?.startsWith('vi') ? 'vi' : 'en');
let dict = { ...BASE_DICT };
const t = (k) => dict[lang]?.[k] || dict.en[k] || k;

function applyI18n() {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.getAttribute('data-i18n'));
  }
  const sel = document.getElementById('langSelect');
  if (sel) {
    sel.innerHTML = Object.keys(dict).map((c) => `<option value="${c}" ${c === lang ? 'selected' : ''}>${c.toUpperCase()}</option>`).join('');
  }
}

const canvas = document.getElementById('gameCanvas');
const ctx = canvas.getContext('2d');
const state = { running: false, paused: false, score: 0, shield: 100, wave: 1, playerX: 400, bullets: [], enemies: [], keys: new Set(), lastShot: 0 };

function spawnEnemy() {
  state.enemies.push({ x: 30 + Math.random() * 740, y: -20, vy: 1.2 + state.wave * 0.25, r: 16 });
}

function resetGame() {
  state.running = true;
  state.paused = false;
  state.score = 0;
  state.shield = 100;
  state.wave = 1;
  state.playerX = 400;
  state.bullets = [];
  state.enemies = [];
  for (let i = 0; i < 4; i++) spawnEnemy();
  document.getElementById('gameOverlay').hidden = true;
  syncHud();
}

function syncHud() {
  document.getElementById('hudScore').textContent = String(state.score);
  document.getElementById('hudShield').textContent = `${state.shield}%`;
  document.getElementById('hudWave').textContent = String(state.wave);
}

function fireBullet() {
  const now = performance.now();
  if (now - state.lastShot < 180) return;
  state.lastShot = now;
  state.bullets.push({ x: state.playerX, y: 395, vy: -8 });
}

function tick() {
  ctx.fillStyle = '#020617';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  if (state.running && !state.paused) {
    if (state.keys.has('ArrowLeft') || state.keys.has('KeyA')) state.playerX = Math.max(24, state.playerX - 6);
    if (state.keys.has('ArrowRight') || state.keys.has('KeyD')) state.playerX = Math.min(776, state.playerX + 6);
    if (state.keys.has('Space')) fireBullet();

    state.bullets = state.bullets.filter((b) => { b.y += b.vy; return b.y > -10; });
    for (const e of state.enemies) e.y += e.vy;

    for (let ei = state.enemies.length - 1; ei >= 0; ei--) {
      const e = state.enemies[ei];
      for (let bi = state.bullets.length - 1; bi >= 0; bi--) {
        const b = state.bullets[bi];
        if (Math.hypot(e.x - b.x, e.y - b.y) < e.r + 6) {
          state.enemies.splice(ei, 1);
          state.bullets.splice(bi, 1);
          state.score += 100;
          state.wave = Math.max(1, 1 + Math.floor(state.score / 800));
          spawnEnemy();
          syncHud();
          break;
        }
      }
      if (e && e.y > 430) {
        state.enemies.splice(ei, 1);
        state.shield = Math.max(0, state.shield - 20);
        spawnEnemy();
        syncHud();
        if (state.shield <= 0) {
          state.running = false;
          document.getElementById('overlayTitle').textContent = t('gameOver');
          document.getElementById('gameOverlay').hidden = false;
        }
      }
    }
  }

  // Draw player starfighter
  ctx.fillStyle = '#38bdf8';
  ctx.beginPath();
  ctx.moveTo(state.playerX, 392);
  ctx.lineTo(state.playerX - 18, 426);
  ctx.lineTo(state.playerX + 18, 426);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#facc15';
  for (const b of state.bullets) ctx.fillRect(b.x - 2, b.y - 8, 4, 12);

  ctx.fillStyle = '#f43f5e';
  for (const e of state.enemies) {
    ctx.beginPath();
    ctx.arc(e.x, e.y, e.r, 0, Math.PI * 2);
    ctx.fill();
  }
  requestAnimationFrame(tick);
}

async function loadScores() {
  const res = await fetch('/api/scores');
  const data = await res.json();
  const list = document.getElementById('scoreList');
  const items = Array.isArray(data?.items) ? data.items : [];
  if (!items.length) {
    list.innerHTML = `<div style="color:var(--text-muted);font-size:0.9rem;">${t('emptyScores')}</div>`;
    return;
  }
  list.innerHTML = items.slice(0, 10).map((it, idx) => `
    <div class="sh-between" style="padding:0.45rem 0.6rem;border:1px solid var(--border);border-radius:8px;">
      <span>#${idx + 1} <strong>${String(it.player_name).replace(/[<>&"]/g, '')}</strong></span>
      <span class="sh-badge">${Number(it.score)}</span>
    </div>
  `).join('');
}

document.getElementById('startBtn')?.addEventListener('click', resetGame);
document.getElementById('pauseBtn')?.addEventListener('click', () => {
  if (!state.running) return;
  state.paused = !state.paused;
  document.getElementById('pauseBtn').textContent = state.paused ? t('resume') : t('pause');
});
document.getElementById('leftBtn')?.addEventListener('click', () => { state.playerX = Math.max(24, state.playerX - 28); });
document.getElementById('rightBtn')?.addEventListener('click', () => { state.playerX = Math.min(776, state.playerX + 28); });
document.getElementById('fireBtn')?.addEventListener('click', () => { if (!state.running) resetGame(); fireBullet(); });
window.addEventListener('keydown', (e) => { state.keys.add(e.code); });
window.addEventListener('keyup', (e) => { state.keys.delete(e.code); });
document.getElementById('langSelect')?.addEventListener('change', (e) => {
  lang = e.target.value;
  localStorage.setItem('sh_lang', lang);
  applyI18n();
});
document.getElementById('addPi9Btn')?.addEventListener('click', () => {
  dict = { ...dict, ...PI9_EXTRA };
  applyI18n();
});
document.getElementById('scoreForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('playerNameInput').value.trim();
  if (!name) return;
  await fetch('/api/scores', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ player_name: name, score: state.score, wave: state.wave }),
  });
  document.getElementById('playerNameInput').value = '';
  await loadScores();
});

hydrateIcons();
applyI18n();
loadScores().catch(() => {});
requestAnimationFrame(tick);
