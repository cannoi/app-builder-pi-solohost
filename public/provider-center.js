/* Ultra-simple AI Provider Center & separate Guide/Catalog/Advanced overlays — vanilla JS, zero deps. */
(() => {
  const esc = (v) => String(v ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
  const t = (key, fallback) => {
    const val = window.PAF_I18N?.t ? window.PAF_I18N.t(key, fallback) : fallback;
    return val && val !== key ? val : fallback;
  };

  function copyableUrlHtml(url) {
    const clean = String(url || '').trim();
    if (!clean || !/^https?:\/\//i.test(clean)) return '';
    return `<div class="pc-copy-url-row"><a class="pc-copy-url-text" href="${esc(clean)}" target="_blank" rel="noopener noreferrer" title="${esc(t('pc.openLink', 'Open'))}">${esc(clean)}</a><a class="pc-open-btn" href="${esc(clean)}" target="_blank" rel="noopener noreferrer">${esc(t('pc.openLink', 'Open'))} ↗</a><button type="button" class="pc-copy-btn" data-pc-copy-url="${esc(clean)}">${esc(t('pc.copyLink', 'Copy'))}</button></div>`;
  }

  async function copyTextSafe(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }

  function bindCopyHandlers(root) {
    if (!root || root.__pcCopyBound) return;
    root.__pcCopyBound = true;
    root.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-pc-copy-url]');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const url = btn.getAttribute('data-pc-copy-url') || '';
      const ok = await copyTextSafe(url);
      const old = btn.textContent;
      btn.textContent = ok ? t('pc.copied', 'Copied!') : t('pc.copyFailed', 'Select URL');
      setTimeout(() => { btn.textContent = old; }, 1600);
    });
  }

  const state = {
    catalog: null,
    hub: null,
    filter: 'all', // all | free | nocard | local
    guideProviderId: null,
  };

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.code = data.code;
      err.requiresLanConfirm = data.requiresLanConfirm;
      throw err;
    }
    return data;
  }

  function avatarHtml(provider) {
    const av = provider?.avatar || { letter: (provider?.name || provider?.id || 'A')[0]?.toUpperCase() || 'A', color: '#4f46e5' };
    return `<span class="pc-avatar" style="--pc-av:${esc(av.color)}">${esc(av.letter)}</span>`;
  }

  function tierBadgeHtml(tier) {
    const label = String(tier || 'UNKNOWN');
    if (label === 'UNKNOWN') return '';
    const cls = label === 'PAID' ? 'warn' : (label === 'LOCAL AI' || label === 'FREE FOREVER' ? 'ok' : (label === 'FREE TIER' ? 'info' : 'muted'));
    return `<span class="pc-badge pc-tone-${cls}">${esc(label)}</span>`;
  }

  function healthBadgeHtml(conn) {
    const badge = conn?.healthBadge || { state: conn?.healthState || 'UNKNOWN', tone: 'muted', symbol: '?' };
    return `<span class="pc-badge pc-tone-${esc(badge.tone)}">${esc(badge.symbol)} ${esc(t(`pc.health.${badge.state}`, badge.state))}</span>`;
  }

  function setStatus(msg) {
    const el = document.getElementById('settingsState');
    if (el) el.textContent = msg;
  }

  function ensureModal(id, title, bodyHtml) {
    let modal = document.getElementById(id);
    if (!modal) {
      modal = document.createElement('div');
      modal.id = id;
      modal.className = 'modal pc-overlay';
      modal.hidden = true;
      modal.innerHTML = `<div class="sheet st-sheet pc-overlay-sheet"><div class="sheetHead"><h2 class="pc-ov-title"></h2><button type="button" class="iconBtn pc-ov-close" aria-label="Close">✕</button></div><div class="pc-ov-body"></div></div>`;
      document.body.appendChild(modal);
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.closest('.pc-ov-close') || e.target.closest('[data-pc-close]')) {
          modal.hidden = true;
        }
      });
    }
    const titleEl = modal.querySelector('.pc-ov-title');
    if (titleEl) titleEl.textContent = title;
    if (bodyHtml != null) {
      const body = modal.querySelector('.pc-ov-body');
      if (body) body.innerHTML = bodyHtml;
    }
    return modal;
  }

  function updateConnectedVisibility() {
    const list = document.getElementById('hubList');
    if (!list) return;
    const hasRows = Boolean(list.querySelector('.hubRow'));
    list.hidden = !hasRows;
  }

  function updateVaultWarning(hub) {
    const el = document.getElementById('pcVaultWarn');
    if (!el) return;
    if (hub?.vault?.keyStorageWarning) {
      el.hidden = false;
      el.textContent = t('pc.vault.warn', 'Keys are encrypted locally. For stronger backup separation, set AI_HUB_MASTER_KEY or AI_HUB_KEY_FILE outside data/, or use encrypted backup below.');
    } else {
      el.hidden = true;
    }
  }

  function selectProviderInSettings(providerId) {
    const dd = document.getElementById('hubProvider');
    if (!dd) return;
    let opt = Array.from(dd.options).find((o) => o.value === providerId);
    if (!opt && state.catalog?.providers) {
      const meta = state.catalog.providers.find((p) => p.id === providerId);
      if (meta) {
        opt = document.createElement('option');
        opt.value = meta.id;
        opt.textContent = meta.name;
        dd.appendChild(opt);
      }
    }
    dd.value = providerId;
    dd.dispatchEvent(new Event('change'));
    const cat = document.getElementById('aiCatalogModal');
    if (cat) cat.hidden = true;
    const settings = document.getElementById('settings');
    if (settings) settings.hidden = false;
    setTimeout(() => document.getElementById('hubKey')?.focus(), 40);
  }

  async function ensureCatalogLoaded() {
    if (state.catalog) return state.catalog;
    state.catalog = await api('/api/ai/catalog/full');
    return state.catalog;
  }

  async function refreshHubQuiet() {
    try {
      state.hub = await api('/api/ai/hub');
      updateVaultWarning(state.hub);
      updateConnectedVisibility();
    } catch {}
  }

  // Technical LAN / Personal AI Hub checkboxes intentionally omitted from ordinary-user Settings UI.

  // 1) SEPARATE AI CATALOG & GUIDE OVERLAY
  async function openAiCatalog({ initialGuideId = null } = {}) {
    state.guideProviderId = initialGuideId;
    const modal = ensureModal('aiCatalogModal', t('st.catalogTitle', 'Choose an AI Provider'));
    modal.hidden = false;
    const body = modal.querySelector('.pc-ov-body');
    body.innerHTML = `<div class="muted">${esc(t('st.loading', 'Loading…'))}</div>`;
    try {
      await ensureCatalogLoaded();
      renderAiCatalogBody(modal);
    } catch (err) {
      body.innerHTML = `<div class="muted">${esc(err.message)}</div>`;
    }
  }

  function renderAiCatalogBody(modal) {
    const body = modal.querySelector('.pc-ov-body');
    const cat = state.catalog || { providers: [], bestPicks: [], attribution: null };

    // Inline 8-step guide view for a chosen provider
    if (state.guideProviderId) {
      const prov = (cat.providers || []).find((p) => p.id === state.guideProviderId) || cat.providers?.[0];
      if (prov) {
        const steps = prov.guide?.steps || [];
        modal.querySelector('.pc-ov-title').textContent = `${prov.name} — ${t('pc.tab.guide', 'Guide')}`;
        body.innerHTML = `
          <div class="st-guide-top">
            <button type="button" class="st-link-btn" id="pcGuideBack">← ${esc(t('st.back', 'Back'))}</button>
            ${prov.verified ? `<span class="muted st-tiny">${esc(t('pc.verified', 'verified'))} ${esc(prov.verified)}</span>` : ''}
          </div>
          <ol class="pc-guide-steps">
            ${steps.map((s) => `<li>${esc(t(s.key, s.key))}${s.url ? copyableUrlHtml(s.url) : ''}</li>`).join('')}
          </ol>
          ${prov.keyUrl ? `<div class="pc-copy-card"><span class="muted st-tiny">${esc(t('pc.copyLinkHint', 'Open directly or copy this URL:'))}</span>${copyableUrlHtml(prov.keyUrl)}</div>` : ''}
          <div class="st-guide-actions">
            ${prov.keyUrl ? `<a class="st-btn-link primary" href="${esc(prov.keyUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('pc.getKey', 'Get key'))} ↗</a>` : ''}
            ${prov.docsUrl && prov.docsUrl !== prov.keyUrl ? `<a class="st-btn-link" href="${esc(prov.docsUrl)}" target="_blank" rel="noopener noreferrer">${esc(t('pc.docs', 'Docs'))} ↗</a>` : ''}
            <button type="button" class="primary" id="pcGuideUse">${esc(t('st.iHaveKeyUse', 'I got the key → Use'))} ${esc(prov.name)}</button>
          </div>
        `;
        bindCopyHandlers(body);
        body.querySelector('#pcGuideBack')?.addEventListener('click', () => {
          state.guideProviderId = null;
          renderAiCatalogBody(modal);
        });
        body.querySelector('#pcGuideUse')?.addEventListener('click', () => selectProviderInSettings(prov.id));
        return;
      }
    }

    modal.querySelector('.pc-ov-title').textContent = t('st.catalogTitle', 'Choose an AI Provider');
    const picks = (cat.bestPicks || []).slice(0, 9);
    body.innerHTML = `
      <div class="st-guide-top">
        <button type="button" class="st-link-btn" data-pc-close>← ${esc(t('st.backSettings', 'Back to Settings'))}</button>
        <span class="muted st-tiny">${(cat.providers || []).length} providers</span>
      </div>
      <div class="pc-filters">
        <input id="pcSearch" type="search" placeholder="${esc(t('pc.filter.search', 'Search providers...'))}">
      </div>
      <div class="st-chips">
        ${[
          ['all', t('st.filter.all', 'All')],
          ['free', t('st.filter.free', 'Free')],
          ['nocard', t('pc.filter.noCard', 'No card')],
          ['local', t('pc.privacy.local', 'Local only')],
        ].map(([k, lbl]) => `<button type="button" class="st-chip ${state.filter === k ? 'active' : ''}" data-pc-filter="${k}">${esc(lbl)}</button>`).join('')}
      </div>
      ${picks.length ? `<div class="pc-picks"><div class="pc-subhead">${esc(t('pc.bestPicks', 'Quick picks'))}</div><div class="pc-pick-grid">${picks.map((bp) => `
        <button type="button" class="pc-pick" data-pc-guide="${esc(bp.providerId)}">
          <strong>${esc(bp.need)}</strong>
          <span class="muted">${esc(bp.provider)} · ${esc(bp.signup)}</span>
        </button>`).join('')}</div></div>` : ''}
      <div id="pcCatList" class="pc-list"></div>
      <div class="pc-attrib muted">${esc(t('pc.attribPrefix', 'Seed data:'))} <a href="${esc(cat.attribution?.url || 'https://github.com/RitOnchain/awesome-free-ai-apis')}" target="_blank" rel="noopener noreferrer">${esc(cat.attribution?.name || 'Awesome Free AI APIs')}</a> (${esc(cat.attribution?.license || 'CC BY 4.0')}).</div>
    `;
    const draw = () => {
      const q = (body.querySelector('#pcSearch')?.value || '').trim().toLowerCase();
      const list = (cat.providers || []).filter((p) => {
        if (q && !`${p.id} ${p.name} ${p.freeOffer || ''}`.toLowerCase().includes(q)) return false;
        if (state.filter === 'free' && !['FREE FOREVER', 'FREE TIER', 'TRIAL'].includes(p.pricingTier)) return false;
        if (state.filter === 'nocard' && p.signup?.card !== false) return false;
        if (state.filter === 'local' && p.pricingTier !== 'LOCAL AI' && p.privacyClass !== 'LOCAL_ONLY') return false;
        return true;
      });
      const box = body.querySelector('#pcCatList');
      if (!box) return;
      box.innerHTML = list.map((p) => `
        <div class="pc-card">
          ${avatarHtml(p)}
          <div class="pc-card-body">
            <div class="pc-card-title"><strong>${esc(p.name)}</strong> ${tierBadgeHtml(p.pricingTier)}</div>
            <div class="pc-card-meta muted">${esc(p.freeOffer || p.quota || p.signup?.summary || '')}</div>
            <div class="pc-card-actions">
              <button type="button" class="pc-primary-mini" data-pc-select="${esc(p.id)}">${esc(t('pc.useProvider', 'Connect'))}</button>
              <button type="button" data-pc-guide="${esc(p.id)}">${esc(t('st.howToGetKey', 'How to get key'))}</button>
              ${p.keyUrl ? `<a class="st-btn-link" href="${esc(p.keyUrl)}" target="_blank" rel="noopener noreferrer">↗</a>` : ''}
            </div>
          </div>
        </div>
      `).join('') || `<div class="muted">${esc(t('pc.noMatches', 'No providers match your filters.'))}</div>`;
    };
    draw();
    body.querySelector('#pcSearch')?.addEventListener('input', draw);
    body.onclick = (e) => {
      const chip = e.target.closest('[data-pc-filter]');
      if (chip) {
        state.filter = chip.dataset.pcFilter;
        body.querySelectorAll('[data-pc-filter]').forEach((c) => c.classList.toggle('active', c.dataset.pcFilter === state.filter));
        draw();
        return;
      }
      const sel = e.target.closest('[data-pc-select]');
      if (sel) { selectProviderInSettings(sel.dataset.pcSelect); return; }
      const g = e.target.closest('[data-pc-guide]');
      if (g) { state.guideProviderId = g.dataset.pcGuide; renderAiCatalogBody(modal); }
    };
  }

  // 2) SEPARATE GITHUB TOKEN GUIDE OVERLAY
  function openGithubGuide() {
    const tokenUrl = 'https://github.com/settings/tokens/new?description=App%20Builder%20Pi%20SoloHost&scopes=repo';
    const modal = ensureModal('ghGuideModal', t('gh.guide.title', 'How to get a GitHub Token'), `
      <div class="st-guide-top">
        <button type="button" class="st-link-btn" data-pc-close>← ${esc(t('st.backSettings', 'Back to Settings'))}</button>
      </div>
      <ol class="pc-guide-steps">
        <li>${esc(t('gh.guide.s1', 'Open GitHub token page (sign in if needed).'))}</li>
        <li>${esc(t('gh.guide.s2', 'Pick an expiration date and keep the "repo" permission checked.'))}</li>
        <li>${esc(t('gh.guide.s3', 'Click "Generate token" and copy the token (starts with ghp_).'))}</li>
        <li>${esc(t('gh.guide.s4', 'Come back to Settings, enter your GitHub username/org, paste the token, and click Save.'))}</li>
      </ol>
      <div class="pc-copy-card"><span class="muted st-tiny">${esc(t('pc.copyLinkHint', 'Or copy this URL and open it in your browser:'))}</span>${copyableUrlHtml(tokenUrl)}</div>
      <div class="st-guide-actions">
        <a class="st-btn-link primary" href="${tokenUrl}" target="_blank" rel="noopener noreferrer">${esc(t('gh.guide.openBtn', 'Open GitHub token page'))} ↗</a>
        <button type="button" data-pc-close>${esc(t('st.backSettings', 'Back to Settings'))}</button>
      </div>
    `);
    bindCopyHandlers(modal);
    modal.hidden = false;
  }

  // 3) SEPARATE ADVANCED ROUTING / MULTI-KEY / BACKUP OVERLAY
  async function openRoutingOverlay() {
    const modal = ensureModal('aiRoutingModal', t('st.openRouting', 'Routing, backup & multiple keys'));
    modal.hidden = false;
    const body = modal.querySelector('.pc-ov-body');
    body.innerHTML = `<div class="muted">${esc(t('st.loading', 'Loading…'))}</div>`;
    await refreshHubQuiet();
    const hub = state.hub || {};
    const conns = hub.connections || [];
    body.innerHTML = `
      <div class="st-guide-top">
        <button type="button" class="st-link-btn" data-pc-close>← ${esc(t('st.backSettings', 'Back to Settings'))}</button>
      </div>
      <div class="pc-section">
        <div class="pc-subhead">${esc(t('pc.routing.title', 'Routing policy'))}</div>
        <div class="pc-row">
          <label>${esc(t('pc.routing.mode', 'Mode'))}
            <select id="pcRoutingMode">
              ${['AUTO', 'MANUAL', 'TASK', 'COST_AWARE', 'QUALITY_AWARE'].map((m) => `<option value="${m}" ${hub.routingMode === m ? 'selected' : ''}>${m}</option>`).join('')}
            </select>
          </label>
          <button type="button" id="pcSaveRouting" class="primary">${esc(t('pc.routing.save', 'Save policy'))}</button>
        </div>
      </div>
      <div class="pc-section">
        <div class="pc-subhead">${esc(t('pc.keys.title', 'Multi-key manager'))}</div>
        ${conns.length ? conns.map((c) => `
          <div class="pc-key-group">
            <div><strong>${esc(c.name)}</strong> ${healthBadgeHtml(c)}</div>
            <div class="pc-keys">
              ${(c.keys || []).map((k) => `
                <div class="pc-key-row">
                  <span>${k.active ? '★' : '○'} ${esc(k.label)} · ${esc(k.masked || 'key')}${k.revoked ? ` <span class="pc-badge pc-tone-bad">${esc(t('pc.keys.revoked', 'Revoked?'))}</span>` : ''}</span>
                  <span>
                    ${k.active ? '' : `<button type="button" data-pc-key-act="${esc(c.id)}|${esc(k.ref)}">${esc(t('pc.keys.use', 'Use'))}</button>`}
                    <button type="button" data-pc-key-del="${esc(c.id)}|${esc(k.ref)}">×</button>
                  </span>
                </div>
              `).join('')}
            </div>
            <div class="pc-add-key">
              <input type="text" placeholder="${esc(t('pc.keys.labelPlaceholder', 'Label (e.g. backup)'))}" data-pc-key-label="${esc(c.id)}">
              <input type="password" autocomplete="off" placeholder="${esc(t('pc.keys.pastePlaceholder', 'Paste backup key'))}" data-pc-key-val="${esc(c.id)}">
              <button type="button" data-pc-key-add="${esc(c.id)}">＋</button>
            </div>
          </div>
        `).join('') : `<div class="muted">${esc(t('pc.noConnections', 'No providers connected yet.'))}</div>`}
      </div>
      <div class="pc-section">
        <div class="pc-subhead">${esc(t('pc.backup.title', 'Encrypted backup & restore'))}</div>
        <div class="pc-row">
          <input type="password" id="pcBackupPass" autocomplete="off" placeholder="${esc(t('pc.backup.passPlaceholder', 'Passphrase (min 8 chars)'))}">
          <button type="button" id="pcBackupExport">${esc(t('pc.backup.export', 'Export encrypted backup'))}</button>
          <input type="file" id="pcBackupFile" accept=".json,application/json" hidden>
          <button type="button" id="pcBackupImportBtn">${esc(t('pc.backup.import', 'Restore backup'))}</button>
        </div>
      </div>
      <p class="st-status muted" id="pcRoutingStatus"></p>
    `;
    const rStatus = (m) => { const el = body.querySelector('#pcRoutingStatus'); if (el) el.textContent = m; };
    body.querySelector('#pcSaveRouting')?.addEventListener('click', async () => {
      try {
        await api('/api/ai/hub/routing', {
          method: 'POST',
          body: JSON.stringify({
            routingMode: body.querySelector('#pcRoutingMode').value,
          }),
        });
        rStatus(t('pc.routing.saved', 'Routing policy saved.'));
      } catch (err) { rStatus(err.message); }
    });
    body.querySelector('#pcBackupExport')?.addEventListener('click', async () => {
      const pw = body.querySelector('#pcBackupPass').value;
      try {
        const r = await api('/api/ai/hub/backup/export', { method: 'POST', body: JSON.stringify({ passphrase: pw }) });
        const blob = new Blob([JSON.stringify(r.backup, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'ai-provider-vault-backup.json'; a.click();
        URL.revokeObjectURL(url);
        rStatus(t('pc.backup.exported', 'Encrypted backup downloaded.'));
      } catch (err) { rStatus(err.message); }
    });
    const fileInp = body.querySelector('#pcBackupFile');
    body.querySelector('#pcBackupImportBtn')?.addEventListener('click', () => fileInp?.click());
    fileInp?.addEventListener('change', async () => {
      const f = fileInp.files?.[0];
      if (!f) return;
      try {
        const backup = JSON.parse(await f.text());
        const pw = body.querySelector('#pcBackupPass').value;
        const r = await api('/api/ai/hub/backup/import', { method: 'POST', body: JSON.stringify({ backup, passphrase: pw, merge: true }) });
        rStatus(`${t('pc.backup.restored', 'Restored keys:')} ${r.importedKeys}`);
        openRoutingOverlay();
      } catch (err) { rStatus(err.message); }
      fileInp.value = '';
    });
    body.onclick = async (e) => {
      const add = e.target.closest('[data-pc-key-add]');
      if (add) {
        const id = add.dataset.pcKeyAdd;
        const label = body.querySelector(`[data-pc-key-label="${id}"]`)?.value || 'Backup';
        const apiKey = body.querySelector(`[data-pc-key-val="${id}"]`)?.value?.trim() || '';
        try {
          await api('/api/ai/hub/keys/add', { method: 'POST', body: JSON.stringify({ id, apiKey, label }) });
          openRoutingOverlay();
        } catch (err) { rStatus(err.message); }
        return;
      }
      const act = e.target.closest('[data-pc-key-act]');
      if (act) {
        const [id, keyRef] = act.dataset.pcKeyAct.split('|');
        try {
          await api('/api/ai/hub/keys/activate', { method: 'POST', body: JSON.stringify({ id, keyRef }) });
          openRoutingOverlay();
        } catch (err) { rStatus(err.message); }
        return;
      }
      const del = e.target.closest('[data-pc-key-del]');
      if (del) {
        const [id, keyRef] = del.dataset.pcKeyDel.split('|');
        try {
          await api('/api/ai/hub/keys/remove', { method: 'POST', body: JSON.stringify({ id, keyRef }) });
          openRoutingOverlay();
        } catch (err) { rStatus(err.message); }
      }
    };
  }

  // 4) SEPARATE HEALTH & USAGE OVERLAY
  async function openHealthOverlay() {
    const modal = ensureModal('aiHealthModal', t('st.openHealth', 'Connection health & usage'));
    modal.hidden = false;
    const body = modal.querySelector('.pc-ov-body');
    body.innerHTML = `<div class="muted">${esc(t('st.loading', 'Loading…'))}</div>`;
    await refreshHubQuiet();
    let usage = { totalCalls: 0, totalTokens: 0, tokenSource: 'unknown', byProvider: [] };
    try {
      const r = await api('/api/ai/hub/usage');
      usage = r.usage || usage;
    } catch {}
    const conns = state.hub?.connections || [];
    body.innerHTML = `
      <div class="st-guide-top">
        <button type="button" class="st-link-btn" data-pc-close>← ${esc(t('st.backSettings', 'Back to Settings'))}</button>
        <button type="button" id="pcCheckAll" class="pc-mini-btn">${esc(t('pc.health.checkAll', 'Check all'))}</button>
      </div>
      <div class="pc-section">
        <div class="pc-subhead">${esc(t('pc.health.title', 'Connection health'))}</div>
        ${conns.length ? conns.map((c) => `
          <div class="pc-card">
            ${avatarHtml(c)}
            <div class="pc-card-body">
              <div class="pc-card-title"><strong>${esc(c.name)}</strong> ${healthBadgeHtml(c)} ${tierBadgeHtml(c.pricingTier)}</div>
              <div class="pc-card-meta muted">${esc(c.masked || 'key')} · ${c.verifiedCount || 0}/${(c.models || []).length} ${esc(t('pc.models', 'models'))}${c.lastError ? ` · ${esc(c.lastError)}` : ''}</div>
            </div>
            <button type="button" class="pc-mini-btn" data-pc-probe="${esc(c.id)}">${esc(t('pc.health.probe', 'Probe'))}</button>
          </div>
        `).join('') : `<div class="muted">${esc(t('pc.noConnections', 'No providers connected yet.'))}</div>`}
      </div>
      <div class="pc-section">
        <div class="pc-subhead">${esc(t('pc.usage.title', 'Usage & token provenance'))}</div>
        <div class="pc-card-meta muted">${esc(t('pc.usage.calls', 'Calls:'))} <strong>${usage.totalCalls}</strong> · ${esc(t('pc.usage.tokens', 'Tokens:'))} <strong>${usage.totalTokens}</strong> (${esc(usage.tokenSource)})</div>
        ${(usage.byProvider || []).length ? `<div class="pc-list">${usage.byProvider.map((u) => `
          <div class="pc-key-row"><span>${esc(u.provider)} / ${esc(u.model)}</span><span class="muted">${u.calls} · ${u.tokens} tok (${esc(u.tokenSource)}) · ${u.avgLatencyMs}ms</span></div>
        `).join('')}</div>` : ''}
      </div>
      <p class="st-status muted" id="pcHealthStatus"></p>
    `;
    const hStatus = (m) => { const el = body.querySelector('#pcHealthStatus'); if (el) el.textContent = m; };
    body.querySelector('#pcCheckAll')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      hStatus(t('pc.health.checking', 'Checking connections...'));
      try {
        await api('/api/ai/hub/health', { method: 'POST', body: '{}' });
        hStatus(t('pc.health.done', 'Health check complete.'));
        openHealthOverlay();
      } catch (err) { hStatus(err.message); }
    });
    body.onclick = async (e) => {
      const pBtn = e.target.closest('[data-pc-probe]');
      if (!pBtn) return;
      pBtn.disabled = true;
      try {
        const r = await api('/api/ai/hub/probe-capabilities', { method: 'POST', body: JSON.stringify({ id: pBtn.dataset.pcProbe }) });
        hStatus(`${r.model}: chat=${r.probed?.chat}, json=${r.probed?.structured_output}, tools=${r.probed?.tools}`);
        openHealthOverlay();
      } catch (err) { hStatus(err.message); pBtn.disabled = false; }
    };
  }

  function bindSettingsLinks() {
    document.getElementById('stAiNoKey')?.addEventListener('click', () => openAiCatalog());
    document.getElementById('stGhNoKey')?.addEventListener('click', () => openGithubGuide());
    document.getElementById('stOpenCatalog')?.addEventListener('click', () => openAiCatalog());
    document.getElementById('stOpenRouting')?.addEventListener('click', () => openRoutingOverlay());
    document.getElementById('stOpenHealth')?.addEventListener('click', () => openHealthOverlay());

    // Keep #hubList cleanly hidden whenever there are no connected AI providers.
    const hubList = document.getElementById('hubList');
    if (hubList && !hubList.__pcObserved) {
      hubList.__pcObserved = true;
      const obs = new MutationObserver(updateConnectedVisibility);
      obs.observe(hubList, { childList: true, subtree: true });
    }
    updateConnectedVisibility();
  }

  // Expose tiny helper for tests / programmatic opening
  window.PAF_PROVIDER_CENTER = { openAiCatalog, openGithubGuide, openRoutingOverlay, openHealthOverlay, setStatus };

  document.addEventListener('DOMContentLoaded', () => {
    bindSettingsLinks();
    document.getElementById('settingsBtn')?.addEventListener('click', () => {
      bindSettingsLinks();
      // Always collapse More options + Model details for a calm clean entry.
      const more = document.getElementById('stMoreDetails');
      if (more) more.open = false;
      refreshHubQuiet();
    });
  });
})();
