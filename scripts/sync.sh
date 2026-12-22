#!/bin/bash
set -uo pipefail
AGENTS=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$AGENTS" || exit 1
git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1 || exit 0

notify() {
  echo "$(date '+%F %T') $1"
  if command -v osascript >/dev/null; then osascript -e "display notification \"$1\" with title \"Agent setup sync\""
  elif command -v notify-send >/dev/null; then notify-send "Agent setup sync" "$1"; fi 2>/dev/null
}

before=$(git rev-parse HEAD) || exit 1
# Defer the hooks' install until Git has also restored any autostash.
if ! AGENTS_SYNC_PULL=1 git pull --rebase --autostash --quiet; then
  git rebase --abort 2>/dev/null
  notify "git pull failed in ~/.agents. Run it by hand to fix the conflict."
  exit 1
fi
head=$(git rev-parse HEAD) || exit 1
if [ "$head" != "$before" ]; then
  echo "$(date '+%F %T') pulled $(git rev-parse --short HEAD)"
fi
installed=$(cat .state/installed-commit 2>/dev/null)
[ "$installed" = "$head" ] && exit 0
# Reconcile a local install once the checkout becomes clean.
if [ "$installed" = "$head-dirty" ]; then
  changes=$(git status --porcelain) || exit 1
  [ -n "$changes" ] && exit 0
fi
if ! ./install.sh; then
  notify "install.sh failed. Run ~/.agents/install.sh --check. The next sync will retry."
  exit 1
fi
