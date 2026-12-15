# Extensão Chrome — LEMON Agents Bridge

Extensão Manifest V3 que conecta o Chrome do usuário ao relay e executa comandos fixos
dentro de uma allowlist. Nenhum código recebido do relay é avaliado.

## Arquivos

| Arquivo | Função |
| ------- | ------ |
| `manifest.json` | Manifesto MV3 (permissões `tabs`, `scripting`, `storage`, `alarms`, `activeTab`). |
| `background.js` | Service worker: conexão WebSocket de saída, autenticação, reconexão com backoff e roteamento de comandos. |
| `shared.js` | Estado compartilhado, `CmdError`, allowlist e normalização de URL. |
| `commands.js` | Mapa de handlers fixos. |
| `tabs.js` | Comandos de abas e navegação (`ping`, `tab.*`, `nav.goto`, `wait`). |
| `page-commands.js` | Comandos de página (`page.*`, `click`, `type`, `key`, `scroll`, `waitFor`, `screenshot`, `extract`). |
| `page-ops.js` | Funções injetadas na página via `chrome.scripting.executeScript`. |
| `locks.js` | Aquisição, heartbeat e liberação de travas da aba via HTTP no relay. |
| `popup.html`, `popup.js` | Configuração de Relay URL, token e allowlist, e status da conexão. |

## Carregar em modo desenvolvedor

1. Abra `chrome://extensions` e ative o **modo desenvolvedor**.
2. Clique em **Carregar sem compactação** e escolha esta pasta (`extension/`).
3. Abra o popup e preencha:
   - **Relay URL**: por exemplo `http://localhost:8787` ou `https://seu-servico.exemplo`.
   - **Token**: o token deste agente, igual ao configurado no relay.
   - **Allowlist**: um padrão por linha, por exemplo `http://app.example.test/*`.
4. Clique em **Save and reconnect**. O status deve ficar **Connected to relay**.

## Comportamento

- **Allowlist default deny**: lista vazia bloqueia tudo. Só `http:` e `https:` casam; `*` é
  curinga. A checagem acontece antes de qualquer comando e de novo ao carregar a aba.
- **Token em sessão**: fica em `chrome.storage.session` e some ao fechar o Chrome. Versões
  antigas guardavam em `chrome.storage.local`; o worker migra o valor uma vez.
- **Identidade**: a extensão lê o `agentId` no `auth_ok` do relay e o usa para identificar
  travas de outros agentes (`getLockWarning`).
- **Travas**: `click`, `type` e `key` adquirem a trava da aba antes de executar e falham com
  `LOCKED` se outro agente for dono. As travas da aba são liberadas ao fechar a aba ou quando
  a URL muda.
- **Reconexão**: backoff exponencial até 30 s; `ping`/`pong` a cada 20 s.
- **URL do relay**: aceita `http://`, `https://`, `ws://` e `wss://`; o caminho `/agent` é
  adicionado automaticamente.

## Limitações

- Eventos de `click`, `type` e `key` são sintéticos (`isTrusted=false`).
- Snapshot e texto leem apenas o documento principal (sem iframes nem shadow DOM).
- `screenshot` captura só a aba visível e exige a janela do Chrome visível e desbloqueada.
- A extensão não está publicada na Chrome Web Store.

Mais detalhes em [`docs/CONCEITOS.md`](../docs/CONCEITOS.md) e
[`docs/SEGURANCA.md`](../docs/SEGURANCA.md).
