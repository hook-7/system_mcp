#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

API_KEY_ENV="CONTROL_PLANE_API_KEY"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --api-key-env) API_KEY_ENV="$2"; shift 2 ;;
    *) echo "Usage: $0 [--api-key-env ENV_NAME]" >&2; exit 2 ;;
  esac
done

if [[ ! "$API_KEY_ENV" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
  echo "Error: invalid environment variable name: $API_KEY_ENV" >&2
  exit 1
fi

read -r -s -p "OpenAI tunnel runtime API key for ${API_KEY_ENV}: " PLAIN_KEY
echo
if [ -z "${PLAIN_KEY// }" ]; then
  echo "Error: API key cannot be empty." >&2
  exit 1
fi

mkdir -p "$(dirname "$ENV_FILE")"
TMP_FILE="$(mktemp "$(dirname "$ENV_FILE")/.env.XXXXXX")"
chmod 600 "$TMP_FILE"
trap 'rm -f "$TMP_FILE"' EXIT

if [ -f "$ENV_FILE" ]; then
  grep -v -E "^${API_KEY_ENV}=" "$ENV_FILE" > "$TMP_FILE" || true
fi
printf '%s=%s\n' "$API_KEY_ENV" "$PLAIN_KEY" >> "$TMP_FILE"
mv "$TMP_FILE" "$ENV_FILE"
chmod 600 "$ENV_FILE"
unset PLAIN_KEY

echo "${API_KEY_ENV} was saved to ${ENV_FILE} (mode 600). Run ./ops/linux/restart-service.sh to load the updated key."
