# API do relay — LEMON Agents Bridge

Referência das rotas HTTP e da mensageria WebSocket do relay (`relay/server.js`).

Base local: `http://localhost:8787` (porta definida por `PORT`).

## Autenticação

Rotas protegidas usam o cabeçalho:

```
Authorization: Bearer <token>
```

Cada token pertence a um agente configurado em `RELAY_AGENT_TOKENS`, `RELAY_TOKEN`/`RELAY_TOKENS`
(modo legado, vira `agent-a`) ou `RELAY_ADMIN_TOKEN`.

## Respostas de erro

Erros são JSON:

```json
{ "ok": false, "error": "Mensagem curta", "code": "CODIGO" }
```

| HTTP | `code` |Quando|
| ---- | ------ | ----- |
| `400` | `BAD_REQUEST` | Corpo inválido, campo obrigatório ausente ou `ttlSeconds` fora da faixa. |
| `400` | `HEARTBEAT_REQUIRED` | `ttlSeconds > 1200` sem `heartbeat: true`. |
| `401` | `UNAUTHORIZED` | Token ausente ou desconhecido. |
| `403` | `SCOPE_DENIED` | Token sem o escopo necessário. |
| `403` | `URL_NOT_ALLOWED` | URL fora da allowlist do agente. |
| `404` | `NOT_FOUND` | Trava inexistente ou expirada. |
| `409` | `LOCKED` | URL já travada por outro agente. |
| `409` | `NOT_OWNER` | Operação em trava de outro agente. |
| `413` | `PAYLOAD_TOO_LARGE` | Corpo HTTP acima de 256 KB. |
| `429` | `RATE_LIMITED` | Mais de 30 operações de trava por minuto no token. |
| `429` | `LOCK_LIMIT` | Mais de 10 travas ativas para o dono. |
| `502` | `RELAY_ERROR` | Falha genérica ao falar com a extensão. |
| `503` | `NO_AGENT` | Nenhuma extensão conectada para o token. |
| `503` | `AGENT_GONE` | A extensão desconectou antes de responder. |
| `504` | `TIMEOUT` | Comando excedeu `timeoutMs`. |

## Rotas públicas

### `GET /`

```json
{ "ok": true, "service": "lemon-agents-bridge", "agentConnected": true }
```

### `GET /health`

```json
{ "ok": true, "agentConnected": true, "allowlist": ["http://app.example.test/*"] }
```

`allowlist` é a lista do primeiro agente com sessão conectada (ou `[]`).

## Comandos

### `POST /cmd` — escopo `cmd`

Encaminha um comando à extensão conectada ao token.

Corpo:

| Campo | Tipo | Obrigatório | Descrição |
| ----- | ---- | ----------- | --------- |
| `cmd` | string | sim | Nome do comando. |
| `args` | objeto | não | Argumentos do comando (padrão `{}`). |
| `timeoutMs` | número | não | Tempo limite em ms (1 000 a 120 000; padrão 30 000). |

Exemplo:

```bash
curl -s -X POST http://localhost:8787/cmd \
  -H "Authorization: Bearer <token-agent-a>" \
  -H "Content-Type: application/json" \
  -d '{"cmd":"tab.open","args":{"url":"http://app.example.test/"}}'
```

Resposta de sucesso:

```json
{ "ok": true, "result": { "tabId": 12, "url": "http://app.example.test/", "title": "App", "status": "complete" }, "id": "<uuid>" }
```

Se a extensão responder `ok: false`, o relay devolve HTTP `400` com o mesmo corpo de erro.

Comandos e argumentos principais:

| `cmd` | `args` | Resultado |
| ----- | ------ | --------- |
| `ping` | — | `{pong: true, now}` |
| `tab.list` | — | `{tabs: [{tabId, active, title, url, allowed}]}` |
| `tab.open` | `{url, timeoutMs?}` | `{tabId, url, title, status}` |
| `tab.close` | `{tabId?}` | `{closed: true, tabId}` |
| `nav.goto` | `{url, tabId?, timeoutMs?}` | `{tabId, url, title, status, lockWarning?}` |
| `page.snapshot` | `{tabId?}` | `{url, title, count, tree, tabId}` |
| `page.text` | `{tabId?}` | `{tabId, url, text, truncated, length}` |
| `page.html` | `{tabId?, selector?}` | `{tabId, url, html, truncated}` |
| `click` | `{selector, tabId?}` | `{tabId, ok, tag, name}` |
| `type` | `{selector, text, submit?, tabId?}` | `{tabId, ok, submitted, tag}` |
| `key` | `{key, tabId?}` | `{tabId, ok, activeTag}` |
| `scroll` | `{x, y, tabId?}` | `{tabId, ok, x, y}` |
| `wait` | `{ms}` | `{waitedMs}` |
| `waitFor` | `{selector? ou text?, timeoutMs?, tabId?}` | `{tabId, found, selector, text, waitedMs}` |
| `screenshot` | `{tabId?}` | `{tabId, url, format, base64, approxBytes}` |
| `extract` | `{selector, attr?, tabId?}` | `{tabId, selector, attr, ok, value, truncated}` |

Observações:

- `tabId` é opcional; sem ele, a extensão usa a última aba usada ou a aba ativa.
- `click`, `type` e `key` adquirem a trava da aba antes de executar; se outro agente for dono,
  o comando falha com `code: "LOCKED"` e `lock` com os detalhes.
- `tab.open` e `nav.goto` checam a allowlist no relay e na extensão.
- `nav.goto` inclui `lockWarning` no resultado quando a URL tem trava ativa de outro agente.

## Travas

Todas as rotas de trava exigem escopo `locks` e contam para o limite de 30 operações por
minuto por token.

### `POST /locks/acquire` — escopo `locks`

Corpo:

| Campo | Tipo | Obrigatório | Descrição |
| ----- | ---- | ----------- | --------- |
| `url` | string | sim | URL `http(s)` a travar (é normalizada). |
| `tabTitle` | string | não | Título informativo. |
| `tabId` | número | não | ID da aba no Chrome (informativo). |
| `section` | string | não | Seção/área em edição. |
| `ttlSeconds` | número | não | 1 a 3600; padrão 1200. |
| `heartbeat` | booleano | não | Obrigatório `true` se `ttlSeconds > 1200`. |
| `keyType` | string | não | `tab` (padrão), `file` ou `desktop`. |

Respostas:

- `201` nova trava: `{ok: true, lock}`
- `200` mesmo dono renovando: `{ok: true, lock}`
- `409 LOCKED`:

  ```json
  {
    "ok": false,
    "code": "LOCKED",
    "lock": { "id": "…", "url": "http://app.example.test/item/1", "owner": "agent-a", "section": "Desc", "expiresAt": 1799999999999, "…": "…" },
    "retryAfter": 1180,
    "message": "Aba Item 1 travada pelo agent-a desde 14:02, seção Desc; peça liberação ou aguarde."
  }
  ```

- `400 BAD_REQUEST` para URL inválida ou `ttlSeconds` fora da faixa.
- `400 HEARTBEAT_REQUIRED` para `ttlSeconds > 1200` sem `heartbeat: true`.
- `403 URL_NOT_ALLOWED` quando o token tem sessão WebSocket ativa e a URL está fora da allowlist.
- `429 LOCK_LIMIT` ou `429 RATE_LIMITED`.

O `owner` é sempre o `agentId` do token; `owner` no corpo é ignorado.

### `POST /locks/heartbeat` — escopo `locks`

Renova a trava do dono. Corpo (um identificador): `{ "lockId": "…" }`, `{ "url": "…" }` ou
`{ "id": "…" }`.

- `200`: `{ok: true, lock}` com `lastHeartbeatAt` e `expiresAt` atualizados.
- `404 NOT_FOUND`: trava inexistente ou expirada.
- `409 NOT_OWNER`: a trava pertence a outro agente.

### `POST /locks/release` — escopo `locks`

Libera a trava do dono. Mesmos identificadores de `heartbeat`, mais `"force": true`.

- `200`: `{ok: true, released: true}`.
- `200` com `force`: `{ok: true, released: true, forced: true}`; exige escopo `admin`
  (`403 SCOPE_DENIED` sem ele) e registra `[audit] forced release lock …` no log.
- `404 NOT_FOUND` ou `409 NOT_OWNER`.

### `GET /locks` — escopo `locks`

Lista travas ativas (expiração aplicada). Filtros opcionais: `?url=<url>` e `?owner=<agentId>`.

```json
{ "ok": true, "locks": [ /* objetos de trava */ ] }
```

### `GET /locks/:id` — escopo `locks`

Detalhe de uma trava. `404 NOT_FOUND` quando não existe ou expirou.

## Status

### `GET /status.json` — escopo `status`

```json
{
  "ok": true,
  "agents": [
    { "agentId": "agent-a", "role": "agent", "color": "orange", "connected": true, "connectedAt": "2026-01-01T00:00:00.000Z", "allowlist": ["http://app.example.test/*"], "activeLocks": 1 }
  ],
  "locks": [
    { "id": "…", "url": "http://app.example.test/item/1", "keyType": "tab", "tabTitle": "Item 1", "section": "Desc", "owner": "agent-a", "color": "orange", "createdAt": "…", "updatedAt": "…", "lastHeartbeatAt": "…", "ttlSeconds": 1200, "expiresAt": "…" }
  ],
  "now": "2026-01-01T00:00:00.000Z"
}
```

### `GET /status` — público

Redireciona com `307` para `/status.json` (que exige token com escopo `status`).

## WebSocket `/agent`

Canal usado pela extensão. A extensão inicia a conexão de saída.

| Direção | Mensagem |
| ------- | -------- |
| Extensão → relay | `{"type":"auth","token":"<token>"}` (primeira mensagem; até 5 s) |
| Relay → extensão | `{"type":"auth_ok","agent":"agent-a","role":"agent","color":"orange"}` |
| Relay → extensão | `{"type":"auth_error","code":"…","message":"…"}` |
| Extensão → relay | `{"type":"hello","allowlist":["http://app.example.test/*"]}` |
| Relay → extensão | `{"type":"hello_ack","allowlist":["…"]}` |
| Relay → extensão | `{"type":"cmd","id":"<uuid>","cmd":"…","args":{}}` |
| Extensão → relay | `{"type":"result","id":"<uuid>","ok":true,"result":{}}` ou `{"ok":false,"error":"…","code":"…"}` |
| Relay → extensão | `{"type":"ping"}` (a cada 20 s) |
| Extensão → relay | `{"type":"pong"}` |

Regras:

- Token na query string é ignorado.
- Uma segunda conexão com o token de uma sessão ativa derruba a primeira (fechamento 4001).
- Origem não permitida recebe `403` antes do upgrade (`RELAY_ALLOWED_ORIGINS`).
- Payload máximo do WebSocket: 8 MB.

## Exemplos

Script com exemplos executáveis em [`examples/curl.sh`](../examples/curl.sh). Configuração
de três agentes em [`examples/agents.example.json`](../examples/agents.example.json).
