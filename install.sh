#!/bin/bash
set -euo pipefail

AGENTS=$(cd "$(dirname "$0")" && pwd -P)
HOST=$(scutil --get LocalHostName 2>/dev/null || uname -n | cut -d. -f1)
BACKUP_DIR=$HOME/.agents-backups/$(date +%Y-%m-%dT%H%M%S)
DRY_RUN=0 FORCE_SETTINGS=0 SYNC=0 ONLY=""
for arg in "$@"; do
  case $arg in
    --check) DRY_RUN=1 ;;
    --force-settings) FORCE_SETTINGS=1 ;;
    --sync) SYNC=1 ;;
    --no-sync) SYNC=0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) ONLY="$ONLY $arg " ;;
  esac
done
export AGENTS HOST BACKUP_DIR DRY_RUN FORCE_SETTINGS

. "$AGENTS/lib/lib.sh"
if ! is_canonical_checkout "$AGENTS"; then
  canonical=$(canonical_checkout_path "$AGENTS")
  echo "refusing to run install.sh from non-canonical checkout: $AGENTS" >&2
  echo "run $canonical/install.sh instead." >&2
  exit 1
fi
cd "$AGENTS"

revision=""
if [ "$DRY_RUN" = 0 ] && [ -z "$ONLY" ]; then
  revision=$(git rev-parse HEAD)
  # A partial failure can change live files even on a reinstall of the same HEAD.
  rm -f .state/installed-commit
fi

echo "machine: $HOST"
[ -d "machines/$HOST" ] && echo "  machine layer: machines/$HOST"
[ "$(git config core.hooksPath 2>/dev/null)" = .githooks ] || run git config core.hooksPath .githooks

for dir in harness/*/; do
  HARNESS=$(basename "$dir")
  [ -z "$ONLY" ] || case $ONLY in *" $HARNESS "*) ;; *) continue ;; esac
  echo "$HARNESS:"
  # shellcheck source=/dev/null
  ( export HARNESS; . "$dir/install.sh" )
done

if [ "$SYNC" = 1 ]; then
  echo "sync:"
  "$AGENTS/scripts/sync-job.sh" install
fi
[ -d "$BACKUP_DIR" ] && echo "replaced files are in $BACKUP_DIR"
changes=$(git status --porcelain)
if [ -n "$changes" ]; then
  echo "uncommitted changes in $AGENTS (other machines get them after commit and push):"
  echo "$changes" | sed -n '1,15s/^/  /p'
fi
if [ -n "$revision" ] && [ "$revision" = "$(git rev-parse HEAD)" ]; then
  mkdir -p .state
  stamp=$(mktemp .state/installed-commit.XXXXXX)
  if [ -n "$changes" ]; then revision="$revision-dirty"; fi
  echo "$revision" > "$stamp"
  mv "$stamp" .state/installed-commit
fi
exit 0
