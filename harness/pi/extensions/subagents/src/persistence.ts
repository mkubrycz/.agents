import { createHash } from "node:crypto";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
  BackendName,
  PermissionMode,
  ReasoningEffort,
  SubagentMeta,
  SubagentOrigin,
  SubagentStatus,
  TranscriptItem,
} from "./domain.ts";
import { PERMISSION_MODES } from "./domain.ts";

export const CHECKPOINT_CUSTOM_TYPE = "subagent-checkpoint";
export const CHECKPOINT_VERSION = 2;

const MAX_ID_LENGTH = 80;
const MAX_TITLE_LENGTH = 160;
const MAX_PROMPT_LENGTH = 64 * 1_024;
const MAX_PATH_LENGTH = 8 * 1_024;
const MAX_ERROR_LENGTH = 4 * 1_024;
const MAX_OUTPUT_LENGTH = 256 * 1_024;
const MAX_TRANSCRIPT_TEXT_LENGTH = 16 * 1_024;
const MAX_TRANSCRIPT_ITEMS = 256;
export const MAX_RUNS_PER_CHILD = 64;
/** Per-checkpoint bound. Pi's append-only parent JSONL is not a bounded store. */
export const MAX_CHECKPOINT_BYTES = 512 * 1_024;
const CHECKPOINT_RUN_INPUT_LENGTH = 1_024;
const CHECKPOINT_RUN_OUTPUT_LENGTH = 4 * 1_024;
const CHECKPOINT_RUN_ERROR_LENGTH = 1_024;
const CHECKPOINT_TRANSCRIPT_TEXT_LENGTH = 2 * 1_024;
const CHECKPOINT_TRANSCRIPT_ITEMS = 64;
const RUN_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type RunDelivery = "none" | "pending" | "consumed" | "delivered";

export interface PersistedRun {
  readonly runId: string;
  readonly input: string;
  readonly status: SubagentStatus;
  readonly startedAt: number;
  readonly settledAt?: number;
  readonly finalText: string;
  readonly errorText?: string;
  readonly delivery: RunDelivery;
}

export interface PersistedChild {
  readonly id: string;
  /** Stable private identity. Public sa-N/btw-N ids may be reused on another root. */
  readonly instanceId: string;
  readonly origin: SubagentOrigin;
  readonly backend: BackendName;
  readonly title: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly parentLeafId: string | null;
  readonly requestedModel?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly permissionMode?: PermissionMode;
  /** Historical diagnostic only. Restore authorization is always recomputed. */
  readonly projectTrusted: boolean;
  readonly inheritedModel?: { readonly provider: string; readonly id: string };
  readonly inheritedThinkingLevel?: string;
  readonly createdAt: number;
  readonly meta: SubagentMeta;
  readonly usage: { readonly tokens?: number; readonly contextWindow?: number };
  readonly transcript: ReadonlyArray<TranscriptItem>;
  readonly turns: number;
  readonly runs: ReadonlyArray<PersistedRun>;
  readonly resumable: boolean;
  readonly restoreError?: string;
}

export interface SubagentCheckpoint {
  readonly version: typeof CHECKPOINT_VERSION;
  readonly child: PersistedChild;
}

export interface PersistenceProjection {
  readonly children: ReadonlyArray<PersistedChild>;
  readonly modelCounter: number;
  readonly btwCounter: number;
  readonly receipts: ReadonlySet<string>;
}

export function deliveryKey(instanceId: string, runId: string) {
  return `${instanceId}\u0000${runId}`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function string(
  value: unknown,
  maxLength: number,
  options: { optional?: boolean; nonEmpty?: boolean } = {},
): string | undefined {
  if (value === undefined && options.optional) return undefined;
  if (typeof value !== "string" || value.length > maxLength) return undefined;
  if (options.nonEmpty && value.length === 0) return undefined;
  return value;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function optionalFinite(value: unknown): number | undefined | null {
  if (value === undefined) return null;
  return finite(value);
}

function parseMeta(value: unknown, backend: BackendName): SubagentMeta | undefined {
  const data = record(value);
  if (!data || data.backend !== backend) return undefined;
  const modelLabel = string(data.modelLabel, MAX_TITLE_LENGTH, { optional: true });
  const sessionFilePath = string(data.sessionFilePath, MAX_PATH_LENGTH, {
    optional: true,
  });
  const nativeSessionId = string(data.nativeSessionId, MAX_ID_LENGTH, {
    optional: true,
  });
  const contextWindow = optionalFinite(data.contextWindow);
  if (
    (data.modelLabel !== undefined && modelLabel === undefined) ||
    (data.sessionFilePath !== undefined && sessionFilePath === undefined) ||
    (data.nativeSessionId !== undefined && nativeSessionId === undefined) ||
    contextWindow === undefined
  ) {
    return undefined;
  }
  return {
    backend,
    modelLabel,
    sessionFilePath,
    nativeSessionId,
    contextWindow: contextWindow ?? undefined,
  };
}

function parseTranscriptPart(value: unknown) {
  const data = record(value);
  if (!data) return undefined;
  if (data.type === "text" || data.type === "thinking") {
    const textValue = string(data.text, MAX_TRANSCRIPT_TEXT_LENGTH);
    if (textValue === undefined) return undefined;
    if (data.type === "thinking") {
      if (data.redacted !== undefined && typeof data.redacted !== "boolean") {
        return undefined;
      }
      return {
        type: "thinking" as const,
        text: textValue,
        redacted: data.redacted as boolean | undefined,
      };
    }
    return { type: "text" as const, text: textValue };
  }
  if (data.type !== "toolCall") return undefined;
  const toolId = string(data.toolId, MAX_ID_LENGTH, { nonEmpty: true });
  const name = string(data.name, MAX_TITLE_LENGTH, { nonEmpty: true });
  const argsPreview = string(data.argsPreview, MAX_TRANSCRIPT_TEXT_LENGTH, {
    optional: true,
  });
  if (
    !toolId ||
    !name ||
    (data.argsPreview !== undefined && argsPreview === undefined)
  ) {
    return undefined;
  }
  return { type: "toolCall" as const, toolId, name, argsPreview };
}

function parseTranscriptItem(value: unknown): TranscriptItem | undefined {
  const data = record(value);
  if (!data) return undefined;
  if (data.kind === "user") {
    const textValue = string(data.text, MAX_TRANSCRIPT_TEXT_LENGTH);
    return textValue === undefined ? undefined : { kind: "user", text: textValue };
  }
  if (data.kind === "assistant") {
    if (!Array.isArray(data.parts) || data.parts.length > 128) return undefined;
    const parts = data.parts.map(parseTranscriptPart);
    if (parts.some((part) => part === undefined)) return undefined;
    return { kind: "assistant", parts: parts as NonNullable<(typeof parts)[number]>[] };
  }
  if (data.kind !== "toolResult") return undefined;
  const toolId = string(data.toolId, MAX_ID_LENGTH, { nonEmpty: true });
  const name = string(data.name, MAX_TITLE_LENGTH, { nonEmpty: true });
  const outputPreview = string(data.outputPreview, MAX_TRANSCRIPT_TEXT_LENGTH, {
    optional: true,
  });
  if (
    !toolId ||
    !name ||
    typeof data.isError !== "boolean" ||
    (data.outputPreview !== undefined && outputPreview === undefined)
  ) {
    return undefined;
  }
  return {
    kind: "toolResult",
    toolId,
    name,
    isError: data.isError,
    outputPreview,
  };
}

function parseRun(value: unknown): PersistedRun | undefined {
  const data = record(value);
  if (!data) return undefined;
  const runId = string(data.runId, MAX_ID_LENGTH, { nonEmpty: true });
  const input = string(data.input, MAX_PROMPT_LENGTH);
  const startedAt = finite(data.startedAt);
  const settledAt = optionalFinite(data.settledAt);
  const finalText = string(data.finalText, MAX_OUTPUT_LENGTH);
  const errorText = string(data.errorText, MAX_ERROR_LENGTH, { optional: true });
  const statuses: ReadonlyArray<SubagentStatus> = [
    "running",
    "done",
    "error",
    "interrupted",
  ];
  const deliveries: ReadonlyArray<RunDelivery> = [
    "none",
    "pending",
    "consumed",
    "delivered",
  ];
  if (
    !runId ||
    !RUN_ID_PATTERN.test(runId) ||
    input === undefined ||
    startedAt === undefined ||
    settledAt === undefined ||
    finalText === undefined ||
    !statuses.includes(data.status as SubagentStatus) ||
    !deliveries.includes(data.delivery as RunDelivery) ||
    (data.errorText !== undefined && errorText === undefined) ||
    (data.status === "running" &&
      (settledAt !== null || data.delivery !== "none")) ||
    (data.status !== "running" &&
      (settledAt === null || data.delivery === "none")) ||
    (data.status === "interrupted" && data.delivery !== "consumed")
  ) {
    return undefined;
  }
  return {
    runId,
    input,
    status: data.status as SubagentStatus,
    startedAt,
    settledAt: settledAt ?? undefined,
    finalText,
    errorText,
    delivery: data.delivery as RunDelivery,
  };
}

interface ParsedCheckpoint {
  readonly checkpoint: SubagentCheckpoint;
  readonly sourceVersion: 1 | 2;
}

function legacyInstanceId(fields: {
  readonly id: string;
  readonly origin: SubagentOrigin;
  readonly backend: BackendName;
  readonly title: string;
  readonly prompt: string;
  readonly cwd: string;
  readonly parentLeafId: string | null;
  readonly requestedModel?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly inheritedModel?: PersistedChild["inheritedModel"];
  readonly inheritedThinkingLevel?: string;
  readonly createdAt: number;
}) {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "subagent-checkpoint-v1",
        fields.id,
        fields.origin,
        fields.backend,
        fields.title,
        fields.prompt,
        fields.cwd,
        fields.parentLeafId,
        fields.requestedModel ?? null,
        fields.reasoningEffort ?? null,
        fields.inheritedModel?.provider ?? null,
        fields.inheritedModel?.id ?? null,
        fields.inheritedThinkingLevel ?? null,
        fields.createdAt,
      ]),
    )
    .digest()
    .subarray(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function parseCheckpointSource(value: unknown): ParsedCheckpoint | undefined {
  let byteLength: number;
  try {
    byteLength = Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return undefined;
  }
  if (byteLength > MAX_CHECKPOINT_BYTES) return undefined;
  const top = record(value);
  if (!top || (top.version !== 1 && top.version !== CHECKPOINT_VERSION)) {
    return undefined;
  }
  const sourceVersion = top.version;
  const data = record(top.child);
  if (!data) return undefined;

  const ids = /^(?:sa|btw)-[1-9]\d*$/;
  const id = string(data.id, MAX_ID_LENGTH, { nonEmpty: true });
  const suppliedInstanceId = string(data.instanceId, MAX_ID_LENGTH, {
    optional: sourceVersion === 1,
    nonEmpty: true,
  });
  const origins: ReadonlyArray<SubagentOrigin> = ["model", "btw"];
  const backends: ReadonlyArray<BackendName> = ["pi", "claude", "codex"];
  const title = string(data.title, MAX_TITLE_LENGTH, { nonEmpty: true });
  const prompt = string(data.prompt, MAX_PROMPT_LENGTH);
  const cwd = string(data.cwd, MAX_PATH_LENGTH, { nonEmpty: true });
  const parentLeafId =
    data.parentLeafId === null
      ? null
      : string(data.parentLeafId, MAX_ID_LENGTH, { nonEmpty: true });
  const requestedModel = string(data.requestedModel, MAX_TITLE_LENGTH, {
    optional: true,
  });
  const inheritedThinkingLevel = string(
    data.inheritedThinkingLevel,
    MAX_TITLE_LENGTH,
    { optional: true },
  );
  const createdAt = finite(data.createdAt);
  const turns = finite(data.turns);
  const restoreError = string(data.restoreError, MAX_ERROR_LENGTH, {
    optional: true,
  });
  if (
    !id ||
    !ids.test(id) ||
    (sourceVersion === 1 && data.instanceId !== undefined) ||
    (sourceVersion === 2 &&
      (!suppliedInstanceId || !RUN_ID_PATTERN.test(suppliedInstanceId))) ||
    !origins.includes(data.origin as SubagentOrigin) ||
    !backends.includes(data.backend as BackendName) ||
    !title ||
    prompt === undefined ||
    !cwd ||
    parentLeafId === undefined ||
    typeof data.projectTrusted !== "boolean" ||
    createdAt === undefined ||
    turns === undefined ||
    !Number.isInteger(turns) ||
    typeof data.resumable !== "boolean" ||
    (data.requestedModel !== undefined && requestedModel === undefined) ||
    (data.inheritedThinkingLevel !== undefined &&
      inheritedThinkingLevel === undefined) ||
    (data.restoreError !== undefined && restoreError === undefined)
  ) {
    return undefined;
  }
  if (
    data.reasoningEffort !== undefined &&
    !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
      data.reasoningEffort as string,
    )
  ) {
    return undefined;
  }
  if (
    data.permissionMode !== undefined &&
    !PERMISSION_MODES.includes(data.permissionMode as PermissionMode)
  ) {
    return undefined;
  }

  let inheritedModel: PersistedChild["inheritedModel"];
  if (data.inheritedModel !== undefined) {
    const inherited = record(data.inheritedModel);
    const provider = string(inherited?.provider, MAX_TITLE_LENGTH, {
      nonEmpty: true,
    });
    const modelId = string(inherited?.id, MAX_TITLE_LENGTH, { nonEmpty: true });
    if (!provider || !modelId) return undefined;
    inheritedModel = { provider, id: modelId };
  }

  const backend = data.backend as BackendName;
  const meta = parseMeta(data.meta, backend);
  const usage = record(data.usage);
  const tokens = optionalFinite(usage?.tokens);
  const contextWindow = optionalFinite(usage?.contextWindow);
  if (!meta || !usage || tokens === undefined || contextWindow === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(data.transcript) ||
    data.transcript.length > MAX_TRANSCRIPT_ITEMS ||
    !Array.isArray(data.runs) ||
    data.runs.length === 0 ||
    data.runs.length > MAX_RUNS_PER_CHILD
  ) {
    return undefined;
  }
  const transcript = data.transcript.map(parseTranscriptItem);
  const runs = data.runs.map(parseRun);
  if (
    transcript.some((item) => item === undefined) ||
    runs.some((run) => run === undefined)
  ) {
    return undefined;
  }
  const typedRuns = runs as PersistedRun[];
  if (new Set(typedRuns.map((run) => run.runId)).size !== typedRuns.length) {
    return undefined;
  }
  const latest = typedRuns.at(-1);
  if (
    !latest ||
    typedRuns.slice(0, -1).some((run) => run.status === "running")
  ) {
    return undefined;
  }

  const origin = data.origin as SubagentOrigin;
  const reasoningEffort = data.reasoningEffort as ReasoningEffort | undefined;
  const permissionMode = data.permissionMode as PermissionMode | undefined;
  const instanceId =
    suppliedInstanceId ??
    legacyInstanceId({
      id,
      origin,
      backend,
      title,
      prompt,
      cwd,
      parentLeafId,
      requestedModel,
      reasoningEffort,
      inheritedModel,
      inheritedThinkingLevel,
      createdAt,
    });
  return {
    sourceVersion,
    checkpoint: {
      version: CHECKPOINT_VERSION,
      child: {
        id,
        instanceId,
        origin,
        backend,
        title,
        prompt,
        cwd,
        parentLeafId,
        requestedModel,
        reasoningEffort,
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        projectTrusted: data.projectTrusted,
        inheritedModel,
        inheritedThinkingLevel,
        createdAt,
        meta,
        usage: {
          tokens: tokens ?? undefined,
          contextWindow: contextWindow ?? undefined,
        },
        transcript: transcript as TranscriptItem[],
        turns,
        runs: typedRuns,
        resumable: data.resumable,
        restoreError,
      },
    },
  };
}

/** Parse v2 directly and migrate a valid v1 checkpoint to its v2 shape. */
export function parseCheckpoint(value: unknown): SubagentCheckpoint | undefined {
  return parseCheckpointSource(value)?.checkpoint;
}

type ParsedReceipt =
  | { readonly version: 2; readonly instanceId: string; readonly runId: string }
  | { readonly version: 1; readonly id: string; readonly runId: string }
  | {
      readonly version: 0;
      readonly id: string;
      readonly title: string;
      readonly status: Exclude<SubagentStatus, "running">;
    };

function receipt(entry: SessionEntry): ParsedReceipt | undefined {
  let value: unknown;
  if (entry.type === "custom_message" && entry.customType === "subagent-result") {
    value = entry.details;
  } else if (entry.type === "custom" && entry.customType === "btw-result") {
    value = entry.data;
  } else {
    return undefined;
  }
  const data = record(value);
  const id = string(data?.id, MAX_ID_LENGTH, { nonEmpty: true });
  if (!id || !/^(?:sa|btw)-[1-9]\d*$/.test(id)) return undefined;
  if (data?.runId === undefined && data?.instanceId === undefined) {
    const title = string(data?.title, MAX_TITLE_LENGTH, { nonEmpty: true });
    const status = data?.status;
    return title &&
      (status === "done" || status === "error" || status === "interrupted")
      ? { version: 0, id, title, status }
      : undefined;
  }
  const runId = string(data?.runId, MAX_ID_LENGTH, { nonEmpty: true });
  if (!runId || !RUN_ID_PATTERN.test(runId)) return undefined;
  if (data?.instanceId !== undefined) {
    const instanceId = string(data.instanceId, MAX_ID_LENGTH, { nonEmpty: true });
    return instanceId && RUN_ID_PATTERN.test(instanceId)
      ? { version: 2, instanceId, runId }
      : undefined;
  }
  return { version: 1, id, runId };
}

function counter(id: string, prefix: "sa-" | "btw-") {
  if (!id.startsWith(prefix)) return 0;
  const value = Number(id.slice(prefix.length));
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Rebuild state only from the caller-provided active parent branch. */
export function reconstructPersistence(
  branch: ReadonlyArray<SessionEntry>,
): PersistenceProjection {
  const latest = new Map<string, PersistedChild>();
  const activeCheckpoint = new Map<string, ParsedCheckpoint>();
  const receipts = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "custom" && entry.customType === CHECKPOINT_CUSTOM_TYPE) {
      const parsed = parseCheckpointSource(entry.data);
      if (parsed) {
        latest.set(parsed.checkpoint.child.id, parsed.checkpoint.child);
        activeCheckpoint.set(parsed.checkpoint.child.id, parsed);
      }
    }
    const delivered = receipt(entry);
    if (!delivered) continue;
    if (delivered.version === 2) {
      receipts.add(deliveryKey(delivered.instanceId, delivered.runId));
      continue;
    }
    const owner = activeCheckpoint.get(delivered.id);
    if (owner?.sourceVersion !== 1) continue;
    if (delivered.version === 1) {
      if (owner.checkpoint.child.runs.some((run) => run.runId === delivered.runId)) {
        receipts.add(
          deliveryKey(owner.checkpoint.child.instanceId, delivered.runId),
        );
      }
      continue;
    }
    if (owner.checkpoint.child.title !== delivered.title) continue;
    const candidates = owner.checkpoint.child.runs.filter(
      (run) =>
        run.status === delivered.status && run.delivery === "pending",
    );
    if (candidates.length === 1) {
      receipts.add(
        deliveryKey(owner.checkpoint.child.instanceId, candidates[0]!.runId),
      );
    }
  }

  const children = [...latest.values()].map((child): PersistedChild => ({
    ...child,
    runs: child.runs.map((run) => {
      const hasDurableReceipt = receipts.has(
        deliveryKey(child.instanceId, run.runId),
      );
      const terminal = run.status !== "running";
      return {
        ...run,
        delivery:
          hasDurableReceipt && terminal
            ? "delivered"
            : run.delivery === "delivered"
              ? terminal
                ? "pending"
                : "none"
              : run.delivery,
      };
    }),
  }));
  return {
    children,
    modelCounter: Math.max(0, ...children.map((child) => counter(child.id, "sa-"))),
    btwCounter: Math.max(0, ...children.map((child) => counter(child.id, "btw-"))),
    receipts,
  };
}

function childCheckpoints(
  child: Pick<PersistedChild, "id" | "instanceId">,
  branch: ReadonlyArray<SessionEntry>,
) {
  return branch.flatMap((entry) => {
    if (entry.type !== "custom" || entry.customType !== CHECKPOINT_CUSTOM_TYPE) {
      return [];
    }
    const checkpoint = parseCheckpoint(entry.data)?.child;
    return checkpoint?.id === child.id &&
      checkpoint.instanceId === child.instanceId
      ? [checkpoint]
      : [];
  });
}

/**
 * A first checkpoint may follow its spawn leaf across a tail containing only
 * valid subagent checkpoints. Parallel tool calls share one assistant turn,
 * and running siblings can advance that checkpoint-only tail during backend
 * setup. Any other entry closes the admission window. Later writes need a
 * checkpoint for this private child identity with a run retained by both
 * states. Public ids and arbitrary shared ancestors prove nothing.
 */
export function checkpointBelongsToBranch(
  child: Pick<PersistedChild, "id" | "instanceId" | "parentLeafId" | "runs">,
  branch: ReadonlyArray<SessionEntry>,
) {
  const prior = childCheckpoints(child, branch);
  if (prior.length === 0) {
    if (child.parentLeafId === null) return branch.length === 0;
    const spawnIndex = branch.findIndex(
      (entry) => entry.id === child.parentLeafId,
    );
    if (spawnIndex < 0) return false;
    return branch.slice(spawnIndex + 1).every(
      (entry) =>
        entry.type === "custom" &&
        entry.customType === CHECKPOINT_CUSTOM_TYPE &&
        parseCheckpoint(entry.data) !== undefined,
    );
  }
  const retained = new Set(child.runs.map((run) => run.runId));
  return prior.some((checkpoint) =>
    checkpoint.runs.some((run) => retained.has(run.runId)),
  );
}

/** A result belongs only where its exact child+run checkpoint is present. */
export function resultBelongsToBranch(
  result: Pick<PersistedChild, "id" | "instanceId"> & { readonly runId: string },
  branch: ReadonlyArray<SessionEntry>,
) {
  return childCheckpoints(result, branch).some((checkpoint) =>
    checkpoint.runs.some((run) => run.runId === result.runId),
  );
}

function checkpointSize(child: PersistedChild) {
  return Buffer.byteLength(
    JSON.stringify({ version: CHECKPOINT_VERSION, child }),
    "utf8",
  );
}

/** Build a JSON-safe checkpoint within the parser's aggregate byte bound. */
export function checkpointData(child: PersistedChild): SubagentCheckpoint {
  if (child.runs.length > MAX_RUNS_PER_CHILD) {
    throw new Error(
      `Cannot checkpoint ${child.runs.length} runs; retain at most ${MAX_RUNS_PER_CHILD}.`,
    );
  }
  let boundedChild: PersistedChild = {
    ...child,
    title: child.title.slice(0, MAX_TITLE_LENGTH),
    prompt: child.prompt.slice(0, MAX_PROMPT_LENGTH),
    cwd: child.cwd.slice(0, MAX_PATH_LENGTH),
    requestedModel: child.requestedModel?.slice(0, MAX_TITLE_LENGTH),
    inheritedModel: child.inheritedModel
      ? {
          provider: child.inheritedModel.provider.slice(0, MAX_TITLE_LENGTH),
          id: child.inheritedModel.id.slice(0, MAX_TITLE_LENGTH),
        }
      : undefined,
    inheritedThinkingLevel: child.inheritedThinkingLevel?.slice(
      0,
      MAX_TITLE_LENGTH,
    ),
    restoreError: child.restoreError?.slice(0, MAX_ERROR_LENGTH),
    meta: {
      ...child.meta,
      modelLabel: child.meta.modelLabel?.slice(0, MAX_TITLE_LENGTH),
      sessionFilePath: child.meta.sessionFilePath?.slice(0, MAX_PATH_LENGTH),
      nativeSessionId: child.meta.nativeSessionId?.slice(0, MAX_ID_LENGTH),
    },
    transcript: child.transcript.slice(-CHECKPOINT_TRANSCRIPT_ITEMS).map((item) => {
      if (item.kind === "user") {
        return {
          ...item,
          text: item.text.slice(0, CHECKPOINT_TRANSCRIPT_TEXT_LENGTH),
        };
      }
      if (item.kind === "assistant") {
        return {
          ...item,
          parts: item.parts.slice(-16).map((part) =>
            part.type === "toolCall"
              ? {
                  ...part,
                  toolId: part.toolId.slice(0, MAX_ID_LENGTH),
                  name: part.name.slice(0, MAX_TITLE_LENGTH),
                  argsPreview: part.argsPreview?.slice(
                    0,
                    CHECKPOINT_TRANSCRIPT_TEXT_LENGTH,
                  ),
                }
              : {
                  ...part,
                  text: part.text.slice(0, CHECKPOINT_TRANSCRIPT_TEXT_LENGTH),
                },
          ),
        };
      }
      return {
        ...item,
        toolId: item.toolId.slice(0, MAX_ID_LENGTH),
        name: item.name.slice(0, MAX_TITLE_LENGTH),
        outputPreview: item.outputPreview?.slice(
          0,
          CHECKPOINT_TRANSCRIPT_TEXT_LENGTH,
        ),
      };
    }),
    runs: child.runs.map((run) => ({
      ...run,
      input: run.input.slice(0, CHECKPOINT_RUN_INPUT_LENGTH),
      finalText: run.finalText.slice(0, CHECKPOINT_RUN_OUTPUT_LENGTH),
      errorText: run.errorText?.slice(0, CHECKPOINT_RUN_ERROR_LENGTH),
    })),
  };
  while (
    boundedChild.transcript.length > 0 &&
    checkpointSize(boundedChild) > MAX_CHECKPOINT_BYTES
  ) {
    boundedChild = {
      ...boundedChild,
      transcript: boundedChild.transcript.slice(1),
    };
  }
  if (checkpointSize(boundedChild) > MAX_CHECKPOINT_BYTES) {
    boundedChild = {
      ...boundedChild,
      prompt: boundedChild.prompt.slice(0, 4 * 1_024),
      runs: boundedChild.runs.map((run) => ({
        ...run,
        input: run.input.slice(0, 256),
        finalText: run.finalText.slice(0, 1_024),
        errorText: run.errorText?.slice(0, 256),
      })),
    };
  }
  return { version: CHECKPOINT_VERSION, child: boundedChild };
}
