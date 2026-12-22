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
usually for review or feedback, at high reasoning effort.

- **Default pool.** Claude Fable and Gemini Neon are blocking (primary)
  delegates on every run, even when the same provider authored the work. Mistral
  Flash runs in parallel as a non-blocking delegate unless excluded by the user.
- **Explicit override.** If the user names council members, use those as the
  delegates instead of the default pool.

Council requires every blocking delegate in the selected pool (both Claude Fable
and Gemini Neon on default runs, or every member the user named). If a blocking
delegate or named member is unavailable, report it instead of substituting. If
Mistral Flash is unavailable or fails, note it and continue with the blocking
delegates.

## Dispatching delegates

In T3 Code, use `orchestrator_capabilities` to resolve the models, then call
`delegate_task` to start one delegate per model in parallel.

- **Claude Fable.** Use the "Claude" provider, pick the latest Claude Fable
  model, and set `effort` to `high`.
- **Gemini Neon.** Use the "Antigravity" provider, pick the latest Gemini Neon
  model (not an Orchestrator variant), and set `thought_level` to `high`.
- **Mistral Flash.** Use the "Mistral Vibe" provider, pick the latest Mistral
  Flash model (not the hosted GLM or DeepSeek Flash models), set `thinking` to
  `xhigh` if available (otherwise `high`), and set `mode` to `ask` for read-only
  work.

Elsewhere, use the harness's subagent tools.

Give every delegate the exact same request, context, and read-only constraint
(for review or feedback). For a code review or `council N`, ask each delegate
for a score out of 10, and tell them to flag low-value or redundant tests and
not deduct points for missing permanent tests on narrow fixes, UI polish, or
exotic edges when the author provides verification proof.

## Synthesizing and iterating

Collect the delegates' responses and summarize their useful findings,
disagreements, and recommended next steps.

Do not wait idle. When a delegate's result arrives, check its findings against
the code at once and decide what to fix while the other delegates run. Scrutinize
Mistral Flash's findings closely before acting on them: verify cited lines,
runtime behavior, and config semantics directly, and adopt only findings that
hold up and add value.

Do not edit files while a delegate still reviews the same checkout. Do not wait
for Mistral Flash (or any delegate marked non-blocking) once all blocking
delegates have finished: cancel an unfinished non-blocking run before editing
the same checkout, and treat any late result as feedback without recording its
score.

Count each full review pass as one round. A fresh review after fixes starts a
new round. Base round completion on the blocking delegates; do not rely on
Mistral Flash's score to gate a round or stop early.

- **Review or advice only (default)** (when the user says "council" or asks
  for a review without asking to edit): run one round, verify findings against
  the code, synthesize findings, disagreements, and recommended next steps, and
  stop without editing files.
- **Iterative improvement or delivery** (when the user asks to improve or fix
  using council, or during `full-send` or `full-stop`): implement verified
  recommendations you agree with and request a fresh review round after.
  Continue until all blocking delegates hit `N/10` (for `council N`) or are
  satisfied with the outcome.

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
| Claude Fable | 8/10 | 9/10 |
| Gemini Neon | 8/10 | 10/10 |
| Mistral Flash (non-blocking) | 7/10 | cancelled |
```

If a delegate gives no score, write `no score`. If a non-blocking delegate was
cancelled before finishing a round, write `cancelled`. Never invent a score.
