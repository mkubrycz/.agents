# Importing external skills

1. **Place the package.** Copy the skill, its supporting files, and the upstream `LICENSE` (when upstream provides one) into `skills/<name>/`, or `harness/<harness>/skills/<name>/` for a single harness (see [README](../README.md)).
2. **Preserve local changes on updates.** Before updating an existing skill, read its current files and `git log -- <path>` so intentional local adaptations survive the update.
3. **Adapt minimally in place.** Edit imported files directly only for setup compatibility or explicit user requests. Preserve the upstream procedure, and keep shared policy in `AGENTS.md` or `modules/`.
4. **Set invocation metadata.** Match `SKILL.md` frontmatter (`description`, `disable-model-invocation`; see [`SKILL-MECHANICS.md`](../skills/writing-for-agents/SKILL-MECHANICS.md)) and, when needed for Codex, `agents/openai.yaml` (`policy.allow_implicit_invocation`).
5. **Install and record in git.** Run `./install.sh --check` and `./install.sh` from `~/.agents`, and note the upstream source/commit and any deliberate procedure changes in the commit message.
