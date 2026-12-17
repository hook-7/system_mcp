#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

resolve_runtime_bins

systemctl --user restart "$SERVICE_NAME"
wait_for_service_health
echo "Restarted $SERVICE_NAME"
