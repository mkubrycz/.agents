# Default tracker

Use the nearest project's tracker contract. Otherwise keep local planning in `.scratch/<effort>/`.

Default to one existing record when planning needs to be saved. Create separate specifications, maps, plans, and tickets only when they serve distinct needs:

- `SPEC.md` states requirements and acceptance criteria.
- `MAP.md` indexes investigation decisions and unresolved questions.
- `PLAN.md` describes execution when a separate plan is useful.
- `tickets/<NN>-<slug>.md` holds an individual task or decision.

A ticket's path is its identity. Each ticket has `Status:`, `Parent:`, and `Blocked by:` metadata, followed by its task or question and observable acceptance criteria.

Use these statuses:

- `pending` means work has not started.
- `in_progress` means someone has claimed the work.
- `blocked` names the blocker and the smallest action that resolves it.
- `done` includes completion evidence.

Read current state before updating it. Preserve historical paths and statuses. Existing `WAYFINDER.md` files remain valid. Use `MAP.md` for new maps.
