#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/openai/windows-computer-control"
ENV_FILE="${WINDOWS_COMPUTER_ENV_FILE:-$DATA_DIR/env}"
SERVICE_NAME="${SYSTEM_MCP_SERVICE_NAME:-system-mcp.service}"
HTTP_PORT="${WINDOWS_COMPUTER_HTTP_PORT:-8765}"

resolve_runtime_bins() {
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # nvm.sh is not always nounset-safe
    set +u
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh"
    if [ -f "$PROJECT_ROOT/.nvmrc" ]; then
      nvm use --silent "$(cat "$PROJECT_ROOT/.nvmrc")" >/dev/null 2>&1 || nvm use --silent default >/dev/null 2>&1 || true
    else
      nvm use --silent default >/dev/null 2>&1 || true
    fi
    set -u
  fi

  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ]; then
    echo "Error: node not found. Install Node.js >= 22 via nvm (nvm install 22)." >&2
    exit 1
  fi
  NODE_DIR="$(dirname "$NODE_BIN")"

  UV_BIN="$(command -v uv || true)"
  if [ -z "$UV_BIN" ] && [ -x "$HOME/.local/bin/uv" ]; then
    UV_BIN="$HOME/.local/bin/uv"
  fi
  UV_DIR=""
  if [ -n "$UV_BIN" ]; then
    UV_DIR="$(dirname "$UV_BIN")"
  fi

  SERVICE_PATH="$NODE_DIR"
  if [ -n "$UV_DIR" ] && [ "$UV_DIR" != "$NODE_DIR" ]; then
    SERVICE_PATH="$SERVICE_PATH:$UV_DIR"
  fi
  if [ "$HOME/.local/bin" != "$NODE_DIR" ] && [ "$HOME/.local/bin" != "$UV_DIR" ]; then
    SERVICE_PATH="$SERVICE_PATH:$HOME/.local/bin"
  fi
  SERVICE_PATH="$SERVICE_PATH:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
}

wait_for_service_health() {
  local deadline=$((SECONDS + 30))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local health
    if health="$(curl -fsS --max-time 2 "http://127.0.0.1:${HTTP_PORT}/healthz" 2>/dev/null)"; then
      local pid
      pid="$("$NODE_BIN" -e "const h=JSON.parse(process.argv[1]); if(h.ok && h.pid) console.log(h.pid);" "$health" 2>/dev/null || true)"
      if [ -n "$pid" ]; then
        local report
        if report="$("$NODE_BIN" "$PROJECT_ROOT/ops/validation/check-tunnels.mjs" --server-pid "$pid" --root "$PROJECT_ROOT" 2>/dev/null)"; then
          echo "$report"
          return 0
        fi
      fi
    fi
    sleep 0.5
  done
  echo "Error: Service did not become healthy on http://127.0.0.1:${HTTP_PORT}/healthz" >&2
  return 1
}
