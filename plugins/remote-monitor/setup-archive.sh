# Called on the selected Linux host by manage.cjs; source files are staged in $stage.
set -eu
user=$(id -un)
case "$user" in ''|*[!a-zA-Z0-9_.-]*) exit 64;; esac
as_root() {
  if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n -- "$@"; fi
}
[ -d /run/systemd/system ] && /usr/bin/python3 -I -c 'import sqlite3; from pathlib import Path'
lib=/usr/local/lib/remote-monitor-archive
units=/etc/systemd/system
cat > "$stage/service" <<'UNIT'
[Unit]
Description=Record local Linux metrics for Remote Monitor
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/lib/remote-monitor-archive/agent.py record
StateDirectory=remote-monitor-archive
StateDirectoryMode=0700
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
CapabilityBoundingSet=
TimeoutStartSec=25s
UNIT
if [ "$(id -u)" = 0 ]; then
  echo 'DynamicUser=yes' >> "$stage/service"
else
  printf 'User=%s\n' "$user" >> "$stage/service"
fi
cat > "$stage/timer" <<'UNIT'
[Unit]
Description=Archive local Linux metrics every minute for Remote Monitor
[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
[Install]
WantedBy=timers.target
UNIT
as_root install -d -m 0755 "$lib"
publish() {
  tmp=$(as_root mktemp "$2.XXXXXX")
  as_root install -m 0644 "$1" "$tmp"
  as_root mv -f "$tmp" "$2"
}
publish "$stage/agent.py" "$lib/agent.py"
publish "$stage/service" "$units/remote-monitor-archive.service"
publish "$stage/timer" "$units/remote-monitor-archive.timer"
as_root systemctl daemon-reload
as_root systemctl enable --now remote-monitor-archive.timer
as_root systemctl start remote-monitor-archive.service
systemctl is-active --quiet remote-monitor-archive.timer
