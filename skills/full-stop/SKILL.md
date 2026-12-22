---
name: full-stop
description: Trigger this if the user asks to run 'full stop' on a task or PR. A sentence that ends in "Full stop." for emphasis is not a request.
---

# Full Stop

Complete the task end-to-end until the PR is ready for the user to merge. Never
merge it.

Read [full-send](../full-send/SKILL.md) and follow its workflow (finish, prove,
`council` unless skipped, file, and babysit using its bundled delivery
references). An explicit "full stop" request authorizes that work without a
separate "full send" request, including its testing permission, except its merge
permission does not apply. The overrides below take precedence.

## No merging

- You may commit, push, rebase, fix conflicts, and use `--force-with-lease` on
  this task's branch.
- **Never merge**, enable auto-merge, enter a merge queue, push to the default
  branch, bypass branch protection, or delegate merging.
- Disable existing auto-merge and remove the PR from any merge queue before
  starting and before each push. Report these changes; if you cannot prevent
  automatic merging, report the blocker before proceeding.

## WIP on pushback

If the PR is open and the user pushes back in any way (disagrees, asks for
changes, flags an issue, or questions the diff), mark it WIP immediately before
investigating, editing, or replying:

1. Convert to draft (`gh pr ready --undo` or your PR tool's draft action) if not
   already a draft, and prefix the title with `WIP:` if missing.
2. Confirm auto-merge is off and the PR is not in a merge queue. If the PR is
   already merged or closed, stop and report that immediately.
3. If you cannot convert to draft, still add `WIP:`, disable auto-merge, and
   warn the user that the PR is still mergeable.

Report when you mark the PR as WIP or ready again. Keep draft + `WIP:` while
iterating or if handing back with unresolved pushback. Once resolved and pushed,
remove `WIP:` and mark ready (`gh pr ready` or your PR tool's ready action) so
CI and review bots run before stopping at the gate.

## Stop at the gate

Use `full-send`'s merge gate as the readiness check, replacing its merge and
report steps with a handoff. Proof (and `council`, unless skipped under
`full-send`) must cover the final diff; recheck behavior changes and meaningful
conflict fixes before handoff.

Fetch the target branch and confirm on live GitHub that the PR is open, up to
date with the base branch, mergeable, not draft/`WIP:`, auto-merge is off,
required checks are green, and review bots/human requests are resolved. If
someone else merged it, report that instead.

- **Ready to merge:** the merge gate passes, and the PR is not draft/`WIP:`.
  Leave it open and unmerged.
- **Waiting for required approval:** only human approval remains, and the PR is
  not draft/`WIP:`. Confirm that is the actual blocker.
- **Blocked:** explain what prevents readiness, what you tried, and what is
  needed. Keep draft + `WIP:` if pushback is unresolved. Stop watching and ask
  the user with the question tool (recommendation first), following `full-send`.

In T3 Code, call `unwatch_pull_request` before the handoff or a question.
Report: PR link, head SHA, readiness state, proof, reviewer outcome, remaining
risks, and explicit confirmation that the PR is open, unmerged, and whether it
is draft/WIP.
