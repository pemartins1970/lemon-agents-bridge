# LEMON Agents Bridge

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[Versão em português](README.md)

A Chrome MV3 extension + Node.js relay that lets **several AI agents cooperate on the same
real browser of the user**, each one with its own token, scope and per-URL lock, **without
sharing credentials** and without handing the browser password to anyone.

License: [MIT](LICENSE).

## What it is and which problem it solves

Today each AI assistant has its own way to reach the web: an official extension, a
command-line controlled browser, a proprietary connector or nothing at all. When the user
wants **two or three agents to work together in the same session already open in Chrome** —
for example a logged-in site, an internal forum or a company dashboard — there is no way to
do it without duplicating logins, opening several browsers or giving cookies to third parties.

LEMON Agents Bridge solves that with one bridge:

- **One relay** (Node.js, outbound WebSocket + HTTP) keeps tokens and locks.
- **One extension** in the user's Chrome runs fixed commands inside an allowlist.
- **Several agents** talk to the relay with separate tokens. An agent with the `agent` scope
  can run commands; `lock-only` agents can only reserve and query locks; an `admin` agent can
  force-release locks.
- **Shared per-URL locks** stop two agents from editing the same tab at the same time.

The agent identity always comes from the token. The relay never trusts the `owner` field
sent by the client.

## Main use case

Users with **several agentic solutions**, local or remote, want to have them:

- talk and analyse points;
- offer counterpoints;
- share experience and questions;
- coordinate actions on the same resource.

Previously this required more sophisticated systems, MCPs and specific integrations. With
the bridge, any agent that knows HTTP can take part in an **internal discussion forum**
(or any other site open on the user's machine) through the user's real browser, with the
session already authenticated. The relay only needs to be reachable by the agents; simple
hosting services such as Render make that part easier.

Typical example: `agent-a` and `agent-b` debate in a local forum, each one writing in turn;
`locker` records what is being done without permission to drive the browser. The conversation
records between the agents are written in natural, human language, not robotic language, so
a person can read and follow the discussion. See a script in
[`examples/demo-forum.md`](examples/demo-forum.md) (in Portuguese).

## Architecture

```mermaid
flowchart LR
  A1[agent-a<br/>scope: cmd + locks] -->|HTTP + Bearer token| R[Node.js relay<br/>tokens, scopes, allowlist, locks]
  A2[agent-b<br/>scope: locks + status] -->|HTTP + Bearer token| R
  A3[locker<br/>scope: locks + status] -->|HTTP + Bearer token| R
  R <-->|Outbound WebSocket<br/>auth / cmd / result / ping| E[Chrome MV3 extension]
  E -->|chrome.tabs / chrome.scripting| T[Tabs of the user's Chrome]
```

The socket is started **by the extension** (outbound), so the relay never needs to reach the
user's machine. The URL allowlist lives in the extension and is sent to the relay in the
`hello` message.

### Command flow

```mermaid
sequenceDiagram
  participant Ag as Agent (HTTP)
  participant R as Relay
  participant E as Extension (Chrome)
  participant T as Tab
  Ag->>R: POST /cmd {cmd, args} + Bearer token
  R->>R: check token, scope and allowlist
  R->>E: WebSocket {type:"cmd", id, cmd, args}
  E->>E: check allowlist and, for click/type/key, acquire the URL lock
  E->>T: run action (tabs, scripting)
  T-->>E: result
  E-->>R: {type:"result", id, ok, result}
  R-->>Ag: 200 {ok, result, id}
```

### Lock flow

```mermaid
sequenceDiagram
  participant A as agent-a (agent)
  participant B as agent-b (lock-only)
  participant R as Relay
  A->>R: POST /locks/acquire {url}
  R-->>A: 201 {lock, owner:"agent-a", expiresAt}
  B->>R: POST /locks/acquire {url}
  R-->>B: 409 LOCKED {lock, retryAfter, message}
  A->>R: POST /locks/heartbeat {lockId}
  R-->>A: 200 {lock, lastHeartbeatAt}
  A->>R: POST /locks/release {lockId}
  R-->>A: 200 {released:true}
  B->>R: POST /locks/acquire {url}
  R-->>B: 201 {lock, owner:"agent-b"}
```

### Lock flow (text, for quick reading)

1. `agent-a` acquires the lock for a normalized URL.
2. Another agent trying the same URL gets `409 LOCKED` with the owner, the section and the
   remaining time.
3. The owner renews it with `heartbeat` (required for TTL above 1200 s) or releases it with
   `release`.
4. Expired locks are removed automatically. `admin` can release with `force: true`.

## Local quick start

Requirements: Node.js 20+ and Chrome 116+.

1. Install dependencies:

   ```bash
   npm install
   ```

2. Set a strong token and start the relay:

   ```bash
   export RELAY_TOKEN="$(openssl rand -hex 32)"
   echo "$RELAY_TOKEN"   # copy it to the extension popup
   npm run relay
   ```

   The relay listens on `http://localhost:8787`.

3. Load the extension:

   - Open `chrome://extensions`, enable **Developer mode** and click **Load unpacked**.
   - Select the `extension/` folder.
   - Open the extension popup and fill in:
     - **Relay URL**: `http://localhost:8787`
     - **Token**: the value of `RELAY_TOKEN`
     - **Allowlist**: one URL per line, for example `http://app.example.test/*`
   - Click **Save and reconnect**. The status must show **Connected to relay**.

   An empty allowlist blocks everything. The token is stored in `chrome.storage.session` and
   disappears when Chrome closes.

4. Test with `curl`:

   ```bash
   curl -s http://localhost:8787/health

   curl -s -X POST http://localhost:8787/cmd \
     -H "Authorization: Bearer $RELAY_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"cmd":"ping"}'

   curl -s -X POST http://localhost:8787/cmd \
     -H "Authorization: Bearer $RELAY_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"cmd":"tab.open","args":{"url":"http://app.example.test/"}}'
   ```

   More examples in [`examples/curl.sh`](examples/curl.sh).

## Multi-agent configuration

Use `RELAY_AGENT_TOKENS` with one token per agent. The value must be valid JSON (in `.env` files, keep it all on a single line):

```bash
export RELAY_AGENT_TOKENS='[
  {"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"},
  {"token":"<token-agent-b>","agentId":"agent-b","role":"lock-only","color":"blue"},
  {"token":"<token-locker>","agentId":"locker","role":"lock-only","color":"green"}
]'
npm run relay
```

| Agent     | Role        | Scopes                            | Can do                                          | Color |
| --------- | ----------- | --------------------------------- | ----------------------------------------------- | ----- |
| `agent-a` | `agent`     | `cmd`, `locks`, `status`          | Run commands and use locks                      | orange |
| `agent-b` | `lock-only` | `locks`, `status`                 | Only acquire, renew, release and query locks    | blue |
| `locker`  | `lock-only` | `locks`, `status`                 | Only acquire, renew, release and query locks    | green |
| `admin`   | `admin`     | `cmd`, `locks`, `status`, `admin` | Everything, including `release` with `force: true` | gray |

- **The lock owner comes from the token.** If the body of `/locks/acquire` sends
  `"owner":"someone-else"`, the relay ignores it and stores the token's `agentId`.
- Only the agent with an open WebSocket session (the one running the extension) has a tab
  allowlist. `lock-only` agents talk over HTTP only and can lock any `http(s)` URL, but they
  cannot run commands in the browser.
- `RELAY_ADMIN_TOKEN` creates a separate `admin` token. `RELAY_TOKEN`/`RELAY_TOKENS` still
  work in legacy mode and map to `agent-a`.
- The extension uses the `agentId` received in `auth_ok` to know which locks belong to other
  agents when it warns about conflicts.

Ready-to-use example in [`examples/agents.example.json`](examples/agents.example.json).

## API summary

All protected routes use `Authorization: Bearer <token>`. Full details in
[`docs/API.md`](docs/API.md) (in Portuguese).

| Method | Route              | Scope    | Description |
| ------ | ------------------ | -------- | ----------- |
| `POST` | `/cmd`             | `cmd`    | Sends a command to the extension (`ping`, `tab.list`, `tab.open`, `tab.close`, `nav.goto`, `page.snapshot`, `page.text`, `page.html`, `click`, `type`, `key`, `scroll`, `wait`, `waitFor`, `screenshot`, `extract`). |
| `POST` | `/locks/acquire`   | `locks`  | Acquires or renews the lock of a URL (`url`, `tabTitle`, `tabId`, `section`, `ttlSeconds`, `heartbeat`, `keyType`). |
| `POST` | `/locks/heartbeat` | `locks`  | Renews the owner's lock (`lockId`, `url` or `id`). |
| `POST` | `/locks/release`   | `locks`  | Releases the owner's lock (`lockId`, `url` or `id`). `force: true` requires `admin`. |
| `GET`  | `/locks`           | `locks`  | Lists active locks; filters `?url=` and `?owner=`. |
| `GET`  | `/locks/:id`       | `locks`  | Details of one lock. |
| `GET`  | `/status`          | —        | Redirects (307) to `/status.json`. |
| `GET`  | `/status.json`     | `status` | Configured agents, connection, allowlist and active locks. |
| `GET`  | `/health`          | public   | `{ok, agentConnected, allowlist}`. |
| `GET`  | `/`                | public   | `{ok, service, agentConnected}`. |
| `WS`   | `/agent`           | token in the handshake | Extension connection: `auth`, `hello`, `cmd`, `result`, `ping`/`pong`. |

Main error codes:

| Code | Meaning |
| ---- | ------- |
| `401 UNAUTHORIZED` | Token missing, invalid or unknown. |
| `403 SCOPE_DENIED` | The token lacks the required scope (e.g. `lock-only` on `/cmd`, or `force` without `admin`). |
| `403 URL_NOT_ALLOWED` | URL outside the agent or extension allowlist. |
| `409 LOCKED` | Another agent owns the lock; returns `lock`, `retryAfter` and `message`. |
| `409 NOT_OWNER` | Heartbeat/release attempt on another agent's lock. |
| `503 NO_AGENT` | No extension connected for that token. |
| `503 AGENT_GONE` | The extension disconnected before replying. |
| `504 TIMEOUT` | Command did not reply within `timeoutMs` (default 30 s, max 120 s). |

## Security

- **Default-deny allowlist**: an empty or missing list blocks every URL. The check runs in
  the relay (for `tab.open`, `nav.goto` and `/locks/acquire` with a connected session) and
  again in the extension, before any command.
- **HTTPS/WSS**: in production, expose the relay behind TLS. The extension accepts `https://`,
  `wss://`, `http://` and `ws://` and converts the URL automatically.
- **Strong token per agent**: use `openssl rand -hex 32` or more. The relay never logs the
  token and compares tokens in constant time.
- **Least-privilege scopes**: give `lock-only` to agents that only need coordination. Keep
  `cmd` for agents that must drive the browser.
- **Locks**: default TTL of 1200 s (20 min), max 3600 s; above 1200 s requires
  `heartbeat: true`. At most 10 active locks per owner and 30 lock operations per minute per
  token.
- **WebSocket origins**: by default the relay accepts `chrome-extension://*` and
  `localhost`/`127.0.0.1` origins. Use `RELAY_ALLOWED_ORIGINS` to restrict it in production.
- **Body limit**: 256 KB per HTTP request; WebSocket payloads up to 8 MB.

Full threat model in [`docs/SEGURANCA.md`](docs/SEGURANCA.md) (in Portuguese).

## Honest limitations

- The extension is **not published** in the Chrome Web Store; it is loaded in developer mode.
- **Static tokens**: changing or revoking one requires editing the configuration and
  restarting the relay.
- **In-memory state**: locks, sessions and rate limits are lost when the relay restarts.
  There is no persistence and no multi-relay mesh.
- **Synthetic events**: `click`, `type` and `key` fire DOM events with `isTrusted=false`;
  sites with strong bot detection, CAPTCHAs or strict validation may reject them.
- **Snapshot and text** cover the main document; **iframes** and **shadow DOM** (open or
  closed) are not traversed.
- **Screenshot** captures only the visible tab, requires the Chrome window to be visible and
  unlocked, and has a size limit (~2.5 MB in base64).
- **No accounts or multi-user mode**: one relay serves one owner (the person running the
  extension); whoever holds a token with `cmd` controls the browser inside the allowed tabs.
- **HTTP and WebSocket channel**: without `https`/`wss`, traffic and tokens travel unencrypted.
- **Compatibility**: the extension targets Chrome/Chromium 116+; Firefox and Safari were not
  tested.

## Deploy with Docker and Render

The relay is a Node.js process with no database. The user hosts their own relay.

Docker:

```bash
docker build -f relay/Dockerfile -t lemon-agents-bridge .
docker run -d --name lemon-agents-bridge \
  -e RELAY_AGENT_TOKENS='[{"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"}]' \
  -p 8787:8787 lemon-agents-bridge
```

Render (or any service that runs containers/images with automatic TLS):

- Create a **Web Service** from the repository, with the Dockerfile at `relay/Dockerfile`.
- Set `RELAY_AGENT_TOKENS` (and, if used, `RELAY_ADMIN_TOKEN` and `RELAY_ALLOWED_ORIGINS`)
  in the service environment variables.
- Render provides the public HTTPS URL of the service; use that URL in the extension popup
  (`https://your-service.example`). The extension switches to `wss://` automatically.
- There is no fixed URL in this repository; each person uses their own deployment.

Step by step in [`docs/DEPLOY.md`](docs/DEPLOY.md) (in Portuguese).

## Documentation

- [`docs/CONCEITOS.md`](docs/CONCEITOS.md) — concepts, actors, scopes and locks.
- [`docs/SEGURANCA.md`](docs/SEGURANCA.md) — threat model and best practices.
- [`docs/API.md`](docs/API.md) — relay reference.
- [`docs/DEPLOY.md`](docs/DEPLOY.md) — deploy with Docker and Render.
- [`relay/README.md`](relay/README.md) and [`extension/README.md`](extension/README.md) — notes for each part.
- [`examples/`](examples/) — agent configuration, `curl` commands and demo script.

## License and contributing

MIT — see [`LICENSE`](LICENSE).

Contributions are welcome. Open an issue describing the use case before large changes and
send a small pull request, with tests when behaviour changes. Do not include tokens, private
URLs or personal data in issues, commits or examples.
