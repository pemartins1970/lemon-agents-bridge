// Simulated extension agent. Lets you exercise the relay and the smoke test without Chrome.
// Usage: RELAY_URL=http://localhost:8787 RELAY_TOKEN=... node scripts/mock-agent.mjs
import WebSocket from 'ws';

const RELAY_URL = (process.env.RELAY_URL || 'http://localhost:8787').replace(/\/+$/, '');
const TOKEN = process.env.RELAY_TOKEN || '';
const ALLOWLIST = (process.env.MOCK_ALLOWLIST || 'http://localhost/*')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (!TOKEN) {
  console.error('FATAL: set RELAY_TOKEN');
  process.exit(1);
}

function patternToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function isAllowed(url) {
  if (!url || ALLOWLIST.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return ALLOWLIST.some((p) => patternToRegExp(p).test(url));
}

// 1x1 transparent PNG, enough to prove the binary path end to end.
const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const tabs = new Map();

function snapshotFor(tab) {
  const root = {
    role: 'document',
    name: tab.title,
    children: [
      { uid: '[data-agent-uid="mock-1"]', role: 'textbox', name: 'Username', tag: 'input', value: '' },
      { uid: '[data-agent-uid="mock-2"]', role: 'textbox', name: 'Password', tag: 'input', type: 'password' },
      { uid: '[data-agent-uid="mock-3"]', role: 'button', name: 'Sign in', tag: 'button' },
    ],
  };
  return { tabId: tab.id, url: tab.url, title: tab.title, count: 3, tree: root };
}

function handle(cmd, args) {
  switch (cmd) {
    case 'ping':
      return { pong: true, mock: true, now: new Date().toISOString() };
    case 'tab.list':
      return { tabs: [...tabs.values()].map((t) => ({ tabId: t.id, url: t.url, title: t.title, allowed: isAllowed(t.url) })) };
    case 'tab.open': {
      if (!isAllowed(args.url)) {
        throw Object.assign(new Error(`URL not allowed by the extension allowlist: ${args.url}`), { code: 'URL_NOT_ALLOWED' });
      }
      const id = tabs.size + 1;
      const tab = { id, url: args.url, title: 'Mock page' };
      tabs.set(id, tab);
      return { tabId: id, url: tab.url, title: tab.title, status: 'complete' };
    }
    case 'nav.goto': {
      if (!isAllowed(args.url)) {
        throw Object.assign(new Error(`URL not allowed by the extension allowlist: ${args.url}`), { code: 'URL_NOT_ALLOWED' });
      }
      const tab = tabs.get(Number(args.tabId)) || { id: Number(args.tabId) || 1 };
      tab.url = args.url;
      tab.title = 'Mock page';
      tabs.set(tab.id, tab);
      return { tabId: tab.id, url: tab.url, title: tab.title, status: 'complete' };
    }
    case 'tab.close':
      tabs.delete(Number(args.tabId));
      return { closed: true, tabId: Number(args.tabId) };
    case 'page.snapshot': {
      const tab = tabs.get(Number(args.tabId)) || tabs.values().next().value;
      if (!tab) throw Object.assign(new Error('No target tab'), { code: 'NO_TAB' });
      if (!isAllowed(tab.url)) {
        throw Object.assign(new Error(`URL not allowed by the extension allowlist: ${tab.url}`), { code: 'URL_NOT_ALLOWED' });
      }
      return snapshotFor(tab);
    }
    case 'page.text':
      return { text: 'Mock page\nUsername\nPassword\nSign in', truncated: false, length: 34 };
    case 'page.html':
      return { html: '<html><body>Mock page</body></html>', truncated: false };
    case 'click':
      return { ok: true, tag: 'button', name: 'Sign in' };
    case 'type':
      return { ok: true, submitted: Boolean(args.submit), tag: 'input' };
    case 'key':
      return { ok: true, activeTag: 'input' };
    case 'scroll':
      return { ok: true, x: args.x || 0, y: args.y || 0 };
    case 'wait':
      return { waitedMs: args.ms || 0 };
    case 'waitFor':
      return { found: true, waitedMs: 1 };
    case 'screenshot':
      return { format: 'png', base64: TINY_PNG, approxBytes: 68, mock: true };
    case 'extract':
      return { ok: true, value: 'mock', attr: args.attr || 'text' };
    default:
      throw Object.assign(new Error(`Unknown command: ${cmd}`), { code: 'UNKNOWN_COMMAND' });
  }
}

function connect() {
  const socketUrl = RELAY_URL.replace(/^http/i, 'ws') + '/agent';
  const ws = new WebSocket(socketUrl);

  ws.on('open', () => {
    console.log('[mock-agent] connected');
    ws.send(JSON.stringify({ type: 'auth', token: TOKEN }));
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (msg.type === 'auth_ok') {
      console.log(`[mock-agent] auth ok: ${msg.agent} (${msg.role})`);
      ws.send(JSON.stringify({ type: 'hello', allowlist: ALLOWLIST, client: 'mock' }));
      return;
    }
    if (msg.type === 'hello_ack') return;
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (msg.type !== 'cmd' || typeof msg.id !== 'string') return;
    try {
      const result = handle(msg.cmd, msg.args || {});
      ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, result }));
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: 'result',
          id: msg.id,
          ok: false,
          error: err?.message || 'Command failed',
          code: err?.code || 'COMMAND_FAILED',
        }),
      );
    }
  });

  ws.on('close', (code) => {
    if (code === 4001) {
      console.log('[mock-agent] replaced by a newer connection, exiting');
      process.exit(0);
    }
    console.log('[mock-agent] disconnected, retrying in 2s');
    setTimeout(connect, 2_000);
  });

  ws.on('error', (err) => console.error('[mock-agent] socket error:', err.message));
}

connect();
