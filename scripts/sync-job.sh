#!/bin/bash
set -euo pipefail
AGENTS=$(cd "$(dirname "$0")/.." && pwd -P)
. "$AGENTS/lib/lib.sh"
NAME=agents-sync
if [ "${1:-}" = install ] && ! is_canonical_checkout "$AGENTS"; then
  canonical=$(canonical_checkout_path "$AGENTS")
  echo "refusing to install sync job from non-canonical checkout: $AGENTS" >&2
  echo "run $canonical/scripts/sync-job.sh install instead." >&2
  exit 1
fi

put_file() {
  local tmp; tmp=$(mktemp); cat > "$tmp"
  if cmp -s "$tmp" "$1"; then rm "$tmp"; return 1; fi
  run mkdir -p "$(dirname "$1")"; run cp "$tmp" "$1"; rm "$tmp"
}

launchd_install() {
  local label=local.$NAME plist=$HOME/Library/LaunchAgents/local.$NAME.plist log=$HOME/Library/Logs/$NAME.log
  put_file "$plist" <<EOF || { echo "  launchd job $label is current"; return 0; }
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$AGENTS/scripts/sync.sh</string></array>
  <key>StartInterval</key><integer>900</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StandardOutPath</key><string>$log</string>
  <key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
EOF
  run launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  run launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "  installed launchd job $label (log: $log)"
}

systemd_install() {
  local dir=$HOME/.config/systemd/user changed=0
  put_file "$dir/$NAME.service" <<EOF && changed=1
[Unit]
Description=Pull ~/.agents and install it when it changed

[Service]
Type=oneshot
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=$AGENTS/scripts/sync.sh
EOF
  put_file "$dir/$NAME.timer" <<EOF && changed=1
[Unit]
Description=Run $NAME every 15 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=15min

[Install]
WantedBy=timers.target
EOF
  if [ "$changed" = 0 ] && systemctl --user is-enabled --quiet "$NAME.timer" 2>/dev/null; then
    echo "  systemd timer $NAME is current"; return 0
  fi
  run systemctl --user daemon-reload
  run systemctl --user --no-block enable --now "$NAME.timer"   # --no-block: a stalled user job queue must not hang install.sh
  echo "  installed systemd timer $NAME (log: journalctl --user -u $NAME)"
}

case "${1:-}:$(uname -s)" in
  install:Darwin) launchd_install ;;
  install:Linux) systemd_install ;;
  uninstall:Darwin)
    launchctl bootout "gui/$(id -u)/local.$NAME" 2>/dev/null || true
    rm -f "$HOME/Library/LaunchAgents/local.$NAME.plist"; echo "  removed launchd job local.$NAME" ;;
  uninstall:Linux)
    systemctl --user disable --now "$NAME.timer" 2>/dev/null || true
    rm -f "$HOME/.config/systemd/user/$NAME".{service,timer}; systemctl --user daemon-reload
    echo "  removed systemd timer $NAME" ;;
  *) echo "usage: $0 install|uninstall (macOS or Linux)" >&2; exit 2 ;;
esac
