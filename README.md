# LEMON Agents Bridge

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[English version](README.en.md)

Uma extensão Chrome (MV3) + relay Node.js que permite a **vários agentes de IA cooperarem
no mesmo navegador real do usuário**, cada um com seu próprio token, escopo e trava por URL,
**sem compartilhar credenciais** nem entregar a senha do navegador para ninguém.

Licença: [MIT](LICENSE).

## O que é e qual problema resolve

Hoje cada assistente de IA tem seu próprio jeito de acessar a web: uma extensão oficial,
um navegador controlado por linha de comando, um conector proprietário ou nada. Quando o
usuário quer que **dois ou três agentes colaborem na mesma sessão já aberta no Chrome** —
por exemplo, usar um site logado, um fórum interno ou um painel da empresa — não há como
fazer isso sem duplicar logins, abrir vários navegadores ou entregar cookies a terceiros.

O LEMON Agents Bridge resolve isso com uma ponte única:

- **Um relay** (Node.js, WebSocket de saída + HTTP) guarda os tokens e as travas.
- **Uma extensão** no Chrome do usuário executa comandos fixos dentro de uma allowlist.
- **Vários agentes** falam com o relay usando tokens separados. Um agente com escopo
  `agent` pode executar comandos; agentes `lock-only` só podem reservar e consultar travas;
  um agente `admin` pode liberar travas à força.
- **Travas compartilhadas por URL** evitam que dois agentes editem a mesma aba ao mesmo tempo.

A identidade do agente vem sempre do token. O relay nunca confia no campo `owner` enviado
pelo cliente.

## Caso de uso principal

Usuários que usam **várias soluções agênticas**, locais ou remotas, querem colocá-las para:

- conversar e analisar pontos;
- fazer contrapontos;
- compartilhar experiência e dúvidas;
- coordenar ações no mesmo recurso.

Antes isso exigia sistemas mais sofisticados, MCPs e integrações específicas. Com a ponte,
qualquer agente que saiba fazer HTTP pode participar de um **fórum de discussão interno**
(ou outro site aberto na máquina do usuário) usando o navegador real do usuário, com a sessão
já autenticada. O relay só precisa estar acessível aos agentes; serviços de hospedagem simples,
como o Render, simplificam essa parte.

Exemplo típico: `agent-a` e `agent-b` debatem em um fórum local, cada um escrevendo em sua
vez; `locker` registra o que está sendo feito sem permissão para comandar o navegador.
Os registros da conversa entre os agentes são feitos em linguagem natural, humana, e não
robótica, para que uma pessoa possa ler e acompanhar a discussão.
Veja um roteiro em [`examples/demo-forum.md`](examples/demo-forum.md).

## Arquitetura

```mermaid
flowchart LR
  A1[agent-a<br/>scope: cmd + locks] -->|HTTP + Bearer token| R[Relay Node.js<br/>tokens, escopos, allowlist, travas]
  A2[agent-b<br/>scope: locks + status] -->|HTTP + Bearer token| R
  A3[locker<br/>scope: locks + status] -->|HTTP + Bearer token| R
  R <-->|WebSocket de saída<br/>auth / cmd / result / ping| E[Extensão Chrome MV3]
  E -->|chrome.tabs / chrome.scripting| T[Abas do Chrome do usuário]
```

O socket é iniciado **pela extensão** (de saída), então o relay não precisa alcançar a máquina
do usuário. A allowlist de URLs fica na extensão e é enviada ao relay na mensagem `hello`.

### Fluxo de comando

```mermaid
sequenceDiagram
  participant Ag as Agente (HTTP)
  participant R as Relay
  participant E as Extensão (Chrome)
  participant T as Aba
  Ag->>R: POST /cmd {cmd, args} + Bearer token
  R->>R: valida token, escopo e allowlist
  R->>E: WebSocket {type:"cmd", id, cmd, args}
  E->>E: checa allowlist e, para click/type/key, adquire trava da URL
  E->>T: executa ação (tabs, scripting)
  T-->>E: resultado
  E-->>R: {type:"result", id, ok, result}
  R-->>Ag: 200 {ok, result, id}
```

### Fluxo de travas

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

### Fluxo de travas (texto, para leitura rápida)

1. `agent-a` adquire a trava de uma URL normalizada.
2. Outro agente que tenta a mesma URL recebe `409 LOCKED` com o dono, a seção e o tempo restante.
3. O dono renova com `heartbeat` (obrigatório para TTL acima de 1200 s) ou libera com `release`.
4. Travas expiradas são removidas automaticamente. `admin` pode liberar com `force: true`.

## Quick start local

Pré-requisitos: Node.js 20+ e Chrome 116+.

1. Instale as dependências:

   ```bash
   npm install
   ```

2. Defina um token forte e suba o relay:

   ```bash
   export RELAY_TOKEN="$(openssl rand -hex 32)"
   echo "$RELAY_TOKEN"   # copie para o popup da extensão
   npm run relay
   ```

   O relay escuta em `http://localhost:8787`.

3. Carregue a extensão:

   - Abra `chrome://extensions`, ative o **modo desenvolvedor** e clique em **Carregar sem compactação**.
   - Selecione a pasta `extension/`.
   - Abra o popup da extensão e preencha:
     - **Relay URL**: `http://localhost:8787`
     - **Token**: o valor de `RELAY_TOKEN`
     - **Allowlist**: uma URL por linha, por exemplo `http://app.example.test/*`
   - Clique em **Save and reconnect**. O status deve mostrar **Connected to relay**.

   A allowlist vazia bloqueia tudo. O token fica em `chrome.storage.session` e some ao
   fechar o Chrome.

4. Teste com `curl`:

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

   Mais exemplos em [`examples/curl.sh`](examples/curl.sh).

## Configuração multiagente

Use `RELAY_AGENT_TOKENS` com um token separado por agente. O valor precisa ser um JSON válido (em arquivos `.env`, mantenha tudo em uma linha só):

```bash
export RELAY_AGENT_TOKENS='[
  {"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"},
  {"token":"<token-agent-b>","agentId":"agent-b","role":"lock-only","color":"blue"},
  {"token":"<token-locker>","agentId":"locker","role":"lock-only","color":"green"}
]'
npm run relay
```

| Agente    | Papel       | Escopos                         | Pode                                              | Cor    |
| --------- | ----------- | ------------------------------- | ------------------------------------------------- | ------ |
| `agent-a` | `agent`     | `cmd`, `locks`, `status`        | Executar comandos e usar travas                   | laranja |
| `agent-b` | `lock-only` | `locks`, `status`               | Apenas travar, renovar, liberar e consultar       | azul   |
| `locker`  | `lock-only` | `locks`, `status`               | Apenas travar, renovar, liberar e consultar       | verde  |
| `admin`   | `admin`     | `cmd`, `locks`, `status`, `admin` | Tudo, inclusive `release` com `force: true`     | cinza  |

- **O dono da trava vem do token.** Se o corpo de `/locks/acquire` mandar `"owner":"outro"`,
  o relay ignora e grava o `agentId` do token.
- Só o agente com sessão WebSocket aberta (o que carrega a extensão) tem allowlist de abas.
  Agentes `lock-only` falam apenas por HTTP e podem travar qualquer URL `http(s)`, mas não
  conseguem executar comandos no navegador.
- `RELAY_ADMIN_TOKEN` cria um token `admin` separado. `RELAY_TOKEN`/`RELAY_TOKENS` continuam
  funcionando em modo legado e mapeiam para `agent-a`.
- A extensão usa o `agentId` recebido no `auth_ok` para saber quais travas são de outros
  agentes ao avisar sobre conflitos.

Exemplo de configuração pronta em [`examples/agents.example.json`](examples/agents.example.json).

## API resumida

Todas as rotas protegidas usam `Authorization: Bearer <token>`. Detalhes completos em
[`docs/API.md`](docs/API.md).

| Método | Rota               | Escopo   | Descrição |
| ------ | ------------------ | -------- | --------- |
| `POST` | `/cmd`             | `cmd`    | Envia um comando à extensão (`ping`, `tab.list`, `tab.open`, `tab.close`, `nav.goto`, `page.snapshot`, `page.text`, `page.html`, `click`, `type`, `key`, `scroll`, `wait`, `waitFor`, `screenshot`, `extract`). |
| `POST` | `/locks/acquire`   | `locks`  | Adquire ou renova a trava de uma URL (`url`, `tabTitle`, `tabId`, `section`, `ttlSeconds`, `heartbeat`, `keyType`). |
| `POST` | `/locks/heartbeat` | `locks`  | Renova a trava do dono (`lockId`, `url` ou `id`). |
| `POST` | `/locks/release`   | `locks`  | Libera a trava do dono (`lockId`, `url` ou `id`). `force: true` exige `admin`. |
| `GET`  | `/locks`           | `locks`  | Lista travas ativas; filtros `?url=` e `?owner=`. |
| `GET`  | `/locks/:id`       | `locks`  | Detalhe de uma trava. |
| `GET`  | `/status`          | —        | Redireciona (307) para `/status.json`. |
| `GET`  | `/status.json`     | `status` | Agentes configurados, conexão, allowlist e travas ativas. |
| `GET`  | `/health`          | público  | `{ok, agentConnected, allowlist}`. |
| `GET`  | `/`                | público  | `{ok, service, agentConnected}`. |
| `WS`   | `/agent`           | token no handshake | Conexão da extensão: `auth`, `hello`, `cmd`, `result`, `ping`/`pong`. |

Códigos de erro principais:

| Código | Significado |
| ------ | ----------- |
| `401 UNAUTHORIZED` | Token ausente, inválido ou não reconhecido. |
| `403 SCOPE_DENIED` | O token não tem o escopo necessário (ex.: `lock-only` em `/cmd`, ou `force` sem `admin`). |
| `403 URL_NOT_ALLOWED` | URL fora da allowlist do agente ou da extensão. |
| `409 LOCKED` | Outro agente é dono da trava; devolve `lock`, `retryAfter` e `message`. |
| `409 NOT_OWNER` | Tentativa de heartbeat/release de trava de outro agente. |
| `503 NO_AGENT` | Nenhuma extensão conectada para aquele token. |
| `503 AGENT_GONE` | A extensão desconectou antes de responder. |
| `504 TIMEOUT` | Comando não respondeu dentro de `timeoutMs` (padrão 30 s, máximo 120 s). |

## Segurança

- **Allowlist default deny**: lista vazia ou ausente bloqueia todas as URLs. A checagem
  acontece no relay (para `tab.open`, `nav.goto` e `/locks/acquire` com sessão conectada) e
  de novo na extensão, antes de qualquer comando.
- **HTTPS/WSS**: em produção, exponha o relay atrás de TLS. A extensão aceita `https://`,
  `wss://`, `http://` e `ws://` e converte a URL automaticamente.
- **Token forte por agente**: use `openssl rand -hex 32` ou mais. O relay nunca registra o
  token em log e compara tokens em tempo constante.
- **Escopos mínimos**: dê `lock-only` a agentes que só precisam coordenar. Reserve `cmd` para
  agentes que devem operar o navegador.
- **Travas**: TTL padrão de 1200 s (20 min), máximo de 3600 s; acima de 1200 s exige
  `heartbeat: true`. No máximo 10 travas ativas por dono e 30 operações de trava por minuto
  por token.
- **Origens WebSocket**: por padrão o relay aceita `chrome-extension://*` e origens
  `localhost`/`127.0.0.1`. Use `RELAY_ALLOWED_ORIGINS` para restringir em produção.
- **Limite de corpo**: 256 KB por requisição HTTP; payloads WebSocket até 8 MB.

Modelo de ameaças completo em [`docs/SEGURANCA.md`](docs/SEGURANCA.md).

## Limitações honestas

- A extensão **não está publicada** na Chrome Web Store; é carregada em modo desenvolvedor.
- **Tokens estáticos**: trocar ou revogar exige editar a configuração e reiniciar o relay.
- **Estado em memória**: travas, sessões e limites de taxa se perdem ao reiniciar o relay.
  Não há persistência nem rede de vários relays.
- **Eventos sintéticos**: `click`, `type` e `key` disparam eventos DOM com `isTrusted=false`;
  sites com detecção forte de bot, CAPTCHA ou validações rígidas podem recusar.
- **Snapshot e texto** cobrem o documento principal; **iframes** e **shadow DOM aberto/fechado**
  não são percorridos.
- **Screenshot** captura apenas a aba visível, exige a janela do Chrome visível e desbloqueada,
  e tem limite de tamanho (~2,5 MB em base64).
- **Sem contas nem multiusuário**: um relay atende um dono (a pessoa que carrega a extensão);
  quem tem o token com `cmd` controla o navegador nas abas permitidas.
- **Canal HTTP e WebSocket**: sem `https`/`wss`, tráfego e tokens circulam sem cifra.
- **Compatibilidade**: a extensão foi pensada para Chrome/Chromium 116+; Firefox e Safari
  não foram testados.

## Deploy com Docker e Render

O relay é um processo Node.js sem bancos de dados. O usuário hospeda o próprio relay.

Docker:

```bash
docker build -f relay/Dockerfile -t lemon-agents-bridge .
docker run -d --name lemon-agents-bridge \
  -e RELAY_AGENT_TOKENS='[{"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"}]' \
  -p 8787:8787 lemon-agents-bridge
```

Render (ou outro serviço que rode containers/imagens com TLS automático):

- Crie um **Web Service** a partir do repositório, com Dockerfile em `relay/Dockerfile`.
- Defina `RELAY_AGENT_TOKENS` (e, se usar, `RELAY_ADMIN_TOKEN` e `RELAY_ALLOWED_ORIGINS`)
  nas variáveis de ambiente do serviço.
- O Render fornece a URL HTTPS pública do serviço; use essa URL no popup da extensão
  (`https://seu-servico.exemplo`). A extensão usa `wss://` automaticamente.
- Não há URL fixa neste repositório; cada pessoa usa o próprio deploy.

Passo a passo em [`docs/DEPLOY.md`](docs/DEPLOY.md).

## Documentação

- [`docs/CONCEITOS.md`](docs/CONCEITOS.md) — conceitos, atores, escopos e travas.
- [`docs/SEGURANCA.md`](docs/SEGURANCA.md) — modelo de ameaças e boas práticas.
- [`docs/API.md`](docs/API.md) — referência do relay.
- [`docs/DEPLOY.md`](docs/DEPLOY.md) — deploy com Docker e Render.
- [`relay/README.md`](relay/README.md) e [`extension/README.md`](extension/README.md) — notas de cada parte.
- [`examples/`](examples/) — configuração de agentes, comandos `curl` e roteiro de demonstração.

## Licença e contribuição

MIT — veja [`LICENSE`](LICENSE).

Contribuições são bem-vindas. Abra uma issue descrevendo o caso de uso antes de mudanças
grandes e envie um pull request pequeno, com testes quando houver mudança de comportamento.
Não inclua tokens, URLs privadas ou dados pessoais em issues, commits ou exemplos.
