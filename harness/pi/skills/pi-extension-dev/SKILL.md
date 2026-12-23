---
name: pi-extension-dev
description: Use for Pi extensions, themes, prompt templates, custom tools, TUI components, or SDK integrations. Use writing-agent-instructions for skill prose and structure.
---

# Pi Extension Development

Use this skill when implementing or modifying Pi-specific functionality.

## Workflow

1. Read the relevant Pi docs and examples from the installed Pi package before coding.
2. Inspect existing examples before implementing.
3. Prefer small reloadable extensions in `~/.pi/agent/extensions/`.
4. Use `.pi/extensions/` for project-specific behavior.
5. After editing extensions or skills, run `/reload`.
6. Keep tools safe:
   - validate paths
   - truncate large outputs
   - use `withFileMutationQueue()` for file writes
   - preserve session and fork behavior

## Guidelines

- Start from the closest example rather than inventing everything from scratch.
- When UI is involved, read the Pi TUI documentation before coding.
- When adding tools, keep schemas narrow and guidance explicit.
- Favor simple, reload-friendly implementations over clever but brittle ones.
