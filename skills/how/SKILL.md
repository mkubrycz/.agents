---
name: how
description: "Use for \"how does X work\", code walkthroughs before changing something, and placement / ownership / layering questions (\"where should this live\", \"which package owns this\", \"is this the right layer\"). Explains subsystem architecture, runtime flow, and mental models. Use why for motivation."
---

# How

Explore the codebase read-only to answer "how does X work?" and placement or ownership questions.

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

Explore directly for targeted questions. Spawn a read-only subagent only when broad exploration across many files would clutter the current context.

Write an explanation a senior engineer unfamiliar with this area can act on: name the real files, symbols, data flow, ownership boundaries, and key invariants.
