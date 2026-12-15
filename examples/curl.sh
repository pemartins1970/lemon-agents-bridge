#!/usr/bin/env bash
# Exemplos de chamadas ao relay do LEMON Agents Bridge.
# Uso:
#   export RELAY_URL="http://localhost:8787"
#   export AGENT_A_TOKEN="<token-agent-a>"
#   export AGENT_B_TOKEN="<token-agent-b>"
#   export ADMIN_TOKEN="<token-admin>"   # opcional, só para force release
#   bash examples/curl.sh
#
# Os tokens abaixo são apenas nomes de variáveis: nenhum segredo real está neste arquivo.

set -u

RELAY_URL="${RELAY_URL:-http://localhost:8787}"
RELAY_URL="${RELAY_URL%/}"
AGENT_A_TOKEN="${AGENT_A_TOKEN:-}"
AGENT_B_TOKEN="${AGENT_B_TOKEN:-}"
ADMIN_TOKEN="${ADMIN_TOKEN:-}"
APP_URL="${APP_URL:-http://app.example.test/}"
LOCK_URL="${LOCK_URL:-http://app.example.test/item/1}"

if [ -z "$AGENT_A_TOKEN" ] || [ -z "$AGENT_B_TOKEN" ]; then
  echo "Defina AGENT_A_TOKEN e AGENT_B_TOKEN antes de rodar este script." >&2
  exit 1
fi

req() {
  local method="$1" path="$2" token="$3" body="${4:-}"
  local args=(-sS -X "$method" "$RELAY_URL$path" -H "Content-Type: application/json")
  if [ -n "$token" ]; then
    args+=(-H "Authorization: Bearer $token")
  fi
  if [ -n "$body" ]; then
    args+=(-d "$body")
  fi
  curl "${args[@]}"
  echo
}

echo "== 1. Health público =="
req GET /health ""

echo "== 2. Ping pelo agent-a (escopo cmd) =="
req POST /cmd "$AGENT_A_TOKEN" '{"cmd":"ping"}'

echo "== 3. Abrir URL permitida pela allowlist =="
req POST /cmd "$AGENT_A_TOKEN" "{\"cmd\":\"tab.open\",\"args\":{\"url\":\"$APP_URL\"}}"

echo "== 4. Listar abas =="
req POST /cmd "$AGENT_A_TOKEN" '{"cmd":"tab.list"}'

echo "== 5. URL fora da allowlist deve dar 403 URL_NOT_ALLOWED =="
req POST /cmd "$AGENT_A_TOKEN" '{"cmd":"tab.open","args":{"url":"http://blocked.example.test/"}}'

echo "== 6. agent-b (lock-only) em /cmd deve dar 403 SCOPE_DENIED =="
req POST /cmd "$AGENT_B_TOKEN" '{"cmd":"ping"}'

echo "== 7. agent-a adquire a trava de LOCK_URL =="
req POST /locks/acquire "$AGENT_A_TOKEN" "{\"url\":\"$LOCK_URL\",\"tabTitle\":\"Item 1\",\"section\":\"Desc\",\"ttlSeconds\":1200}"

echo "== 8. agent-b tenta a mesma URL e recebe 409 LOCKED =="
req POST /locks/acquire "$AGENT_B_TOKEN" "{\"url\":\"$LOCK_URL\",\"tabTitle\":\"Item 1\"}"

echo "== 9. agent-a renova com heartbeat =="
req POST /locks/heartbeat "$AGENT_A_TOKEN" "{\"url\":\"$LOCK_URL\"}"

echo "== 10. agent-b tenta liberar e recebe 409 NOT_OWNER =="
req POST /locks/release "$AGENT_B_TOKEN" "{\"url\":\"$LOCK_URL\"}"

echo "== 11. agent-a libera =="
req POST /locks/release "$AGENT_A_TOKEN" "{\"url\":\"$LOCK_URL\"}"

echo "== 12. agent-b adquire a trava agora livre =="
req POST /locks/acquire "$AGENT_B_TOKEN" "{\"url\":\"$LOCK_URL\",\"ttlSeconds\":60}"

echo "== 13. Lista de travas =="
req GET /locks "$AGENT_A_TOKEN"

echo "== 14. Status dos agentes e travas =="
req GET /status.json "$AGENT_B_TOKEN"

if [ -n "$ADMIN_TOKEN" ]; then
  echo "== 15. admin libera à força =="
  req POST /locks/release "$ADMIN_TOKEN" "{\"url\":\"$LOCK_URL\",\"force\":true}"
else
  echo "== 15. (opcional) defina ADMIN_TOKEN para testar release com force =="
fi
