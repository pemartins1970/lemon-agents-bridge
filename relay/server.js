import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8787);
const MAX_BODY = '256kb';
const MAX_WS_PAYLOAD = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;
const AUTH_TIMEOUT = 5_000;
const HEARTBEAT_GRACE = 180_000;
const DEFAULT_TTL = 1200;
const MAX_TTL = 3600;
const RATE_LIMIT_WINDOW = 60_000;
const RATE_LIMIT_OPS = 30;
const MAX_LOCKS_PER_OWNER = 10;

function normalizeAgent(entry) {
  const role = entry.role || 'agent';
  const scopes =
    Array.isArray(entry.scopes) && entry.scopes.length
      ? entry.scopes
      : role === 'lock-only'
        ? ['locks', 'status']
        : role === 'admin'
          ? ['cmd', 'locks', 'status', 'admin']
          : ['cmd', 'locks', 'status'];
  return {
    agentId: entry.agentId || entry.agent || entry.id || 'agent',
    role,
    color: entry.color || 'gray',
    scopes,
  };
}

function loadTokens() {
  const tokens = new Map();

  const raw = process.env.RELAY_AGENT_TOKENS;
  if (raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      console.error('FATAL: RELAY_AGENT_TOKENS must be valid JSON.');
      process.exit(1);
    }
    if (!Array.isArray(parsed)) {
      console.error('FATAL: RELAY_AGENT_TOKENS must be a JSON array.');
      process.exit(1);
    }
    for (const entry of parsed) {
      if (!entry || typeof entry.token !== 'string' || !entry.token.trim()) continue;
      tokens.set(entry.token.trim(), normalizeAgent(entry));
    }
  }

  const legacy = (process.env.RELAY_TOKEN || process.env.RELAY_TOKENS || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  for (const token of legacy) {
    if (!tokens.has(token)) {
      tokens.set(token, normalizeAgent({ token, agentId: 'agent-a', role: 'agent', color: 'orange' }));
    }
  }

  const adminToken = (process.env.RELAY_ADMIN_TOKEN || '').trim();
  if (adminToken && !tokens.has(adminToken)) {
    tokens.set(adminToken, normalizeAgent({ token: adminToken, agentId: 'admin', role: 'admin', color: 'gray' }));
  }

  if (tokens.size === 0) {
    console.error('FATAL: set RELAY_TOKEN, RELAY_TOKENS, RELAY_AGENT_TOKENS or RELAY_ADMIN_TOKEN.');
    process.exit(1);
  }
  return tokens;
}

const TOKENS = loadTokens();

function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  const max = Math.max(ab.length, bb.length, 1);
  const pa = Buffer.alloc(max);
  const pb = Buffer.alloc(max);
  ab.copy(pa);
  bb.copy(pb);
  const sameLength = ab.length === bb.length;
  const sameBytes = crypto.timingSafeEqual(pa, pb);
  return sameLength && sameBytes;
}

function authorized(token) {
  if (typeof token !== 'string' || !token) return null;
  let found = null;
  for (const [known, identity] of TOKENS) {
    if (safeEqual(token, known)) found = identity;
  }
  return found;
}

function tokenFromRequest(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

function hasScope(identity, scope) {
  if (!identity) return false;
  if (identity.scopes.includes('admin')) return true;
  return identity.scopes.includes(scope);
}

function patternToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function isAllowedUrl(url, patterns) {
  if (typeof url !== 'string' || !Array.isArray(patterns) || patterns.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return patterns.some((p) => patternToRegExp(p).test(url));
}

const sessions = new Map();
const locks = new Map();
const rateLimits = new Map();

function activeSession(token) {
  const session = sessions.get(token);
  if (session && session.ws.readyState === session.ws.OPEN) return session;
  return null;
}

function allSessions() {
  const out = [];
  for (const [token, session] of sessions) {
    if (session.ws.readyState === session.ws.OPEN) out.push({ token, session });
  }
  return out;
}

function cleanupExpiredLocks(now = Date.now()) {
  for (const [url, lock] of locks) {
    if (now >= lock.expiresAt) locks.delete(url);
  }
}

function countActiveLocks(owner, now = Date.now()) {
  let n = 0;
  for (const lock of locks.values()) {
    if (lock.owner === owner && now < lock.expiresAt) n += 1;
  }
  return n;
}

function rateLimitOk(token) {
  const now = Date.now();
  const arr = (rateLimits.get(token) || []).filter((t) => now - t < RATE_LIMIT_WINDOW);
  if (arr.length >= RATE_LIMIT_OPS) {
    rateLimits.set(token, arr);
    return false;
  }
  arr.push(now);
  rateLimits.set(token, arr);
  return true;
}

function formatTime(iso) {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function conflictMessage(lock) {
  const title = lock.tabTitle || lock.url;
  const base = `Aba ${title} travada pelo ${lock.owner} desde ${formatTime(lock.createdAt)}, seção ${lock.section || ''}`.trim();
  if (lock.section) return `${base}; peça liberação ou aguarde.`.replace('seção ,', 'seção');
  return `Aba ${title} travada pelo ${lock.owner} desde ${formatTime(lock.createdAt)}; peça liberação ou aguarde.`;
}

function normalizeUrl(raw) {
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

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: MAX_BODY }));

app.use((err, req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
  }
  console.error('[relay] request error:', err?.message || 'unknown');
  const status = Number(err?.status) || 500;
  res.status(status).json({ ok: false, error: 'Internal server error', code: 'INTERNAL_ERROR' });
});

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'lemon-agents-bridge', agentConnected: allSessions().length > 0 });
});

app.get('/health', (_req, res) => {
  const session = allSessions()[0]?.session || null;
  res.json({
    ok: true,
    agentConnected: allSessions().length > 0,
    allowlist: session ? session.allowlist : [],
  });
});

function requireAuth(req, res, scope) {
  const token = tokenFromRequest(req);
  const identity = authorized(token);
  if (!identity) {
    res.status(401).json({ ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' });
    return null;
  }
  if (scope && !hasScope(identity, scope)) {
    res.status(403).json({ ok: false, error: 'Forbidden: insufficient scope', code: 'SCOPE_DENIED' });
    return null;
  }
  return { token, identity };
}

app.post('/cmd', async (req, res) => {
  const auth = requireAuth(req, res, 'cmd');
  if (!auth) return;
  const { token, identity } = auth;

  const { cmd, args, timeoutMs } = req.body ?? {};
  if (typeof cmd !== 'string' || cmd.length === 0) {
    return res.status(400).json({ ok: false, error: 'Body must contain a "cmd" string', code: 'BAD_REQUEST' });
  }
  if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
    return res.status(400).json({ ok: false, error: '"args" must be an object', code: 'BAD_REQUEST' });
  }

  const session = activeSession(token);
  if (!session) {
    return res.status(503).json({
      ok: false,
      error: 'No agent connected for this token. Open Chrome with the extension loaded and check the popup status.',
      code: 'NO_AGENT',
    });
  }

  const url = cmd === 'tab.open' || cmd === 'nav.goto' ? args?.url : null;
  if (url !== null && url !== undefined) {
    if (!isAllowedUrl(url, session.allowlist)) {
      return res.status(403).json({ ok: false, error: `URL not allowed by the agent allowlist: ${url}`, code: 'URL_NOT_ALLOWED' });
    }
  }

  let timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT;
  timeout = Math.min(Math.max(timeout, 1_000), MAX_TIMEOUT);

  const id = crypto.randomUUID();
  try {
    const payload = await session.call(id, { cmd, args: args ?? {} }, timeout);
    const status = payload.ok === false ? 400 : 200;
    res.status(status).json({ ...payload, id });
  } catch (err) {
    const code = err?.code || 'RELAY_ERROR';
    if (code === 'TIMEOUT') {
      return res.status(504).json({ ok: false, error: `Command timed out after ${timeout} ms`, code, id });
    }
    if (code === 'AGENT_GONE') {
      return res.status(503).json({ ok: false, error: 'Agent disconnected before replying', code, id });
    }
    return res.status(502).json({ ok: false, error: 'Relay could not complete the command', code, id });
  }
});

app.post('/locks/acquire', (req, res) => {
  const auth = requireAuth(req, res, 'locks');
  if (!auth) return;
  const { token, identity } = auth;

  if (!rateLimitOk(token)) {
    return res.status(429).json({ ok: false, error: 'Too many lock operations', code: 'RATE_LIMITED', retryAfter: 60 });
  }

  const body = req.body ?? {};
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!url) {
    return res.status(400).json({ ok: false, error: '"url" is required', code: 'BAD_REQUEST' });
  }
  const normalized = normalizeUrl(url);
  if (!normalized) {
    return res.status(400).json({ ok: false, error: 'Invalid lock url', code: 'BAD_REQUEST' });
  }

  const ttlSeconds = body.ttlSeconds === undefined ? DEFAULT_TTL : Number(body.ttlSeconds);
  if (!Number.isFinite(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL) {
    return res.status(400).json({ ok: false, error: `ttlSeconds must be between 1 and ${MAX_TTL}`, code: 'BAD_REQUEST' });
  }
  if (ttlSeconds > 1200 && body.heartbeat !== true) {
    return res.status(400).json({ ok: false, error: 'ttlSeconds above 1200 requires heartbeat=true', code: 'HEARTBEAT_REQUIRED' });
  }

  const session = activeSession(token);
  // Só um agente com extensão conectada (sessão WS) tem allowlist de abas.
  // Agentes lock-only (por exemplo, agent-b e locker) falam apenas por HTTP
  // e podem travar qualquer URL; eles não executam comandos no navegador.
  if (session && /^https?:/i.test(url) && !isAllowedUrl(url, session.allowlist)) {
    return res.status(403).json({ ok: false, error: `URL not allowed by the agent allowlist: ${url}`, code: 'URL_NOT_ALLOWED' });
  }

  const now = Date.now();
  cleanupExpiredLocks(now);

  const existing = locks.get(normalized);
  if (existing && now < existing.expiresAt) {
    if (existing.owner !== identity.agentId) {
      return res.status(409).json({
        ok: false,
        code: 'LOCKED',
        lock: existing,
        retryAfter: Math.max(1, Math.ceil((existing.expiresAt - now) / 1000)),
        message: conflictMessage(existing),
      });
    }
    existing.tabTitle = typeof body.tabTitle === 'string' ? body.tabTitle : existing.tabTitle;
    existing.tabId = typeof body.tabId === 'number' ? body.tabId : existing.tabId;
    existing.section = typeof body.section === 'string' ? body.section : existing.section;
    existing.keyType = typeof body.keyType === 'string' ? body.keyType : existing.keyType;
    existing.ttlSeconds = ttlSeconds;
    existing.updatedAt = new Date(now).toISOString();
    existing.lastHeartbeatAt = existing.lastHeartbeatAt;
    existing.expiresAt = now + ttlSeconds * 1000;
    existing.heartbeat = body.heartbeat === true ? true : existing.heartbeat;
    return res.status(200).json({ ok: true, lock: existing });
  }

  if (countActiveLocks(identity.agentId, now) >= MAX_LOCKS_PER_OWNER) {
    return res.status(429).json({ ok: false, error: 'Too many active locks for this owner', code: 'LOCK_LIMIT' });
  }

  const lock = {
    id: crypto.randomUUID(),
    url: normalized,
    keyType: typeof body.keyType === 'string' ? body.keyType : 'tab',
    tabTitle: typeof body.tabTitle === 'string' ? body.tabTitle : '',
    tabId: typeof body.tabId === 'number' ? body.tabId : null,
    section: typeof body.section === 'string' ? body.section : '',
    owner: identity.agentId,
    color: identity.color,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    lastHeartbeatAt: null,
    ttlSeconds,
    heartbeat: body.heartbeat === true,
    expiresAt: now + ttlSeconds * 1000,
  };
  locks.set(normalized, lock);
  return res.status(201).json({ ok: true, lock });
});

app.post('/locks/heartbeat', (req, res) => {
  const auth = requireAuth(req, res, 'locks');
  if (!auth) return;
  const { token, identity } = auth;

  if (!rateLimitOk(token)) {
    return res.status(429).json({ ok: false, error: 'Too many lock operations', code: 'RATE_LIMITED', retryAfter: 60 });
  }

  const body = req.body ?? {};
  const lock = findLock(body);
  if (!lock || Date.now() >= lock.expiresAt) {
    if (lock) locks.delete(lock.url);
    return res.status(404).json({ ok: false, error: 'Lock not found or expired', code: 'NOT_FOUND' });
  }
  if (lock.owner !== identity.agentId) {
    return res.status(409).json({ ok: false, error: 'Not the lock owner', code: 'NOT_OWNER' });
  }
  const now = Date.now();
  lock.updatedAt = new Date(now).toISOString();
  lock.lastHeartbeatAt = new Date(now).toISOString();
  lock.expiresAt = now + lock.ttlSeconds * 1000;
  return res.status(200).json({ ok: true, lock });
});

app.post('/locks/release', (req, res) => {
  const auth = requireAuth(req, res, 'locks');
  if (!auth) return;
  const { token, identity } = auth;

  if (!rateLimitOk(token)) {
    return res.status(429).json({ ok: false, error: 'Too many lock operations', code: 'RATE_LIMITED', retryAfter: 60 });
  }

  const body = req.body ?? {};
  const force = body.force === true;
  const lock = findLock(body);
  if (!lock) {
    return res.status(404).json({ ok: false, error: 'Lock not found', code: 'NOT_FOUND' });
  }

  if (force) {
    if (!hasScope(identity, 'admin')) {
      return res.status(403).json({ ok: false, error: 'Forbidden: admin scope required', code: 'SCOPE_DENIED' });
    }
    console.log(`[audit] forced release lock ${lock.id} (${lock.url}) by ${identity.agentId}`);
    locks.delete(lock.url);
    return res.status(200).json({ ok: true, released: true, forced: true });
  }

  if (lock.owner !== identity.agentId) {
    return res.status(409).json({ ok: false, error: 'Not the lock owner', code: 'NOT_OWNER' });
  }
  locks.delete(lock.url);
  return res.status(200).json({ ok: true, released: true });
});

function findLock(body) {
  cleanupExpiredLocks();
  if (body && typeof body.lockId === 'string') {
    for (const lock of locks.values()) {
      if (lock.id === body.lockId) return lock;
    }
  }
  if (body && typeof body.url === 'string') {
    const normalized = normalizeUrl(body.url);
    if (normalized) return locks.get(normalized) || null;
    return locks.get(body.url.trim()) || null;
  }
  if (body && typeof body.id === 'string') {
    for (const lock of locks.values()) {
      if (lock.id === body.id) return lock;
    }
  }
  return null;
}

app.get('/locks', (req, res) => {
  const auth = requireAuth(req, res, 'locks');
  if (!auth) return;
  cleanupExpiredLocks();
  const urlFilter = typeof req.query.url === 'string' ? normalizeUrl(req.query.url) : null;
  const ownerFilter = typeof req.query.owner === 'string' ? req.query.owner : null;
  const out = [];
  for (const lock of locks.values()) {
    if (urlFilter && lock.url !== urlFilter) continue;
    if (ownerFilter && lock.owner !== ownerFilter) continue;
    out.push(lock);
  }
  res.json({ ok: true, locks: out });
});

app.get('/locks/:id', (req, res) => {
  const auth = requireAuth(req, res, 'locks');
  if (!auth) return;
  cleanupExpiredLocks();
  for (const lock of locks.values()) {
    if (lock.id === req.params.id) {
      return res.json({ ok: true, lock });
    }
  }
  return res.status(404).json({ ok: false, error: 'Lock not found', code: 'NOT_FOUND' });
});

app.get('/status.json', (req, res) => {
  const auth = requireAuth(req, res, 'status');
  if (!auth) return;
  cleanupExpiredLocks();
  const now = Date.now();
  const agents = [];
  for (const [token, identity] of TOKENS) {
    const session = activeSession(token);
    const active = countActiveLocks(identity.agentId, now);
    agents.push({
      agentId: identity.agentId,
      role: identity.role,
      color: identity.color,
      connected: Boolean(session),
      connectedAt: session ? new Date(session.connectedAt).toISOString() : null,
      allowlist: session ? session.allowlist : [],
      activeLocks: active,
    });
  }
  const lockList = [...locks.values()].map((l) => ({
    id: l.id,
    url: l.url,
    keyType: l.keyType,
    tabTitle: l.tabTitle,
    section: l.section,
    owner: l.owner,
    color: l.color,
    createdAt: l.createdAt,
    updatedAt: l.updatedAt,
    lastHeartbeatAt: l.lastHeartbeatAt,
    ttlSeconds: l.ttlSeconds,
    expiresAt: new Date(l.expiresAt).toISOString(),
  }));
  res.json({ ok: true, agents, locks: lockList, now: new Date(now).toISOString() });
});

app.get('/status', (req, res) => {
  res.redirect(307, '/status.json');
});

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });

function allowedOrigin(origin) {
  const configured = (process.env.RELAY_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.includes('*')) return true;
  if (configured.length === 0) {
    if (/^chrome-extension:\/\//i.test(origin)) return true;
    if (/^https?:\/\/localhost(:\d+)?$/i.test(origin)) return true;
    if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/i.test(origin)) return true;
    return false;
  }
  return configured.includes(origin);
}

server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://relay.local');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/agent') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }
  const origin = req.headers.origin;
  if (origin && !allowedOrigin(origin)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws) => {
  let authed = false;
  let identity = null;
  let token = null;
  let session = null;
  const pending = new Map();

  const authTimer = setTimeout(() => {
    if (!authed) {
      try { ws.close(4001, 'auth timeout'); } catch { /* ignore */ }
    }
  }, AUTH_TIMEOUT);

  function failAll(code, message) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(message), { code }));
    }
    pending.clear();
  }

  const interval = setInterval(() => {
    if (authed && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
  }, 20_000);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (!authed) {
      if (msg.type !== 'auth' || typeof msg.token !== 'string') {
        try { ws.close(4002, 'expected auth'); } catch { /* ignore */ }
        return;
      }
      const id = authorized(msg.token);
      if (!id) {
        try { ws.close(4001, 'unauthorized'); } catch { /* ignore */ }
        return;
      }
      authed = true;
      identity = id;
      token = msg.token.trim();
      clearTimeout(authTimer);

      const previous = sessions.get(token);
      if (previous) {
        previous.failAll('AGENT_GONE', 'Agent replaced by a newer connection');
        try { previous.ws.close(4001, 'replaced'); } catch { /* ignore */ }
      }

      session = {
        ws,
        token,
        identity,
        allowlist: [],
        connectedAt: Date.now(),
        pending,
        call(id, command, timeout) {
          return new Promise((resolve, reject) => {
            if (ws.readyState !== ws.OPEN) {
              reject(Object.assign(new Error('Agent gone'), { code: 'AGENT_GONE' }));
              return;
            }
            const timer = setTimeout(() => {
              pending.delete(id);
              reject(Object.assign(new Error('Timeout'), { code: 'TIMEOUT' }));
            }, timeout);
            pending.set(id, { resolve, reject, timer });
            ws.send(JSON.stringify({ type: 'cmd', id, ...command }), (err) => {
              if (err) {
                clearTimeout(timer);
                pending.delete(id);
                reject(Object.assign(new Error('Send failed'), { code: 'AGENT_GONE' }));
              }
            });
          });
        },
        failAll(code, message) {
          failAll(code, message);
        },
      };
      sessions.set(token, session);
      ws.send(JSON.stringify({ type: 'auth_ok', agent: identity.agentId, role: identity.role, color: identity.color }));
      return;
    }

    if (msg.type === 'hello') {
      session.allowlist = Array.isArray(msg.allowlist) ? msg.allowlist.filter((p) => typeof p === 'string') : [];
      ws.send(JSON.stringify({ type: 'hello_ack', allowlist: session.allowlist }));
      return;
    }

    if (msg.type === 'result' && typeof msg.id === 'string') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      const ok = typeof msg.ok === 'boolean' ? msg.ok : false;
      if (ok) {
        entry.resolve({ ok: true, result: msg.result ?? null });
      } else {
        entry.resolve({ ok: false, error: msg.error || 'Command failed', code: msg.code || 'COMMAND_FAILED' });
      }
      return;
    }
  });

  ws.on('close', () => {
    clearInterval(interval);
    clearTimeout(authTimer);
    failAll('AGENT_GONE', 'Agent disconnected');
    if (token && sessions.get(token) === session) sessions.delete(token);
  });

  ws.on('error', () => {
    console.error('[relay] agent socket error');
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[relay] listening on 0.0.0.0:${PORT} (tokens configured: ${TOKENS.size})`);
});

function shutdown(signal) {
  console.log(`[relay] ${signal}, closing`);
  for (const session of sessions.values()) session.failAll('AGENT_GONE', 'Relay shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
