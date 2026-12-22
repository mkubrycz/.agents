# Subagents extension

This extension runs Pi, Claude Code, and Codex children behind one manager. Checkpoints live in the parent Pi session tree. Native backend transcripts remain the source for restoring a child conversation.

The checkpoint reader migrates v1 children to v2 by hashing immutable v1 child fields into a stable private instance UUID. Run-bearing legacy receipts require the exact run in the latest prior v1 checkpoint. Earlier receipts without a run ID bind only when that checkpoint has one pending terminal run with the same public ID, title, and status. The next accepted checkpoint writes that child in v2 format.

## Accepted limits

- Pi does not flush a parent session containing only custom entries before its first assistant message. A first checkpoint therefore becomes durable only when Pi materializes that parent session.
- `sendMessage` and its persisted result receipt are not crash-atomic. A process crash between those operations can redeliver a result.
- Cancellation and cleanup deadlines stop waiting after five seconds. Non-cooperative native promises and finalizers may continue after that deadline, but lifecycle epochs reject their late extension state changes.
- An opaque backend terminal event not consumed before a parent branch switch can be lost. Preventing that window requires a backend acknowledgement protocol.
- Credentialed Claude integration is optional. The live startup probe skips expired authentication, while deterministic SDK-stream tests cover provenance, restore, interruption, and failure handling.
- Opening an old Pi child session may let Pi's `SessionManager.open` migrate Pi's native session format. This extension does not replace that Pi-owned migration.
- Codex native restore remains unsupported. Codex sessions can still use the shared event and capability contract.

The parent session JSONL is append-only, so aggregate historical file growth is not bounded. `MAX_TRACKED` is a hard limit of 64 live manager entries during spawn and reconciliation. Current-branch deferred delivery is bounded to 64 runs for each of those 64 children. Old-branch in-memory results may be evicted at capacity because their pending checkpoints remain the recovery source.
