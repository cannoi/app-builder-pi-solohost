import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import '../public/chat-scroll.js';

class FakeScrollPane {
  constructor({ scrollHeight = 600, clientHeight = 200, scrollTop = 0 } = {}) {
    this.scrollHeight = scrollHeight;
    this.clientHeight = clientHeight;
    this._scrollTop = scrollTop;
    this.listeners = new Map();
  }

  get scrollTop() { return this._scrollTop; }
  set scrollTop(value) {
    this._scrollTop = Math.max(0, Math.min(Number(value) || 0, this.scrollHeight - this.clientHeight));
    this.dispatch('scroll');
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener); }
  dispatch(type) { for (const listener of this.listeners.get(type) || []) listener(); }
}

test('chat scroll controller follows new content while pinned and preserves history reading', () => {
  const pane = new FakeScrollPane();
  const scroll = globalThis.PAFChatScroll.create(pane);

  pane.scrollHeight = 900;
  assert.equal(scroll.scrollToLatest(), true);
  assert.equal(pane.scrollTop, 700);
  assert.equal(scroll.isFollowingLatest(), true);

  pane.scrollTop = 120;
  assert.equal(scroll.isFollowingLatest(), false);
  pane.scrollHeight = 1200;
  assert.equal(scroll.scrollToLatest(), false);
  assert.equal(pane.scrollTop, 120);
  scroll.destroy();
});

test('returning to the chat follows the latest message only when the user was pinned', () => {
  const pane = new FakeScrollPane({ scrollHeight: 900, clientHeight: 200, scrollTop: 700 });
  const scroll = globalThis.PAFChatScroll.create(pane);

  pane.scrollHeight = 1100;
  assert.equal(scroll.onReturn(), true);
  assert.equal(pane.scrollTop, 900);

  pane.scrollTop = 240;
  pane.scrollHeight = 1300;
  assert.equal(scroll.onReturn(), false);
  assert.equal(pane.scrollTop, 240);
  scroll.destroy();
});

test('restoring a panel persists follow state or the reader position', () => {
  const pane = new FakeScrollPane({ scrollHeight: 1200, clientHeight: 200 });
  const scroll = globalThis.PAFChatScroll.create(pane);

  scroll.restore({ scrollTop: 360, followLatest: false });
  assert.equal(pane.scrollTop, 360);
  assert.equal(scroll.isFollowingLatest(), false);

  scroll.restore({ scrollTop: 360, followLatest: true });
  assert.equal(pane.scrollTop, 1000);
  assert.equal(scroll.isFollowingLatest(), true);
  scroll.restore({ scrollTop: 1000, followLatest: false });
  pane.dispatch('scroll');
  assert.equal(scroll.isFollowingLatest(), false);
  scroll.destroy();
});

test('Builder and AI Panel share the scroll policy and handle returning to the window', async () => {
  const [index, builder, panel] = await Promise.all([
    fs.readFile(new URL('../public/index.html', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8'),
  ]);
  assert.match(index, /chat-scroll\.js/);
  assert.match(builder, /builderChatScroll\?\.onReturn\(\)/);
  assert.match(builder, /window\.addEventListener\('focus', syncBuilderChatOnReturn\)/);
  assert.match(panel, /followLatest: panelChatScroll\?\.isFollowingLatest\(\)/);
  assert.match(panel, /panelChatScroll\?\.restore\(/);
  assert.match(panel, /window\.addEventListener\('focus', syncPanelChatOnReturn\)/);
});
