/**
 * Optional helper – Open Pi native share dialog when available.
 * Falls back to Web Share API or copy-to-clipboard.
 */

async function shareWithPi(payload = {}) {
  const data = {
    title: payload.title || document.title,
    text: payload.text || '',
    url: payload.url || window.location.href
  };

  // Official Pi share (if exposed by future SDK versions)
  if (window.Pi && typeof window.Pi.share === 'function') {
    try {
      await window.Pi.share(data);
      return { method: 'pi-native' };
    } catch (e) {
      console.warn('Pi.share failed, falling back', e);
    }
  }

  // Standard Web Share API
  if (navigator.share) {
    try {
      await navigator.share(data);
      return { method: 'web-share' };
    } catch (e) {
      if (e.name !== 'AbortError') console.warn(e);
    }
  }

  // Last resort: copy link
  try {
    await navigator.clipboard.writeText(data.url);
    return { method: 'clipboard', message: 'Link copied to clipboard' };
  } catch (e) {
    return { method: 'none', error: e };
  }
}

window.shareWithPi = shareWithPi;
