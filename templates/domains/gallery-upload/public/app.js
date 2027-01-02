const form = document.getElementById('upload-form');
const titleInput = document.getElementById('photo-title');
const fileInput = document.getElementById('photo-file');
const statusEl = document.getElementById('status-msg');
const gridEl = document.getElementById('gallery-grid');
const countEl = document.getElementById('photo-count');

function readErrorMessage(payload, fallback = 'Request failed') {
  if (!payload) return fallback;
  if (typeof payload.error === 'string') return payload.error;
  if (payload.error && typeof payload.error.message === 'string') return payload.error.message;
  if (typeof payload.message === 'string') return payload.message;
  return fallback;
}

function setStatus(msg, isError = false) {
  statusEl.textContent = msg || '';
  statusEl.className = isError ? 'status error' : 'status';
}

function renderPhotos(photos = []) {
  countEl.textContent = `${photos.length} ${photos.length === 1 ? 'photo' : 'photos'}`;
  gridEl.innerHTML = '';
  for (const photo of photos) {
    const card = document.createElement('article');
    card.className = 'card';
    const img = document.createElement('img');
    img.src = photo.url;
    img.alt = photo.title || photo.originalName || 'Photo';
    img.loading = 'lazy';
    const body = document.createElement('div');
    body.className = 'card-body';
    const title = document.createElement('span');
    title.className = 'card-title';
    title.textContent = photo.title || photo.originalName || 'Untitled';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'danger';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      const res = await fetch(`/api/photos/${encodeURIComponent(photo.id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (!res.ok) return setStatus(readErrorMessage(data, 'Could not delete photo.'), true);
      setStatus('Photo deleted.');
      loadPhotos();
    });
    body.append(title, del);
    card.append(img, body);
    gridEl.append(card);
  }
}

async function loadPhotos() {
  try {
    const res = await fetch('/api/photos');
    const data = await res.json().catch(() => null);
    if (!res.ok) return setStatus(readErrorMessage(data, 'Could not load gallery.'), true);
    renderPhotos(Array.isArray(data?.photos) ? data.photos : []);
  } catch (err) {
    setStatus(err?.message || 'Network error.', true);
  }
}

form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const file = fileInput.files?.[0];
  if (!file) return setStatus('Please select an image file.', true);
  const fd = new FormData();
  fd.append('title', titleInput.value.trim());
  fd.append('file', file);
  setStatus('Uploading...');
  try {
    const res = await fetch('/api/photos', { method: 'POST', body: fd });
    const data = await res.json().catch(() => null);
    if (!res.ok) return setStatus(readErrorMessage(data, 'Upload failed.'), true);
    titleInput.value = '';
    fileInput.value = '';
    setStatus('Uploaded successfully.');
    await loadPhotos();
  } catch (err) {
    setStatus(err?.message || 'Upload failed.', true);
  }
});

loadPhotos();
