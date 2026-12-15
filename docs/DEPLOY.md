# Guia de deploy — LEMON Agents Bridge

O relay é um processo Node.js sem banco de dados. Cada pessoa hospeda o **próprio relay** e
aponta a extensão para ele. Não há URL pública fixa neste repositório.

## Antes de começar

- Gere um token forte por agente:

  ```bash
  openssl rand -hex 32   # repita para cada agente
  ```

- Monte o JSON de `RELAY_AGENT_TOKENS` (uma linha só em arquivos `.env`; em scripts e
  provedores que aceitam JSON multilinha, quebras de linha também são válidas):

  ```json
  [
    {"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"},
    {"token":"<token-agent-b>","agentId":"agent-b","role":"lock-only","color":"blue"},
    {"token":"<token-locker>","agentId":"locker","role":"lock-only","color":"green"}
  ]
  ```

- Defina a allowlist na extensão (ex.: `http://app.example.test/*` ou o host real do fórum
  interno). Lista vazia bloqueia tudo.

## Variáveis de ambiente

| Variável | Obrigatória | Descrição |
| -------- | ----------- | --------- |
| `PORT` | não | Porta do relay (padrão `8787`). |
| `RELAY_AGENT_TOKENS` | recomendada | Array JSON de agentes: `token`, `agentId`, `role`, `color`, `scopes` opcional. |
| `RELAY_TOKEN` | alternativa | Um token único; mapeia para `agent-a`. |
| `RELAY_TOKENS` | alternativa | Vários tokens separados por vírgula. |
| `RELAY_ADMIN_TOKEN` | não | Token com escopo `admin`. |
| `RELAY_ALLOWED_ORIGINS` | recomendada em produção | Origens de WebSocket permitidas, separadas por vírgula. O valor `*` libera todas (só para desenvolvimento). |

Sem nenhuma variável de token, o relay sai com erro na inicialização.

## Opção 1 — Docker local

Build a partir da raiz do repositório:

```bash
docker build -f relay/Dockerfile -t lemon-agents-bridge .
docker run -d --name lemon-agents-bridge \
  -e PORT=8787 \
  -e RELAY_AGENT_TOKENS='[{"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"},{"token":"<token-agent-b>","agentId":"agent-b","role":"lock-only","color":"blue"}]' \
  -p 8787:8787 \
  lemon-agents-bridge
```

Verifique:

```bash
curl -s http://localhost:8787/health
```

No popup da extensão, use `http://localhost:8787` como Relay URL.

O Dockerfile:

- usa `node:20-alpine`;
- roda `npm install --omit=dev`;
- expõe a porta `8787`;
- executa como usuário `node` (`CMD node relay/server.js`).

## Opção 2 — Render (ou serviço equivalente)

O Render simplifica a hospedagem: cria um Web Service a partir do repositório, faz o build
do Dockerfile e fornece HTTPS/WSS automaticamente.

1. Suba o repositório em sua conta (pode ser privado).
2. No painel do Render, crie um **New → Web Service** e conecte o repositório.
3. Em **Runtime**, escolha **Docker**. Em **Dockerfile Path**, use `relay/Dockerfile` e
   informe o diretório raiz como contexto de build.
4. Em **Environment Variables**, defina:
   - `RELAY_AGENT_TOKENS` = o JSON de agentes;
   - `RELAY_ALLOWED_ORIGINS` = as origens permitidas (veja abaixo);
   - `RELAY_ADMIN_TOKEN` apenas se precisar de liberação forçada.
   Não defina `PORT`: o provedor injeta a porta e o relay a lê de `process.env.PORT`.
5. Depois do deploy, anote a URL pública gerada (algo como
   `https://seu-servico.exemplo`). Use essa URL no popup da extensão. A extensão converte
   `https://` em `wss://` e `/agent` automaticamente.
6. Teste `https://seu-servico.exemplo/health` e só depois conecte a extensão.

### Sobre `RELAY_ALLOWED_ORIGINS`

A extensão carregada em modo desenvolvedor abre o WebSocket com origem
`chrome-extension://<id-da-extensão>`. Por padrão o relay aceita qualquer origem
`chrome-extension://` e também `localhost`/`127.0.0.1`, o que já cobre o uso normal em
produção. Se você restringir a lista, inclua a origem exata da extensão; não use `*` em
produção.

### Cuidados no provedor

- O estado é em memória: cada deploy/reinício apaga travas e derruba sessões. A extensão
  reconecta sozinha.
- Use uma única instância (sem escala horizontal): várias instâncias teriam estados
  diferentes de travas e sessões.
- Serviços free podem suspender por inatividade; a extensão tenta reconectar com backoff
  de até 30 s.
- Não coloque tokens em arquivos do repositório. Use as variáveis de ambiente do provedor.

## Opção 3 — VPS ou máquina própria

```bash
npm ci --omit=dev
export RELAY_AGENT_TOKENS='...'
node relay/server.js
```

Coloque o processo atrás de um proxy reverso com TLS (por exemplo, Caddy ou Nginx) para
terminar `https`/`wss`. Verifique se o proxy repassa o cabeçalho `Upgrade` e mantém conexões
WebSocket abertas. Exponha apenas a porta do proxy; mantenha o relay em `localhost` ou na
rede interna.

## Checklist pós-deploy

- [ ] `GET /health` responde `ok: true`.
- [ ] `GET /status.json` com token retorna os agentes esperados (escopo `status`).
- [ ] O popup da extensão mostra **Connected to relay**.
- [ ] `POST /cmd` com `ping` responde `pong: true`.
- [ ] URL fora da allowlist recebe `403 URL_NOT_ALLOWED`.
- [ ] Token `lock-only` recebe `403 SCOPE_DENIED` em `/cmd`.
- [ ] O relay responde em `https`/`wss` e a allowlist é a menor possível.
- [ ] Nenhum token aparece em logs, commits ou issues.

## Problemas comuns

| Sintoma | Causa provável | O que fazer |
| ------- | -------------- | ----------- |
| `503 NO_AGENT` | Extensão não conectada para aquele token | Confira Relay URL, token e status do popup; só a sessão de quem carrega a extensão existe. |
| `401 UNAUTHORIZED` | Token errado ou removido | Compare com `RELAY_AGENT_TOKENS` e reinicie o relay após mudar tokens. |
| `403 URL_NOT_ALLOWED` | URL fora da allowlist | Adicione o padrão no popup e salve; para comandos, o relay usa a allowlist enviada pela extensão. |
| `403 SCOPE_DENIED` | Agente `lock-only` tentando `/cmd` ou `force` sem `admin` | Use o token correto para a operação. |
| WebSocket recusado com 403 | Origem fora de `RELAY_ALLOWED_ORIGINS` | Inclua a origem `chrome-extension://...` da sua extensão ou remova a restrição. |
| Extensão em loop de reconexão | Relay atrás de proxy sem suporte a WebSocket ou URL errada | Confira o sufixo `/agent`, o TLS e o proxy. |
