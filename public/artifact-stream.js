/**
 * Artifact Card UI bound to IncrementalBlockParser events over SSE.
 * States: streaming | diff_ready | applied | error
 * Never auto-applies incomplete blocks (missing close tag).
 */
(function (global) {
  const cards = new Map();

  function ensureHost() {
    let host = document.getElementById('pafArtifactHost');
    if (host) return host;
    host = document.createElement('div');
    host.id = 'pafArtifactHost';
    host.className = 'paf-artifact-host';
    const chat = document.getElementById('chat');
    if (chat && chat.parentElement) chat.parentElement.appendChild(host);
    else document.body.appendChild(host);
    return host;
  }

  function renderCard(artifact) {
    const host = ensureHost();
    let el = cards.get(artifact.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'paf-artifact-card';
      el.dataset.artifactId = artifact.id;
      el.innerHTML = [
        '<div class="paf-artifact-head">',
        '<span class="paf-artifact-kind"></span>',
        '<span class="paf-artifact-path"></span>',
        '<span class="paf-artifact-status"></span>',
        '</div>',
        '<pre class="paf-artifact-body"></pre>',
        '<div class="paf-artifact-actions"></div>',
      ].join('');
      host.appendChild(el);
      cards.set(artifact.id, el);
    }
    el.dataset.status = artifact.status || 'streaming';
    el.querySelector('.paf-artifact-kind').textContent = artifact.kind || 'write';
    el.querySelector('.paf-artifact-path').textContent = artifact.path || '';
    el.querySelector('.paf-artifact-status').textContent = artifact.status || 'streaming';
    const body = el.querySelector('.paf-artifact-body');
    if (artifact.content != null) body.textContent = String(artifact.content).slice(0, 12000);
    const actions = el.querySelector('.paf-artifact-actions');
    actions.innerHTML = '';
    if (artifact.status === 'diff_ready') {
      const note = document.createElement('span');
      note.className = 'muted';
      note.textContent = 'Ready — apply only after review (incomplete tags are never applied).';
      actions.appendChild(note);
    }
    if (artifact.status === 'error') {
      const note = document.createElement('span');
      note.className = 'error';
      note.textContent = artifact.error || 'Incomplete artifact (stream ended before closing tag).';
      actions.appendChild(note);
    }
    return el;
  }

  function onStreamChunk(chunk) {
    if (!chunk) return;
    if (chunk.type === 'artifact' && chunk.artifact) {
      renderCard(chunk.artifact);
    }
    if (chunk.type === 'artifact_delta' && chunk.id) {
      const el = cards.get(chunk.id);
      if (!el) return;
      const body = el.querySelector('.paf-artifact-body');
      if (body && chunk.delta) body.textContent = (body.textContent || '') + chunk.delta;
      el.dataset.status = 'streaming';
      el.querySelector('.paf-artifact-status').textContent = 'streaming';
    }
  }

  function reset() {
    cards.clear();
    const host = document.getElementById('pafArtifactHost');
    if (host) host.innerHTML = '';
  }

  global.PafArtifactStream = { onStreamChunk, renderCard, reset };
})(typeof window !== 'undefined' ? window : globalThis);
