/**
 * SubagentManager — owns the registry of running/finished subagents.
 *
 * Each subagent is a scoped `SubagentSession` from a `SubagentBackend` plus a
 * pump fiber that folds its normalized event stream into a mutable
 * `SubagentSnapshot`. Closing a subagent's scope kills the underlying
 * session/process and stops the pump.
 *
 * The manager also exposes a synchronous `SubagentReadModel` so the
 * imperative TUI components (which render synchronously) can read snapshots
 * and issue fire-and-forget commands without touching the Effect runtime.
 */

import { randomUUID } from "node:crypto";
import {
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type {
  RestoreTask,
  SubagentBackend,
  SubagentSession,
} from "./backend.ts";
import { BackendRegistry } from "./backend.ts";
import type {
  BackendName,
  LiveToolState,
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentOrigin,
  SubagentMeta,
  SubagentSnapshot,
  SubagentStatus,
  TranscriptItem,
} from "./domain.ts";
import {
  BackendUnavailableError,
  ConcurrencyLimitError,
  resolvePermissionMode,
  SendError,
  SpawnError,
} from "./domain.ts";
import type {
  PersistedChild,
  PersistedRun,
  PersistenceProjection,
} from "./persistence.ts";
import {
  checkpointData,
  deliveryKey,
  MAX_RUNS_PER_CHILD,
} from "./persistence.ts";

export const MAX_RUNNING = 4;
/** Hard in-memory registry bound. The parent JSONL remains append-only history. */
export const MAX_TRACKED = 64;
const STOP_TIMEOUT_MS = 5_000;
const ERROR_TEXT_MAX_LENGTH = 4_096;
const TRANSCRIPT_TEXT_MAX_LENGTH = 64 * 1_024;
const LIVE_ASSISTANT_MAX_LENGTH = 128 * 1_024;
const FINAL_TEXT_MAX_LENGTH = 1_024 * 1_024;
const MAX_TRANSCRIPT_ITEMS = 512;

function bounded(text: string) {
  return text.slice(0, ERROR_TEXT_MAX_LENGTH);
}

function boundedTranscriptText(text: string) {
  return text.slice(0, TRANSCRIPT_TEXT_MAX_LENGTH);
}

function appendTranscript(snapshot: MutableSnapshot, item: TranscriptItem) {
  snapshot.transcript.push(item);
  if (snapshot.transcript.length > MAX_TRANSCRIPT_ITEMS) {
    snapshot.transcript.splice(
      0,
      snapshot.transcript.length - MAX_TRANSCRIPT_ITEMS,
    );
  }
}

function boundedHistory(items: ReadonlyArray<TranscriptItem>): TranscriptItem[] {
  return items.slice(-MAX_TRANSCRIPT_ITEMS).map((item) => {
    if (item.kind === "user") {
      return { ...item, text: boundedTranscriptText(item.text) };
    }
    if (item.kind === "assistant") {
      return {
        ...item,
        parts: item.parts.map((part) =>
          part.type === "toolCall"
            ? {
                ...part,
                argsPreview: part.argsPreview
                  ? boundedTranscriptText(part.argsPreview)
                  : undefined,
              }
            : { ...part, text: boundedTranscriptText(part.text) },
        ),
      };
    }
    return {
      ...item,
      outputPreview: item.outputPreview
        ? boundedTranscriptText(item.outputPreview)
        : undefined,
    };
  });
}

// --- Internal state -----------------------------------------------------------

/** Mutable snapshot; exposed to readers via the readonly SubagentSnapshot type. */
interface MutableSnapshot {
  id: string;
  instanceId: string;
  runId: string;
  origin: SubagentOrigin;
  backend: BackendName;
  title: string;
  prompt: string;
  cwd: string;
  status: SubagentStatus;
  createdAt: number;
  settledAt?: number;
  errorText?: string;
  meta: SubagentMeta;
  usage: { tokens?: number; contextWindow?: number };
  transcript: TranscriptItem[];
  liveAssistant?: { text: string; thinking: string };
  liveTools: LiveToolState[];
  queued: SubagentSnapshot["queued"];
  finalText: string;
  turns: number;
  resumable: boolean;
  restoreError?: string;
}

interface ContinuationReservation {
  readonly text: string;
}

interface Entry {
  snapshot: MutableSnapshot;
  task: SpawnTask;
  runs: PersistedRun[];
  session?: SubagentSession;
  scope?: Scope.Closeable;
  pump?: Fiber.Fiber<void>;
  liveToolMap: Map<string, LiveToolState>;
  readonly generation: number;
  sessionGeneration: number;
  activeRunToken?: number;
  /** One explicit native turn is allowed to claim the next RunStarted event. */
  expectedStart: boolean;
  attachedTrust?: boolean;
  attaching?: boolean;
  accepting: number;
  /** Invalidates attach/send work when cancellation or lifecycle retirement wins. */
  lifecycleEpoch: number;
  /** Idle restart dispatched but RunStarted not folded yet; counts as running
   * so concurrent restarts cannot race past the cap. */
  restarting?: boolean;
  /** Accepted sends awaiting their backend-native fresh-turn RunStarted event. */
  continuationReservations: ContinuationReservation[];
}

// --- Read model ----------------------------------------------------------------

/** Synchronous bridge for the TUI. Snapshots are live objects; do not mutate. */
export type OwnedSubagentSnapshot = SubagentSnapshot & {
  readonly parentLeafId: string | null;
};

export interface SubagentReadModel {
  list(): ReadonlyArray<SubagentSnapshot>;
  get(id: string): SubagentSnapshot | undefined;
  size(): number;
  /** Any-change notification (footer status, dashboard). */
  subscribe(listener: () => void): () => void;
  /** Per-subagent notification (takeover view). */
  subscribeTo(id: string, listener: () => void): () => void;
  /** Fire-and-forget: steer/continue a subagent (takeover input). */
  requestSend(id: string, text: string): void;
  /** Fire-and-forget: abort a running subagent (dashboard `x`, takeover). */
  requestAbort(id: string): void;
  /**
   * Register the settle hook. `consumed` is true when an active
   * subagent_wait/cancel is collecting the result (so it must not also be
   * delivered as a follow-up message).
   */
  setOnSettled(
    hook: ((snap: OwnedSubagentSnapshot, consumed: boolean) => void) | undefined,
  ): void;
}

// --- Service --------------------------------------------------------------------

export interface CancelResult {
  readonly id: string;
  readonly title: string;
  readonly status: SubagentStatus;
  readonly cancelled: boolean;
}

export interface SubagentPersistenceHooks {
  /** Return false when the active parent branch rejects this write. */
  checkpoint(child: PersistedChild): unknown;
}

export interface SubagentManagerShape {
  spawn(
    backend: BackendName,
    task: SpawnTask,
  ): Effect.Effect<
    SubagentSnapshot,
    SpawnError | ConcurrencyLimitError | BackendUnavailableError
  >;
  /**
   * Wait until all listed subagents are settled. Unknown ids are treated as
   * settled (the tool layer validates ids first). While waiting, settles for
   * these ids are marked "consumed". Interruption (tool abort) releases the
   * interest and leaves the subagents running.
   */
  waitFor(
    ids: ReadonlyArray<string>,
    onPending?: (pending: string[]) => void,
  ): Effect.Effect<void, SendError>;
  /** Cancel running subagents; resolves when they have settled. */
  cancel(
    ids: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<CancelResult>, SendError>;
  send(id: string, text: string): Effect.Effect<void, SendError>;
  /** Mark latest pending results consumed by wait/cancel and checkpoint it. */
  consume(ids: ReadonlyArray<string>): Effect.Effect<void, SendError>;
  /** Replace the read model from the active parent branch projection. */
  reconcile(
    projection: PersistenceProjection,
    parent: SpawnTask["parent"],
  ): Effect.Effect<void, SendError>;
  /** Settled durable results that still need a parent receipt. */
  readonly pendingResults: Effect.Effect<ReadonlyArray<OwnedSubagentSnapshot>>;
  /** Fold durable parent receipts back into run retention state. */
  acknowledgeReceipts(receipts: ReadonlySet<string>): Effect.Effect<void>;
  setPersistence(hooks: SubagentPersistenceHooks | undefined): Effect.Effect<void>;
  /** Checkpoint and stop children during confirmed session shutdown. */
  readonly prepareForLifecycle: Effect.Effect<void>;
  get(id: string): Effect.Effect<SubagentSnapshot | undefined>;
  readonly list: Effect.Effect<ReadonlyArray<SubagentSnapshot>>;
  readonly disposeAll: Effect.Effect<void>;
  readonly view: SubagentReadModel;
}

export class SubagentManager extends Context.Service<
  SubagentManager,
  SubagentManagerShape
>()("subagents/SubagentManager") {}

// --- Implementation --------------------------------------------------------------

const makeManager = Effect.gen(function* () {
  const registry = yield* BackendRegistry;
  const lifecycle = yield* Semaphore.make(1);
  // Detached forker for sync contexts (read-model commands, pruning) that
  // preserves the manager's services instead of using the global runtime.
  const runDetached = Effect.runForkWith(yield* Effect.context());

  const entries = new Map<string, Entry>();
  const waitInterest = new Map<string, number>();
  const listeners = new Set<() => void>();
  /** One-shot nextChange waiters, swapped out before invocation so waiters
   * re-registering during notification are not visited in the same sweep. */
  let changeWaiters: Array<() => void> = [];
  const idListeners = new Map<string, Set<() => void>>();
  const cleanups = new Set<Fiber.Fiber<unknown>>();
  const commands = new Set<Fiber.Fiber<unknown>>();
  let modelCounter = 0;
  let btwCounter = 0;
  let runningReserved = 0;
  let trackedReserved = 0;
  let disposed = false;
  let preparing = false;
  let shuttingDown = false;
  let generation = 0;
  let persistence: SubagentPersistenceHooks | undefined;
  let onSettled:
    ((snap: OwnedSubagentSnapshot, consumed: boolean) => void) | undefined;

  const notify = (id?: string) => {
    const waiters = changeWaiters;
    changeWaiters = [];
    for (const waiter of waiters) waiter();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A failed status/render listener must not corrupt lifecycle state.
      }
    }
    if (id) {
      for (const listener of idListeners.get(id) ?? []) {
        try {
          listener();
        } catch {
          // Same.
        }
      }
    }
  };

  /** Resolves on the next state change. Interruption unregisters the waiter. */
  const nextChange = Effect.callback<void>((resume) => {
    const waiter = () => resume(Effect.void);
    changeWaiters.push(waiter);
    return Effect.sync(() => {
      const index = changeWaiters.indexOf(waiter);
      if (index >= 0) changeWaiters.splice(index, 1);
    });
  });

  const hasActiveWork = (entry: Entry) =>
    entry.snapshot.status === "running" ||
    entry.restarting === true ||
    entry.attaching === true ||
    entry.accepting > 0 ||
    entry.snapshot.queued.length > 0 ||
    entry.continuationReservations.length > 0;

  const runningCount = () =>
    [...entries.values()].filter(hasActiveWork).length;

  const addInterest = (ids: ReadonlyArray<string>) => {
    for (const id of ids) waitInterest.set(id, (waitInterest.get(id) ?? 0) + 1);
  };
  const releaseInterest = (ids: ReadonlyArray<string>) => {
    for (const id of ids) {
      const count = (waitInterest.get(id) ?? 1) - 1;
      if (count <= 0) waitInterest.delete(id);
      else waitInterest.set(id, count);
    }
  };

  const latestRun = (entry: Entry) => entry.runs.at(-1);
  const isCurrent = (entry: Entry, expectedGeneration = entry.generation) =>
    !disposed &&
    generation === expectedGeneration &&
    entry.generation === expectedGeneration &&
    entries.get(entry.snapshot.id) === entry;

  const resolveTrust = (parent: SpawnTask["parent"], cwd: string) => {
    try {
      return parent.resolveProjectTrust?.(cwd) ?? parent.projectTrusted;
    } catch {
      return false;
    }
  };
  const currentTrust = (entry: Entry) =>
    resolveTrust(entry.task.parent, entry.task.cwd);

  const persistedChild = (entry: Entry): PersistedChild => {
    const s = entry.snapshot;
    return checkpointData({
      id: s.id,
      instanceId: s.instanceId,
      origin: s.origin,
      backend: s.backend,
      title: s.title,
      prompt: s.prompt,
      cwd: s.cwd,
      parentLeafId: entry.task.parentLeafId ?? null,
      requestedModel: entry.task.model,
      reasoningEffort: entry.task.reasoningEffort,
      permissionMode: resolvePermissionMode(entry.task.permissionMode),
      projectTrusted: currentTrust(entry),
      inheritedModel: entry.task.parent.inheritedModel,
      inheritedThinkingLevel: entry.task.parent.inheritedThinkingLevel,
      createdAt: s.createdAt,
      meta: s.meta,
      usage: s.usage,
      transcript: s.transcript,
      turns: s.turns,
      runs: entry.runs,
      resumable: s.resumable,
      restoreError: s.restoreError,
    }).child;
  };

  const checkpoint = (entry: Entry) => {
    if (!isCurrent(entry)) return false;
    try {
      return persistence?.checkpoint(persistedChild(entry)) !== false;
    } catch {
      return false;
    }
  };

  const closeEntryScope = (entry: Entry) => {
    const scope = entry.scope;
    if (!scope) return Effect.void;
    entry.scope = undefined;
    entry.session = undefined;
    entry.pump = undefined;
    entry.attachedTrust = undefined;
    entry.sessionGeneration++;
    return Scope.close(scope, Exit.void).pipe(Effect.ignore);
  };

  const track = (
    fibers: Set<Fiber.Fiber<unknown>>,
    effect: Effect.Effect<unknown>,
  ) => {
    const fiber = runDetached(effect);
    fibers.add(fiber);
    fiber.addObserver(() => fibers.delete(fiber));
    return fiber;
  };

  /** Timeout interrupts cooperative finalizers. Uninterruptible code may outlive it. */
  const closeScopeBounded = (scope: Scope.Closeable) =>
    Scope.close(scope, Exit.void).pipe(
      Effect.timeout(STOP_TIMEOUT_MS),
      Effect.ignore,
    );

  const closeEntryScopeBounded = (entry: Entry) =>
    closeEntryScope(entry).pipe(
      Effect.timeout(STOP_TIMEOUT_MS),
      Effect.ignore,
    );

  const closeEntriesBounded = (targets: ReadonlyArray<Entry>) =>
    Effect.forEach(targets, closeEntryScopeBounded, {
      concurrency: "unbounded",
    }).pipe(Effect.asVoid);

  const pruneRunHistory = (entry: Entry, keepSlots = 0) => {
    for (let index = 0; entry.runs.length + keepSlots > MAX_RUNS_PER_CHILD; ) {
      const run = entry.runs[index];
      if (!run || index === entry.runs.length - 1) break;
      if (run.delivery === "delivered" || run.delivery === "consumed") {
        entry.runs.splice(index, 1);
      } else {
        index++;
      }
    }
    return entry.runs.length + keepSlots <= MAX_RUNS_PER_CHILD;
  };

  const beginRun = (entry: Entry, text: string) => {
    if (!pruneRunHistory(entry, 1)) return "full" as const;
    const runId = randomUUID();
    entry.snapshot.runId = runId;
    entry.activeRunToken = undefined;
    entry.expectedStart = true;
    entry.snapshot.status = "running";
    entry.snapshot.settledAt = undefined;
    entry.snapshot.errorText = undefined;
    entry.snapshot.finalText = "";
    entry.runs.push({
      runId,
      input: text,
      status: "running",
      startedAt: Date.now(),
      finalText: "",
      delivery: "none",
    });
    return checkpoint(entry) ? ("started" as const) : ("rejected" as const);
  };

  const pruneSettledTo = (limit: number) => {
    if (entries.size <= limit) return;
    const candidates = [...entries.values()]
      .filter(
        (entry) =>
          !hasActiveWork(entry) &&
          !entry.runs.some((run) => run.delivery === "pending") &&
          !waitInterest.has(entry.snapshot.id),
      )
      .sort((a, b) => {
        const aAcknowledged = a.runs.every(
          (run) => run.delivery === "delivered" || run.delivery === "consumed",
        );
        const bAcknowledged = b.runs.every(
          (run) => run.delivery === "delivered" || run.delivery === "consumed",
        );
        if (aAcknowledged !== bAcknowledged) return aAcknowledged ? -1 : 1;
        return (
          (a.snapshot.settledAt ?? a.snapshot.createdAt) -
          (b.snapshot.settledAt ?? b.snapshot.createdAt)
        );
      });
    for (const entry of candidates) {
      if (entries.size <= limit) break;
      entries.delete(entry.snapshot.id);
      track(cleanups, closeEntryScopeBounded(entry));
    }
  };

  const pruneSettled = () => pruneSettledTo(MAX_TRACKED);

  const settle = (entry: Entry, outcome: RunOutcome) => {
    if (!isCurrent(entry)) return;
    const s = entry.snapshot;
    entry.restarting = false;
    if (s.status !== "running") return;
    entry.activeRunToken = undefined;
    entry.expectedStart =
      entry.continuationReservations.length > 0 || s.queued.length > 0;
    s.settledAt = Date.now();
    switch (outcome._tag) {
      case "Completed":
        s.status = "done";
        s.errorText = undefined;
        s.finalText = outcome.finalText.slice(0, FINAL_TEXT_MAX_LENGTH);
        break;
      case "Failed":
        s.status = "error";
        s.errorText = bounded(outcome.errorText);
        // Never let a failed run report the previous run's successful output.
        s.finalText = (outcome.partialText ?? "").slice(
          0,
          FINAL_TEXT_MAX_LENGTH,
        );
        break;
      case "Interrupted":
        s.status = "error";
        s.errorText = "Run was aborted";
        s.finalText = (outcome.partialText ?? "").slice(
          0,
          FINAL_TEXT_MAX_LENGTH,
        );
        break;
    }
    s.liveAssistant = undefined;
    if (!s.resumable) track(cleanups, closeEntryScopeBounded(entry));
    entry.liveToolMap.clear();
    s.liveTools = [];
    const consumed = shuttingDown || (waitInterest.get(s.id) ?? 0) > 0;
    const run = latestRun(entry);
    if (run) {
      entry.runs[entry.runs.length - 1] = {
        ...run,
        status: s.status,
        settledAt: s.settledAt,
        finalText: s.finalText,
        errorText: s.errorText,
        delivery: consumed ? "consumed" : "pending",
      };
    }
    // Settlement and its delivery intent reach durable parent state before
    // any follow-up message or btw result is attempted.
    if (!checkpoint(entry)) {
      const rejectedRun = latestRun(entry);
      if (rejectedRun?.delivery === "pending") {
        entry.runs[entry.runs.length - 1] = {
          ...rejectedRun,
          delivery: "consumed",
        };
      }
      rejectLaterCheckpoint(entry, "run settlement");
      return;
    }
    notify(s.id);
    try {
      if (!disposed && !shuttingDown) {
        onSettled?.(
          {
            ...s,
            parentLeafId: entry.task.parentLeafId ?? null,
          },
          consumed,
        );
      }
    } catch {
      // The parent session may be unavailable; settlement stays durable.
    }
    pruneSettled();
  };

  const drainReservations = (
    entry: Entry,
    errorText: string,
    status: "error" | "interrupted" = "error",
    persist = true,
  ) => {
    if (!isCurrent(entry) || entry.continuationReservations.length === 0) return;
    const settledAt = Date.now();
    const reservations = entry.continuationReservations.splice(0);
    for (const reservation of reservations) {
      const runId = randomUUID();
      entry.runs.push({
        runId,
        input: reservation.text,
        status,
        startedAt: settledAt,
        settledAt,
        finalText: "",
        errorText: bounded(errorText),
        delivery: "consumed",
      });
      entry.snapshot.runId = runId;
    }
    entry.snapshot.status = status;
    entry.snapshot.settledAt = settledAt;
    entry.snapshot.errorText = bounded(errorText);
    entry.snapshot.finalText = "";
    entry.snapshot.liveAssistant = undefined;
    entry.snapshot.queued = [];
    entry.restarting = false;
    entry.expectedStart = false;
    if (persist) checkpoint(entry);
    notify(entry.snapshot.id);
  };

  const rejectLaterCheckpoint = (entry: Entry, phase: string) => {
    if (!isCurrent(entry)) return;
    const message = `The active parent branch rejected the ${phase} checkpoint.`;
    entry.snapshot.resumable = false;
    entry.snapshot.restoreError = message;
    entry.snapshot.errorText = message;
    entry.snapshot.queued = [];
    entry.restarting = false;
    entry.expectedStart = false;
    drainReservations(entry, message);
    track(cleanups, closeEntryScopeBounded(entry));
    notify(entry.snapshot.id);
  };

  const foldEvent = (entry: Entry, event: SubagentEvent) => {
    if (!isCurrent(entry)) return;
    const s = entry.snapshot;
    switch (event._tag) {
      case "RunStarted":
        if (entry.activeRunToken !== undefined) {
          if (entry.activeRunToken !== event.runToken) return;
        } else if (!entry.expectedStart) {
          return;
        }
        entry.restarting = false;
        if (s.status !== "running") {
          const begun = beginRun(entry, event.input);
          if (begun === "full") {
            s.errorText = `Subagent run history is full (${MAX_RUNS_PER_CHILD} undelivered runs).`;
            break;
          }
          entry.continuationReservations.shift();
          if (begun === "rejected") {
            entry.activeRunToken = event.runToken;
            entry.expectedStart = false;
            settle(entry, {
              _tag: "Failed",
              errorText: "The active parent branch rejected the run-start checkpoint.",
            });
            return;
          }
        }
        entry.activeRunToken = event.runToken;
        entry.expectedStart = false;
        s.status = "running";
        s.settledAt = undefined;
        s.errorText = undefined;
        break;
      case "RunSettled":
        if (entry.activeRunToken !== event.runToken) return;
        settle(entry, event.outcome);
        return; // settle() already notified
      case "UserMessage":
        appendTranscript(s, {
          kind: "user",
          text: boundedTranscriptText(event.text),
        });
        break;
      case "AssistantDelta": {
        const live = s.liveAssistant ?? { text: "", thinking: "" };
        s.liveAssistant =
          event.kind === "text"
            ? {
                ...live,
                text: (live.text + event.delta).slice(
                  -LIVE_ASSISTANT_MAX_LENGTH,
                ),
              }
            : {
                ...live,
                thinking: (live.thinking + event.delta).slice(
                  -LIVE_ASSISTANT_MAX_LENGTH,
                ),
              };
        break;
      }
      case "AssistantMessage":
        appendTranscript(s, {
          kind: "assistant",
          parts: event.parts.map((part) =>
            part.type === "toolCall"
              ? {
                  ...part,
                  argsPreview: part.argsPreview
                    ? boundedTranscriptText(part.argsPreview)
                    : undefined,
                }
              : { ...part, text: boundedTranscriptText(part.text) },
          ),
        });
        s.liveAssistant = undefined;
        s.turns++;
        break;
      case "ToolStart":
        entry.liveToolMap.set(event.toolId, {
          toolId: event.toolId,
          name: event.name,
          argsPreview: event.argsPreview
            ? boundedTranscriptText(event.argsPreview)
            : undefined,
        });
        s.liveTools = [...entry.liveToolMap.values()];
        break;
      case "ToolUpdate": {
        const current = entry.liveToolMap.get(event.toolId);
        if (current) {
          entry.liveToolMap.set(event.toolId, {
            ...current,
            outputPreview: event.outputPreview
              ? boundedTranscriptText(event.outputPreview)
              : current.outputPreview,
          });
          s.liveTools = [...entry.liveToolMap.values()];
        }
        break;
      }
      case "ToolEnd":
        entry.liveToolMap.delete(event.toolId);
        s.liveTools = [...entry.liveToolMap.values()];
        appendTranscript(s, {
          kind: "toolResult",
          toolId: event.toolId,
          name: event.name,
          isError: event.isError,
          outputPreview: event.outputPreview
            ? boundedTranscriptText(event.outputPreview)
            : undefined,
        });
        break;
      case "QueueChanged":
        s.queued = event.queued;
        if (event.queued.length > 0) entry.expectedStart = true;
        break;
      case "UsageChanged":
        s.usage = {
          tokens: event.tokens ?? s.usage.tokens,
          contextWindow: event.contextWindow ?? s.usage.contextWindow,
        };
        break;
      case "MetaChanged":
        s.meta = { ...s.meta, ...event.meta };
        break;
      case "BackendError":
        s.errorText = bounded(event.message);
        break;
      case "ResumeUnavailable": {
        const message = bounded(event.message);
        s.resumable = false;
        s.restoreError = message;
        s.errorText = message;
        if (s.status === "running") {
          settle(entry, {
            _tag: "Failed",
            errorText: message,
            partialText: s.liveAssistant?.text || s.finalText || undefined,
          });
        }
        drainReservations(entry, message);
        s.queued = [];
        entry.restarting = false;
        checkpoint(entry);
        track(cleanups, closeEntryScopeBounded(entry));
        return;
      }
    }
    if (
      event._tag === "RunStarted" ||
      event._tag === "AssistantMessage" ||
      event._tag === "MetaChanged"
    ) {
      if (!checkpoint(entry)) {
        if (s.status === "running") {
          settle(entry, {
            _tag: "Failed",
            errorText: "The active parent branch rejected a subagent checkpoint.",
            partialText: s.liveAssistant?.text || s.finalText || undefined,
          });
        } else {
          rejectLaterCheckpoint(entry, "subagent state");
        }
        return;
      }
    }
    notify(s.id);
  };

  const startPump = (entry: Entry, session: SubagentSession, scope: Scope.Closeable) =>
    Effect.gen(function* () {
      const expectedGeneration = entry.generation;
      const expectedSessionGeneration = entry.sessionGeneration;
      const ownsSession = () =>
        isCurrent(entry, expectedGeneration) &&
        entry.sessionGeneration === expectedSessionGeneration &&
        entry.session === session &&
        entry.scope === scope;
      const pump = Stream.runForEach(session.events, (event) =>
        Effect.sync(() => {
          if (ownsSession()) foldEvent(entry, event);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (!ownsSession() || preparing) return;
            const message = "Backend event stream ended unexpectedly";
            entry.snapshot.resumable = false;
            entry.snapshot.restoreError = message;
            entry.snapshot.queued = [];
            entry.restarting = false;
            if (entry.snapshot.status === "running") {
              settle(entry, { _tag: "Failed", errorText: message });
            }
            drainReservations(entry, message);
            entry.snapshot.errorText = message;
            checkpoint(entry);
            notify(entry.snapshot.id);
            track(cleanups, closeEntryScopeBounded(entry));
          }),
        ),
      );
      const fiber = yield* Scope.provide(Effect.forkScoped(pump), scope);
      if (ownsSession()) entry.pump = fiber;
    });

  const spawn = (backendName: BackendName, task: SpawnTask) =>
    Effect.gen(function* () {
      const spawnGeneration = yield* Effect.suspend(
        (): Effect.Effect<number, SpawnError | ConcurrencyLimitError> => {
          if (disposed || preparing || shuttingDown) {
            return new SpawnError({
              message: "Subagent manager is changing parent sessions.",
            });
          }
          if (runningCount() + runningReserved >= MAX_RUNNING) {
            return new ConcurrencyLimitError({
              message: `Max ${MAX_RUNNING} subagents can run concurrently. Wait for one to finish before spawning another.`,
            });
          }
          pruneSettledTo(MAX_TRACKED - trackedReserved - 1);
          if (entries.size + trackedReserved >= MAX_TRACKED) {
            return new SpawnError({
              message: `Subagent registry is at capacity (${MAX_TRACKED}); pending results must be consumed or acknowledged before spawning another.`,
            });
          }
          runningReserved++;
          trackedReserved++;
          return Effect.succeed(generation);
        },
      );

      const changed = () =>
        disposed || preparing || generation !== spawnGeneration;
      let acquiredScope: Scope.Closeable | undefined;
      let retainedScope = false;
      let reservationHeld = true;
      const doSpawn = Effect.gen(function* () {
        const backend: SubagentBackend | undefined = registry.get(backendName);
        if (!backend) {
          return yield* new BackendUnavailableError({
            message: `Unknown backend "${backendName}".`,
          });
        }
        const available = yield* backend.available;
        if (changed()) {
          return yield* new SpawnError({
            message: "Subagent manager changed parent sessions while spawning.",
          });
        }
        if (!available) {
          return yield* new BackendUnavailableError({
            message: `Backend "${backendName}" is not available on this machine (binary/SDK/credentials missing).`,
          });
        }

        const scope = yield* Scope.make();
        acquiredScope = scope;
        const session = yield* Scope.provide(backend.spawn(task), scope).pipe(
          Effect.onError(() => closeScopeBounded(scope)),
        );
        if (changed()) {
          yield* closeScopeBounded(scope);
          return yield* new SpawnError({
            message: "Subagent manager changed parent sessions while spawning.",
          });
        }
        const meta = yield* session.meta.pipe(
          Effect.onError(() => closeScopeBounded(scope)),
        );
        if (changed()) {
          yield* closeScopeBounded(scope);
          return yield* new SpawnError({
            message: "Subagent manager changed parent sessions while spawning.",
          });
        }

        const origin = task.origin ?? "model";
        const id =
          origin === "btw" ? `btw-${++btwCounter}` : `sa-${++modelCounter}`;
        const createdAt = Date.now();
        const runId = randomUUID();
        const instanceId = randomUUID();
        const entry: Entry = {
          snapshot: {
            id,
            instanceId,
            runId,
            origin,
            backend: backendName,
            title: task.title,
            prompt: task.prompt,
            cwd: task.cwd,
            status: "running",
            createdAt,
            meta,
            usage: { contextWindow: meta.contextWindow },
            transcript: [],
            liveTools: [],
            queued: [],
            finalText: "",
            turns: 0,
            resumable: true,
          },
          task,
          runs: [
            {
              runId,
              input: task.prompt,
              status: "running",
              startedAt: createdAt,
              finalText: "",
              delivery: "none",
            },
          ],
          session,
          scope,
          generation: spawnGeneration,
          sessionGeneration: 1,
          activeRunToken: undefined,
          expectedStart: true,
          attachedTrust: resolveTrust(task.parent, task.cwd),
          accepting: 0,
          lifecycleEpoch: 0,
          continuationReservations: [],
          liveToolMap: new Map(),
        };
        runningReserved--;
        trackedReserved--;
        reservationHeld = false;
        entries.set(id, entry);
        if (!checkpoint(entry)) {
          entries.delete(id);
          yield* closeEntryScopeBounded(entry);
          return yield* new SpawnError({
            message: "The active parent branch rejected the initial subagent checkpoint.",
          });
        }
        yield* startPump(entry, session, scope).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (entries.get(id) === entry) entries.delete(id);
            }).pipe(Effect.andThen(closeEntriesBounded([entry]))),
          ),
        );
        if (!isCurrent(entry, spawnGeneration)) {
          yield* closeEntriesBounded([entry]);
          return yield* new SpawnError({
            message: "Subagent manager changed parent sessions while spawning.",
          });
        }
        retainedScope = true;
        notify(id);
        return entry.snapshot as SubagentSnapshot;
      });

      return yield* doSpawn.pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            acquiredScope && !retainedScope
              ? closeScopeBounded(acquiredScope)
              : Effect.void,
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (reservationHeld) {
              runningReserved--;
              trackedReserved--;
            }
            notify();
          }),
        ),
      );
    });

  const waitFor = (
    ids: ReadonlyArray<string>,
    onPending?: (pending: string[]) => void,
  ) =>
    Effect.suspend(() => {
      const unique = [...new Set(ids)];
      const waitGeneration = generation;
      addInterest(unique);
      const loop = Effect.gen(function* () {
        while (true) {
          if (generation !== waitGeneration) {
            return yield* new SendError({
              message: "The parent branch changed while waiting for subagents.",
            });
          }
          const pending = unique.filter((id) => {
            const entry = entries.get(id);
            return (
              (entry !== undefined && hasActiveWork(entry))
            );
          });
          if (pending.length === 0) return;
          onPending?.(pending);
          yield* nextChange;
        }
      });
      return loop.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            releaseInterest(unique);
            pruneSettled();
          }),
        ),
      );
    });

  /** Interrupt active or queued work, then request bounded cooperative cleanup. */
  const abortEntry = (entry: Entry) =>
    Effect.gen(function* () {
      const abortGeneration = entry.generation;
      if (!isCurrent(entry, abortGeneration) || !hasActiveWork(entry)) return;
      entry.lifecycleEpoch++;
      entry.accepting = 0;
      entry.attaching = false;
      entry.expectedStart = false;
      const session = entry.session;
      if (!session) {
        yield* Effect.sync(() => {
          entry.snapshot.queued = [];
          entry.restarting = false;
          if (entry.snapshot.status === "running") {
            settle(entry, {
              _tag: "Interrupted",
              partialText:
                entry.snapshot.liveAssistant?.text ||
                entry.snapshot.finalText ||
                undefined,
            });
          }
          drainReservations(entry, "Run was cancelled before the reserved turn started", "interrupted");
          notify(entry.snapshot.id);
        });
        yield* closeEntryScopeBounded(entry);
        return;
      }
      const graceful = yield* session.interrupt.pipe(
        Effect.timeout(STOP_TIMEOUT_MS),
        Effect.result,
      );
      if (!isCurrent(entry, abortGeneration)) return;
      yield* Effect.sync(() => {
        entry.snapshot.queued = [];
        entry.restarting = false;
        entry.expectedStart = false;
        if (entry.snapshot.status === "running") {
          settle(entry, { _tag: "Interrupted" });
        }
        drainReservations(entry, "Run was cancelled before the reserved turn started", "interrupted");
        checkpoint(entry);
        notify(entry.snapshot.id);
      });
      if (Result.isFailure(graceful)) {
        entry.snapshot.errorText =
          "Abort deadline exceeded; cooperative session cleanup was requested";
        notify(entry.snapshot.id);
      }
      yield* closeEntryScopeBounded(entry);
    });

  const cancel = (ids: ReadonlyArray<string>) =>
    Effect.suspend(() => {
      const unique = [...new Set(ids)];
      const cancelGeneration = generation;
      const running = unique
        .map((id) => entries.get(id))
        .filter((entry): entry is Entry => entry !== undefined && hasActiveWork(entry));
      const runningIds = running.map((entry) => entry.snapshot.id);
      // Mark consumed before interrupting so cancellation does not also
      // enqueue duplicate automatic result messages into the parent.
      addInterest(runningIds);
      const work = Effect.gen(function* () {
        yield* Effect.forEach(running, abortEntry, {
          concurrency: "unbounded",
        });
        while (running.some(hasActiveWork)) {
          if (generation !== cancelGeneration) {
            return yield* new SendError({
              message: "The parent branch changed while cancelling subagents.",
            });
          }
          yield* nextChange;
        }
        if (generation !== cancelGeneration) {
          return yield* new SendError({
            message: "The parent branch changed while cancelling subagents.",
          });
        }
        yield* consume(unique);
      });
      return work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            releaseInterest(runningIds);
            pruneSettled();
          }),
        ),
        Effect.map((): ReadonlyArray<CancelResult> =>
          unique.map((id) => {
            const snapshot = entries.get(id)?.snapshot;
            return {
              id,
              title: snapshot?.title ?? "?",
              status: snapshot?.status ?? "error",
              cancelled: runningIds.includes(id),
            };
          }),
        ),
      );
    });

  const restoreTask = (entry: Entry): RestoreTask => ({
    ...entry.task,
    meta: entry.snapshot.meta,
  });

  const attach = (
    entry: Entry,
    expectedEpoch: number,
  ): Effect.Effect<void, SendError> =>
    Effect.gen(function* () {
      if (
        !isCurrent(entry) ||
        entry.lifecycleEpoch !== expectedEpoch ||
        preparing ||
        shuttingDown
      ) {
        return yield* new SendError({
          message: `Subagent "${entry.snapshot.id}" is no longer attached to this parent branch.`,
        });
      }
      if (!entry.snapshot.resumable) {
        return yield* new SendError({
          message:
            entry.snapshot.restoreError ??
            `Subagent "${entry.snapshot.id}" cannot be resumed.`,
        });
      }
      if (entry.session) return;
      if (entry.attaching) {
        while (
          entry.attaching &&
          isCurrent(entry) &&
          entry.lifecycleEpoch === expectedEpoch
        ) {
          yield* nextChange;
        }
        if (!entry.snapshot.resumable) {
          return yield* new SendError({
            message:
              entry.snapshot.restoreError ??
              `Subagent "${entry.snapshot.id}" cannot be resumed.`,
          });
        }
        if (
          entry.session &&
          isCurrent(entry) &&
          entry.lifecycleEpoch === expectedEpoch
        ) {
          return;
        }
        return yield* new SendError({
          message:
            entry.snapshot.restoreError ??
            `Subagent "${entry.snapshot.id}" could not be restored.`,
        });
      }

      const backend = registry.get(entry.snapshot.backend);
      const restore = backend?.restore;
      if (!restore) {
        const message = `Backend "${entry.snapshot.backend}" does not support restoring native sessions.`;
        entry.snapshot.resumable = false;
        entry.snapshot.restoreError = message;
        entry.snapshot.errorText = message;
        checkpoint(entry);
        notify(entry.snapshot.id);
        return yield* new SendError({ message });
      }

      entry.attaching = true;
      const attachGeneration = entry.generation;
      const scope = yield* Scope.make();
      // Reconcile must own and close a restore even before native hydration ends.
      entry.scope = scope;
      entry.sessionGeneration++;
      let attached = false;
      const work = Effect.gen(function* () {
        const trusted = currentTrust(entry);
        entry.task = {
          ...entry.task,
          parent: { ...entry.task.parent, projectTrusted: trusted },
        };
        const session = yield* Scope.provide(
          restore(restoreTask(entry)),
          scope,
        );
        if (!isCurrent(entry, attachGeneration) || preparing) {
          return yield* new SendError({
            message: "Subagent manager changed parent branches while restoring.",
          });
        }
        const meta = yield* session.meta;
        if (!isCurrent(entry, attachGeneration) || preparing) {
          return yield* new SendError({
            message: "Subagent manager changed parent branches while restoring.",
          });
        }
        const history = session.history ? yield* session.history : undefined;
        if (
          !isCurrent(entry, attachGeneration) ||
          entry.lifecycleEpoch !== expectedEpoch ||
          preparing
        ) {
          return yield* new SendError({
            message: "Subagent manager changed parent branches while restoring.",
          });
        }
        if (currentTrust(entry) !== trusted) {
          return yield* new SendError({
            message: "Project trust changed while restoring the subagent; retry under current trust.",
          });
        }
        entry.session = session;
        entry.scope = scope;
        entry.attachedTrust = trusted;
        entry.snapshot.meta = meta;
        entry.snapshot.resumable = true;
        entry.snapshot.restoreError = undefined;
        entry.snapshot.errorText = latestRun(entry)?.errorText;
        if (history) entry.snapshot.transcript = boundedHistory(history);
        yield* startPump(entry, session, scope);
        if (
          !isCurrent(entry, attachGeneration) ||
          entry.lifecycleEpoch !== expectedEpoch ||
          preparing
        ) {
          return yield* new SendError({
            message: "Subagent manager changed parent branches while restoring.",
          });
        }
        checkpoint(entry);
        attached = true;
      });
      return yield* work.pipe(
        Effect.matchEffect({
          onFailure: (error) =>
            Effect.sync(() => {
              if (
                !isCurrent(entry, attachGeneration) ||
                entry.lifecycleEpoch !== expectedEpoch
              ) {
                return;
              }
              const message = bounded(error.message);
              if (!message.startsWith("Project trust changed while restoring")) {
                entry.snapshot.resumable = false;
                entry.snapshot.restoreError = message;
                entry.snapshot.errorText = message;
                checkpoint(entry);
              }
            }).pipe(Effect.andThen(Effect.fail(error))),
          onSuccess: () => Effect.void,
        }),
        Effect.ensuring(
          Effect.gen(function* () {
            if (!attached) {
              yield* closeScopeBounded(scope);
              if (entry.scope === scope) {
                entry.scope = undefined;
                entry.session = undefined;
                entry.pump = undefined;
              }
            }
            if (
              isCurrent(entry, attachGeneration) &&
              entry.lifecycleEpoch === expectedEpoch
            ) {
              entry.attaching = false;
            }
            notify(entry.snapshot.id);
          }),
        ),
      );
    });

  const sendThroughScope = (
    entry: Entry,
    effect: Effect.Effect<void, SendError>,
    expectedEpoch: number,
  ) =>
    Effect.gen(function* () {
      const scope = entry.scope;
      if (!scope || entry.lifecycleEpoch !== expectedEpoch) {
        return yield* new SendError({
          message: `Subagent "${entry.snapshot.id}" was cancelled before send.`,
        });
      }
      const fiber = yield* Scope.provide(Effect.forkScoped(effect), scope);
      yield* Fiber.join(fiber);
      if (!isCurrent(entry) || entry.lifecycleEpoch !== expectedEpoch) {
        return yield* new SendError({
          message: `Subagent "${entry.snapshot.id}" was cancelled during send.`,
        });
      }
    });

  const sendUnserialized = (id: string, text: string) => {
    let accepted: { entry: Entry; epoch: number } | undefined;
    return Effect.gen(function* () {
      const entry = entries.get(id);
      if (!entry || disposed || preparing || shuttingDown) {
        return yield* new SendError({
          message: `Subagent "${id}" is no longer attached to this parent branch.`,
        });
      }
      const operationEpoch = entry.lifecycleEpoch;
      entry.accepting++;
      accepted = { entry, epoch: operationEpoch };
      notify(id);
      const trusted = currentTrust(entry);
      if (entry.session && entry.attachedTrust !== trusted) {
        entry.snapshot.queued = [];
        entry.restarting = false;
        if (entry.snapshot.status === "running") {
          settle(entry, {
            _tag: "Interrupted",
            partialText:
              entry.snapshot.liveAssistant?.text ||
              entry.snapshot.finalText ||
              undefined,
          });
        }
        drainReservations(
          entry,
          "Run was cancelled because project trust changed",
          "interrupted",
        );
        yield* closeEntryScopeBounded(entry);
        entry.task = {
          ...entry.task,
          parent: { ...entry.task.parent, projectTrusted: trusted },
        };
      }
      yield* attach(entry, operationEpoch);
      if (
        !isCurrent(entry) ||
        entry.lifecycleEpoch !== operationEpoch ||
        preparing ||
        shuttingDown ||
        !entry.snapshot.resumable
      ) {
        return yield* new SendError({
          message:
            entry.snapshot.restoreError ??
            `Subagent "${id}" is no longer available.`,
        });
      }
      const session = entry.session;
      if (!session) {
        return yield* new SendError({ message: `Subagent "${id}" could not be restored.` });
      }
      if (entry.attachedTrust !== currentTrust(entry)) {
        yield* closeEntryScopeBounded(entry);
        return yield* new SendError({
          message: "Project trust changed before the native send; retry under current trust.",
        });
      }
      const backend = registry.get(entry.snapshot.backend);
      if (
        entry.snapshot.status === "running" &&
        backend?.capabilities.steering === true
      ) {
        return yield* sendThroughScope(
          entry,
          session.send(text),
          operationEpoch,
        );
      }
      if (
        entry.snapshot.status === "running" ||
        entry.restarting === true ||
        entry.snapshot.queued.length > 0 ||
        entry.continuationReservations.length > 0
      ) {
        if (!pruneRunHistory(entry, entry.continuationReservations.length + 1)) {
          return yield* new SendError({
            message: `Subagent "${id}" has ${MAX_RUNS_PER_CHILD} undelivered runs; acknowledge or consume a result before continuing.`,
          });
        }
        const reservation = { text } satisfies ContinuationReservation;
        entry.continuationReservations.push(reservation);
        entry.expectedStart = true;
        return yield* sendThroughScope(
          entry,
          session.send(text),
          operationEpoch,
        ).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (!isCurrent(entry)) return;
              const index = entry.continuationReservations.indexOf(reservation);
              if (index >= 0) entry.continuationReservations.splice(index, 1);
              if (
                entry.activeRunToken === undefined &&
                entry.continuationReservations.length === 0 &&
                entry.snapshot.queued.length === 0
              ) {
                entry.expectedStart = false;
              }
            }),
          ),
        );
      }
      if (runningCount() - 1 + runningReserved >= MAX_RUNNING) {
        return yield* new SendError({
          message: `Max ${MAX_RUNNING} subagents can run concurrently; restarting "${id}" would exceed that.`,
        });
      }
      entry.restarting = true;
      const previous = latestRun(entry);
      const previousState = {
        runId: entry.snapshot.runId,
        status: entry.snapshot.status,
        settledAt: entry.snapshot.settledAt,
        errorText: entry.snapshot.errorText,
        finalText: entry.snapshot.finalText,
      };
      const begun = beginRun(entry, text);
      if (begun !== "started") {
        entry.restarting = false;
        if (begun === "rejected") {
          entry.runs.pop();
          Object.assign(entry.snapshot, previousState);
          if (previous) entry.snapshot.runId = previous.runId;
          rejectLaterCheckpoint(entry, "run-start");
          return yield* new SendError({
            message: "The active parent branch rejected the run-start checkpoint.",
          });
        }
        return yield* new SendError({
          message: `Subagent "${id}" has ${MAX_RUNS_PER_CHILD} undelivered runs; acknowledge or consume a result before continuing.`,
        });
      }
      return yield* sendThroughScope(
        entry,
        session.send(text),
        operationEpoch,
      ).pipe(
        Effect.onError(() =>
          Effect.sync(() => {
            if (!isCurrent(entry) || entry.lifecycleEpoch !== operationEpoch) return;
            entry.runs.pop();
            Object.assign(entry.snapshot, previousState);
            if (previous) entry.snapshot.runId = previous.runId;
            entry.restarting = false;
            entry.expectedStart = false;
            checkpoint(entry);
          }),
        ),
      );
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!accepted) return;
          const { entry, epoch } = accepted;
          if (entry.lifecycleEpoch === epoch && entry.accepting > 0) {
            entry.accepting--;
          }
          notify(entry.snapshot.id);
        }),
      ),
    );
  };

  const send = (id: string, text: string) => sendUnserialized(id, text);

  const consume = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      for (const id of new Set(ids)) {
        const entry = entries.get(id);
        if (!entry) continue;
        const run = latestRun(entry);
        if (!run || run.delivery !== "pending") continue;
        entry.runs[entry.runs.length - 1] = { ...run, delivery: "consumed" };
        if (!checkpoint(entry)) {
          entry.runs[entry.runs.length - 1] = run;
          return yield* new SendError({
            message: `The active parent branch rejected consumption of subagent "${id}".`,
          });
        }
      }
      pruneSettled();
    });

  const makeRestoredEntry = (
    child: PersistedChild,
    parent: SpawnTask["parent"],
    entryGeneration: number,
  ): Entry => {
    const runs = child.runs.map((run) => ({ ...run }));
    const latest = runs.at(-1)!;
    if (latest.status === "running") {
      const settledAt = Date.now();
      runs[runs.length - 1] = {
        ...latest,
        status: "interrupted",
        settledAt,
        errorText: "Run was interrupted when the parent session stopped",
        delivery: "consumed",
      };
    }
    const restored = runs.at(-1)!;
    return {
      snapshot: {
        id: child.id,
        instanceId: child.instanceId,
        runId: restored.runId,
        origin: child.origin,
        backend: child.backend,
        title: child.title,
        prompt: child.prompt,
        cwd: child.cwd,
        status: restored.status,
        createdAt: child.createdAt,
        settledAt: restored.settledAt,
        errorText: restored.errorText,
        meta: { ...child.meta },
        usage: { ...child.usage },
        transcript: [...child.transcript],
        liveTools: [],
        queued: [],
        finalText: restored.finalText,
        turns: child.turns,
        resumable: child.resumable,
        restoreError: child.restoreError,
      },
      task: {
        origin: child.origin,
        parentLeafId: child.parentLeafId,
        prompt: child.prompt,
        title: child.title,
        cwd: child.cwd,
        model: child.requestedModel,
        reasoningEffort: child.reasoningEffort,
        permissionMode: resolvePermissionMode(child.permissionMode),
        parent: {
          ...parent,
          projectTrusted: resolveTrust(parent, child.cwd),
          inheritedModel: child.inheritedModel,
          inheritedThinkingLevel: child.inheritedThinkingLevel,
        },
      },
      runs,
      generation: entryGeneration,
      sessionGeneration: 0,
      expectedStart: false,
      accepting: 0,
      lifecycleEpoch: 0,
      continuationReservations: [],
      liveToolMap: new Map(),
    };
  };

  const inspectRestored = (entry: Entry) =>
    Effect.gen(function* () {
      const inspectGeneration = entry.generation;
      if (!isCurrent(entry, inspectGeneration) || !entry.snapshot.resumable) return;
      entry.task = {
        ...entry.task,
        parent: {
          ...entry.task.parent,
          projectTrusted: currentTrust(entry),
        },
      };
      const backend = registry.get(entry.snapshot.backend);
      if (!backend?.restore || !backend.inspectRestore) {
        const message = `Backend "${entry.snapshot.backend}" does not support restoring native sessions.`;
        entry.snapshot.resumable = false;
        entry.snapshot.restoreError = message;
        entry.snapshot.errorText = message;
        checkpoint(entry);
        return;
      }
      yield* backend.inspectRestore(restoreTask(entry)).pipe(
        Effect.match({
          onFailure: (error) => {
            if (!isCurrent(entry, inspectGeneration)) return;
            const message = bounded(error.message);
            entry.snapshot.resumable = false;
            entry.snapshot.restoreError = message;
            entry.snapshot.errorText = message;
            checkpoint(entry);
          },
          onSuccess: (inspection) => {
            if (!isCurrent(entry, inspectGeneration)) return;
            if (inspection.history?.length) {
              entry.snapshot.transcript = boundedHistory(inspection.history);
            }
            checkpoint(entry);
          },
        }),
      );
    });

  const retireEntry = (entry: Entry, message: string, persist = true) => {
    if (!isCurrent(entry)) return;
    entry.lifecycleEpoch++;
    entry.accepting = 0;
    entry.attaching = false;
    entry.expectedStart = false;
    if (entry.snapshot.status === "running") {
      const settledAt = Date.now();
      const partial =
        entry.snapshot.liveAssistant?.text || entry.snapshot.finalText || "";
      entry.snapshot.status = "interrupted";
      entry.snapshot.settledAt = settledAt;
      entry.snapshot.errorText = message;
      entry.snapshot.finalText = partial.slice(0, FINAL_TEXT_MAX_LENGTH);
      entry.snapshot.liveAssistant = undefined;
      entry.snapshot.liveTools = [];
      const run = latestRun(entry);
      if (run) {
        entry.runs[entry.runs.length - 1] = {
          ...run,
          status: "interrupted",
          settledAt,
          finalText: entry.snapshot.finalText,
          errorText: message,
          delivery: "consumed",
        };
      }
    }
    entry.snapshot.queued = [];
    drainReservations(entry, message, "interrupted", persist);
    if (persist) checkpoint(entry);
  };

  const reconcile = (
    projection: PersistenceProjection,
    parent: SpawnTask["parent"],
  ) =>
    lifecycle.withPermit(
      Effect.suspend(() => {
        if (
          projection.children.length > MAX_TRACKED ||
          new Set(projection.children.map((child) => child.id)).size !==
            projection.children.length
        ) {
          return new SendError({
            message: `Parent branch projects more than ${MAX_TRACKED} uniquely addressable subagents.`,
          });
        }
        return Effect.gen(function* () {
          if (disposed) return;
          preparing = true;
          const previous = [...entries.values()];
          for (const entry of previous) {
            retireEntry(
              entry,
              "Run was interrupted when the parent branch changed",
              false,
            );
          }
          const reconcileGeneration = ++generation;
          yield* closeEntriesBounded(previous);
          if (disposed || generation !== reconcileGeneration) return;

          entries.clear();
          modelCounter = projection.modelCounter;
          btwCounter = projection.btwCounter;
          for (const child of projection.children) {
            if (generation !== reconcileGeneration) return;
            const entry = makeRestoredEntry(child, parent, reconcileGeneration);
            entries.set(child.id, entry);
            if (child.runs.at(-1)?.status === "running") checkpoint(entry);
          }
          yield* Effect.forEach([...entries.values()], inspectRestored, {
            concurrency: 4,
          });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (!disposed) {
                preparing = false;
                shuttingDown = false;
                notify();
              }
            }),
          ),
        );
      }),
    );

  const acknowledgeReceipts = (receipts: ReadonlySet<string>) =>
    Effect.sync(() => {
      for (const entry of entries.values()) {
        let changed = false;
        entry.runs = entry.runs.map((run) => {
          if (
            run.status === "running" ||
            !receipts.has(deliveryKey(entry.snapshot.instanceId, run.runId)) ||
            run.delivery === "delivered"
          ) {
            return run;
          }
          changed = true;
          return { ...run, delivery: "delivered" };
        });
        if (!changed) continue;
        pruneRunHistory(entry);
        checkpoint(entry);
      }
      pruneSettled();
    });

  const pendingResults = Effect.sync(() =>
    [...entries.values()].flatMap((entry) =>
      entry.runs.flatMap((run) => {
        if (
          run.delivery !== "pending" ||
          (run.status !== "done" && run.status !== "error")
        ) {
          return [];
        }
        return [
          {
            ...entry.snapshot,
            runId: run.runId,
            status: run.status,
            settledAt: run.settledAt,
            errorText: run.errorText,
            finalText: run.finalText,
            parentLeafId: entry.task.parentLeafId ?? null,
          } satisfies OwnedSubagentSnapshot,
        ];
      }),
    ),
  );

  const prepareLifecycleInner = Effect.gen(function* () {
    if (disposed || shuttingDown) return;
    preparing = true;
    shuttingDown = true;
    const all = [...entries.values()];
    for (const entry of all) {
      retireEntry(entry, "Run was interrupted when the parent session stopped");
    }
    generation++;
    yield* closeEntriesBounded(all);
    preparing = false;
    notify();
  });

  const prepareForLifecycle = lifecycle.withPermit(prepareLifecycleInner);

  const disposeAll = lifecycle.withPermit(
    Effect.gen(function* () {
      if (disposed) return;
      yield* prepareLifecycleInner;
      disposed = true;
      preparing = true;
      generation++;
      yield* Effect.forEach(
        [...commands],
        (fiber) => Fiber.interrupt(fiber).pipe(Effect.ignore),
        { concurrency: "unbounded" },
      );
      const all = [...entries.values()];
      entries.clear();
      yield* closeEntriesBounded(all);
      // Detached cleanup effects already carry the cooperative close deadline.
      yield* Effect.forEach(
        [...cleanups],
        (fiber) => Fiber.await(fiber).pipe(Effect.ignore),
        { concurrency: "unbounded" },
      ).pipe(Effect.ignore);
      yield* Effect.sync(() => notify());
    }),
  );

  const view: SubagentReadModel = {
    list: () => [...entries.values()].map((entry) => entry.snapshot),
    get: (id) => entries.get(id)?.snapshot,
    size: () => entries.size,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeTo: (id, listener) => {
      let set = idListeners.get(id);
      if (!set) {
        set = new Set();
        idListeners.set(id, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) idListeners.delete(id);
      };
    },
    requestSend: (id, text) => {
      track(commands, send(id, text).pipe(Effect.ignore));
    },
    requestAbort: (id) => {
      const entry = entries.get(id);
      if (!entry) return;
      // UI-initiated aborts are not "consumed": the failed result still
      // flows back to the parent as a follow-up message, matching v1.
      track(commands, abortEntry(entry).pipe(Effect.ignore));
    },
    setOnSettled: (hook) => {
      onSettled = hook;
    },
  };

  // Safety net: disposing the ManagedRuntime tears everything down even if
  // the extension forgot to call disposeAll explicitly.
  yield* Effect.addFinalizer(() => disposeAll);

  return SubagentManager.of({
    spawn,
    waitFor,
    cancel,
    send,
    consume,
    reconcile,
    pendingResults,
    acknowledgeReceipts,
    setPersistence: (hooks) =>
      Effect.sync(() => {
        persistence = hooks;
      }),
    prepareForLifecycle,
    get: (id) => Effect.sync(() => entries.get(id)?.snapshot),
    list: Effect.sync(() => [...entries.values()].map((e) => e.snapshot)),
    disposeAll,
    view,
  });
});

export const SubagentManagerLive: Layer.Layer<
  SubagentManager,
  never,
  BackendRegistry
> = Layer.effect(SubagentManager, makeManager);
