import { CmdError, sleep } from './shared.js';
import { targetTab, inject } from './tabs.js';
import { ensureEditLock } from './locks.js';
import { inSnapshot, inPageText, inPageHtml, inClick, inType, inKey, inScroll, inWaitFor, inExtract } from './page-ops.js';

const MAX_TEXT = 100_000;
const MAX_HTML = 200_000;
const MAX_SCREENSHOT_B64 = 2_500_000;

export const pageHandlers = {
  async 'page.snapshot'(args) {
    const tab = await targetTab(args);
    const snapshot = await inject(tab, inSnapshot);
    return { ...snapshot, tabId: tab.id };
  },

  async 'page.text'(args) {
    const tab = await targetTab(args);
    const page = await inject(tab, inPageText);
    const text = String(page?.text || '');
    return {
      tabId: tab.id,
      url: page?.url || tab.url,
      text: text.slice(0, MAX_TEXT),
      truncated: text.length > MAX_TEXT,
      length: text.length,
    };
  },

  async 'page.html'(args) {
    const tab = await targetTab(args);
    const page = await inject(tab, inPageHtml, [args.selector ? String(args.selector) : '']);
    if (page?.error) throw new CmdError(page.error, 'NOT_FOUND');
    const html = String(page?.html || '');
    return { tabId: tab.id, url: page?.url || tab.url, html: html.slice(0, MAX_HTML), truncated: html.length > MAX_HTML };
  },

  async click(args) {
    if (!args.selector) throw new CmdError('"selector" is required', 'BAD_ARGS');
    const tab = await targetTab(args);
    await ensureEditLock(tab);
    const result = await inject(tab, inClick, [String(args.selector)]);
    if (!result?.ok) throw new CmdError(result?.error || 'Click failed', 'NOT_FOUND');
    return { tabId: tab.id, ...result };
  },

  async type(args) {
    if (!args.selector) throw new CmdError('"selector" is required', 'BAD_ARGS');
    if (typeof args.text !== 'string') throw new CmdError('"text" must be a string', 'BAD_ARGS');
    const tab = await targetTab(args);
    await ensureEditLock(tab);
    const result = await inject(tab, inType, [String(args.selector), args.text, Boolean(args.submit)]);
    if (!result?.ok) throw new CmdError(result?.error || 'Typing failed', 'NOT_FOUND');
    return { tabId: tab.id, ...result };
  },

  async key(args) {
    if (!args.key || typeof args.key !== 'string') throw new CmdError('"key" is required', 'BAD_ARGS');
    const tab = await targetTab(args);
    await ensureEditLock(tab);
    const result = await inject(tab, inKey, [args.key]);
    if (!result?.ok) throw new CmdError(result?.error || 'Key press failed', 'FAILED');
    return { tabId: tab.id, ...result };
  },

  async scroll(args) {
    const tab = await targetTab(args);
    const x = Number(args.x || 0);
    const y = Number(args.y || 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new CmdError('"x" and "y" must be numbers', 'BAD_ARGS');
    const result = await inject(tab, inScroll, [x, y]);
    return { tabId: tab.id, ...result };
  },

  async waitFor(args) {
    const selector = args.selector ? String(args.selector) : '';
    const text = args.text ? String(args.text) : '';
    if (!selector && !text) throw new CmdError('Pass "selector" or "text"', 'BAD_ARGS');
    const tab = await targetTab(args);
    const timeout = Math.min(Math.max(Number(args.timeoutMs) || 10_000, 500), 60_000);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const found = await inject(tab, inWaitFor, [selector, text]);
      if (found?.found) return { tabId: tab.id, found: true, selector, text, waitedMs: timeout - (deadline - Date.now()) };
      await sleep(250);
    }
    throw new CmdError(`waitFor timed out after ${timeout} ms (${selector || text})`, 'TIMEOUT');
  },

  async screenshot(args) {
    const tab = await targetTab(args);
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(250);
    }
    let dataUrl;
    try {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    } catch {
      throw new CmdError('Could not capture the tab. Keep the Chrome window visible and unlocked.', 'CAPTURE_FAILED');
    }
    const base64 = String(dataUrl).split(',')[1] || '';
    if (base64.length > MAX_SCREENSHOT_B64) {
      throw new CmdError('Screenshot too large (limit ~1.8 MiB). Try a smaller window.', 'TOO_LARGE');
    }
    return {
      tabId: tab.id,
      url: tab.url,
      format: 'png',
      base64,
      approxBytes: Math.round((base64.length * 3) / 4),
    };
  },

  async extract(args) {
    if (!args.selector) throw new CmdError('"selector" is required', 'BAD_ARGS');
    const tab = await targetTab(args);
    const result = await inject(tab, inExtract, [String(args.selector), args.attr ? String(args.attr) : '']);
    if (!result?.ok) throw new CmdError(result?.error || 'Extract failed', 'NOT_FOUND');
    return { tabId: tab.id, selector: args.selector, attr: args.attr || 'text', ...result };
  },

};
