# Skill spec

## Frontmatter

Every `SKILL.md` starts with YAML frontmatter:

- `name`: lowercase identifier matching the skill directory name.
- `description`: always-loaded trigger pointer (model-invoked) or short human summary (user-invoked).
- `disable-model-invocation: true`: optional; hides the skill from automatic discovery.

## Invocation choice

- **Model-invoked (default, omit `disable-model-invocation`):** the `description` stays loaded on every turn so the agent can apply the skill automatically, and the user can still invoke it explicitly. Start `description` with the trigger phrase: `Trigger when ...` for strict user keywords or phrases, or `Use when ...` for contextual triggers, followed by brief context (and false-positive exclusions if trigger words overlap ordinary phrasing).
- **User-invoked (`disable-model-invocation: true`):** kept out of automatic discovery in harnesses that honor the flag, so it runs only when invoked explicitly and avoids always-on prompt overhead. Use for rare, heavy, or manual-only workflows, and keep `description` a brief human summary without trigger phrasing.
- **Codex compatibility:** when a skill also targets Codex, mirror invocation policy in `agents/openai.yaml` (`policy.allow_implicit_invocation: false` for user-invoked skills; omit or set `true` for model-invoked skills).

## Supporting files and shared reference

- Keep branch-specific reference, templates, and scripts inside the skill directory and link to them with relative paths from `SKILL.md`, stating when to read each file.
- Put reference shared by multiple skills in a plain file outside skill discovery (for example, `modules/` in `~/.agents`) and link to it directly. Do not wrap pure shared reference in a model-invoked skill just so other skills can reach it, because that adds permanent context load.

## Splitting a skill

Split into a second skill only when a capability needs its own independent trigger or standalone invocation boundary. Otherwise keep variants as linked supporting files inside one skill so always-loaded descriptions do not multiply.
