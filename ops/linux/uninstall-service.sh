#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

UNIT_FILE="$HOME/.config/systemd/user/$SERVICE_NAME"
systemctl --user disable --now "$SERVICE_NAME" 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl --user daemon-reload
echo "Uninstalled $SERVICE_NAME"
