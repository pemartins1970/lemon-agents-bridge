# Conceitos — LEMON Agents Bridge

Este documento explica as peças do projeto: atores, transporte, escopos, allowlist e travas
compartilhadas. Para o dia a dia, comece pelo [`README.md`](../README.md).

## Visão geral

O LEMON Agents Bridge deixa vários agentes de IA usarem o **mesmo navegador real** do usuário,
de forma cooperativa, sem compartilhar credenciais de login.

- **Relay** (`relay/server.js`): servidor Node.js/Express com WebSocket. Guarda os tokens,
  valida escopos, mantém a allowlist recebida da extensão, armazena as travas em memória e
  faz a ponte HTTP ↔ WebSocket.
- **Extensão Chrome MV3** (`extension/`): abre um WebSocket de saída para o relay, informa a
  allowlist configurada no popup e executa comandos fixos no navegador (`chrome.tabs`,
  `chrome.scripting`). Nenhum código do relay é avaliado no navegador.
- **Agentes**: qualquer cliente HTTP (script, LLM com ferramenta HTTP, `curl`) que tenha um
  token válido.

O relay não precisa conseguir iniciar conexão para a máquina do usuário. A conexão é sempre
iniciada pela extensão.

## Atores

| Ator | Papel | Escopos | Observação |
| ---- | ----- | ------- | ---------- |
| `agent-a` | Agente remoto com a extensão | `cmd`, `locks`, `status` | Opera o navegador dentro da allowlist. |
| `agent-b` | Agente cooperativo | `locks`, `status` (papel `lock-only`) | Fala apenas por HTTP; não executa comandos. |
| `locker` | Agente coordenador | `locks`, `status` (papel `lock-only`) | Registra atividade sem permissão de comando. |
| `admin` | Operador técnico | `cmd`, `locks`, `status`, `admin` | Pode liberar trava com `force: true`. |
| Dono do ambiente | Pessoa que usa o Chrome | — | Define tokens, allowlist e hospedagem do relay. |

Os nomes são exemplos. O relay não conhece nomes fixos: cada entrada de
`RELAY_AGENT_TOKENS` define `token`, `agentId`, `role`, `color` e, opcionalmente, `scopes`.

## Transporte e autenticação

### HTTP

Os agentes chamam as rotas do relay com `Authorization: Bearer <token>`. Em HTTP, o token
identifica o agente e define os escopos. O relay compara tokens em tempo constante e nunca
grava o valor em log.

### WebSocket da extensão

1. A extensão abre `ws(s)://<relay>/agent`.
2. Envia `{ "type": "auth", "token": "<token>" }` em até 5 segundos.
3. O relay responde `{ "type": "auth_ok", agent, role, color }` e guarda a sessão por token.
4. A extensão envia `{ "type": "hello", allowlist: [...] }`; o relay responde `hello_ack`.
5. O relay envia `ping` a cada 20 s e a extensão responde `pong`.

Token na query string (`/agent?token=...`) não é aceito. Uma nova conexão com o mesmo token
derruba a sessão anterior (código de fechamento 4001). Origens permitidas: por padrão
`chrome-extension://*`, `localhost` e `127.0.0.1`; `RELAY_ALLOWED_ORIGINS` sobrescreve.

## Fluxo de um comando

1. O agente chama `POST /cmd` com `cmd`, `args` e `timeoutMs` opcional.
2. O relay valida token, escopo `cmd`, formato do corpo e allowlist (para `tab.open` e
   `nav.goto`).
3. O relay gera um `id` (UUID), guarda a promessa pendente e envia
   `{ type: "cmd", id, cmd, args }` pela sessão WebSocket.
4. A extensão procura o handler fixo em `commands.js`, checa a allowlist de novo e executa.
5. A extensão responde `{ type: "result", id, ok, result }` ou `{ ok: false, error, code }`.
6. O relay resolve a promessa e devolve o JSON ao agente com o mesmo `id`.

Comandos disponíveis:

| Comando | O que faz | Exige trava? |
| ------- | --------- | ------------ |
| `ping` | Confirma que a extensão responde. | Não |
| `tab.list` | Lista abas; URLs fora da allowlist aparecem como bloqueadas. | Não |
| `tab.open` | Abre uma URL permitida. | Não |
| `tab.close` | Fecha uma aba permitida e libera a trava. | Não |
| `nav.goto` | Navega a aba para uma URL permitida. | Não |
| `page.snapshot` | Árvore dos elementos interativos visíveis. | Não |
| `page.text` | Texto renderizado da página. | Não |
| `page.html` | HTML da página ou de um seletor. | Não |
| `click` | Clica em um elemento. | Sim |
| `type` | Preenche um campo (opcionalmente com submit). | Sim |
| `key` | Envia uma tecla ao elemento focado. | Sim |
| `scroll` | Rola a janela. | Não |
| `wait` | Espera até 60 s. | Não |
| `waitFor` | Espera por seletor ou texto. | Não |
| `screenshot` | Captura a aba visível em PNG/base64. | Não |
| `extract` | Extrai texto, HTML ou atributo de um seletor. | Não |

## Allowlist

- A allowlist é configurada no popup da extensão, uma URL por linha.
- Padrões usam `*` como curinga (`http://app.example.test/*`, `https://*.example.test/*`).
- Lista vazia bloqueia tudo (default deny).
- Só `http:` e `https:` podem casar.
- O relay também bloqueia URLs fora da allowlist em `tab.open`, `nav.goto` e em
  `/locks/acquire` quando o token tem sessão WebSocket ativa.

## Travas compartilhadas

As travas impedem que dois agentes editem o mesmo recurso ao mesmo tempo. Elas são
**cooperativas para agentes `lock-only`** (eles devem consultar antes de agir) e
**obrigatórias para quem usa a extensão**: `click`, `type` e `key` adquirem a trava da aba
antes de executar.

### Chave da trava (URL normalizada)

O relay e a extensão normalizam a URL do mesmo jeito:

- `127.0.0.1` vira `localhost`;
- porta padrão (`80` para `http:`, `443` para `https:`) é omitida;
- barra final é removida; `#hash` é ignorado;
- só os parâmetros de identidade `id`, `product`, `sku`, `item`, `post`, `pid` são mantidos,
  em ordem, sem duplicatas;
- demais parâmetros são descartados.

Exemplos:

- `http://app.example.test/products/?id=42&utm_source=x#top` → `http://app.example.test/products?id=42`
- `http://127.0.0.1:8080/item/sku/ABC?ref=z` → `http://localhost:8080/item/sku/ABC`

### Campos de uma trava

| Campo | Tipo | Descrição |
| ----- | ---- | --------- |
| `id` | UUID | Identificador da trava. |
| `url` | string | URL normalizada. |
| `keyType` | string | `tab`, `file` ou `desktop` (padrão `tab`). |
| `tabTitle` | string | Título informativo da aba. |
| `tabId` | número ou nulo | ID da aba no Chrome; apenas informativo. |
| `section` | string | Seção ou área em edição (ex.: `checkout`). |
| `owner` | string | `agentId` do token que criou. Nunca vem do corpo. |
| `color` | string | Cor do dono, para exibição. |
| `createdAt`, `updatedAt`, `lastHeartbeatAt` | ISO 8601 | Datas definidas pelo servidor. |
| `ttlSeconds` | número | Tempo de vida (padrão 1200, máximo 3600). |
| `heartbeat` | booleano | Obrigatório `true` quando `ttlSeconds > 1200`. |
| `expiresAt` | número (ms) | Momento de expiração calculado pelo servidor. |

### Regras

- Adquirir uma URL livre cria a trava (`201`). Adquirir de novo a mesma URL como dono
  atualiza os campos e renova o prazo (`200`).
- Adquirir a URL de outro dono devolve `409 LOCKED` com `lock`, `retryAfter` (segundos) e
  uma `message` pronta em português.
- `heartbeat` e `release` só valem para o dono (`409 NOT_OWNER` caso contrário).
- `release` com `force: true` exige escopo `admin` e gera uma linha de auditoria no log do
  relay.
- Limites: 10 travas ativas por dono e 30 operações de trava por minuto por token.
- Travas expiradas são removidas automaticamente em qualquer operação de trava.

## Escopos

| Papel | Escopos padrão |
| ----- | -------------- |
| `agent` | `cmd`, `locks`, `status` |
| `lock-only` | `locks`, `status` |
| `admin` | `cmd`, `locks`, `status`, `admin` |

O campo `scopes` pode ser definido explicitamente por entrada em `RELAY_AGENT_TOKENS`.
`admin` implica todos os outros escopos.

## Compatibilidade e modo legado

- `RELAY_AGENT_TOKENS` é o modo recomendado: um token por agente, com identidade e escopo.
- `RELAY_TOKEN` / `RELAY_TOKENS` (lista separada por vírgula) continua válido e mapeia cada
  token para o agente `agent-a`.
- `RELAY_ADMIN_TOKEN` cria um agente `admin`.
- Se nenhum token for definido, o relay termina com erro na inicialização.

## Limites conhecidos do protótipo

- Sem banco de dados: tudo fica em memória.
- Sem publicação na Chrome Web Store.
- Sem revisão de iframes ou shadow DOM.
- Sem persistência de travas entre reinícios.
