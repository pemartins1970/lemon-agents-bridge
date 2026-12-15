# Segurança e modelo de ameaças — LEMON Agents Bridge

Este documento descreve o que o projeto protege, o que ele não protege e como usar o relay
com risco aceitável. O projeto é um **protótipo**: não foi submetido a auditoria externa.

## Resumo para quem tem pressa

- Quem tem um token com escopo `cmd` controla o navegador, limitado à allowlist configurada.
- Use um token forte por agente (`openssl rand -hex 32`), allowlist restrita e TLS (`https`/`wss`)
  em produção.
- Rode a extensão em um **perfil dedicado do Chrome**, com as sessões mínimas necessárias.
- Trate o relay como parte confiável do seu ambiente: ele vê URLs, textos e comandos que passam
  por ele.

## Ativos a proteger

| Ativo | Por que importa |
| ----- | --------------- |
| Sessões logadas no Chrome do usuário | A extensão age dentro do navegador já autenticado. |
| Tokens do relay | Dão acesso a comandos (`cmd`) ou a travas (`locks`). |
| Conteúdo das páginas (texto, HTML, screenshot) | Passa pelo relay e volta ao agente. |
| Lista de abas e allowlist | Expostas em `/health` e `/status.json` para quem tem token. |

## Modelo de ameaças

### Adversários considerados

1. **Agente com token `lock-only` que tenta escalar privilégio.**
   - Mitigação: `/cmd` exige escopo `cmd` e devolve `403 SCOPE_DENIED`. `release` com
     `force: true` exige `admin`.
   - O dono da trava vem do token; o campo `owner` do corpo é ignorado.
2. **Agente que tenta acessar URL fora da allowlist.**
   - Mitigação: o relay bloqueia `tab.open`, `nav.goto` e `/locks/acquire` (quando há sessão
     conectada); a extensão repete a checagem antes de executar, em `tab.list`, `page.*`,
     `tab.open`, `nav.goto` e no carregamento da aba.
   - `tab.list` mascara título e URL de abas fora da allowlist.
3. **Token errado, ausente ou adivinhado.**
   - Mitigação: comparação em tempo constante, `401 UNAUTHORIZED`, fechamento do WebSocket
     não autenticado em 5 s (código 4001), token na query string é ignorado.
4. **Sobreposição de agentes na mesma aba.**
   - Mitigação: travas por URL normalizada com TTL, heartbeat, limite por dono e limite de
     taxa. `click`, `type` e `key` exigem trava da aba.
5. **Abuso de recursos (corpo grande, explosão de travas, comandos longos).**
   - Mitigação: corpo HTTP limitado a 256 KB (`413 PAYLOAD_TOO_LARGE`), payload WebSocket até
     8 MB, 10 travas por dono, 30 operações de trava por minuto, timeout de comando limitado
     a 120 s, `wait` limitado a 60 s e tamanhos limitados em texto, HTML, screenshot e
     `extract`.
6. **Origem maliciosa abrindo WebSocket no relay.**
   - Mitigação: por padrão só `chrome-extension://*` e `localhost`/`127.0.0.1`. Em produção,
     configure `RELAY_ALLOWED_ORIGINS` com as origens exatas.
7. **Vazamento de segredos em log.**
   - Mitigação: o relay imprime apenas porta, contagem de tokens, erros genéricos e a linha
     de auditoria de liberação forçada (`lock.id`, `url`, `agentId`). Tokens nunca são
     impressos.

### Fora do escopo

- **Extensão maliciosa ou alterada no Chrome**: quem controla a pasta `extension/` ou o
  navegador controla a ponte. Não há assinatura de código.
- **Máquina comprometida**: quem lê o perfil do Chrome, o processo do relay ou as variáveis
  de ambiente obtém os tokens.
- **Sites maliciosos**: uma página hostil pode tentar induzir o agente a agir via prompt
  injection. A allowlist limita onde ele age, não o que ele lê.
- **Ataques de canal lateral, DDoS volumétrico, TLS terminado por terceiros.**
- **Autenticação de usuários finais**: não há login, contas ou múltiplos donos.
- **Persistência e auditoria durável**: o estado é em memória.

## Controles implementados

| Controle | Onde | Detalhe |
| -------- | ---- | ------- |
| Default deny de URL | relay + extensão | Lista vazia bloqueia tudo; só `http:`/`https:`. |
| Token por agente | relay | `RELAY_AGENT_TOKENS`, `RELAY_ADMIN_TOKEN` ou modo legado. |
| Escopos | relay | `cmd`, `locks`, `status`, `admin`. |
| Dono da trava pelo token | relay | `owner: identity.agentId`. |
| TTL e heartbeat | relay | Padrão 1200 s, máximo 3600 s; acima de 1200 s exige heartbeat. |
| Limite de travas e taxa | relay | 10 ativas por dono; 30 operações/min por token. |
| Limite de corpo | relay | 256 KB HTTP; 8 MB WebSocket. |
| Timeout de comando | relay + extensão | 1 s a 120 s; `wait` até 60 s. |
| Origem do WebSocket | relay | `chrome-extension://*` e localhost por padrão. |
| Token só em sessão | extensão | `chrome.storage.session` (some ao fechar o Chrome). |
| Handlers fixos | extensão | Sem `eval`; comandos mapeiam para funções conhecidas. |
| Sanitização de resposta | extensão | Abas fora da allowlist aparecem como `(blocked by allowlist)`. |

Comportamentos que são decisão de projeto, não falhas:

- **Agentes `lock-only` sem sessão não têm allowlist.** Eles só acessam rotas de trava e não
  executam comandos no navegador.
- **Relay sem autenticação nas rotas públicas `/` e `/health`.** `/health` mostra apenas
  `agentConnected` e a allowlist do agente conectado. Não exponha mais dados ali.

## Boas práticas de uso

1. **Perfil dedicado do Chrome**: use uma janela/perfil só para os agentes, com os logins
   estritamente necessários. Assim um erro não atinge o navegador pessoal.
2. **Allowlist estreita**: prefira `http://app.example.test/*` a `https://*/*`. Nunca use
   `*` em produção.
3. **Escopos mínimos**: agentes que só coordenam recebem `lock-only`. O token `admin` fica
   guardado fora dos agentes autônomos.
4. **TLS de ponta a ponta**: exponha o relay somente via `https`/`wss` (o Render faz isso
   automaticamente). Não use `http://` fora de localhost.
5. **Tokens longos e únicos**: gere com `openssl rand -hex 32`; guarde em variáveis de
   ambiente do provedor, nunca no repositório.
6. **Rotação**: para revogar um agente, remova a entrada em `RELAY_AGENT_TOKENS` e reinicie
   o relay. Todos os clientes afetados recebem `401`.
7. **Restrinja `RELAY_ALLOWED_ORIGINS`** em produção, por exemplo à origem da sua extensão
   empacotada, se ela tiver uma origem estável.
8. **Revise os dados que saem do navegador**: `page.text`, `page.html`, `screenshot` e
   `extract` podem conter dados sensíveis que serão enviados ao relay e ao agente.
9. **Não use em sites bancários, de saúde ou equivalentes** sem entender que o agente com
   `cmd` atua com a sua sessão.

## Uso responsável de conteúdo gerado

- A extensão não tenta burlar CAPTCHA nem detecção de bot. Eventos sintéticos têm
  `isTrusted=false`.
- Ações irreversíveis (comprar, excluir, enviar mensagens) devem exigir revisão humana.
  Prefira allowlists por host e um perfil dedicado.
- Prompt injection a partir de texto de página é um risco real: trate o conteúdo lido pelo
  agente como não confiável e limite o que os tokens podem fazer.

## Limitações de segurança conhecidas

- Tokens estáticos, sem expiração nem revogação automática.
- Estado em memória: reinício perde travas e derruba sessões.
- Sem rate limit global por IP, só por token nas rotas de trava; `/cmd` não tem limite de taxa
  próprio além do timeout.
- `GET /status.json` lista todos os agentes configurados (inclusive tokens sem sessão) para
  qualquer token com escopo `status`.
- A extensão aceita HTTP sem TLS em localhost e não avisa se o relay remoto usa `http://`.
- Sem registro de auditoria persistente; só a liberação forçada gera log.

## Como relatar problemas de segurança

Abra uma issue privada ou contate a pessoa mantenedora do repositório antes de divulgar.
Não publique tokens reais, URLs privadas ou dados de terceiros em issues.

## Documentos relacionados

- [`CONCEITOS.md`](CONCEITOS.md) — como as peças funcionam.
- [`API.md`](API.md) — rotas, códigos de erro e exemplos.
- [`DEPLOY.md`](DEPLOY.md) — configuração de hospedagem.
