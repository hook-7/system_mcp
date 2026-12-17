#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

resolve_runtime_bins

PUBLIC_URL=""
REDIRECT_URIS="https://oauth-redirect.googleusercontent.com/r/,https://vertexaisearch.cloud.google.com/oauth-redirect,https://gemini.google.com/oauth/callback"
ROTATE=0
NO_RESTART=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --public-url) PUBLIC_URL="$2"; shift 2 ;;
    --redirect-uris) REDIRECT_URIS="$2"; shift 2 ;;
    --rotate) ROTATE=1; shift ;;
    --no-restart) NO_RESTART=1; shift ;;
    *)
      echo "Usage: $0 --public-url https://mcp.example.com [--redirect-uris URI1,URI2] [--rotate] [--no-restart]" >&2
      exit 2
      ;;
  esac
done

if [ -z "$PUBLIC_URL" ]; then
  echo "Error: --public-url is required (e.g. https://mcp.example.com)" >&2
  exit 2
fi

PUBLIC_URL="${PUBLIC_URL%/}"
PUBLIC_HOST="$("$NODE_BIN" -e '
const u = new URL(process.argv[1]);
if (u.protocol !== "https:") { console.error("Public URL must use https://"); process.exit(1); }
if (u.username || u.password || u.search || u.hash) { console.error("Public URL must not include credentials, query, or hash"); process.exit(1); }
console.log(u.hostname);
' "$PUBLIC_URL")"

mkdir -p "$(dirname "$ENV_FILE")"
[ -f "$ENV_FILE" ] || install -m 600 /dev/null "$ENV_FILE"

read_existing() {
  local key="$1"
  grep -E "^${key}=" "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- || true
}

gen_secret() {
  "$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(Number(process.argv[1])).toString('base64url'))" "$1"
}

CLIENT_ID="$(read_existing WINDOWS_COMPUTER_OAUTH_CLIENT_ID)"
CLIENT_SECRET="$(read_existing WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET)"
ADMIN_PASSWORD="$(read_existing WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD)"
BEARER_TOKEN="$(read_existing WINDOWS_COMPUTER_BEARER_TOKEN)"

if [ "$ROTATE" -eq 1 ] || [ -z "$CLIENT_ID" ]; then CLIENT_ID="mcp_$(gen_secret 12)"; fi
if [ "$ROTATE" -eq 1 ] || [ -z "$CLIENT_SECRET" ]; then CLIENT_SECRET="$(gen_secret 32)"; fi
if [ "$ROTATE" -eq 1 ] || [ -z "$ADMIN_PASSWORD" ]; then ADMIN_PASSWORD="$(gen_secret 20)"; fi
if [ "$ROTATE" -eq 1 ] || [ -z "$BEARER_TOKEN" ]; then BEARER_TOKEN="$(gen_secret 32)"; fi

TMP_FILE="$(mktemp "$(dirname "$ENV_FILE")/.env.XXXXXX")"
chmod 600 "$TMP_FILE"
trap 'rm -f "$TMP_FILE"' EXIT

grep -v -E '^(WINDOWS_COMPUTER_PUBLIC_URL|WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS|WINDOWS_COMPUTER_OAUTH_CLIENT_ID|WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET|WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD|WINDOWS_COMPUTER_OAUTH_REDIRECT_URIS|WINDOWS_COMPUTER_BEARER_TOKEN)=' "$ENV_FILE" > "$TMP_FILE" || true

{
  printf 'WINDOWS_COMPUTER_PUBLIC_URL=%s\n' "$PUBLIC_URL"
  printf 'WINDOWS_COMPUTER_HTTP_ALLOWED_HOSTS=%s\n' "$PUBLIC_HOST"
  printf 'WINDOWS_COMPUTER_OAUTH_CLIENT_ID=%s\n' "$CLIENT_ID"
  printf 'WINDOWS_COMPUTER_OAUTH_CLIENT_SECRET=%s\n' "$CLIENT_SECRET"
  printf 'WINDOWS_COMPUTER_OAUTH_ADMIN_PASSWORD=%s\n' "$ADMIN_PASSWORD"
  printf 'WINDOWS_COMPUTER_OAUTH_REDIRECT_URIS=%s\n' "$REDIRECT_URIS"
  printf 'WINDOWS_COMPUTER_BEARER_TOKEN=%s\n' "$BEARER_TOKEN"
} >> "$TMP_FILE"

mv "$TMP_FILE" "$ENV_FILE"
chmod 600 "$ENV_FILE"

if [ "$NO_RESTART" -eq 0 ] && systemctl --user is-enabled "$SERVICE_NAME" >/dev/null 2>&1; then
  systemctl --user restart "$SERVICE_NAME"
  wait_for_service_health >/dev/null
fi

cat <<EOF
Configured Gemini Enterprise OAuth 2.0 + Bearer auth in $ENV_FILE (mode 600).

=== Gemini Enterprise Custom MCP Server Settings ===
MCP Server URL:     ${PUBLIC_URL}/mcp
Authentication:     OAuth 2.0
Authorization URL:  ${PUBLIC_URL}/oauth/authorize
Token URL:          ${PUBLIC_URL}/oauth/token
Redirect URI:       ${REDIRECT_URIS}
Client ID:          ${CLIENT_ID}
Client Secret:      ${CLIENT_SECRET}
Scopes:             mcp offline_access

=== Operator Consent Passphrase (entered during Gemini OAuth sign-in) ===
Operator Passphrase: ${ADMIN_PASSWORD}

=== Optional Static Bearer Token (for Gemini CLI / API / curl diagnostics) ===
Authorization: Bearer ${BEARER_TOKEN}

Note: Expose ONLY /mcp, /.well-known/, and /oauth/ in your public Nginx/Caddy proxy (keep /healthz internal).
EOF
