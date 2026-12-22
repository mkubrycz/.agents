# Local work artifacts

This file defines where needed artifacts belong. It does not require creating them.

Keep project working material in `<project-root>/.scratch/<effort>/`. This includes notes, plans, research, temporary prototypes, QA evidence, and handoffs. Reuse the effort's existing directory.

Without a project, use `.scratch/` under the active working directory. Create files when they help the work. A simple answer needs no file.

When establishing a working directory in a Git repository, confirm that its path is ignored with `git check-ignore -v -- <path>`. If needed, add a local exclude and verify it. Recheck if the ignore rules change. Preserve unrelated ignore rules and any already-tracked files.

Keep product code, durable tests, tooling, user documentation, and requested deliverables in their established locations. Review working material for temporary data before promoting it into a deliverable.

Use this location when an imported workflow proposes a different working directory, unless the user or project specifies otherwise. Runtime temporary files and installed agent configuration keep their required locations.

Preserve historical artifact paths. Keep secrets out of artifacts. Git exclusion does not prevent backups, synchronization, or filesystem access.
