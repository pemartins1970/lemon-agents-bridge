import { CmdError, state, assertAllowedUrl, isAllowedUrl, sleep } from './shared.js';
import { releaseLockForTab, acquireLockForTab, clearLockForTab, getLockWarning } from './locks.js';

export async function resolveTab(args = {}) {
  if (args.tabId !== undefined && args.tabId !== null) {
    try {
      return await chrome.tabs.get(Number(args.tabId));
    } catch {
      throw new CmdError(`Tab ${args.tabId} not found`, 'TAB_NOT_FOUND');
    }
  }
  if (state.lastTabId !== null) {
    try {
      return await chrome.tabs.get(state.lastTabId);
    } catch {
      state.lastTabId = null;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active) return active;
  const [any] = await chrome.tabs.query({ active: true });
  if (any) return any;
  throw new CmdError('No target tab. Use tab.open or pass tabId.', 'NO_TAB');
}

export async function targetTab(args) {
  const tab = await resolveTab(args);
  if (!tab || tab.id === undefined) throw new CmdError('No target tab', 'NO_TAB');
  assertAllowedUrl(tab.url);
  state.lastTabId = tab.id;
  return tab;
}

export async function inject(tab, func, args = []) {
  let execution;
  try {
    [execution] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func,
      args,
    });
  } catch {
    throw new CmdError(
      `Cannot run scripts in this tab (${tab.url || 'unknown URL'}). Chrome blocks internal and error pages.`,
      'INJECTION_BLOCKED',
    );
  }
  if (execution?.error) throw new CmdError(String(execution.error), 'INJECTION_FAILED');
  return execution?.result;
}

export async function waitForTabLoad(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return tab;
    await sleep(200);
  }
  throw new CmdError(`Timed out waiting for the tab to load after ${timeoutMs} ms`, 'TIMEOUT');
}

async function openOrUpdate(tabPromise, url, timeoutMs) {
  const tab = await tabPromise;
  state.lastTabId = tab.id;
  const loaded = await waitForTabLoad(tab.id, timeoutMs).catch((err) => {
    if (err.code === 'TIMEOUT') return tab;
    throw err;
  });
  const fresh = await chrome.tabs.get(loaded.id).catch(() => tab);
  return { tabId: fresh.id, url: fresh.url || url, title: fresh.title || '', status: fresh.status || 'loading' };
}

export const tabHandlers = {
  async ping() {
    return { pong: true, now: new Date().toISOString() };
  },

  async 'tab.list'() {
    const tabs = await chrome.tabs.query({});
    return {
      tabs: tabs.map((tab) => {
        const allowed = isAllowedUrl(tab.url);
        return {
          tabId: tab.id,
          active: Boolean(tab.active),
          title: allowed ? tab.title || '' : '(blocked by allowlist)',
          url: allowed ? tab.url || '' : '(blocked by allowlist)',
          allowed,
        };
      }),
    };
  },

  async 'tab.open'(args) {
    const url = String(args.url || '');
    if (!/^https?:\/\//i.test(url)) throw new CmdError('"url" must start with http:// or https://', 'BAD_ARGS');
    assertAllowedUrl(url);
    const tab = await chrome.tabs.create({ url, active: true });
    state.lastTabId = tab.id;
    return openOrUpdate(Promise.resolve(tab), url, Number(args.timeoutMs) || 15_000);
  },

  async 'tab.close'(args) {
    const tab = await targetTab(args);
    await releaseLockForTab(tab.id).catch(() => {});
    clearLockForTab(tab.id);
    await chrome.tabs.remove(tab.id);
    if (state.lastTabId === tab.id) state.lastTabId = null;
    return { closed: true, tabId: tab.id };
  },

  async 'nav.goto'(args) {
    const url = String(args.url || '');
    if (!/^https?:\/\//i.test(url)) throw new CmdError('"url" must start with http:// or https://', 'BAD_ARGS');
    assertAllowedUrl(url);
    const warning = await getLockWarning(url);

    if (args.tabId !== undefined && args.tabId !== null) {
      const tab = await chrome.tabs.get(Number(args.tabId)).catch(() => {
        throw new CmdError(`Tab ${args.tabId} not found`, 'TAB_NOT_FOUND');
      });
      assertAllowedUrl(tab.url);
      await releaseLockForTab(tab.id).catch(() => {});
      clearLockForTab(tab.id);
      const result = await openOrUpdate(chrome.tabs.update(tab.id, { url }), url, Number(args.timeoutMs) || 15_000);
      if (warning) result.lockWarning = warning;
      return result;
    }

    const current = await resolveTab(args).catch(() => null);
    if (current) {
      assertAllowedUrl(current.url);
      await releaseLockForTab(current.id).catch(() => {});
      clearLockForTab(current.id);
      const result = await openOrUpdate(chrome.tabs.update(current.id, { url }), url, Number(args.timeoutMs) || 15_000);
      if (warning) result.lockWarning = warning;
      return result;
    }
    const result = await openOrUpdate(chrome.tabs.create({ url, active: true }), url, Number(args.timeoutMs) || 15_000);
    if (warning) result.lockWarning = warning;
    return result;
  },

  async wait(args) {
    const ms = Math.min(Math.max(Number(args.ms) || 0, 0), 60_000);
    await sleep(ms);
    return { waitedMs: ms };
  },
};
