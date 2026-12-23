---
name: importing-external-skills
description: "Use when importing, vendoring, or updating a skill from an external source. Use writing-agent-instructions for original skills."
---

# Importing external skills

1. **Place the package.** Copy the skill, its supporting files, and the upstream `LICENSE` (when upstream provides one) into the target repository's skill directory (following its layout convention).
2. **Preserve local changes on updates.** Before updating an existing skill, read its current files and `git log -- <path>` so intentional local adaptations survive the update.
3. **Adapt minimally in place.** Edit imported files directly only for local compatibility or explicit user requests, preserving the upstream procedure.
4. **Set invocation metadata.** Match `SKILL.md` frontmatter (`description`, `disable-model-invocation`; see [`SKILL-SPEC.md`](../writing-agent-instructions/SKILL-SPEC.md)) and, when needed for Codex, `agents/openai.yaml` (`policy.allow_implicit_invocation`).
5. **Record provenance in git.** Note the upstream source, commit or revision, and any deliberate local changes in the commit message.
