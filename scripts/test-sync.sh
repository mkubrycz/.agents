#!/bin/bash
# Exercise real pulls and hooks in a disposable home without registering a job.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd -P)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset AGENTS_SYNC_PULL CODEX_HOME VIBE_HOME GEMINI_HOME
export GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.org
export GIT_COMMITTER_NAME=$GIT_AUTHOR_NAME GIT_COMMITTER_EMAIL=$GIT_AUTHOR_EMAIL
mkdir "$tmp/bin"
for command in osascript launchctl systemctl; do
  ln -s "$(type -P true)" "$tmp/bin/$command"
done
export PATH=$tmp/bin:$PATH

git init -q -b main "$tmp/upstream"
cd "$tmp/upstream"
cp -R "$root"/{install.sh,.githooks,.gitignore,lib,scripts} .
mkdir -p harness/probe
cat > harness/probe/install.sh <<'PROBE'
if [ "$DRY_RUN" = 0 ]; then
  echo install >> "$HOME/attempts"
  if [ -f "$HOME/fail" ]; then exit 1; fi
fi
PROBE
git add .
git commit -qm initial
git clone -q . "$HOME/.agents"
cd "$HOME/.agents"
git config core.hooksPath .githooks
touch "$HOME/attempts"
attempts() {
  local count
  count=$(wc -l < "$HOME/attempts")
  [ "$count" -eq "$1" ] || { echo "expected $1 installs, got $count" >&2; exit 1; }
}
advance() { git -C "$tmp/upstream" commit -qm update --allow-empty; }

# Default install must not register the scheduled sync job; --sync opts in.
sync_job_file() {
  if [ "$(uname -s)" = Darwin ]; then
    echo "$HOME/Library/LaunchAgents/local.agents-sync.plist"
  else
    echo "$HOME/.config/systemd/user/agents-sync.timer"
  fi
}

./install.sh
[ ! -e "$(sync_job_file)" ] || { echo "default install registered sync job unexpectedly" >&2; exit 1; }
attempts 1
./install.sh --sync
[ -e "$(sync_job_file)" ] || { echo "--sync did not register sync job" >&2; exit 1; }
attempts 2

advance
./scripts/sync.sh
attempts 3
./scripts/sync.sh
attempts 3

advance
touch "$HOME/fail"
if ./scripts/sync.sh; then echo "failed install reported success" >&2; exit 1; fi
attempts 4
rm "$HOME/fail"
./install.sh --check
./install.sh probe
./scripts/sync.sh
attempts 6
./scripts/sync.sh
attempts 6

advance
git pull -q --ff-only
attempts 7
./scripts/sync.sh
attempts 7

# Force a real rebase, then exercise the same hook outside sync.
echo local > local
git add local
git commit -qm local
advance
./scripts/sync.sh
attempts 8
advance
git pull -q --rebase
attempts 9
./scripts/sync.sh
attempts 9
[ "$(cat .state/installed-commit)" = "$(git rev-parse HEAD)" ]

# A failed reinstall must invalidate even an otherwise current record.
touch "$HOME/fail"
if ./install.sh; then exit 1; fi
rm "$HOME/fail"
./scripts/sync.sh
attempts 11

# Autostash restores edits. Reconcile once on cleanup, not on every tick.
echo dirty >> local
touch untracked
advance
./scripts/sync.sh
grep -qx dirty local
[ -e untracked ]
./scripts/sync.sh
attempts 12
[ "$(cat .state/installed-commit)" != "$(git rev-parse HEAD)" ]
git restore local
rm untracked
./scripts/sync.sh
./scripts/sync.sh
attempts 13
[ "$(cat .state/installed-commit)" = "$(git rev-parse HEAD)" ]
echo "sync checks passed"
