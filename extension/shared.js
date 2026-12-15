// Shared state and helpers for the service worker modules.
export class CmdError extends Error {
  constructor(message, code = 'COMMAND_FAILED') {
    super(message);
    this.code = code;
  }
}

export const state = {
  config: { relayUrl: '', token: '', allowlist: [] },
  agentId: null,
  lastTabId: null,
};

export function patternToRegExp(pattern) {
  const escaped = pattern.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

/** Empty allowlist blocks everything. Only http(s) URLs can ever match. */
export function isAllowedUrl(url, allowlist = state.config.allowlist) {
  if (!url || allowlist.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return allowlist.some((pattern) => patternToRegExp(pattern).test(url));
}

export function assertAllowedUrl(url) {
  if (!isAllowedUrl(url)) {
    throw new CmdError(`URL not allowed by the extension allowlist: ${url || '(empty)'}`, 'URL_NOT_ALLOWED');
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Normalize a URL the same way the relay does, for lock keys. */
export function normalizeUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase() === '127.0.0.1' ? 'localhost' : parsed.hostname.toLowerCase();
  const port = parsed.port;
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const portPart = port && port !== defaultPort ? `:${port}` : '';
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  const identityParams = ['id', 'product', 'sku', 'item', 'post', 'pid'];
  const unique = new Map();
  for (const [key, value] of parsed.searchParams) {
    if (!identityParams.includes(key)) continue;
    if (!unique.has(key)) unique.set(key, value);
  }
  const params = [...unique.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  const origin = `${parsed.protocol}//${host}${portPart}`;
  return params ? `${origin}${path}?${params}` : `${origin}${path}`;
}
