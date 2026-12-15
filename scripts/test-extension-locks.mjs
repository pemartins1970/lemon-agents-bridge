import assert from 'node:assert/strict';

const sessionStore = new Map();
const localStore = new Map();
const removedListeners = [];
const updatedListeners = [];

function makeStore(store) {
  return {
    async get(keys) {
      if (typeof keys === 'string') return { [keys]: store.get(keys) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) out[key] = store.get(key);
        return out;
      }
      if (keys && typeof keys === 'object') {
        const out = {};
        for (const key of Object.keys(keys)) out[key] = store.has(key) ? store.get(key) : keys[key];
        return out;
      }
      return Object.fromEntries(store);
    },
    async set(obj) {
      for (const [key, value] of Object.entries(obj || {})) store.set(key, value);
    },
    async remove(key) {
      if (Array.isArray(key)) for (const k of key) store.delete(k);
      else store.delete(key);
    },
  };
}

globalThis.chrome = {
  storage: {
    session: makeStore(sessionStore),
    local: makeStore(localStore),
  },
  tabs: {
    onRemoved: { addListener: (fn) => removedListeners.push(fn) },
    onUpdated: { addListener: (fn) => updatedListeners.push(fn) },
  },
};

let fetchImpl = async () => new Response('{}', { status: 200 });
globalThis.fetch = (url, init) => fetchImpl(url, init);

const { state, normalizeUrl } = await import('../extension/shared.js');
const locks = await import('../extension/locks.js');

state.config.relayUrl = 'http://localhost:8787';
state.config.token = 'agent-a-token';
state.config.allowlist = [];
state.agentId = 'agent-a';

let urls = [];
let bodies = [];

function resetFetch(handler) {
  urls = [];
  bodies = [];
  fetchImpl = async (url, init) => {
    urls.push(String(url));
    if (init?.body) {
      try { bodies.push(JSON.parse(init.body)); } catch { bodies.push(init.body); }
    }
    return handler(url, init);
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// 1. Acquire success.
resetFetch(async () => jsonResponse({ lock: { id: 'lock-1', owner: 'agent-a' } }));
const tab = { id: 1, url: 'http://example.com/page', title: 'Page' };
assert.equal(await locks.acquireLockForTab(tab), 'lock-1');
assert.equal(locks.hasLockForTab(1), true);
assert.ok(urls.some((u) => u.endsWith('/locks/acquire')));

// 2. Same URL heartbeats instead of re-acquiring.
resetFetch(async () => jsonResponse({ ok: true }));
assert.equal(await locks.acquireLockForTab(tab), 'lock-1');
assert.ok(urls.some((u) => u.endsWith('/locks/heartbeat')));
assert.ok(!urls.some((u) => u.endsWith('/locks/acquire')));

// 3. 409 becomes LOCKED with lock details.
resetFetch(async () => jsonResponse({
  code: 'LOCKED',
  message: 'Locked by agent-b',
  lock: { owner: 'agent-b', acquiredAt: 'now', section: 'checkout' },
}, 409));
await assert.rejects(
  () => locks.acquireLockForTab({ id: 2, url: 'http://example.com/other', title: 'Other' }),
  (err) => err.code === 'LOCKED' && err.lock?.owner === 'agent-b',
);

// 4. Network failure becomes LOCK_UNAVAILABLE.
resetFetch(async () => { throw new Error('network down'); });
await assert.rejects(
  () => locks.acquireLockForTab({ id: 3, url: 'http://example.com/third', title: 'Third' }),
  (err) => err.code === 'LOCK_UNAVAILABLE',
);

// 5. ensureEditLock keeps LOCKED.
resetFetch(async () => jsonResponse({ code: 'LOCKED', message: 'Locked by agent-b', lock: { owner: 'agent-b' } }, 409));
await assert.rejects(
  () => locks.ensureEditLock({ id: 4, url: 'http://example.com/fourth', title: 'Fourth' }),
  (err) => err.code === 'LOCKED',
);

// 6. ensureEditLock wraps other errors as LOCK_UNAVAILABLE.
resetFetch(async () => { throw new Error('network down'); });
await assert.rejects(
  () => locks.ensureEditLock({ id: 5, url: 'http://example.com/fifth', title: 'Fifth' }),
  (err) => err.code === 'LOCK_UNAVAILABLE',
);

// 7. Release on tab close listener.
resetFetch(async (url) => {
  if (url.endsWith('/locks/acquire')) return jsonResponse({ lock: { id: 'lock-close', owner: 'agent-a' } });
  if (url.endsWith('/locks/release')) return jsonResponse({ released: true });
  return jsonResponse({});
});
const closeTab = { id: 6, url: 'http://example.com/close', title: 'Close' };
await locks.acquireLockForTab(closeTab);
assert.equal(locks.hasLockForTab(6), true);
const beforeRelease = urls.length;
for (const listener of removedListeners) listener(6);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(locks.hasLockForTab(6), false);
assert.ok(urls.slice(beforeRelease).some((u) => u.endsWith('/locks/release')));

// 8. Release on URL change listener.
resetFetch(async (url) => {
  if (url.endsWith('/locks/acquire')) return jsonResponse({ lock: { id: 'lock-nav', owner: 'agent-a' } });
  if (url.endsWith('/locks/release')) return jsonResponse({ released: true });
  return jsonResponse({});
});
const navTab = { id: 7, url: 'http://example.com/before', title: 'Before' };
await locks.acquireLockForTab(navTab);
const beforeNavRelease = urls.length;
for (const listener of updatedListeners) listener(7, { url: 'http://example.com/after' });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(locks.hasLockForTab(7), false);
assert.ok(urls.slice(beforeNavRelease).some((u) => u.endsWith('/locks/release')));

// 9. getLockWarning returns foreign lock info.
resetFetch(async (url) => {
  assert.ok(String(url).includes('/locks?url='));
  return jsonResponse({
    locks: [{ owner: 'agent-b', acquiredAt: '2026-01-01T00:00:00Z', section: 'form' }],
  });
});
const warning = await locks.getLockWarning('http://example.com/page');
assert.match(warning, /agent-b/);
assert.match(warning, /form/);

// 10. normalizeUrl keeps identity params.
assert.equal(
  normalizeUrl('http://127.0.0.1:8080/Path/?id=2&x=1&sku=ABC'),
  'http://localhost:8080/Path?id=2&sku=ABC',
);

console.log('extension lock tests: all passed');
