#!/bin/sh
set -eu

[ "$(id -u)" = 0 ] || { echo 'Run this script with sudo.' >&2; exit 1; }
target=/etc/ssh/sshd_config.d/trim_sshd.conf
sshd=/usr/sbin/sshd
[ -x "$sshd" ] || { echo 'sshd not found.' >&2; exit 1; }
# Refuse to overwrite any configuration other than the exact file inspected.
[ "$(cat "$target")" = 'AllowTcpForwarding no' ] || {
  echo 'SSH configuration changed; inspect it before applying.' >&2; exit 1;
}
"$sshd" -t
service=ssh
systemctl is-active --quiet "$service" || service=sshd
systemctl is-active --quiet "$service"
backup=$(mktemp "${target}.backup.XXXXXXXX")
cp -p "$target" "$backup"
rollback() {
  cp -p "$backup" "$target"
  "$sshd" -t && systemctl reload "$service"
  echo "Configuration restored from $backup" >&2
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
cat > "$target" <<'CONFIG'
AllowTcpForwarding no

Match User Hook
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:16003
Match all
CONFIG
"$sshd" -t
effective=$("$sshd" -T -C user=Hook,host=localhost,addr=127.0.0.1)
printf '%s\n' "$effective" | grep -qx 'allowtcpforwarding local'
printf '%s\n' "$effective" | grep -qx 'permitopen 127.0.0.1:16003'
systemctl reload "$service"
systemctl is-active --quiet "$service"
trap - EXIT HUP INT TERM
printf 'Enabled Hook local forwarding only to 127.0.0.1:16003. Backup: %s\n' "$backup"
