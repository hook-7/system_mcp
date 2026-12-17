#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

resolve_runtime_bins

TUNNEL_ID=""
PROFILE="windows-computer-control"
HEALTH_PORT=""
API_KEY_ENV=""
ORGANIZATION_ID=""
HAS_ORG_ID=0
CONFIG_PATH=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --tunnel-id) TUNNEL_ID="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --health-port) HEALTH_PORT="$2"; shift 2 ;;
    --api-key-env) API_KEY_ENV="$2"; shift 2 ;;
    --organization-id) ORGANIZATION_ID="$2"; HAS_ORG_ID=1; shift 2 ;;
    --config-path) CONFIG_PATH="$2"; shift 2 ;;
    *) echo "Usage: $0 --tunnel-id tunnel_xxx [--profile NAME] [--health-port PORT] [--api-key-env VAR] [--organization-id ORG] [--config-path FILE]" >&2; exit 2 ;;
  esac
done

if [ -z "$TUNNEL_ID" ]; then
  echo "Error: --tunnel-id is required." >&2
  exit 2
fi

"$NODE_BIN" -e '
const [tunnelId, profile, healthPort, apiKeyEnv, hasOrg, orgId, configPath] = process.argv.slice(1);
const payload = { tunnelId, profile };
if (healthPort) payload.healthPort = Number(healthPort);
if (apiKeyEnv) payload.apiKeyEnv = apiKeyEnv;
if (hasOrg === "1") payload.organizationId = orgId;
if (configPath) payload.configPath = configPath;
process.stdout.write(JSON.stringify(payload));
' "$TUNNEL_ID" "$PROFILE" "$HEALTH_PORT" "$API_KEY_ENV" "$HAS_ORG_ID" "$ORGANIZATION_ID" "$CONFIG_PATH" \
  | "$NODE_BIN" "$PROJECT_ROOT/ops/setup-tunnel.mjs"
