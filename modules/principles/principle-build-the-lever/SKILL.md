---
name: principle-build-the-lever
description: "Apply to repetitive, bulk, or error-prone work: migrations, multi-file edits, analyses, and rerunnable checks. Build a small script, codemod, or check when automation is more reliable or easier to verify than doing the work by hand."
disable-model-invocation: true
---

# Build the Lever

When edits, migrations, or checks are repetitive, span many files, or need to be rerun reliably, write a small script, codemod, or check instead of doing the work by hand. Skip tooling for small, direct edits where hand editing is simpler and clearer.

- Do the first unit by hand when the shape is uncertain, then build the tool and verify it on that unit. Make it safe to rerun.
- A deterministic script beats manual fan-out. When fanning out to subagents, give every delegate the same scope and verification contract.
- Build the smallest script that does or proves the job, never a framework. Commit it only when it outlives the session.
