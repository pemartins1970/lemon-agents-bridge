// Service worker entry: keeps an outbound WebSocket to the relay and routes commands.
// No code from the relay is evaluated: commands map to fixed handlers in ./commands.js.

import { state, CmdError } from './shared.js';
import { handleCommand } from './commands.js';
import './locks.js';

const DEFAULT_CONFIG = { relayUrl: '', allowlist: [] };
const MAX_BACKOFF = 30_000;

let ws = null;
let reconnectTimer = null;
let backoff = 1_000;
let connected = false;
let lastError = null;
let closing = false;

async function migrateTokenToSession() {
  try {
    const session = await chrome.storage.session.get('token');
    const local = await chrome.storage.local.get('token');
    if (!session?.token && local?.token) {
      await chrome.storage.session.set({ token: String(local.token).trim() });
      await chrome.storage.local.remove('token');
    }
  } catch {
    /* chrome.storage.session may be unavailable in older Chrome; keep local as fallback. */
  }
}

async function loadConfig() {
  await migrateTokenToSession();
  const stored = await chrome.storage.local.get({ relayUrl: '', allowlist: [] });
  let sessionToken = '';
  try {
    const session = await chrome.storage.session.get('token');
    sessionToken = typeof session?.token === 'string' ? session.token.trim() : '';
  } catch {
    const fallback = await chrome.storage.local.get('token');
    sessionToken = typeof fallback?.token === 'string' ? fallback.token.trim() : '';
  }
  state.config = {
    relayUrl: typeof stored.relayUrl === 'string' ? stored.relayUrl.trim() : '',
    token: sessionToken,
    allowlist: Array.isArray(stored.allowlist) ? stored.allowlist.filter((p) => typeof p === 'string') : [],
  };
  return state.config;
}

async function saveConfig(next) {
  await chrome.storage.local.set({
    relayUrl: String(next.relayUrl || '').trim(),
    allowlist: Array.isArray(next.allowlist) ? next.allowlist.filter((p) => typeof p === 'string' && p.trim()) : [],
  });
  if (typeof next.token === 'string' && next.token.trim()) {
    try {
      await chrome.storage.session.set({ token: String(next.token).trim() });
    } catch {
      await chrome.storage.local.set({ token: String(next.token).trim() });
    }
  }
  await loadConfig();
  await restartConnection();
}

function relaySocketUrl() {
  const raw = state.config.relayUrl.replace(/\/+$/, '');
  if (!raw) return '';
  let base = raw;
  if (/^https:\/\//i.test(base)) base = 'wss://' + base.slice(8);
  else if (/^http:\/\//i.test(base)) base = 'ws://' + base.slice(7);
  if (!/^wss?:\/\//i.test(base)) return '';
  return `${base}${base.endsWith('/agent') ? '' : '/agent'}`;
}

function setConnected(value, error) {
  connected = value;
  if (error !== undefined) lastError = error;
  chrome.action.setBadgeText({ text: value ? 'ON' : 'OFF' });
  chrome.action.setBadgeBackgroundColor({ color: value ? '#1a7f37' : '#b42318' });
}

function scheduleReconnect(reason) {
  if (closing) return;
  clearTimeout(reconnectTimer);
  const delay = backoff;
  backoff = Math.min(backoff * 2, MAX_BACKOFF);
  lastError = reason || lastError;
  reconnectTimer = setTimeout(() => connect(), delay);
}

function connect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;

  if (!state.config.relayUrl || !state.config.token) {
    setConnected(false, 'Missing relay URL or token. Open the extension popup and save them.');
    return;
  }

  const url = relaySocketUrl();
  if (!url) {
    setConnected(false, 'Relay URL must start with http(s):// or ws(s)://');
    return;
  }

  closing = true;
  if (ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  closing = false;

  let socket;
  try {
    socket = new WebSocket(url);
  } catch {
    setConnected(false, 'Could not open the WebSocket');
    scheduleReconnect('Could not open the WebSocket');
    return;
  }
  ws = socket;

  let authenticated = false;
  let authTimer = null;

  socket.addEventListener('open', () => {
    if (ws !== socket) return;
    backoff = 1_000;
    lastError = null;
    setConnected(false, null);
    socket.send(JSON.stringify({ type: 'auth', token: state.config.token }));
    authTimer = setTimeout(() => {
      if (ws === socket && !authenticated) {
        lastError = 'Relay authentication timed out';
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      }
    }, 5000);
  });

  socket.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'auth_ok') {
      if (authTimer) clearTimeout(authTimer);
      authTimer = null;
      authenticated = true;
      state.agentId = typeof msg.agent === 'string' && msg.agent ? msg.agent : null;
      setConnected(true, null);
      socket.send(JSON.stringify({ type: 'hello', allowlist: state.config.allowlist, client: 'chrome-mv3' }));
      return;
    }
    if (msg.type === 'auth_error') {
      if (authTimer) clearTimeout(authTimer);
      authTimer = null;
      lastError = msg.message || 'Relay authentication failed';
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      return;
    }
    if (!authenticated) return;

    if (msg.type === 'ping') {
      socket.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    if (msg.type === 'cmd' && typeof msg.id === 'string') {
      handleCommand(msg.id, msg.cmd, msg.args)
        .then((result) => send({ type: 'result', id: msg.id, ok: true, result }))
        .catch((err) => {
          const message = err instanceof CmdError ? err.message : 'Command failed';
          send({ type: 'result', id: msg.id, ok: false, error: message, code: err?.code || 'COMMAND_FAILED' });
        });
    }
  });

  socket.addEventListener('close', () => {
    if (ws !== socket) return;
    ws = null;
    setConnected(false, lastError || 'Disconnected from the relay');
    scheduleReconnect(lastError || 'Disconnected from the relay');
  });

  socket.addEventListener('error', () => {
    // The close event schedules the reconnect; the error text is not useful here.
    lastError = 'Relay connection error';
  });
}

function send(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function restartConnection() {
  backoff = 1_000;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (ws) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    ws = null;
  }
  connect();
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'getStatus') {
    sendResponse({
      connected,
      relayUrl: state.config.relayUrl,
      tokenSet: Boolean(state.config.token),
      allowlist: state.config.allowlist,
      lastError,
    });
    return false;
  }

  if (message.type === 'saveConfig') {
    saveConfig(message.config || {})
      .then(() => sendResponse({ ok: true, connected }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }

  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  loadConfig().then(connect);
});

chrome.runtime.onStartup.addListener(() => {
  loadConfig().then(connect);
});

chrome.alarms.create('relay-keepalive', { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'relay-keepalive') return;
  if (!ws || ws.readyState === WebSocket.CLOSED) connect();
});

// Allow the popup to wake the worker and read fresh state.
loadConfig().then(() => {
  setConnected(false, null);
  connect();
});
