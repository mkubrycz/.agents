---
name: full-send
description: Trigger this if the user says 'full send'.
---

# Full Send

Complete the task end-to-end unattended, from current state to a merged PR.
Only assume this autonomy when the user explicitly says "full send".

## Permissions granted

- Merge the PR once the merge gate passes.
- Force-push this task's branch with `--force-with-lease` after a rebase.
- Run whatever direct proof or tests the change needs without asking first
  (including computer use, browser, simulator/device, app, or dev-server
  checks). This overrides ask-first test rules, not repo rules on *how* to test,
  what permanent CI tests to keep, or harness approval prompts.

## Steps

Start from the current state: reuse existing changes and proof from this thread
when they already cover the current diff.

1. **Finish the change:** Create a branch if on the default branch. Make the
   smallest change that solves the goal.
2. **Prove it:** Verify every change directly (repro before/after, repo checks,
   or running the app for UI/runtime work — green mocked tests do not prove
   UI/runtime UX). A temporary repro test that fails before the fix and passes
   after is valid proof; delete it before committing unless it clears the repo's
   testing bar (or, if the repo has none, guards a realistic user-facing
   regression that types, lint, and existing tests miss).
3. **Get feedback:** Use the `council` skill to verify changes before filing.
   Skip it only when the user explicitly skips review (for example "no council"
   or "skip review"), confirms the current diff is already reviewed, or
   blocking `council` delegates are already satisfied with the current
   unchanged diff in this thread. When skipped, prove any later fixes directly
   rather than starting `council`.
4. **File the PR:** Rebase onto the latest default branch and file a real PR
   (not a draft) using [references/file-pr.md](references/file-pr.md), including
   a brief Verification note (`Tests kept: none` is fine when no permanent test
   cleared the bar).
5. **Babysit to green:** Use [references/babysit-pr.md](references/babysit-pr.md)
   (`watch_pull_request` in T3 Code) and
   [references/leaving-pr-comments.md](references/leaving-pr-comments.md) for
   any GitHub comments to stay active through CI and review bots. Prove any
   fixes before pushing.
6. **Merge:** When the merge gate passes, merge via the repo's normal method
   (never `--admin`). If a merge queue or auto-merge is used, wait until GitHub
   shows the PR as merged.
7. **Report:** Share the PR link, merge commit, proof, review outcome, and
   decisions made.

Stay active until step 7 using the watcher from
[references/babysit-pr.md](references/babysit-pr.md) while checks or bots run;
if you stop before the merge, call `unwatch_pull_request` first in T3 Code.

## Merge gate

All true on the latest commit:

- Proof covers every change in the diff.
- Required checks are green and review bots finished (each finding fixed or
  dismissed with a reason; ignore bot "needs human review" stamps if confident).
- No human review still requests changes.
- Branch is up to date with the default branch and mergeable (`BEHIND` or
  `DIRTY` means rebase and re-verify).

## Asking the user

If blocked (cannot prove the change, merge gate cannot pass, ambiguous goal,
obsolete PR, review fixes growing the PR meaningfully, or out-of-scope action
like prod changes, data deletion, closing a PR, or force-pushing another
branch), stop watching the PR and use the harness
question tool with the PR link, blocker, and options (recommendation first). If
no question tool is available or it returns no answer, leave the PR open and
unmerged and start your final message with the question. Decide everything else
yourself and list those calls in the final report.
