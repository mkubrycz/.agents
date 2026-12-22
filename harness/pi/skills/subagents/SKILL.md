---
name: subagents
description: Delegate isolated work through the configured subagent runners. Use when the user asks for subagents or a task benefits from parallel reconnaissance, independent review, or background execution.
---

# Subagents

Each subagent is headless, has its own context window, cannot see the parent conversation, cannot ask the user, and cannot spawn subagents or workflows. Give every child a self-contained prompt with paths, constraints, and the expected report.

## Runner and effort

Prefer `pi` unless the task benefits from another configured runner or the user asks for one. Omit `model` and `reasoning_effort` to inherit the active Pi session's settings, or pass them when a task needs a different model or effort level.

The extension accepts reasoning levels `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Each runner maps the requested level to its nearest supported effort.

## Spawn and manage

Call `subagent_spawn` with a complete `prompt`, short `name`, chosen `harness`, and optional `working_dir`, `model`, `reasoning_effort`, and `permission_mode`. At most four subagents run concurrently.

- **`read-only` (default):** `pi` and `claude` allow only local file-read and search tools (no shell, git, web, or MCP); paste diffs or git context into the prompt when they need it, or use `codex` for OS-sandboxed read-only shell inspection.
- **`workspace-write`:** `claude` and `codex` sandbox edits and commands to `working_dir` (no network or external writes); `pi` runs unsandboxed host tools. Prefer `claude` or `codex` when sandboxing matters, and keep git commits, pushes, and `gh` calls in the parent.

- `subagent_check({ id })`: peek without blocking.
- `subagent_list()`: list all runs.
- `subagent_wait({ ids })`: block only when results are required to proceed.
- `subagent_cancel({ ids })`: stop runs while preserving partial transcripts.
- `/subagents`: inspect or take over a run interactively.

Results return automatically. After spawning, continue useful parent work instead of immediately waiting.
