import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT = 8799;
const AGENT_A_TOKEN = 'agent-a-test-token-1234567890';
const AGENT_B_TOKEN = 'agent-b-test-token-1234567890';
const LOCKER_TOKEN = 'locker-test-token-1234567890';
const ADMIN_TOKEN = 'admin-test-token-1234567890';

const AGENTS = [
  { token: AGENT_A_TOKEN, agentId: 'agent-a', role: 'agent', color: 'orange' },
  { token: AGENT_B_TOKEN, agentId: 'agent-b', role: 'lock-only', color: 'blue' },
  { token: LOCKER_TOKEN, agentId: 'locker', role: 'lock-only', color: 'green' },
  { token: ADMIN_TOKEN, agentId: 'admin', role: 'admin', color: 'gray' },
];

let passed = 0;
let failed = 0;
function pass(name, detail = '') { passed++; console.log(`PASS  ${name}${detail ? ' - ' + detail : ''}`); }
function fail(name, detail = '') { failed++; console.log(`FAIL  ${name}${detail ? ' - ' + detail : ''}`); }
function assert(cond, name, detail = '') { if (cond) pass(name, detail); else fail(name, detail); }

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('relay did not start');
}

function connectAgent(token, allowlist) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent`);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('connect timeout')); }, 5000);
    ws.on('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'auth_ok') {
        ws.send(JSON.stringify({ type: 'hello', allowlist }));
        return;
      }
      if (msg.type === 'hello_ack') {
        clearTimeout(timer);
        resolve(ws);
        return;
      }
      if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      if (msg.type === 'cmd' && typeof msg.id === 'string') {
        ws.send(JSON.stringify({ type: 'result', id: msg.id, ok: true, result: { ok: true } }));
      }
    });
    ws.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function main() {
  const relay = spawn('node', ['relay/server.js'], {
    env: { ...process.env, PORT: String(PORT), RELAY_AGENT_TOKENS: JSON.stringify(AGENTS) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  relay.stderr.on('data', (d) => { stderr += d.toString(); });
  relay.stdout.on('data', (d) => process.stdout.write(d));

  try {
    await waitForHealth();

    const agentAWs = await connectAgent(AGENT_A_TOKEN, ['http://localhost/*']);
    assert(true, 'agent-a connected');

    {
      const r = await api('/locks', { token: 'wrong-token' });
      assert(r.status === 401, 'wrong token -> 401 /locks', `got ${r.status}`);
      const r2 = await api('/cmd', { method: 'POST', token: 'wrong-token', body: { cmd: 'ping' } });
      assert(r2.status === 401, 'wrong token -> 401 /cmd', `got ${r2.status}`);
    }

    {
      const r = await api('/cmd', { method: 'POST', token: AGENT_B_TOKEN, body: { cmd: 'ping' } });
      assert(r.status === 403 && r.json?.code === 'SCOPE_DENIED', 'agent-b scope denied on /cmd', `got ${r.status} ${r.json?.code}`);
      const r2 = await api('/cmd', { method: 'POST', token: AGENT_A_TOKEN, body: { cmd: 'ping' } });
      assert(r2.status === 200 && r2.json?.ok === true, 'agent-a /cmd works', `got ${r2.status}`);
    }

    {
      const ok = await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/agent?token=${encodeURIComponent(AGENT_A_TOKEN)}`);
        let authed = false;
        ws.on('message', (raw) => {
          try { const m = JSON.parse(raw.toString()); if (m.type === 'auth_ok') authed = true; } catch {}
        });
        ws.on('close', () => resolve(!authed));
        ws.on('error', () => resolve(true));
        setTimeout(() => { try { ws.close(); } catch {} resolve(!authed); }, 1200);
      });
      assert(ok, 'token in URL is ignored (no auth_ok)');
    }

    {
      const r = await api('/cmd', { method: 'POST', token: AGENT_A_TOKEN, body: { cmd: 'tab.open', args: { url: 'https://example.com/' } } });
      assert(r.status === 403 && r.json?.code === 'URL_NOT_ALLOWED', 'relay blocks disallowed command url', `got ${r.status} ${r.json?.code}`);
      const r2 = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'https://example.com/' } });
      assert(r2.status === 403 && r2.json?.code === 'URL_NOT_ALLOWED', 'relay blocks disallowed lock url', `got ${r2.status} ${r2.json?.code}`);
    }

    {
      const a = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/1', tabTitle: 'Item 1', section: 'Desc' } });
      assert(a.status === 201, 'agent-a acquires lock', `got ${a.status}`);
      const m = await api('/locks/acquire', { method: 'POST', token: AGENT_B_TOKEN, body: { url: 'http://localhost/item/1', tabTitle: 'Item 1' } });
      assert(m.status === 409 && m.json?.code === 'LOCKED', 'agent-b gets 409 conflict', `got ${m.status} ${m.json?.code}`);
      assert(typeof m.json?.retryAfter === 'number', '409 has retryAfter', `got ${typeof m.json?.retryAfter}`);
      assert(typeof m.json?.message === 'string' && m.json.message.includes('travada'), '409 has direct message', m.json?.message);
    }

    {
      const h = await api('/locks/heartbeat', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/1' } });
      assert(h.status === 200 && h.json?.lock?.lastHeartbeatAt, 'owner heartbeat ok', `got ${h.status}`);
      const h2 = await api('/locks/heartbeat', { method: 'POST', token: AGENT_B_TOKEN, body: { url: 'http://localhost/item/1' } });
      assert(h2.status === 409, 'non-owner heartbeat 409', `got ${h2.status}`);
    }

    {
      const r = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/4', owner: 'agent-b' } });
      assert(r.status === 201 && r.json?.lock?.owner === 'agent-a', 'owner comes from token', `got ${r.json?.lock?.owner}`);
      await api('/locks/release', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/4' } });
    }

    {
      await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/3' } });
      const r = await api('/locks/release', { method: 'POST', token: AGENT_B_TOKEN, body: { url: 'http://localhost/item/3' } });
      assert(r.status === 409, 'non-owner release 409', `got ${r.status}`);
      const r2 = await api('/locks/release', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/3' } });
      assert(r2.status === 200, 'owner release ok', `got ${r2.status}`);
    }

    {
      const a = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/2', ttlSeconds: 1 } });
      assert(a.status === 201, 'acquire ttl 1', `got ${a.status}`);
      await new Promise((r) => setTimeout(r, 1300));
      const m = await api('/locks/acquire', { method: 'POST', token: AGENT_B_TOKEN, body: { url: 'http://localhost/item/2' } });
      assert(m.status === 201, 'lock expired and reacquired', `got ${m.status}`);
      await api('/locks/release', { method: 'POST', token: AGENT_B_TOKEN, body: { url: 'http://localhost/item/2' } });
    }

    {
      const r = await api('/status.json', { token: AGENT_A_TOKEN });
      assert(r.status === 200, 'status.json ok', `got ${r.status}`);
      const agents = r.json?.agents || [];
      assert(agents.some((a) => a.agentId === 'agent-a' && a.connected), 'status shows agent-a connected');
      assert(agents.some((a) => a.agentId === 'locker' && a.role === 'lock-only'), 'status shows locker');
      const lock = (r.json?.locks || []).find((l) => l.url === 'http://localhost/item/1');
      assert(!!lock && lock.keyType === 'tab' && lock.owner === 'agent-a', 'status lock details', lock ? `owner=${lock.owner}` : 'no lock');
      assert(lock && lock.lastHeartbeatAt, 'status shows lastHeartbeatAt');
    }

    {
      let saw429 = false;
      for (let i = 0; i < 16; i++) {
        const a = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: `http://localhost/rl/${i}` } });
        if (a.status === 429) { saw429 = true; break; }
        await api('/locks/release', { method: 'POST', token: AGENT_A_TOKEN, body: { url: `http://localhost/rl/${i}` } });
      }
      if (!saw429) {
        for (let i = 0; i < 35; i++) {
          const a = await api('/locks/acquire', { method: 'POST', token: AGENT_A_TOKEN, body: { url: `http://localhost/burst/${i}` } });
          if (a.status === 429) { saw429 = true; break; }
        }
      }
      assert(saw429, 'rate limit triggers 429');
    }

    {
      const big = 'x'.repeat(300 * 1024);
      const r = await api('/cmd', { method: 'POST', token: AGENT_A_TOKEN, body: { cmd: 'ping', big } });
      assert(r.status === 413 && r.json?.code === 'PAYLOAD_TOO_LARGE', 'large body -> 413', `got ${r.status} ${r.json?.code}`);
    }

    await api('/locks/release', { method: 'POST', token: AGENT_A_TOKEN, body: { url: 'http://localhost/item/1', force: false } }).catch(() => {});

    agentAWs.close();
  } catch (err) {
    console.error('TEST ERROR:', err);
    failed++;
  } finally {
    relay.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed > 0 ? 1 : 0);
  }
}

main();
