---
name: writing-agent-instructions
description: "Use when creating, editing, or auditing agent instructions: skills, AGENTS.md, CLAUDE.md, REVIEW.md, and reference modules."
---

# Writing agent instructions

Assume a capable model that reads the repo, plans steps, reasons, and verifies on its own. Give it the goal, real constraints, and checkable done criteria, and leave execution choices to it.

When the document is a skill, also read [SKILL-SPEC.md](SKILL-SPEC.md) for frontmatter, invocation settings, and supporting files.

## Process

1. **Ground in context and usage.** Read the target file, nearby instructions, referenced tools, and available evidence of how the user works (habits, past runs, recurring friction) so the doc fits real usage and skips facts the agent can inspect directly.
2. **Separate mechanical from semantic rules.** Put mechanically enforceable project rules in code, types, lints, or tests. Keep prose for semantic rules (judgment, process, policy, unwritten context), which require review or evals to verify.
3. **Draft, edit, or audit against the rules below.** Match structure to the document's role (always-loaded guidance, skill, or on-demand reference); for an audit, cite each finding with file and line and edit only if requested.
4. **Prune and verify.** Cut sentences that restate obvious defaults, duplicate other docs, or carry stale references or workarounds. Confirm every path and link against the repo, and every command and flag against the actual tool.

## Placement and structure

- **Budget always-loaded context.** `AGENTS.md`, `CLAUDE.md`, and model-invoked skill descriptions load on every turn. Keep only cross-cutting rules and short pointers there.
- **Disclose branch-specific detail on demand.** Keep what every run needs in the main file; move case-specific reference, templates, or long checklists into separate linked files behind a clear pointer.
- **Write sharp pointers.** Start each link or model-invoked skill description with when to open it, add false-positive exclusions when triggers overlap ordinary phrasing, collapse duplicate synonyms, and leave detail to the linked body.
- **Keep one source of truth.** Put each rule or definition in one place and link to it instead of copying it across files.
- **Keep related rules together.** Put everything about one topic (requirements, exceptions, and edge cases) in one section instead of splitting it across the document.
- **Keep shared docs harness-neutral.** Name capabilities ("spawn a read-only subagent", "use the available browser tool") rather than one harness's tool names, unless the document lives in a harness-specific layer.

## Writing rules

- **State what the agent cannot see.** Include unwritten conventions, legacy or external dependencies, policy boundaries, non-obvious test or build commands, and what failure looks like. Skip folder tours, framework summaries, and anything discoverable in one file read or `--help` call.
- **Give goals and done criteria, not step-by-step scripts.** Let the model choose how to solve the task. Write ordered steps only when sequence, completeness, or a specific handoff genuinely matters (for example, a release, migration, or skill import).
- **Make done criteria checkable and bounded.** Replace vague bars ("be thorough", "make sure it works") with observable outcomes. State stopping boundaries when over-checking or scope drift is a risk (for example, "do not re-run passing checks" or "list unrelated issues instead of fixing them").
- **Keep reusable workflows parametrizable.** Leave depth and iteration budgets to the caller instead of hardcoding arbitrary caps; do specify when to stop on a blocker so unattended runs do not loop on the same obstacle.
- **Explain why and where a rule applies.** Add a brief reason when the scope is not obvious from the rule alone ("run migrations through `db:migrate`, because raw SQL skips the schema lock table"). Leave rules alone when their scope is already clear.
- **Use plain, concrete prose.** Write rules as normal sentences with exact file, symbol, and command names, and reuse one term consistently. Skip all-caps emphasis (`IMPORTANT`, `MUST`, `CRITICAL`), effort boosters ("think hard", "be extra careful"), invented jargon, metaphors, and telegraphic style that drops grammar.
- **State boundaries directly.** Write hard bans plainly ("Never push unless explicitly asked"). When forbidding a pattern or style, also state what to do instead so the target behavior is clear.
- **Avoid redundant rituals and forced delegation.** Skip verification rituals ("double-check your work"), reasoning scripts ("think step by step", `<brainstorm>` tags), and mandatory subagent lookups. Offer subagents only when isolation or context hygiene genuinely pays off (broad search, fresh independent review, parallel work). In multi-agent workflows, keep each agent's judgment independent rather than deferring blindly to another agent.
