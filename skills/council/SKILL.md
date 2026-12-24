---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before an audit during implementation or delivery, address outstanding PR
comments, fix known issues, and run relevant checks. Give council the updated
implementation; do not defer known fixes until reviews return. If the user
wants a review-only audit, or wants to discard the implementation and explore
new ideas, leave files unchanged and skip fixes.

## Selecting delegates

Bring in independent, fresh-context delegates to help with the user's request,
usually for review or feedback, at medium reasoning effort.

- **Default pool.** Claude Opus, Gemini Neon, and GPT Astra run on every pass,
  even when one of those providers authored the work.
- **Explicit override.** If the user names council members, use those as the
  delegates instead of the default pool.

Every delegate in the selected pool is blocking and held to the same terms.
Council requires all delegates in the selected pool (all three default
delegates, or every member the user named). If any delegate is unavailable or
fails, report it instead of substituting or continuing without it.

## Dispatching delegates

In T3 Code, use `orchestrator_capabilities` to resolve the models, then call
`delegate_task` to start one delegate per model in parallel.

- **Claude Opus.** Use the "Claude" provider, pick the latest Claude Opus
  model, and set `effort` to `medium`.
- **Gemini Neon.** Use the "Antigravity" provider, pick the latest Gemini Neon
  model (not an Orchestrator variant), and set `thought_level` to `medium`.
- **GPT Astra.** Use the "Codex" provider, pick the latest GPT Astra model, and
  set `reasoningEffort` to `medium`.

Elsewhere, use the harness's subagent tools.

Give every delegate the exact same request, context, and read-only constraint
(for review or feedback). For a code review or `council N`, ask each delegate
for a score out of 10, and tell them to flag low-value or redundant tests and
not deduct points for missing permanent tests on narrow fixes, UI polish, or
exotic edges when the author provides verification proof.

## Synthesizing and iterating

Collect all delegates' responses and summarize their useful findings,
disagreements, and recommended next steps.

Do not wait idle. When a delegate's result arrives, check its findings against
the code at once and decide what to fix while the other delegates run. Wait for
all delegates to finish before editing files in the same checkout or concluding
the round.

Count each full review pass as one round. A fresh review after fixes starts a
new round.

- **Review or advice only (default)** (when the user says "council" or asks
  for a review without asking to edit): run one round, verify findings against
  the code, synthesize findings, disagreements, and recommended next steps, and
  stop without editing files.
- **Iterative improvement or delivery** (when the user asks to improve or fix
  using council, or during `full-send` or `full-stop`): implement verified
  recommendations you agree with and request a fresh review round after.
  Continue until all delegates hit `N/10` (for `council N`) or are satisfied
  with the outcome.

Fight scope creep: never add tests or extract helpers solely to satisfy optional
nits or chase a higher score once real bugs are fixed. If the PR size starts to
grow meaningfully from review changes, stop immediately and check with the user.

## Reporting scores

Report all results in the thread. If a PR is open, edit the PR description (do
not post a comment) to put this table before the model and harness line at the
end:

```markdown
## Council review

Rounds: 2

| Delegate | Round 1 | Round 2 |
| --- | --- | --- |
| Claude Opus | 8/10 | 9/10 |
| Gemini Neon | 8/10 | 10/10 |
| GPT Astra | 8/10 | 9/10 |
```

If a delegate gives no score, write `no score`. Never invent a score.
