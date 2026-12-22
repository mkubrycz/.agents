import { randomUUID } from "node:crypto";
import type {
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const CUSTOM_TYPE = "model-relative-compaction";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_PATTERN = new RegExp(`^${UUID}$`);
const TAGGED_RESUME_PATTERN = new RegExp(
    `^\\[model-relative-compaction:${UUID}\\] Continue the interrupted tool-driven work\\.$`,
);

type PersistedEntry =
    | { v: 1; type: "threshold"; state: "armed" }
    | { v: 1; type: "threshold"; state: "latched"; cycleId: string }
    | { v: 1; type: "work"; episodeId: string; state: "active" | "complete" }
    | {
          v: 1;
          type: "cycle";
          cycleId: string;
          phase: "compacting" | "compacted" | "dispatched" | "resolved" | "delegated" | "failed";
      };

type Latch = "armed" | "latched";
type CyclePhase = "pending" | Extract<PersistedEntry, { type: "cycle" }>["phase"];

type BranchCycle = {
    cycleId: string;
    phase: CyclePhase;
    compactingEntryIndex?: number;
};

type BranchState = {
    latch: Latch;
    work: { state: "active" | "complete"; episodeId?: string };
    cycles: Map<string, BranchCycle>;
};

type AbortRequest = { cycleId: string; expectedTurnIndex: number };

type Usage = { tokens: number | null; contextWindow: number } | undefined;

const hasOwn = (value: object, key: string) =>
    Object.prototype.hasOwnProperty.call(value, key);

function record(value: unknown): Record<string, unknown> | undefined {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null
        ? (value as Record<string, unknown>)
        : undefined;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const actual = Object.keys(value);
    return actual.length === keys.length && keys.every((key) => hasOwn(value, key));
}

function isUuid(value: unknown): value is string {
    return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Accept only the complete, versioned persistence contract. */
function persistedEntry(value: unknown): PersistedEntry | undefined {
    const entry = record(value);
    if (!entry || entry.v !== 1 || typeof entry.type !== "string") {
        return;
    }
    if (
        entry.type === "threshold" &&
        entry.state === "armed" &&
        hasExactKeys(entry, ["v", "type", "state"])
    ) {
        return { v: 1, type: "threshold", state: "armed" };
    }
    if (
        entry.type === "threshold" &&
        entry.state === "latched" &&
        isUuid(entry.cycleId) &&
        hasExactKeys(entry, ["v", "type", "state", "cycleId"])
    ) {
        return { v: 1, type: "threshold", state: "latched", cycleId: entry.cycleId };
    }
    if (
        entry.type === "work" &&
        isUuid(entry.episodeId) &&
        (entry.state === "active" || entry.state === "complete") &&
        hasExactKeys(entry, ["v", "type", "episodeId", "state"])
    ) {
        return { v: 1, type: "work", episodeId: entry.episodeId, state: entry.state };
    }
    if (
        entry.type === "cycle" &&
        isUuid(entry.cycleId) &&
        (entry.phase === "compacting" ||
            entry.phase === "compacted" ||
            entry.phase === "dispatched" ||
            entry.phase === "resolved" ||
            entry.phase === "delegated" ||
            entry.phase === "failed") &&
        hasExactKeys(entry, ["v", "type", "cycleId", "phase"])
    ) {
        return { v: 1, type: "cycle", cycleId: entry.cycleId, phase: entry.phase };
    }
}

function initialBranchState(): BranchState {
    return {
        latch: "armed",
        work: { state: "complete" },
        cycles: new Map(),
    };
}

function applyPersistedEntry(state: BranchState, entry: PersistedEntry, index: number): void {
    if (entry.type === "threshold") {
        state.latch = entry.state;
        if (entry.state === "latched" && !state.cycles.has(entry.cycleId)) {
            state.cycles.set(entry.cycleId, { cycleId: entry.cycleId, phase: "pending" });
        }
        return;
    }
    if (entry.type === "work") {
        state.work = { state: entry.state, episodeId: entry.episodeId };
        return;
    }
    const cycle = state.cycles.get(entry.cycleId);
    if (!cycle || !allowsTransition(cycle.phase, entry.phase)) {
        return;
    }
    cycle.phase = entry.phase;
    if (entry.phase === "compacting") {
        cycle.compactingEntryIndex = index;
    }
}

/** Rebuild selected-branch state oldest to newest, ignoring malformed, orphan, and illegal records. */
function reconstructBranch(entries: readonly unknown[]): BranchState {
    const state = initialBranchState();
    entries.forEach((rawEntry, index) => {
        const sessionEntry = record(rawEntry);
        if (
            !sessionEntry ||
            sessionEntry.type !== "custom" ||
            sessionEntry.customType !== CUSTOM_TYPE
        ) {
            return;
        }
        const entry = persistedEntry(sessionEntry.data);
        if (entry) {
            applyPersistedEntry(state, entry, index);
        }
    });
    return state;
}

function terminal(phase: CyclePhase): boolean {
    return (
        phase === "dispatched" ||
        phase === "resolved" ||
        phase === "delegated" ||
        phase === "failed"
    );
}

function latestUnresolvedCycle(state: BranchState): BranchCycle | undefined {
    return Array.from(state.cycles.values()).findLast((cycle) => !terminal(cycle.phase));
}

/** A compaction after the marker settles a recovered in-progress cycle. */
function nativeCompactionAfter(
    entries: readonly unknown[],
    cycle: BranchCycle,
): boolean {
    return (
        cycle.compactingEntryIndex !== undefined &&
        entries
            .slice(cycle.compactingEntryIndex + 1)
            .some((entry) => record(entry)?.type === "compaction")
    );
}

function thresholdTransition(latch: Latch, usage: Usage): Latch | undefined {
    if (
        !usage ||
        typeof usage.tokens !== "number" ||
        !Number.isFinite(usage.tokens) ||
        !Number.isFinite(usage.contextWindow) ||
        usage.tokens <= 0 ||
        usage.contextWindow <= 0
    ) {
        return;
    }
    if (latch === "armed" && usage.tokens * 4 >= usage.contextWindow * 3) {
        return "latched";
    }
    if (latch === "latched" && usage.tokens * 10 <= usage.contextWindow * 7) {
        return "armed";
    }
}

function isTaggedResume(text: unknown): boolean {
    return typeof text === "string" && TAGGED_RESUME_PATTERN.test(text);
}

function isTaggedMessage(content: unknown): boolean {
    if (typeof content === "string") {
        return isTaggedResume(content);
    }
    if (!Array.isArray(content) || content.length !== 1) {
        return false;
    }
    const part = record(content[0]);
    return part?.type === "text" && isTaggedResume(part.text);
}

function allowsTransition(from: CyclePhase, to: Exclude<CyclePhase, "pending">): boolean {
    return (
        (from === "pending" &&
            (to === "compacting" || to === "compacted" || to === "delegated")) ||
        (from === "compacting" &&
            (to === "compacted" || to === "delegated" || to === "failed")) ||
        (from === "compacted" && (to === "dispatched" || to === "resolved"))
    );
}

export default function (pi: ExtensionAPI) {
    let terminatingTools = new Map<string, boolean>();
    let abortRequest: AbortRequest | undefined;
    let compactionInFlightCycleId: string | undefined;
    let disposed = false;

    const refresh = (ctx: ExtensionContext): BranchState =>
        reconstructBranch(ctx.sessionManager.getBranch());

    const persist = (entry: PersistedEntry): void => {
        pi.appendEntry(CUSTOM_TYPE, entry);
    };

    const completeActiveWork = (ctx: ExtensionContext): void => {
        const branch = refresh(ctx);
        if (branch.work.state === "active" && branch.work.episodeId) {
            persist({
                v: 1,
                type: "work",
                episodeId: branch.work.episodeId,
                state: "complete",
            });
        }
    };

    const activateWork = (ctx: ExtensionContext): void => {
        const branch = refresh(ctx);
        const episodeId =
            branch.work.state === "active" && branch.work.episodeId
                ? branch.work.episodeId
                : randomUUID();
        persist({ v: 1, type: "work", episodeId, state: "active" });
    };

    const transitionCycle = (
        ctx: ExtensionContext,
        cycleId: string,
        phase: Exclude<CyclePhase, "pending">,
    ): boolean => {
        const branch = refresh(ctx);
        const current = latestUnresolvedCycle(branch);
        if (
            !current ||
            current.cycleId !== cycleId ||
            !allowsTransition(current.phase, phase)
        ) {
            return false;
        }
        persist({ v: 1, type: "cycle", cycleId, phase });
        return true;
    };

    const evaluateThreshold = (ctx: ExtensionContext): string | undefined => {
        const branch = refresh(ctx);
        const transition = thresholdTransition(branch.latch, ctx.getContextUsage());
        if (transition === "latched") {
            const cycleId = latestUnresolvedCycle(branch)?.cycleId ?? randomUUID();
            persist({ v: 1, type: "threshold", state: "latched", cycleId });
            return cycleId;
        }
        if (transition === "armed") {
            persist({ v: 1, type: "threshold", state: "armed" });
        }
    };

    const dispatchOrResolve = (ctx: ExtensionContext, cycleId: string): void => {
        const branch = refresh(ctx);
        const current = latestUnresolvedCycle(branch);
        if (!current || current.cycleId !== cycleId || current.phase !== "compacted") {
            return;
        }
        if (branch.work.state !== "active") {
            transitionCycle(ctx, cycleId, "resolved");
            return;
        }
        if (ctx.hasPendingMessages()) {
            return;
        }
        if (transitionCycle(ctx, cycleId, "dispatched")) {
            pi.sendUserMessage(
                `[model-relative-compaction:${cycleId}] Continue the interrupted tool-driven work.`,
                { deliverAs: "followUp" },
            );
        }
    };

    const requestCompaction = (ctx: ExtensionContext, cycleId: string): void => {
        if (compactionInFlightCycleId === cycleId) {
            return;
        }
        compactionInFlightCycleId = cycleId;
        if (ctx.hasUI) {
            ctx.ui.notify("Compaction started", "info");
        }
        ctx.compact({
            onComplete: () => {
                if (disposed) {
                    return;
                }
                if (compactionInFlightCycleId === cycleId) {
                    compactionInFlightCycleId = undefined;
                }
                if (ctx.hasUI) {
                    ctx.ui.notify("Compaction completed", "info");
                }
                dispatchOrResolve(ctx, cycleId);
            },
            onError: (error) => {
                if (disposed) {
                    return;
                }
                if (compactionInFlightCycleId === cycleId) {
                    compactionInFlightCycleId = undefined;
                }
                if (ctx.hasUI) {
                    ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
                }
                transitionCycle(ctx, cycleId, "failed");
            },
        });
    };

    const reconcile = (ctx: ExtensionContext): void => {
        const entries = ctx.sessionManager.getBranch();
        const branch = refresh(ctx);
        if (!ctx.isIdle()) {
            return;
        }
        const cycle = latestUnresolvedCycle(branch);
        if (!cycle) {
            return;
        }
        if (cycle.phase === "compacting" && nativeCompactionAfter(entries, cycle)) {
            if (transitionCycle(ctx, cycle.cycleId, "compacted")) {
                dispatchOrResolve(ctx, cycle.cycleId);
            }
            return;
        }
        if (cycle.phase === "compacted") {
            dispatchOrResolve(ctx, cycle.cycleId);
            return;
        }
        if (cycle.phase === "pending" && !transitionCycle(ctx, cycle.cycleId, "compacting")) {
            return;
        }
        if (cycle.phase === "pending" || cycle.phase === "compacting") {
            requestCompaction(ctx, cycle.cycleId);
        }
    };

    const reconstructAndReconcile = (
        ctx: ExtensionContext,
        resetRuntime: boolean,
    ): void => {
        if (resetRuntime) {
            abortRequest = undefined;
            compactionInFlightCycleId = undefined;
        }
        evaluateThreshold(ctx);
        reconcile(ctx);
    };

    pi.on("session_shutdown", () => {
        disposed = true;
    });

    pi.on("session_start", (_event, ctx) => {
        reconstructAndReconcile(ctx, true);
    });

    pi.on("session_tree", (_event, ctx) => {
        reconstructAndReconcile(ctx, true);
    });

    pi.on("model_select", (_event, ctx) => {
        reconstructAndReconcile(ctx, false);
    });

    pi.on("turn_start", () => {
        terminatingTools = new Map();
    });

    pi.on("tool_execution_end", (event) => {
        const result = event.result;
        const explicit =
            result !== null &&
            (typeof result === "object" || typeof result === "function") &&
            hasOwn(result, "terminate");
        terminatingTools.set(event.toolCallId, explicit && result.terminate === true);
    });

    pi.on("input", (event, ctx) => {
        if (event.source === "extension" && isTaggedResume(event.text)) {
            return;
        }
        abortRequest = undefined;
        completeActiveWork(ctx);
    });

    pi.on("message_start", (event, ctx) => {
        const deliveredExternalIntent =
            (event.message.role === "user" && !isTaggedMessage(event.message.content)) ||
            (event.message.role === "custom" && event.message.customType !== CUSTOM_TYPE);
        if (deliveredExternalIntent) {
            abortRequest = undefined;
            completeActiveWork(ctx);
        }
    });

    pi.on("turn_end", (event, ctx) => {
        if (event.message.role !== "assistant") {
            return;
        }
        const branch = refresh(ctx);
        const current = latestUnresolvedCycle(branch);
        const ownsAbort =
            abortRequest?.expectedTurnIndex === event.turnIndex &&
            abortRequest.cycleId === current?.cycleId;
        if (abortRequest && event.turnIndex >= abortRequest.expectedTurnIndex) {
            abortRequest = undefined;
        }

        const toolCalls = event.message.content.filter(
            (part): part is { type: "toolCall"; id: string } =>
                part.type === "toolCall" && typeof part.id === "string",
        );
        const everyToolTerminates =
            toolCalls.length > 0 && toolCalls.every((call) => terminatingTools.get(call.id) === true);
        const nonTerminatingToolTurn = toolCalls.length > 0 && !everyToolTerminates;

        if (toolCalls.length > 0) {
            if (everyToolTerminates) {
                completeActiveWork(ctx);
            } else {
                activateWork(ctx);
            }
        } else if (event.message.stopReason === "stop") {
            completeActiveWork(ctx);
        } else if (event.message.stopReason === "aborted" && !ownsAbort) {
            completeActiveWork(ctx);
        }

        const cycleId = evaluateThreshold(ctx);
        if (cycleId && nonTerminatingToolTurn && !ctx.hasPendingMessages()) {
            abortRequest = {
                cycleId,
                expectedTurnIndex: event.turnIndex + 1,
            };
            ctx.abort();
        }
    });

    pi.on("session_before_compact", (event, ctx) => {
        if (!event.willRetry) {
            return;
        }
        const cycle = latestUnresolvedCycle(refresh(ctx));
        if (cycle && transitionCycle(ctx, cycle.cycleId, "delegated")) {
            if (compactionInFlightCycleId === cycle.cycleId) {
                compactionInFlightCycleId = undefined;
            }
        }
    });

    pi.on("session_compact", (event, ctx) => {
        if (event.willRetry) {
            return;
        }
        const cycle = latestUnresolvedCycle(refresh(ctx));
        if (cycle) {
            transitionCycle(ctx, cycle.cycleId, "compacted");
        }
    });

    pi.on("agent_settled", (_event, ctx) => {
        abortRequest = undefined;
        reconcile(ctx);
    });
}
