import { CmdError, state, normalizeUrl } from './shared.js';

const tabLocks = new Map();

function relayHttpBase() {
  let raw = String(state.config.relayUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (/^wss:\/\//i.test(raw)) raw = 'https://' + raw.slice(6);
  else if (/^ws:\/\//i.test(raw)) raw = 'http://' + raw.slice(5);
  if (/^wss?:\/\//i.test(raw)) {
    // Already converted above; keep for clarity.
  }
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
  raw = raw.replace(/\/agent$/i, '');
  return raw.replace(/\/+$/, '');
}

async function relayRequest(path, options = {}) {
  const base = relayHttpBase();
  const token = state.config.token;
  if (!base || !token) {
    throw new CmdError('Lock service unavailable: missing relay URL or token', 'LOCK_UNAVAILABLE');
  }
  let response;
  try {
    response = await fetch(base + path, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: options.body,
    });
  } catch (err) {
    throw new CmdError('Lock service unavailable: relay unreachable', 'LOCK_UNAVAILABLE');
  }

  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    const code = body?.code || (response.status === 409 ? 'LOCKED' : 'LOCK_UNAVAILABLE');
    const message = body?.message || body?.error || `Lock request failed (${response.status})`;
    const err = new CmdError(message, code);
    err.lock = body?.lock || null;
    err.retryAfter = body?.retryAfter || null;
    throw err;
  }
  return body;
}

export async function acquireLockForTab(tab, section = '') {
  if (!tab || tab.id === undefined || !tab.url) {
    throw new CmdError('No target tab', 'NO_TAB');
  }
  const normalized = normalizeUrl(tab.url);
  if (!normalized) {
    throw new CmdError('Cannot lock this URL', 'BAD_URL');
  }

  const existing = tabLocks.get(tab.id);
  if (existing && existing.url === normalized) {
    try {
      await relayRequest('/locks/heartbeat', {
        method: 'POST',
        body: JSON.stringify({ lockId: existing.lockId, ttlSeconds: 1200 }),
      });
    } catch {
      /* Keep the lock even if heartbeat fails. */
    }
    return existing.lockId;
  }

  if (existing) {
    await releaseLockForTab(tab.id).catch(() => {});
  }

  const body = await relayRequest('/locks/acquire', {
    method: 'POST',
    body: JSON.stringify({
      url: normalized,
      tabTitle: tab.title || '',
      tabId: tab.id,
      section: section || '',
      ttlSeconds: 1200,
    }),
  });

  const lock = body?.lock;
  if (!lock?.id) {
    throw new CmdError('Lock service returned no lock', 'LOCK_UNAVAILABLE');
  }
  tabLocks.set(tab.id, { lockId: lock.id, url: normalized, tabId: tab.id });
  return lock.id;
}

export async function ensureEditLock(tab) {
  try {
    await acquireLockForTab(tab);
  } catch (err) {
    if (err?.code === 'LOCKED') throw err;
    throw new CmdError(`Lock service unavailable: ${err?.message || 'unknown error'}`, 'LOCK_UNAVAILABLE');
  }
}

export async function releaseLockForTab(tabId) {
  const entry = tabLocks.get(tabId);
  if (!entry) return;
  tabLocks.delete(tabId);
  try {
    await relayRequest('/locks/release', {
      method: 'POST',
      body: JSON.stringify({ lockId: entry.lockId }),
    });
  } catch {
    /* Best effort: the relay may already have expired it. */
  }
}

export async function getLockWarning(url) {
  const normalized = normalizeUrl(url);
  if (!normalized) return null;
  try {
    const body = await relayRequest(`/locks?url=${encodeURIComponent(normalized)}`);
    const locks = Array.isArray(body?.locks) ? body.locks : [];
    const ownId = state.agentId || 'agent-a';
    const foreign = locks.find((lock) => lock && lock.owner && lock.owner !== ownId);
    if (!foreign) return null;
    const since = foreign.acquiredAt || foreign.createdAt || '';
    const section = foreign.section || '(no section)';
    return `Locked by ${foreign.owner} since ${since} (${section})`;
  } catch {
    return null;
  }
}

export function clearLockForTab(tabId) {
  tabLocks.delete(tabId);
}

export function hasLockForTab(tabId) {
  return tabLocks.has(tabId);
}

if (typeof chrome !== 'undefined' && chrome?.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    releaseLockForTab(tabId).catch(() => {});
  });
}

if (typeof chrome !== 'undefined' && chrome?.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (!changeInfo || typeof changeInfo.url !== 'string') return;
    const entry = tabLocks.get(tabId);
    if (!entry) return;
    const next = normalizeUrl(changeInfo.url);
    if (next && next !== entry.url) {
      releaseLockForTab(tabId).catch(() => {});
    }
  });
}