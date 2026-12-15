// End-to-end smoke test against a running relay (and a real extension or scripts/mock-agent.mjs).
// Usage: RELAY_URL=https://relay.example.com RELAY_TOKEN=... node scripts/smoke.mjs
const RELAY_URL = (process.env.RELAY_URL || '').replace(/\/+$/, '');
const RELAY_TOKEN = process.env.RELAY_TOKEN || '';
const SMOKE_URL = process.env.SMOKE_URL || 'http://localhost/';

const results = [];

function pass(name, detail = '') {
  results.push({ name, ok: true, detail });
  console.log(`PASS  ${name}${detail ? ` - ${detail}` : ''}`);
}

function fail(name, message) {
  results.push({ name, ok: false, detail: message });
  console.log(`FAIL  ${name} - ${message}`);
}

function fatal(message) {
  console.error(`\n${message}`);
  process.exit(2);
}

if (!RELAY_URL) fatal('Missing RELAY_URL. Example: RELAY_URL=http://localhost:8787 node scripts/smoke.mjs');
if (!RELAY_TOKEN) fatal('Missing RELAY_TOKEN. Use the same token you set in the relay and in the extension.');

async function request(path, options = {}, timeoutMs = 60_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${RELAY_URL}${path}`, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function send(cmd, args = {}, timeoutMs) {
  const started = Date.now();
  let response;
  try {
    response = await request(
      '/cmd',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${RELAY_TOKEN}` },
        body: JSON.stringify({ cmd, args, ...(timeoutMs ? { timeoutMs } : {}) }),
      },
      (timeoutMs || 30_000) + 10_000,
    );
  } catch (err) {
    throw new Error(`Relay is not reachable at ${RELAY_URL} (${err?.name === 'AbortError' ? 'timeout' : err.message})`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.ok) {
    const error = new Error(body?.error || `HTTP ${response.status}`);
    error.code = body?.code || `HTTP_${response.status}`;
    error.status = response.status;
    throw error;
  }
  return { result: body.result, ms: Date.now() - started };
}

async function main() {
  console.log(`Relay: ${RELAY_URL}`);
  console.log('Token: set (never printed)\n');

  // 1. health
  let health;
  try {
    const response = await request('/health', {}, 10_000);
    health = await response.json();
  } catch (err) {
    fail('health', `relay is not reachable at ${RELAY_URL} (${err.message})`);
    return;
  }
  if (!health?.ok) {
    fail('health', `unexpected payload: ${JSON.stringify(health)}`);
    return;
  }
  pass('health', `agentConnected=${health.agentConnected} allowlist=${JSON.stringify(health.allowlist)}`);
  if (!health.agentConnected) {
    fail(
      'agent connection',
      'no agent is connected. Load the extension in Chrome (or run scripts/mock-agent.mjs) and check that the popup shows "Connected".',
    );
    return;
  }
  if (!Array.isArray(health.allowlist) || health.allowlist.length === 0) {
    console.log('WARN  the agent allowlist is empty, so every command will be blocked.');
  }

  // 2. ping
  try {
    const { result, ms } = await send('ping');
    if (!result?.pong) throw new Error('expected pong=true');
    pass('ping', `${ms} ms`);
  } catch (err) {
    fail('ping', err.message);
    if (err.code === 'UNAUTHORIZED') console.log('      The relay rejected the token. Check RELAY_TOKEN.');
    return;
  }

  // 3. tab.open on an allowed URL
  let tabId;
  try {
    const { result, ms } = await send('tab.open', { url: SMOKE_URL }, 30_000);
    tabId = result?.tabId;
    pass('tab.open', `tabId=${tabId} url=${result?.url} ${ms} ms`);
  } catch (err) {
    if (err.code === 'URL_NOT_ALLOWED') {
      fail('tab.open', `${err.message}. Add ${SMOKE_URL} (for example http://localhost/*) to the allowlist and save.`);
    } else {
      fail('tab.open', err.message);
    }
    return;
  }

  // 4. page.snapshot
  try {
    const { result, ms } = await send('page.snapshot', { tabId }, 30_000);
    const count = result?.count ?? 0;
    if (!result?.tree) throw new Error('snapshot has no tree');
    pass('page.snapshot', `${count} interactive nodes, ${ms} ms`);
  } catch (err) {
    fail('page.snapshot', err.message);
  }

  // 5. screenshot
  try {
    const { result, ms } = await send('screenshot', { tabId }, 30_000);
    if (!result?.base64) throw new Error('screenshot has no base64 field');
    const bytes = result.approxBytes || Math.round((result.base64.length * 3) / 4);
    pass('screenshot', `${result.format || 'png'}, ~${bytes} bytes, ${ms} ms`);
  } catch (err) {
    fail('screenshot', err.message);
  }
}

try {
  await main();
} catch (err) {
  fail('unexpected', err?.message || String(err));
} finally {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} steps passed`);
  if (failed > 0) {
    console.error('Smoke test failed. Fix the steps above and run it again.');
    process.exitCode = 1;
  } else {
    console.log('Smoke test passed: the remote -> relay -> agent -> browser path works.');
  }
}
