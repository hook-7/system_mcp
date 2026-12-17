#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=_common.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_common.sh"

resolve_runtime_bins

mkdir -p "$DATA_DIR" "$HOME/.config/systemd/user"

if [ ! -f "$ENV_FILE" ]; then
  install -m 600 /dev/null "$ENV_FILE"
fi

TUNNELS_CONFIG="${WINDOWS_COMPUTER_TUNNELS_CONFIG:-$DATA_DIR/tunnels.json}"
if [ ! -f "$TUNNELS_CONFIG" ]; then
  mkdir -p "$(dirname "$TUNNELS_CONFIG")"
  printf '{\n  "version": 1,\n  "tunnels": []\n}\n' > "$TUNNELS_CONFIG"
fi

UNIT_FILE="$HOME/.config/systemd/user/$SERVICE_NAME"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=System Computer Control HTTP MCP Supervisor
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$PROJECT_ROOT
ExecStart=$NODE_BIN $PROJECT_ROOT/runtime/supervisor.mjs
Environment=PATH=$SERVICE_PATH
Environment=NVM_DIR=$NVM_DIR
Environment=LANG=C.UTF-8
EnvironmentFile=-$ENV_FILE
Restart=on-failure
RestartSec=5
KillMode=control-group
TimeoutStopSec=15

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"

wait_for_service_health
echo "Installed and started $SERVICE_NAME (Node: $NODE_BIN, Data: $DATA_DIR)"
