# Relay — LEMON Agents Bridge

Servidor Node.js (Express + `ws`) que faz a ponte entre agentes (HTTP) e a extensão Chrome
(WebSocket de saída). Também guarda as travas por URL em memória.

Arquivo principal: [`server.js`](server.js). Imagem: [`Dockerfile`](Dockerfile).

## Rodar localmente

```bash
npm install
export RELAY_AGENT_TOKENS='[{"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"}]'
npm run relay
```

Escuta em `0.0.0.0:8787` (`PORT` altera a porta).

## Variáveis de ambiente

| Variável | Descrição |
| -------- | --------- |
| `PORT` | Porta HTTP/WebSocket (padrão `8787`). |
| `RELAY_AGENT_TOKENS` | Array JSON de agentes (`token`, `agentId`, `role`, `color`, `scopes` opcional). Recomendado. |
| `RELAY_TOKEN` / `RELAY_TOKENS` | Modo legado: um token ou lista separada por vírgula; vira `agent-a`. |
| `RELAY_ADMIN_TOKEN` | Token com papel/escopo `admin`. |
| `RELAY_ALLOWED_ORIGINS` | Origens de WebSocket permitidas, separadas por vírgula. Vazio: `chrome-extension://*`, `localhost` e `127.0.0.1`. `*` libera todas. |

Veja [`.env.example`](../.env.example) e [`docs/DEPLOY.md`](../docs/DEPLOY.md).

## Rotas

Referência completa em [`docs/API.md`](../docs/API.md). Resumo:

- Públicas: `GET /`, `GET /health`.
- Com escopo `cmd`: `POST /cmd`.
- Com escopo `locks`: `POST /locks/acquire`, `POST /locks/heartbeat`, `POST /locks/release`,
  `GET /locks`, `GET /locks/:id`.
- Com escopo `status`: `GET /status.json` (`GET /status` redireciona).
- WebSocket: `/agent`.

## Docker

```bash
docker build -f relay/Dockerfile -t lemon-agents-bridge .
docker run -e RELAY_AGENT_TOKENS='[...]' -p 8787:8787 lemon-agents-bridge
```

## Notas

- O estado (sessões, travas, limites de taxa) é só em memória; reiniciar zera tudo.
- O relay não loga tokens. A única linha de auditoria é a de liberação forçada de trava.
- Rode uma única instância: várias instâncias não compartilham travas.
- Testes do relay: `npm test` na raiz (sobe uma instância de teste na porta 8799).
