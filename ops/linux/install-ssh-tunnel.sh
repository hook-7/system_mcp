#!/usr/bin/env bash
set -euo pipefail

SSH_TARGET=""
REMOTE_PORT="18765"
LOCAL_PORT="${WINDOWS_COMPUTER_HTTP_PORT:-8765}"
SERVICE_NAME="system-mcp-ssh-tunnel.service"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target) SSH_TARGET="$2"; shift 2 ;;
    --remote-port) REMOTE_PORT="$2"; shift 2 ;;
    --local-port) LOCAL_PORT="$2"; shift 2 ;;
    --service-name) SERVICE_NAME="$2"; shift 2 ;;
    *) echo "Usage: $0 --target user@host [--remote-port 18765] [--local-port 8765] [--service-name NAME]" >&2; exit 2 ;;
  esac
done

if [ -z "$SSH_TARGET" ]; then
  echo "Error: --target user@host is required." >&2
  exit 2
fi

SSH_BIN="$(command -v ssh)"
mkdir -p "$HOME/.config/systemd/user"
UNIT_FILE="$HOME/.config/systemd/user/$SERVICE_NAME"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Reverse SSH Tunnel for System MCP ($SSH_TARGET:$REMOTE_PORT -> 127.0.0.1:$LOCAL_PORT)
After=network-online.target system-mcp.service

[Service]
Type=simple
ExecStart=$SSH_BIN -NT -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 127.0.0.1:$REMOTE_PORT:127.0.0.1:$LOCAL_PORT $SSH_TARGET
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"
sleep 2
systemctl --user is-active "$SERVICE_NAME"
echo "Installed and started $SERVICE_NAME ($SSH_TARGET 127.0.0.1:$REMOTE_PORT -> 127.0.0.1:$LOCAL_PORT)"
