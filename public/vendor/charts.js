/**
 * SoloHost Local Chart Kit (Zero-dependency responsive SVG charts, theme-aware)
 */
function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const PALETTE = [
  'var(--primary, #2563eb)',
  'var(--success, #16a34a)',
  'var(--warning, #d97706)',
  'var(--danger, #dc2626)',
  '#8b5cf6',
  '#06b6d4',
];

export function renderBarChart(container, data = [], { height = 220, emptyText = 'No data' } = {}) {
  if (!container) return;
  const rows = Array.isArray(data) ? data.filter((d) => d && Number.isFinite(Number(d.value))) : [];
  if (!rows.length) {
    container.innerHTML = `<div style="padding:1.5rem;text-align:center;color:var(--text-muted,#64748b);">${esc(emptyText)}</div>`;
    return;
  }
  const w = 560;
  const h = Number(height) || 220;
  const padL = 36;
  const padB = 34;
  const padT = 18;
  const maxVal = Math.max(1, ...rows.map((r) => Number(r.value) || 0));
  const plotW = w - padL - 16;
  const plotH = h - padT - padB;
  const step = plotW / rows.length;
  const barW = Math.max(12, Math.min(48, step * 0.62));

  const bars = rows.map((r, i) => {
    const val = Number(r.value) || 0;
    const bh = Math.round((val / maxVal) * plotH);
    const x = padL + i * step + (step - barW) / 2;
    const y = padT + (plotH - bh);
    const color = r.color || PALETTE[i % PALETTE.length];
    return `
      <g>
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, bh)}" rx="5" fill="${color}" />
        <text x="${(x + barW / 2).toFixed(1)}" y="${Math.max(12, y - 5).toFixed(1)}" text-anchor="middle" font-size="11" fill="var(--text,#0f172a)">${esc(val)}</text>
        <text x="${(x + barW / 2).toFixed(1)}" y="${h - 10}" text-anchor="middle" font-size="11" fill="var(--text-muted,#64748b)">${esc(String(r.label || '').slice(0, 12))}</text>
      </g>
    `;
  }).join('');

  container.innerHTML = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;" role="img" aria-label="Bar chart"><line x1="${padL}" y1="${padT + plotH}" x2="${w - 12}" y2="${padT + plotH}" stroke="var(--border,#e2e8f0)" stroke-width="1"/>${bars}</svg>`;
}

export function renderLineChart(container, data = [], { height = 220, emptyText = 'No data' } = {}) {
  if (!container) return;
  const rows = Array.isArray(data) ? data.filter((d) => d && Number.isFinite(Number(d.value))) : [];
  if (!rows.length) {
    container.innerHTML = `<div style="padding:1.5rem;text-align:center;color:var(--text-muted,#64748b);">${esc(emptyText)}</div>`;
    return;
  }
  const w = 560;
  const h = Number(height) || 220;
  const padL = 32;
  const padB = 34;
  const padT = 18;
  const maxVal = Math.max(1, ...rows.map((r) => Number(r.value) || 0));
  const plotW = w - padL - 20;
  const plotH = h - padT - padB;
  const pts = rows.map((r, i) => {
    const x = rows.length === 1 ? padL + plotW / 2 : padL + (i / (rows.length - 1)) * plotW;
    const y = padT + plotH - ((Number(r.value) || 0) / maxVal) * plotH;
    return { x, y, label: r.label, value: r.value };
  });
  const poly = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const dots = pts.map((p) => `
    <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="var(--primary,#2563eb)" />
    <text x="${p.x.toFixed(1)}" y="${h - 10}" text-anchor="middle" font-size="11" fill="var(--text-muted,#64748b)">${esc(String(p.label || '').slice(0, 10))}</text>
  `).join('');

  container.innerHTML = `<svg viewBox="0 0 ${w} ${h}" style="width:100%;height:auto;display:block;" role="img" aria-label="Line chart"><line x1="${padL}" y1="${padT + plotH}" x2="${w - 12}" y2="${padT + plotH}" stroke="var(--border,#e2e8f0)" stroke-width="1"/><polyline fill="none" stroke="var(--primary,#2563eb)" stroke-width="2.5" points="${poly}" />${dots}</svg>`;
}

export function renderDonutChart(container, data = [], { size = 180, emptyText = 'No data' } = {}) {
  if (!container) return;
  const rows = Array.isArray(data) ? data.filter((d) => Number(d?.value) > 0) : [];
  if (!rows.length) {
    container.innerHTML = `<div style="padding:1.5rem;text-align:center;color:var(--text-muted,#64748b);">${esc(emptyText)}</div>`;
    return;
  }
  const total = rows.reduce((s, r) => s + Number(r.value), 0);
  const r = 64;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const slices = rows.map((row, i) => {
    const frac = Number(row.value) / total;
    const dash = frac * c;
    const el = `<circle cx="90" cy="90" r="${r}" fill="transparent" stroke="${row.color || PALETTE[i % PALETTE.length]}" stroke-width="22" stroke-dasharray="${dash.toFixed(2)} ${c.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 90 90)" />`;
    offset += dash;
    return el;
  }).join('');

  const legend = rows.map((row, i) => `<div style="display:flex;align-items:center;gap:6px;font-size:0.85rem;"><span style="width:10px;height:10px;border-radius:99px;background:${row.color || PALETTE[i % PALETTE.length]};display:inline-block;"></span><span>${esc(row.label)}: <strong>${esc(row.value)}</strong></span></div>`).join('');

  container.innerHTML = `<div style="display:flex;flex-wrap:wrap;align-items:center;gap:1rem;"><svg width="${size}" height="${size}" viewBox="0 0 180 180" role="img" aria-label="Donut chart">${slices}<text x="90" y="95" text-anchor="middle" font-size="18" font-weight="700" fill="var(--text,#0f172a)">${esc(total)}</text></svg><div style="display:flex;flex-direction:column;gap:4px;">${legend}</div></div>`;
}

if (typeof window !== 'undefined') {
  window.SoloCharts = { renderBarChart, renderLineChart, renderDonutChart };
}
