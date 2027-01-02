async function loadData() {
  try {
    const [menuRes, ordersRes, reviewsRes] = await Promise.all([
      fetch('/api/menu'),
      fetch('/api/orders'),
      fetch('/api/reviews'),
    ]);
    const menu = await menuRes.json();
    const orders = await ordersRes.json();
    const reviews = await reviewsRes.json();
    const menuEl = document.getElementById('menu-list');
    if (menuEl) {
      menuEl.innerHTML = menu.map((m) => `<div class="card"><strong>${m.name}</strong><div>${m.category} · ${m.price}</div></div>`).join('');
    }
    const ordersEl = document.getElementById('orders-list');
    if (ordersEl) {
      ordersEl.innerHTML = orders.map((o) => `<div class="card">${o.customerName} (${o.total})</div>`).join('');
    }
    const revEl = document.getElementById('reviews-list');
    if (revEl) {
      revEl.innerHTML = reviews.map((r) => `<div class="card"><strong>${r.author}</strong> (${r.rating}/5): ${r.comment}</div>`).join('');
    }
  } catch (err) {
    console.error('Load error', err);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  loadData();
  const revForm = document.getElementById('review-form');
  revForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const author = document.getElementById('review-author')?.value || '';
    const rating = Number(document.getElementById('review-rating')?.value || 5);
    const comment = document.getElementById('review-comment')?.value || '';
    await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author, rating, comment }),
    });
    loadData();
  });
});
