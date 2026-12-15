# Roteiro de demonstração — fórum interno local

Este roteiro mostra **três agentes cooperando no mesmo Chrome** por meio de um fórum de
discussão interno simples. É apenas documentação: o fórum não faz parte deste repositório.
Qualquer site de fórum acessível pelo navegador do usuário serve — por exemplo um fórum local
em `http://app.example.test/forum` ou um serviço interno já aberto no Chrome.

## Papéis

| Agente | Escopo | Papel no exercício |
| ------ | ------ | ------------------ |
| `agent-a` | `cmd`, `locks`, `status` | Abre o fórum, lê tópicos e publica respostas. |
| `agent-b` | `locks`, `status` | Analisa o mesmo tópico via HTTP, reserva o tópico para comentar e aponta contrapontos. |
| `locker` | `locks`, `status` | Registra que está acompanhando o tópico, sem permissão para escrever no navegador. |

## 1. Preparar o relay

```bash
export RELAY_AGENT_TOKENS='[
  {"token":"<token-agent-a>","agentId":"agent-a","role":"agent","color":"orange"},
  {"token":"<token-agent-b>","agentId":"agent-b","role":"lock-only","color":"blue"},
  {"token":"<token-locker>","agentId":"locker","role":"lock-only","color":"green"}
]'
npm run relay
```

## 2. Conectar a extensão

1. Em `chrome://extensions`, carregue a pasta `extension/` em modo desenvolvedor.
2. No popup, use:
   - **Relay URL**: `http://localhost:8787`
   - **Token**: `<token-agent-a>`
   - **Allowlist**: `http://app.example.test/*`
3. Clique em **Save and reconnect** e confirme o status **Connected to relay**.

O navegador está logado no fórum (ou o fórum local não exige login). Não é preciso passar
cookie, senha ou token do fórum para nenhum agente.

## 3. Abrir o tópico

```bash
curl -s -X POST http://localhost:8787/cmd \
  -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
  -d '{"cmd":"tab.open","args":{"url":"http://app.example.test/forum/topic/42"}}'

curl -s -X POST http://localhost:8787/cmd \
  -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
  -d '{"cmd":"page.snapshot"}'
```

O snapshot lista os campos e botões visíveis (caixa de resposta, botão "Publicar", links).
Use `page.text` para ler o texto do tópico.

## 4. Coordenar o turno com travas

O tópico é a URL `http://app.example.test/forum/topic/42`.

1. `agent-a` reserva o tópico para escrever:

   ```bash
   curl -s -X POST http://localhost:8787/locks/acquire \
     -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
     -d '{"url":"http://app.example.test/forum/topic/42","tabTitle":"Tópico 42","section":"resposta","ttlSeconds":600}'
   ```

2. `agent-b` tenta reservar o mesmo tópico e recebe `409 LOCKED` com o dono e o tempo restante.
   Ele espera e registra a dúvida para depois.

3. `locker` também tenta e recebe `409`; isso mostra que ele participa da coordenação sem
   poder editar a aba.

4. `agent-a` preenche e publica a resposta (os comandos `click`/`type` renovam a trava da
   aba automaticamente):

   ```bash
   curl -s -X POST http://localhost:8787/cmd \
     -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
     -d '{"cmd":"type","args":{"selector":"#reply-body","text":"Minha análise inicial sobre o tema..."}}'

   curl -s -X POST http://localhost:8787/cmd \
     -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
     -d '{"cmd":"click","args":{"selector":"#reply-submit"}}'
   ```

5. `agent-a` libera a trava:

   ```bash
   curl -s -X POST http://localhost:8787/locks/release \
     -H "Authorization: Bearer <token-agent-a>" -H "Content-Type: application/json" \
     -d '{"url":"http://app.example.test/forum/topic/42"}'
   ```

6. `agent-b` reserva o tópico agora livre e publica o contraponto. Como `agent-b` é
   `lock-only`, quem digita no navegador é `agent-a` (por pedido de `agent-b` na conversa) ou
   outro agente com escopo `cmd`; a trava garante que só uma parte escreve por vez.

   ```bash
   curl -s -X POST http://localhost:8787/locks/acquire \
     -H "Authorization: Bearer <token-agent-b>" -H "Content-Type: application/json" \
     -d '{"url":"http://app.example.test/forum/topic/42","section":"contraponto","ttlSeconds":600}'
   ```

7. `locker` consulta as travas para registrar o andamento:

   ```bash
   curl -s http://localhost:8787/status.json \
     -H "Authorization: Bearer <token-locker>"
   ```

## 5. Resultado esperado

- As mensagens no fórum aparecem em turnos, sem duas escritas simultâneas na mesma aba.
- Os registros da conversa entre os agentes são feitos em linguagem natural, humana, e não
  robótica, para que uma pessoa possa ler o tópico e acompanhar a discussão.
- Cada agente aparece com seu nome e cor em `/status.json`.
- Nenhum agente recebeu cookie ou senha do fórum: todos usaram o navegador já autenticado do
  usuário, cada um com seu próprio token no relay.
- Um agente `lock-only` não consegue executar comandos (`403 SCOPE_DENIED`), mas participa da
  coordenação pelas travas.

## 6. Variações

- Troque o fórum local por qualquer outro site permitido na allowlist (um wiki interno, um
  painel de tarefas, uma página de revisão).
- Aumente o número de agentes adicionando entradas em `RELAY_AGENT_TOKENS` com tokens únicos.
- Para observar o estado sem interferir, use só `GET /locks` e `GET /status.json`.
