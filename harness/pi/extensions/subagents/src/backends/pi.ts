/**
 * pi backend — real implementation over the pi SDK.
 *
 * Each subagent is an in-process `AgentSession` (a port of v1
 * subagents/manager.ts + shared/child-session.ts):
 * - real session files visible in /resume, child resources loaded per-cwd
 *   with trust gating, and the child tool denylist;
 * - `session.subscribe()` events translated to normalized SubagentEvents;
 * - send() steers a streaming run or starts a fresh prompt() when idle;
 * - interrupt clears the queue and aborts; closing the session scope emits
 *   the child session_shutdown hook and disposes the session.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import type {
  AgentSession,
  AgentSessionEvent,
  ModelRegistry,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Cause, Scope } from "effect";
import { Effect, Queue, Stream } from "effect";
import type {
  RestoreTask,
  SubagentBackend,
  SubagentSession,
} from "../backend.ts";
import type {
  PermissionMode,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  TranscriptItem,
  TranscriptPart,
} from "../domain.ts";
import { resolvePermissionMode, SendError, SpawnError } from "../domain.ts";
import { createToolCallTimeoutGuard } from "../tool-call-timeout.ts";

const CHILD_SHUTDOWN_TIMEOUT_MS = 5_000;
export const PI_LOCAL_PROMPT_QUEUE_MAX = 64;
export const PI_RESTORE_MAX_BYTES = 16 * 1_024 * 1_024;
export const PI_RESTORE_MAX_ENTRIES = 50_000;
export const PI_RESTORE_MAX_BRANCH_DEPTH = 20_000;
const PI_RESTORE_MAX_JSON_DEPTH = 64;
const PI_NATIVE_ID_MAX_LENGTH = 256;
const PI_NATIVE_PATH_MAX_LENGTH = 8 * 1_024;

/** Tools that headless children must not receive. */
export const CHILD_EXCLUDED_TOOL_NAMES = [
  "subagent_spawn",
  "subagent_wait",
  "subagent_cancel",
  "subagent_check",
  "subagent_list",
  "workflow",
  "ask_user",
  "questionnaire",
] as const;

/** Fail-closed tool allowlist for read-only Pi children. */
export const CHILD_READ_ONLY_ALLOWED_TOOL_NAMES = [
  "read",
  "grep",
  "find",
  "ls",
  "fd",
  "rg",
] as const;

export function childToolOptions(permissionMode?: PermissionMode): {
  readonly tools?: string[];
  readonly excludeTools: string[];
} {
  if (resolvePermissionMode(permissionMode) === "read-only") {
    return {
      tools: [...CHILD_READ_ONLY_ALLOWED_TOOL_NAMES],
      excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES, "mcp__*"],
    };
  }
  return {
    excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES],
  };
}

// --- Model + effort resolution -----------------------------------------------

type ThinkingLevel = NonNullable<
  NonNullable<Parameters<typeof createAgentSession>[0]>["thinkingLevel"]
>;

/**
 * Resolve the generic model hint against the parent registry (v1 semantics):
 * "provider/model-id" is exact; a bare id prefers the inherited provider,
 * then must be unambiguous across providers. No hint inherits the parent
 * model; with nothing to inherit, the SDK default applies.
 */
function resolvePiModel(
  registry: ModelRegistry,
  hint: string | undefined,
  inherited: { provider: string; id: string } | undefined,
): Model<any> | undefined {
  if (!hint) {
    if (!inherited) return undefined;
    return registry.find(inherited.provider, inherited.id) ?? undefined;
  }
  const slash = hint.indexOf("/");
  if (slash > 0) {
    const provider = hint.slice(0, slash);
    const id = hint.slice(slash + 1);
    const found = registry.find(provider, id);
    if (found) return found;
    throw new Error(`Unknown model "${hint}".`);
  }
  if (inherited) {
    const found = registry.find(inherited.provider, hint);
    if (found) return found;
  }
  const matches = registry.getAll().filter((m) => m.id === hint);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(
      `Model "${hint}" exists in multiple providers (${matches.map((m) => m.provider).join(", ")}). Use "provider/${hint}".`,
    );
  }
  throw new Error(`Unknown model "${hint}".`);
}

// --- Child session helpers (ported from v1 shared/child-session.ts) -----------

/** Load normal global/package resources and trust-gated project resources. */
export async function createChildResources(
  cwd: string,
  projectTrusted: boolean,
) {
  const agentDir = getAgentDir();
  const settingsManager = SettingsManager.create(cwd, agentDir, {
    projectTrusted,
  });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
  await loader.reload();
  return { loader, settingsManager };
}

function waitBounded(operation: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([
    operation.then(
      () => undefined,
      () => undefined,
    ),
    timeout,
  ])
    .catch(() => {})
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
}

/** Emit child session_shutdown (bounded), then dispose. Never throws. */
async function shutdownAndDisposeChildSession(session: AgentSession) {
  try {
    if (session.extensionRunner.hasHandlers("session_shutdown")) {
      await waitBounded(
        session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        }),
        CHILD_SHUTDOWN_TIMEOUT_MS,
      );
    }
  } catch {
    // Extension runner inspection/emission is best-effort during teardown.
  } finally {
    try {
      session.dispose();
    } catch {
      // Disposal is terminal and must remain idempotent for callers.
    }
  }
}

// --- Event translation ----------------------------------------------------------

function messageRole(msg: unknown): Message["role"] | undefined {
  const role = (msg as { role?: string } | undefined)?.role;
  if (role === "user" || role === "assistant" || role === "toolResult")
    return role;
  return undefined;
}

function lastAssistantMessage(
  session: AgentSession,
): AssistantMessage | undefined {
  const messages = session.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (messageRole(msg) === "assistant") return msg as AssistantMessage;
  }
  return undefined;
}

/** Text from this run's assistant only. Callers must not scan old messages. */
export function piRunAssistantText(msg: AssistantMessage | undefined) {
  if (!msg) return "";
  return msg.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

export function piPromptNeedsSyntheticSettlement(state: {
  readonly expectedVersion: number;
  readonly currentVersion: number;
  readonly closed: boolean;
  readonly settled: boolean;
  readonly lifecycleStarted: boolean;
}) {
  return (
    !state.closed &&
    state.expectedVersion === state.currentVersion &&
    !state.settled &&
    !state.lifecycleStarted
  );
}

function safeJson(value: unknown): string | undefined {
  try {
    const text = JSON.stringify(value);
    return text === "{}" ? undefined : text.slice(0, 4_096);
  } catch {
    return undefined;
  }
}

/** First non-empty line of a tool result-ish value (v1 liveToolPreview). */
function toolPreview(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
      .split("\n")
      .find((line) => line.trim())
      ?.trim();
  }
  if (!value || typeof value !== "object") return undefined;
  const content = (value as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type !== "text" || typeof record.text !== "string") continue;
    const firstLine = record.text.split("\n").find((line) => line.trim());
    if (firstLine) return firstLine.trim();
  }
  return undefined;
}

function assistantParts(msg: AssistantMessage): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  for (const part of msg.content) {
    if (part.type === "text") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "thinking") {
      parts.push({
        type: "thinking",
        text: part.redacted ? "" : part.thinking,
        redacted: part.redacted,
      });
    } else if (part.type === "toolCall") {
      parts.push({
        type: "toolCall",
        toolId: part.id,
        name: part.name,
        argsPreview: safeJson(part.arguments),
      });
    }
  }
  return parts;
}

function userText(msg: Message): string {
  const content = (msg as { content: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        !!part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text",
    )
    .map((part) => part.text)
    .join("\n");
}

function piHistory(entries: ReadonlyArray<SessionEntry>): TranscriptItem[] {
  const transcript: TranscriptItem[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    const role = messageRole(message);
    if (role === "user") {
      const text = userText(message as Message);
      if (text) transcript.push({ kind: "user", text });
    } else if (role === "assistant") {
      transcript.push({
        kind: "assistant",
        parts: assistantParts(message as AssistantMessage),
      });
    } else if (role === "toolResult") {
      const result = message as {
        toolCallId: string;
        toolName: string;
        isError: boolean;
        content: unknown;
      };
      transcript.push({
        kind: "toolResult",
        toolId: result.toolCallId,
        name: result.toolName,
        isError: result.isError,
        outputPreview: toolPreview(result),
      });
    }
  }
  return transcript;
}

function nativeRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown, maxLength = PI_NATIVE_PATH_MAX_LENGTH) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value);
}

type ContentBlockType = "text" | "image" | "thinking" | "toolCall";

function validContent(
  content: unknown,
  allowed: ReadonlySet<ContentBlockType>,
) {
  if (typeof content === "string") return allowed.has("text");
  if (!Array.isArray(content)) return false;
  return content.every((part) => {
    const block = nativeRecord(part);
    if (!block || typeof block.type !== "string") return false;
    switch (block.type) {
      case "text":
        return allowed.has("text") && typeof block.text === "string";
      case "image":
        return (
          allowed.has("image") &&
          nonEmptyString(block.data, PI_RESTORE_MAX_BYTES) &&
          nonEmptyString(block.mimeType, 256)
        );
      case "thinking":
        return allowed.has("thinking") && typeof block.thinking === "string";
      case "toolCall":
        return (
          allowed.has("toolCall") &&
          nonEmptyString(block.id, PI_NATIVE_ID_MAX_LENGTH) &&
          nonEmptyString(block.name, 256) &&
          nativeRecord(block.arguments) !== undefined
        );
      default:
        return false;
    }
  });
}

const USER_CONTENT = new Set<ContentBlockType>(["text", "image"]);
const ASSISTANT_CONTENT = new Set<ContentBlockType>([
  "text",
  "thinking",
  "toolCall",
]);

function validMessage(message: unknown) {
  const data = nativeRecord(message);
  if (!data || typeof data.role !== "string") return false;
  switch (data.role) {
    case "user":
      return validContent(data.content, USER_CONTENT);
    case "assistant":
      return (
        Array.isArray(data.content) &&
        validContent(data.content, ASSISTANT_CONTENT) &&
        nonEmptyString(data.provider, 256) &&
        nonEmptyString(data.model, 256)
      );
    case "toolResult":
      return (
        nonEmptyString(data.toolCallId, PI_NATIVE_ID_MAX_LENGTH) &&
        nonEmptyString(data.toolName, 256) &&
        typeof data.isError === "boolean" &&
        validContent(data.content, USER_CONTENT)
      );
    case "bashExecution":
      return (
        typeof data.command === "string" &&
        typeof data.output === "string" &&
        typeof data.cancelled === "boolean" &&
        typeof data.truncated === "boolean"
      );
    case "custom":
      return (
        nonEmptyString(data.customType, 256) &&
        validContent(data.content, USER_CONTENT) &&
        typeof data.display === "boolean"
      );
    case "branchSummary":
      return typeof data.summary === "string" && nonEmptyString(data.fromId);
    case "compactionSummary":
      return typeof data.summary === "string" && finiteNumber(data.tokensBefore);
    default:
      return false;
  }
}

function validEntryShape(entry: Record<string, unknown>) {
  switch (entry.type) {
    case "message":
      return validMessage(entry.message);
    case "thinking_level_change":
      return nonEmptyString(entry.thinkingLevel, 64);
    case "model_change":
      return (
        nonEmptyString(entry.provider, 256) && nonEmptyString(entry.modelId, 256)
      );
    case "compaction":
      return (
        typeof entry.summary === "string" &&
        nonEmptyString(entry.firstKeptEntryId) &&
        finiteNumber(entry.tokensBefore)
      );
    case "branch_summary":
      return typeof entry.summary === "string" && nonEmptyString(entry.fromId);
    case "custom":
      return nonEmptyString(entry.customType, 256);
    case "custom_message":
      return (
        nonEmptyString(entry.customType, 256) &&
        validContent(entry.content, USER_CONTENT) &&
        typeof entry.display === "boolean"
      );
    case "label":
      return (
        nonEmptyString(entry.targetId) &&
        (entry.label === undefined || typeof entry.label === "string")
      );
    case "session_info":
      return entry.name === undefined || typeof entry.name === "string";
    default:
      return false;
  }
}

function usableMessage(entry: Record<string, unknown>, role: "user" | "assistant") {
  if (entry.type !== "message") return false;
  const message = nativeRecord(entry.message);
  if (message?.role !== role) return false;
  const content = message.content;
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const block = nativeRecord(part);
    if (!block) return false;
    if (block.type === "text") {
      return typeof block.text === "string" && block.text.trim().length > 0;
    }
    return role === "assistant" &&
      (block.type === "thinking" || block.type === "toolCall");
  });
}

function validateJsonDepth(value: unknown, line: number) {
  const pending: Array<{ value: unknown; depth: number }> = [
    { value, depth: 1 },
  ];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.depth > PI_RESTORE_MAX_JSON_DEPTH) {
      throw new Error(`Pi native session exceeds JSON depth bounds at line ${line}.`);
    }
    if (Array.isArray(current.value)) {
      for (const child of current.value) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
      continue;
    }
    const record = nativeRecord(current.value);
    if (!record) continue;
    for (const child of Object.values(record)) {
      pending.push({ value: child, depth: current.depth + 1 });
    }
  }
}

function validatePiSessionFile(
  sessionFile: string,
  nativeId: string,
  cwd: string,
) {
  const sessionsRoot = fs.realpathSync(path.join(getAgentDir(), "sessions"));
  const realSessionFile = fs.realpathSync(sessionFile);
  const relative = path.relative(sessionsRoot, realSessionFile);
  if (
    relative === "" ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    path.extname(realSessionFile) !== ".jsonl"
  ) {
    throw new Error(`Pi native session path is outside the sessions root: ${sessionFile}`);
  }
  const stat = fs.statSync(realSessionFile);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`Pi native session is missing or empty: ${sessionFile}`);
  }
  if (stat.size > PI_RESTORE_MAX_BYTES) {
    throw new Error(`Pi native session exceeds ${PI_RESTORE_MAX_BYTES} bytes.`);
  }

  const content = fs.readFileSync(realSessionFile, "utf8");
  if (Buffer.byteLength(content, "utf8") > PI_RESTORE_MAX_BYTES) {
    throw new Error(`Pi native session exceeds ${PI_RESTORE_MAX_BYTES} bytes.`);
  }
  const parsed: Record<string, unknown>[] = [];
  for (const [index, line] of content.split("\n").entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Pi native session has malformed JSONL at line ${index + 1}.`);
    }
    validateJsonDepth(value, index + 1);
    const record = nativeRecord(value);
    if (!record) {
      throw new Error(`Pi native session line ${index + 1} is not an object.`);
    }
    parsed.push(record);
    if (parsed.length > PI_RESTORE_MAX_ENTRIES + 1) {
      throw new Error(
        `Pi native session exceeds ${PI_RESTORE_MAX_ENTRIES} entries.`,
      );
    }
  }

  const header = parsed[0];
  if (
    header?.type !== "session" ||
    typeof header.id !== "string" ||
    header.id.length === 0 ||
    header.id.length > PI_NATIVE_ID_MAX_LENGTH ||
    typeof header.timestamp !== "string" ||
    !Number.isFinite(Date.parse(header.timestamp)) ||
    (header.version !== undefined &&
      (typeof header.version !== "number" ||
        !Number.isInteger(header.version) ||
        header.version < 1 ||
        header.version > CURRENT_SESSION_VERSION)) ||
    typeof header.cwd !== "string" ||
    header.cwd.length === 0 ||
    header.cwd.length > PI_NATIVE_PATH_MAX_LENGTH
  ) {
    throw new Error("Pi native session has no valid session header.");
  }
  if (header.id !== nativeId) {
    throw new Error(
      `Pi native session id mismatch: expected ${nativeId}, found ${header.id}.`,
    );
  }
  if (path.resolve(header.cwd) !== path.resolve(cwd)) {
    throw new Error(
      `Pi native session cwd mismatch: expected ${cwd}, found ${header.cwd}.`,
    );
  }

  const entries = parsed.slice(1);
  const byId = new Map<string, Record<string, unknown>>();
  for (const [index, entry] of entries.entries()) {
    if (
      !nonEmptyString(entry.id, PI_NATIVE_ID_MAX_LENGTH) ||
      (entry.parentId !== null &&
        !nonEmptyString(entry.parentId, PI_NATIVE_ID_MAX_LENGTH)) ||
      typeof entry.timestamp !== "string" ||
      !Number.isFinite(Date.parse(entry.timestamp)) ||
      !validEntryShape(entry) ||
      byId.has(entry.id as string)
    ) {
      throw new Error(`Pi native session has an invalid entry at index ${index}.`);
    }
    const parentId = entry.parentId;
    if (parentId === null) {
      if (index !== 0) {
        throw new Error("Pi native session has a disconnected trailing root.");
      }
    } else if (!byId.has(parentId as string)) {
      throw new Error(
        `Pi native session entry ${String(entry.id)} has a missing, forward, or cycle-forming parent.`,
      );
    }
    byId.set(entry.id as string, entry);
  }

  // SessionManager.open selects the last non-header entry as its active leaf.
  // Validate conversation usability only on that exact ancestor chain.
  const activeBranch: Record<string, unknown>[] = [];
  let current = entries.at(-1);
  while (current) {
    activeBranch.push(current);
    if (activeBranch.length > PI_RESTORE_MAX_BRANCH_DEPTH) {
      throw new Error(
        `Pi native session exceeds active branch depth ${PI_RESTORE_MAX_BRANCH_DEPTH}.`,
      );
    }
    current =
      typeof current.parentId === "string"
        ? byId.get(current.parentId)
        : undefined;
  }
  if (!activeBranch.some((entry) => usableMessage(entry, "user"))) {
    throw new Error("Pi native session active branch has no usable user message.");
  }
  return realSessionFile;
}

function openVerifiedPiSession(task: RestoreTask) {
  const sessionFile = task.meta.sessionFilePath;
  const nativeId = task.meta.nativeSessionId;
  if (!sessionFile || !nativeId) {
    throw new Error("Pi restore requires a session file and native session id.");
  }
  const verifiedPath = validatePiSessionFile(sessionFile, nativeId, task.cwd);
  const manager = SessionManager.open(verifiedPath);
  if (
    manager.getSessionId() !== nativeId ||
    path.resolve(manager.getCwd()) !== path.resolve(task.cwd)
  ) {
    throw new Error("Pi native session changed after restore preflight.");
  }
  return manager;
}

// --- The session ------------------------------------------------------------------

function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    4096,
  );
}

const makePiSession = (
  task: SpawnTask,
  restored?: RestoreTask,
): Effect.Effect<SubagentSession, SpawnError, Scope.Scope> =>
  Effect.gen(function* () {
    const registry = task.parent.modelRegistry;
    if (!registry) {
      return yield* new SpawnError({
        message: "pi backend requires the parent session's model registry.",
      });
    }

    const model = yield* Effect.try({
      try: () =>
        resolvePiModel(registry, task.model, task.parent.inheritedModel),
      catch: (error) => new SpawnError({ message: boundedError(error) }),
    });
    // pi's thinking levels ARE the shared reasoning-effort scale.
    const thinkingLevel = (task.reasoningEffort ??
      task.parent.inheritedThinkingLevel) as ThinkingLevel | undefined;

    const session = yield* Effect.tryPromise({
      try: async () => {
        const { loader, settingsManager } = await createChildResources(
          task.cwd,
          task.parent.projectTrusted,
        );
        const sessionManager = restored
          ? openVerifiedPiSession(restored)
          : SessionManager.create(task.cwd);
        const { session } = await createAgentSession({
          cwd: task.cwd,
          sessionManager,
          settingsManager,
          resourceLoader: loader,
          model,
          thinkingLevel,
          ...childToolOptions(task.permissionMode),
          ...(restored
            ? {
                sessionStartEvent: {
                  type: "session_start" as const,
                  reason: "resume" as const,
                },
              }
            : {}),
        });
        // Start child extension session hooks/resources in headless mode.
        // A rejection here would otherwise leak the freshly created session:
        // the scope finalizer that owns cleanup is only registered later.
        try {
          await session.bindExtensions({ mode: "print" });
        } catch (error) {
          await shutdownAndDisposeChildSession(session);
          throw error;
        }
        return session;
      },
      catch: (error) => new SpawnError({ message: boundedError(error) }),
    });

    const state = {
      closed: false,
      /** prompt() rejection for the active run; folded into RunSettled. */
      runError: undefined as string | undefined,
      /** One terminal event per run: lifecycle, prompt-rejection, and abort
       * fallbacks can all race to settle; the first wins. */
      settled: restored !== undefined,
      runInput: task.prompt,
      runVersion: 0,
      /** FIFO correlation for agent_settled callbacks delayed past a new run. */
      lifecycleVersions: [] as number[],
      lifecycleStarted: false,
      nativeStartExpected: false,
      nativeStartsToIgnore: 0,
      queuedInputs: [] as string[],
      nativeQueued: [] as Array<{ text: string; kind: "steer" | "follow-up" }>,
      currentRunAssistant: undefined as AssistantMessage | undefined,
    };

    const events = yield* Queue.make<SubagentEvent, Cause.Done>();
    const emit = (event: SubagentEvent) => {
      Queue.offerUnsafe(events, event);
    };

    const toolTimeout = createToolCallTimeoutGuard();
    toolTimeout.apply(session);

    const activeModel = (): Model<any> | undefined => {
      const sessionModel = session.model;
      const last = lastAssistantMessage(session);
      if (!last) return sessionModel;
      if (
        sessionModel &&
        (last.provider !== sessionModel.provider ||
          last.model !== sessionModel.id)
      ) {
        // The session changed models after this assistant response.
        return sessionModel;
      }
      return (
        registry.find(last.provider, last.responseModel ?? last.model) ??
        sessionModel
      );
    };

    const currentMeta = (): SubagentMeta => {
      const m = activeModel();
      return {
        backend: "pi",
        modelLabel: m ? `${m.provider}/${m.id}` : undefined,
        contextWindow: m?.contextWindow,
        sessionFilePath: session.sessionFile,
        nativeSessionId: session.sessionManager.getSessionId(),
      };
    };

    const emitUsage = () => {
      const usage = session.getContextUsage();
      emit({
        _tag: "UsageChanged",
        tokens: usage?.tokens ?? undefined,
        contextWindow: activeModel()?.contextWindow ?? usage?.contextWindow,
      });
    };

    const emitQueue = () => {
      emit({
        _tag: "QueueChanged",
        queued: [
          ...state.nativeQueued,
          ...state.queuedInputs.map((text) => ({
            text,
            kind: "follow-up" as const,
          })),
        ],
      });
    };

    let startRun: (text: string) => void;
    const startNextQueued = () => {
      const next = state.queuedInputs.shift();
      if (next === undefined || state.closed) return;
      emitQueue();
      startRun(next);
    };

    const settle = (version = state.runVersion) => {
      if (state.settled || version !== state.runVersion) return;
      state.settled = true;
      if (!state.lifecycleStarted && state.nativeStartExpected) {
        state.nativeStartsToIgnore = Math.min(
          PI_LOCAL_PROMPT_QUEUE_MAX,
          state.nativeStartsToIgnore + 1,
        );
      }
      state.lifecycleStarted = false;
      state.nativeStartExpected = false;
      const last = state.currentRunAssistant;
      const partialText = piRunAssistantText(last) || undefined;
      if (last?.stopReason === "aborted") {
        emit({
          _tag: "RunSettled",
          runToken: version,
          outcome: { _tag: "Interrupted", partialText },
        });
      } else {
        const errorText =
          state.runError ??
          (last?.stopReason === "error"
            ? (last.errorMessage ?? "Run failed")
            : undefined);
        if (errorText !== undefined) {
          emit({
            _tag: "RunSettled",
            runToken: version,
            outcome: {
              _tag: "Failed",
              errorText: boundedError(errorText),
              partialText,
            },
          });
        } else {
          emit({
            _tag: "RunSettled",
            runToken: version,
            outcome: { _tag: "Completed", finalText: piRunAssistantText(last) },
          });
        }
      }
      startNextQueued();
    };

    const handleEvent = (event: AgentSessionEvent) => {
      if (state.closed) return;
      switch (event.type) {
        case "agent_start":
          if (state.nativeStartsToIgnore > 0) {
            state.nativeStartsToIgnore--;
            state.nativeStartExpected = false;
            break;
          }
          if (!state.nativeStartExpected || state.settled) break;
          // Extensions may register tools between runs; guard new ones too.
          toolTimeout.apply(session);
          state.nativeStartExpected = false;
          state.lifecycleStarted = true;
          state.lifecycleVersions.push(state.runVersion);
          emit({
            _tag: "RunStarted",
            runToken: state.runVersion,
            input: state.runInput,
          });
          break;
        case "message_update": {
          const streamEvent = event.assistantMessageEvent;
          if (streamEvent.type === "text_delta") {
            emit({
              _tag: "AssistantDelta",
              kind: "text",
              delta: streamEvent.delta,
            });
          } else if (streamEvent.type === "thinking_delta") {
            emit({
              _tag: "AssistantDelta",
              kind: "thinking",
              delta: streamEvent.delta,
            });
          }
          break;
        }
        case "message_end": {
          const role = messageRole(event.message);
          if (role === "user") {
            const text = userText(event.message as Message);
            if (text.trim()) emit({ _tag: "UserMessage", text });
          } else if (role === "assistant") {
            state.currentRunAssistant = event.message as AssistantMessage;
            emit({
              _tag: "AssistantMessage",
              parts: assistantParts(event.message as AssistantMessage),
            });
            emitUsage();
            emit({ _tag: "MetaChanged", meta: currentMeta() });
          }
          // toolResult messages are covered by tool_execution_end.
          break;
        }
        case "tool_execution_start":
          emit({
            _tag: "ToolStart",
            toolId: event.toolCallId,
            name: event.toolName,
            argsPreview: safeJson(event.args),
          });
          break;
        case "tool_execution_update":
          emit({
            _tag: "ToolUpdate",
            toolId: event.toolCallId,
            outputPreview: toolPreview(event.partialResult),
          });
          break;
        case "tool_execution_end":
          emit({
            _tag: "ToolEnd",
            toolId: event.toolCallId,
            name: event.toolName,
            isError: event.isError,
            outputPreview: toolPreview(event.result),
          });
          break;
        case "queue_update":
          state.nativeQueued = [
            ...event.steering.map((text) => ({
              text,
              kind: "steer" as const,
            })),
            ...event.followUp.map((text) => ({
              text,
              kind: "follow-up" as const,
            })),
          ];
          emitQueue();
          break;
        case "agent_settled": {
          const version = state.lifecycleVersions.shift();
          if (version !== undefined) settle(version);
          break;
        }
      }
    };
    const unsubscribe = session.subscribe(handleEvent);

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        state.closed = true;
        unsubscribe();
        try {
          session.clearQueue();
        } catch {
          // Continue with abort/dispose.
        }
        await waitBounded(session.abort(), CHILD_SHUTDOWN_TIMEOUT_MS);
        await shutdownAndDisposeChildSession(session);
        Queue.endUnsafe(events);
      }),
    );

    /** Start a fresh run (v1 manager.run): fire-and-forget, errors -> events. */
    startRun = (text: string) => {
      const version = ++state.runVersion;
      state.runInput = text;
      state.runError = undefined;
      state.settled = false;
      state.lifecycleStarted = false;
      state.nativeStartExpected = true;
      state.currentRunAssistant = undefined;
      emit({ _tag: "RunStarted", runToken: version, input: text });
      void session.prompt(text).then(
        () => {
          if (
            !piPromptNeedsSyntheticSettlement({
              expectedVersion: version,
              currentVersion: state.runVersion,
              closed: state.closed,
              settled: state.settled,
              lifecycleStarted: state.lifecycleStarted,
            })
          ) {
            return;
          }
          // A handled extension command or input hook can return successfully
          // without starting the agent lifecycle.
          settle(version);
        },
        (error) => {
          if (state.closed || version !== state.runVersion || state.settled) return;
          state.runError = boundedError(error);
          // Preflight failures may never start the agent lifecycle, so no
          // agent_settled will arrive for them.
          if (!session.isStreaming) settle(version);
        },
      );
    };

    // Restoring must be read-only until a new message arrives.
    if (!restored) {
      yield* Effect.try(() =>
        session.sessionManager.appendSessionInfo(
          `${task.origin === "btw" ? "btw" : "subagent"}: ${task.title}`,
        ),
      ).pipe(Effect.ignore);
    }

    emit({ _tag: "MetaChanged", meta: currentMeta() });
    if (!restored) startRun(task.prompt);

    return {
      meta: Effect.sync(currentMeta),
      events: Stream.fromQueue(events),
      history: restored
        ? Effect.sync(() => piHistory(session.sessionManager.getBranch()))
        : undefined,
      send: (text) =>
        Effect.suspend((): Effect.Effect<void, SendError> => {
          if (state.closed) {
            return new SendError({ message: "Subagent session is closed." });
          }
          if (session.isStreaming) {
            // Steer the active run via the SDK's queue; queue_update events
            // render it, message_end(user) lands it in the transcript. A
            // rejected steer is a real send failure, not a diagnostic.
            return Effect.tryPromise({
              try: () => session.steer(text),
              catch: (error) => new SendError({ message: boundedError(error) }),
            }).pipe(Effect.asVoid);
          }
          if (state.queuedInputs.length >= PI_LOCAL_PROMPT_QUEUE_MAX) {
            return new SendError({
              message: `Pi prompt queue is full (${PI_LOCAL_PROMPT_QUEUE_MAX}).`,
            });
          }
          return Effect.sync(() => {
            state.queuedInputs.push(text);
            emitQueue();
            if (state.settled) startNextQueued();
          });
        }),
      interrupt: Effect.promise(async () => {
        if (state.closed) return;
        try {
          session.clearQueue();
        } catch {
          // Abort regardless.
        }
        state.queuedInputs = [];
        state.nativeQueued = [];
        emitQueue();
        await session.abort().catch(() => undefined);
        // Only resolve once streaming has actually stopped: reporting the
        // interrupt as complete while the run keeps working would let the
        // manager settle a run that is still mutating the workspace. The
        // manager bounds this effect and then requests cooperative scope cleanup.
        while (!state.closed && session.isStreaming) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        // A prompt that never entered the agent lifecycle has no native
        // agent_settled callback, so emit its terminal event here.
        if (!state.closed && !state.settled && !state.lifecycleStarted) {
          state.settled = true;
          if (state.nativeStartExpected) {
            state.nativeStartsToIgnore = Math.min(
              PI_LOCAL_PROMPT_QUEUE_MAX,
              state.nativeStartsToIgnore + 1,
            );
          }
          state.nativeStartExpected = false;
          emit({
            _tag: "RunSettled",
            runToken: state.runVersion,
            outcome: { _tag: "Interrupted" },
          });
        }
      }),
    } satisfies SubagentSession;
  });

export const piBackend: SubagentBackend = {
  name: "pi",
  capabilities: { steering: true, modelSelection: true, reasoningEffort: true },
  // In-process SDK: always available.
  available: Effect.succeed(true),
  spawn: makePiSession,
  inspectRestore: (task) =>
    Effect.try({
      try: () => ({ history: piHistory(openVerifiedPiSession(task).getBranch()) }),
      catch: (error) => new SendError({ message: boundedError(error) }),
    }),
  restore: (task) =>
    makePiSession(task, task).pipe(
      Effect.mapError((error) => new SendError({ message: error.message })),
    ),
};
