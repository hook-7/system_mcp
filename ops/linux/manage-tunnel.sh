#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

resolve_runtime_bins

PROFILE=""
ACTION=""
CONFIG_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="$2"; shift 2 ;;
    --action) ACTION="$(printf '%s' "$2" | tr '[:upper:]' '[:lower:]')"; shift 2 ;;
    --config-path) CONFIG_PATH="$2"; shift 2 ;;
    *) echo "Usage: $0 --profile NAME --action enable|disable|remove [--config-path FILE]" >&2; exit 2 ;;
  esac
done

if [ -z "$PROFILE" ] || [ -z "$ACTION" ]; then
  echo "Error: --profile and --action are required." >&2
  exit 2
fi

"$NODE_BIN" -e '
const [profile, action, configPath] = process.argv.slice(1);
const payload = { profile, action };
if (configPath) payload.configPath = configPath;
process.stdout.write(JSON.stringify(payload));
' "$PROFILE" "$ACTION" "$CONFIG_PATH" \
  | "$NODE_BIN" "$PROJECT_ROOT/ops/manage-tunnel.mjs"
