# Agent setup

This repo is the one source for the global agent setup of Claude Code, Codex, Pi, Mistral Vibe, and Antigravity. `install.sh` connects it to each harness on a machine. Model and UI choices stay local to each machine.

## Layers

| Layer | Location | Applies to |
|---|---|---|
| Common | repo root: `AGENTS.md`, `skills/`, `modules/` | every harness |
| Harness | `harness/<name>/` | one harness |
| Machine | `machines/<host>/<harness>/<settings file>` | one harness on one machine (optional) |

A later layer adds to the one before it. On a name clash, the later layer wins.

## How each harness gets the layers

| | Claude Code | Codex | Pi | Mistral Vibe | Antigravity |
|---|---|---|---|---|---|
| Instructions | `~/.claude/CLAUDE.md` links to `harness/claude/CLAUDE.md`, which imports `AGENTS.md` | `~/.codex/AGENTS.md` links to `AGENTS.md` | `AGENTS.md` links to common, `APPEND_SYSTEM.md` links to `harness/pi/APPEND_SYSTEM.md` | `~/.vibe/AGENTS.md` links to `AGENTS.md` | `<root>/AGENTS.md` links to `AGENTS.md` |
| Common skills | one link per skill in `~/.claude/skills` | read `~/.agents/skills` natively | read natively | read natively | one link per skill in `<root>/config/skills` |
| Harness skills | `harness/claude/skills/` | `harness/codex/skills/` | `harness/pi/skills/` | `harness/vibe/skills/` | `harness/antigravity/skills/` |
| Settings merged | `settings.json` | `config.toml` | `settings.json` | none | `antigravity-cli/settings.json` |

Pi also gets `modules/` and `extensions/` from `harness/pi/`. Antigravity installs into every root that has a `config/` folder: `~/.gemini`, each `~/.t3/userdata/providers/antigravity/*`, and `$GEMINI_HOME` when set.

A generated file is read-only and starts with a comment that names its sources. Edit the sources, then run `install.sh`. Codex, Vibe, and Antigravity have no second instructions file. They get a generated file only if `harness/<name>/AGENTS.md` exists.

## Settings

`install.sh` merges the repo settings into the live file. Repo keys win. Keys that only the live file has stay, for example Codex project trust and Pi `deviceId`. A JSON key set to `null` is removed from the live file. The merge runs only when the repo settings change, so a setting that you change in a harness stays until the repo file changes. Use `--force-settings` to merge again. Secrets (`auth.json`, `~/.vibe/.env`, `~/.config/discord-webhooks/`) never go in this repo.

## Commands

```sh
./install.sh --check             # print what would change, change nothing
./install.sh                     # install every harness found on this machine
./install.sh --sync              # install harnesses and enable the 15-minute auto-sync job
./install.sh pi                  # install one harness
./scripts/sync-job.sh uninstall  # stop the 15-minute pull
```

Files that `install.sh` replaces go to `~/.agents-backups/<time>/`. The sync log is `~/Library/Logs/agents-sync.log` on macOS and `journalctl --user -u agents-sync` on Linux. Settings merges need `python3`, and TOML files also need `uv` (or the `tomlkit` Python package).

## Rules for agents

Follow these rules when you change global agent instructions, skills, modules, Pi extensions, or harness settings.

- Make the change in this repo. The files in `~/.claude`, `~/.codex`, `~/.pi/agent`, `~/.vibe`, and Antigravity roots (`~/.gemini` and `~/.t3/userdata/providers/antigravity/*`) are links into this repo, or local files that this repo does not sync.
- Create a new skill in `skills/` (every harness) or `harness/<name>/skills/` (one harness), never in a harness's own skills folder.
- Use the common layer when a change helps every harness. Use `harness/<name>/` only for behavior that one harness needs.
- Keep values that differ per machine out of the repo: models, UI choices, project trust, and secrets.
- For changes directly in `~/.agents`, run `./install.sh --check`, then `./install.sh`. In a linked worktree, test changes in isolation (`./scripts/test-sync.sh` for sync changes). The installer refuses linked worktrees. Fix every "unmanaged" or "drift" line that the check prints.
- Commit the change. Push only when the user asks.

## After merging a setup PR

Immediately sync and verify every reachable machine, including the local one. Check linked environments for other machines. Work in each machine's own `~/.agents`.

1. Confirm a clean `main` tracking `origin/main` with `git status -sb`. Skip and report checkouts with local changes, unpublished commits, divergent history or a different branch or upstream.
2. Start the existing job so the scheduler handles credentials and overlapping runs. On Linux run `systemctl --user start agents-sync.service`. On macOS run `launchctl kickstart "gui/$(id -u)/local.agents-sync"` and wait for `launchctl print "gui/$(id -u)/local.agents-sync"` to show the run finished with exit code 0. If the job is missing, run `./scripts/sync.sh` directly and restore the job with `./install.sh --sync` (or `./scripts/sync-job.sh install`).
3. Verify that `git merge-base --is-ancestor <merge-sha> HEAD` succeeds and that `git rev-parse HEAD`, `git rev-parse origin/main` and `cat .state/installed-commit` agree. Run `./install.sh --check` and inspect the output for pending changes, drift, unmanaged skills or skipped settings.
4. Fix installation failures and pending changes, then repeat verification. Run `./install.sh --sync` if the job definition changed. Report each machine's verified commit or the reason verification is pending. Leave offline machines to the next scheduled sync.

## Automatic sync

Automatic sync is opt-in. Pass `--sync` to `./install.sh` (or run `./scripts/sync-job.sh install`) to pull every 15 minutes via launchd on macOS or a systemd user timer on Linux. Only enable automatic sync against a repository you control (fork first if using this setup as a template), because the job pulls `origin` and runs `./install.sh` automatically. During a sync, the Git hooks defer installation to `scripts/sync.sh`. Manual merges and rebases still install through the hooks.

A successful full install from a clean checkout records `HEAD` in `.state/installed-commit`. A full install with local changes appends `-dirty` to that commit. Sync skips repeat installs while those changes remain and installs once when the checkout is clean again. Dry runs and single-harness installs leave the record alone. If the record is missing or stale, the next successful pull retries installation even with no new commits. The job never commits or pushes.

## Add a harness

Add `harness/<name>/install.sh`. It runs with the helpers in `lib/lib.sh`: `link`, `link_skills`, `prune_links`, `instructions`, `merge_settings`, and `report_skills`. Copy the script of the harness that loads instructions and skills in the most similar way.

## Set up a new machine

Fork this repository first if you plan to customize it or enable automatic sync.

```sh
git clone <your-fork-remote> ~/.agents
~/.agents/install.sh --check
~/.agents/install.sh
# Optional: enable 15-minute auto-sync against your fork
~/.agents/install.sh --sync
```

For the `discord-post` skill, copy each channel webhook URL into `~/.config/discord-webhooks/<channel>` with `chmod 600`.

## License

Original files in this repository are licensed under the [MIT License](LICENSE). Vendored skills and principles keep their upstream MIT license in their own folder. Pi extensions copied or adapted from `earendil-works/pi` say so in their header and are covered by [LICENSE-earendil](harness/pi/extensions/LICENSE-earendil).
