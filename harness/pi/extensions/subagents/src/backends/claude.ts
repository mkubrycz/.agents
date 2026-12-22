/**
 * Claude Code backend — real implementation over the Claude Agent SDK.
 *
 * One SDK `query()` and one streaming-input bridge live for the whole scoped
 * session. User sends are pushed into that bridge, while the query iterator is
 * pumped in the background and translated to normalized SubagentEvents. The
 * CLI therefore owns conversation continuity, tool execution, and persisted
 * `~/.claude/projects` transcripts; this file only owns lifecycle guarantees
 * and the normalized view consumed by the manager.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getSessionMessages as sdkGetSessionMessages,
  query as sdkQuery,
  type CanUseTool,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Cause, Scope } from "effect";
import { Effect, Queue, Stream } from "effect";
import type {
  RestoreTask,
  SubagentBackend,
  SubagentSession,
} from "../backend.ts";
import type {
  QueuedMessage,
  ReasoningEffort,
  RunOutcome,
  SpawnTask,
  SubagentEvent,
  SubagentMeta,
  TranscriptItem,
  TranscriptPart,
} from "../domain.ts";
import { resolvePermissionMode, SendError, SpawnError } from "../domain.ts";

export const CLAUDE_ALWAYS_DISALLOWED_TOOLS = [
  "Agent",
  "Task",
  "AskUserQuestion",
  "mcp__*",
] as const;
export const CLAUDE_READ_ONLY_TOOLS = ["Read", "Glob", "Grep"] as const;
export const CLAUDE_WORKSPACE_WRITE_TOOLS = [
  ...CLAUDE_READ_ONLY_TOOLS,
  "Edit",
  "Write",
  "NotebookEdit",
  "Bash",
] as const;
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS = [
  ...CLAUDE_ALWAYS_DISALLOWED_TOOLS,
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "WebFetch",
  "WebSearch",
] as const;

/**
 * Build non-interactive Claude SDK permission options without bypassing
 * permission checks. Read-only children restrict tools to Read/Glob/Grep and
 * disallow write, shell, web, and MCP tools (even if settings allow them).
 * Workspace-write children restrict auto-edits to cwd, sandbox Bash to cwd,
 * and fail closed on any tool that would otherwise prompt interactively.
 */
export function buildClaudePermissionOptions(
  task: Pick<SpawnTask, "cwd" | "permissionMode">,
) {
  if (resolvePermissionMode(task.permissionMode) === "read-only") {
    return {
      permissionMode: "dontAsk" as const,
      tools: [...CLAUDE_READ_ONLY_TOOLS],
      allowedTools: [...CLAUDE_READ_ONLY_TOOLS],
      disallowedTools: [...CLAUDE_READ_ONLY_DISALLOWED_TOOLS],
    };
  }
  const canUseTool: CanUseTool = async (toolName) => ({
    behavior: "deny",
    message: `Headless workspace-write subagent cannot interactively approve ${toolName}.`,
  });
  return {
    permissionMode: "acceptEdits" as const,
    tools: [...CLAUDE_WORKSPACE_WRITE_TOOLS],
    allowedTools: [...CLAUDE_READ_ONLY_TOOLS],
    disallowedTools: [...CLAUDE_ALWAYS_DISALLOWED_TOOLS],
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [task.cwd],
      },
    },
    canUseTool,
  };
}

const CLAUDE_CONTEXT_WINDOW = 200_000;
const INTERRUPT_TIMEOUT_MS = 2_000;
const PREVIEW_MAX_LENGTH = 4_096;
const HISTORY_TEXT_MAX_LENGTH = 16 * 1_024;
const HISTORY_ITEM_LIMIT = 256;
const NATIVE_ID_MAX_LENGTH = 256;
const NATIVE_CWD_MAX_LENGTH = 8 * 1_024;
const NATIVE_HISTORY_MAX_BYTES = 8 * 1_024 * 1_024;
const NATIVE_HISTORY_ROW_LIMIT = 512;

export interface ClaudeBackendDependencies {
  readonly query: typeof sdkQuery;
  readonly getSessionMessages: typeof sdkGetSessionMessages;
}

const defaultClaudeDependencies: ClaudeBackendDependencies = {
  query: sdkQuery,
  getSessionMessages: sdkGetSessionMessages,
};

// --- Binary resolution --------------------------------------------------------

let cachedClaudeBinary: string | null | undefined;

function executable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the Claude Code CLI once from PATH. The SDK can also run without
 * this (it bundles a CLI), but pointing it at the user's installed binary
 * keeps versions, settings, and login state consistent with their terminal.
 */
function resolveClaudeBinary() {
  if (cachedClaudeBinary !== undefined) return cachedClaudeBinary ?? undefined;
  const names =
    process.platform === "win32"
      ? ["claude.exe", "claude.cmd", "claude"]
      : ["claude"];
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (executable(candidate)) {
        cachedClaudeBinary = candidate;
        return candidate;
      }
    }
  }
  cachedClaudeBinary = null;
  return undefined;
}

// --- Streaming input ---------------------------------------------------------

/** A single-consumer push queue adapted to the SDK's AsyncIterable input. */
class ClaudeInput implements AsyncIterable<SDKUserMessage> {
  private pending: SDKUserMessage[] = [];
  private waiter:
    ((result: IteratorResult<SDKUserMessage>) => void) | undefined;
  private closed = false;

  push(text: string) {
    if (this.closed) return undefined;
    const message: SDKUserMessage = {
      type: "user",
      message: { role: "user", content: text },
      parent_tool_use_id: null,
      // Stamped UUIDs make queued messages visible in interrupt receipts.
      uuid: randomUUID(),
    };
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: message, done: false });
    } else {
      this.pending.push(message);
    }
    return message;
  }

  clear() {
    return this.pending.splice(0);
  }

  end() {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.({ value: undefined, done: true });
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      const message = this.pending.shift();
      if (message) {
        yield message;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<SDKUserMessage>>(
        (resolve) => {
          this.waiter = resolve;
        },
      );
      if (next.done) return;
      yield next.value;
    }
  }
}

// --- Model, effort, and transcript helpers ----------------------------------

/**
 * Claude's deprecated-but-supported maxThinkingTokens is the closest match to
 * the shared numeric scale requested by this extension. Zero explicitly
 * disables extended thinking in SDK 0.3.207; an omitted effort leaves the CLI
 * default untouched.
 */
const THINKING_BUDGETS = {
  off: 0,
  minimal: 1_024,
  low: 4_096,
  medium: 10_000,
  high: 16_000,
  xhigh: 32_000,
  max: 63_999,
} satisfies Record<ReasoningEffort, number>;

function boundedError(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    4_096,
  );
}

function singleLine(text: string) {
  const flattened = text.replace(/\s+/g, " ").trim();
  return flattened ? flattened.slice(0, PREVIEW_MAX_LENGTH) : undefined;
}

function safeJson(value: unknown) {
  try {
    const text = JSON.stringify(value);
    if (!text || text === "{}") return undefined;
    return singleLine(text);
  } catch {
    return undefined;
  }
}

function outputPreview(value: unknown): string | undefined {
  if (typeof value === "string") return singleLine(value);
  if (Array.isArray(value)) {
    const text = value
      .flatMap((part) => {
        if (!part || typeof part !== "object") return [];
        const record = part as { type?: unknown; text?: unknown };
        return record.type === "text" && typeof record.text === "string"
          ? [record.text]
          : [];
      })
      .join(" ");
    return singleLine(text) ?? safeJson(value);
  }
  return safeJson(value);
}

function assistantParts(message: SDKAssistantMessage): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  for (const block of message.message.content) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking") {
      parts.push({ type: "thinking", text: block.thinking });
    } else if (block.type === "redacted_thinking") {
      parts.push({ type: "thinking", text: "", redacted: true });
    } else if (block.type === "tool_use") {
      parts.push({
        type: "toolCall",
        toolId: block.id,
        name: block.name,
        argsPreview: safeJson(block.input),
      });
    }
  }
  return parts;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function historicalAssistantParts(content: unknown[]): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  for (const block of content) {
    const part = object(block);
    if (!part || typeof part.type !== "string") continue;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
    } else if (part.type === "thinking" && typeof part.thinking === "string") {
      parts.push({ type: "thinking", text: part.thinking });
    } else if (part.type === "redacted_thinking") {
      parts.push({ type: "thinking", text: "", redacted: true });
    } else if (
      part.type === "tool_use" &&
      typeof part.id === "string" &&
      typeof part.name === "string"
    ) {
      parts.push({
        type: "toolCall",
        toolId: part.id,
        name: part.name,
        argsPreview: safeJson(part.input),
      });
    }
  }
  return parts;
}

function historicalUserItems(message: unknown): TranscriptItem[] {
  const data = object(message);
  const content = data?.content;
  if (typeof content === "string") {
    return [{ kind: "user", text: content.slice(0, HISTORY_TEXT_MAX_LENGTH) }];
  }
  if (!Array.isArray(content)) return [];
  const userText = content
    .slice(0, 256)
    .flatMap((block) => {
      const part = object(block);
      return part?.type === "text" && typeof part.text === "string"
        ? [part.text]
        : [];
    })
    .join("\n");
  const items: TranscriptItem[] = userText
    ? [{ kind: "user", text: userText.slice(0, HISTORY_TEXT_MAX_LENGTH) }]
    : [];
  for (const block of content.slice(0, 256)) {
    const part = object(block);
    if (part?.type !== "tool_result" || typeof part.tool_use_id !== "string") {
      continue;
    }
    items.push({
      kind: "toolResult",
      toolId: part.tool_use_id,
      name: "Tool",
      isError: part.is_error === true,
      outputPreview: outputPreview(part.content),
    });
  }
  return items;
}

/** Normalize supported SDK history rows without trusting transcript payloads. */
export function normalizeClaudeHistory(
  messages: ReadonlyArray<SessionMessage>,
): TranscriptItem[] {
  const seen = new Set<string>();
  const history: TranscriptItem[] = [];
  for (const row of messages) {
    if (
      (row as SessionMessage & { isReplay?: boolean }).isReplay === true ||
      !row.uuid ||
      seen.has(row.uuid) ||
      row.parent_tool_use_id !== null
    ) {
      continue;
    }
    seen.add(row.uuid);
    if (row.type === "user") {
      history.push(...historicalUserItems(row.message));
      continue;
    }
    if (row.type !== "assistant") continue;
    const data = object(row.message);
    if (!Array.isArray(data?.content)) continue;
    history.push({
      kind: "assistant",
      parts: historicalAssistantParts(data.content.slice(0, 128)).map((part) =>
        part.type === "toolCall"
          ? part
          : { ...part, text: part.text.slice(0, HISTORY_TEXT_MAX_LENGTH) },
      ),
    });
  }
  return history.slice(-HISTORY_ITEM_LIMIT);
}

function validateClaudeHistory(
  messages: ReadonlyArray<SessionMessage>,
  nativeSessionId: string,
  cwd: string,
) {
  if (messages.length === 0) {
    throw new Error(`Claude native session "${nativeSessionId}" was not found.`);
  }
  if (
    messages.length > NATIVE_HISTORY_ROW_LIMIT ||
    Buffer.byteLength(JSON.stringify(messages), "utf8") > NATIVE_HISTORY_MAX_BYTES
  ) {
    throw new Error("Claude native history exceeds its restore bounds.");
  }
  for (const row of messages) {
    if (
      typeof row.session_id !== "string" ||
      row.session_id !== nativeSessionId ||
      row.session_id.length > NATIVE_ID_MAX_LENGTH ||
      typeof row.uuid !== "string" ||
      !row.uuid ||
      row.uuid.length > NATIVE_ID_MAX_LENGTH ||
      (row.parent_tool_use_id !== null &&
        (typeof row.parent_tool_use_id !== "string" ||
          row.parent_tool_use_id.length > NATIVE_ID_MAX_LENGTH))
    ) {
      throw new Error(
        `Claude history row does not belong to native session "${nativeSessionId}".`,
      );
    }
  }
  const firstInit = messages.find((row) => {
    const message = object(row.message);
    return row.type === "system" && message?.subtype === "init";
  });
  if (firstInit) {
    const message = object(firstInit.message);
    const initCwd = message?.cwd;
    if (
      typeof initCwd !== "string" ||
      initCwd.length === 0 ||
      initCwd.length > NATIVE_CWD_MAX_LENGTH ||
      path.resolve(initCwd) !== path.resolve(cwd)
    ) {
      throw new Error(
        `Claude native session cwd mismatch: expected ${cwd}, found ${String(initCwd)}.`,
      );
    }
  }
  return [...messages];
}

/** Claude Code's project-directory escaping, verified against CLI 2.1.207. */
function sessionFilePath(cwd: string, sessionId: string) {
  const projectDirectory = cwd.replace(/[/.]/g, "-");
  return path.join(
    os.homedir(),
    ".claude",
    "projects",
    projectDirectory,
    `${sessionId}.jsonl`,
  );
}

/**
 * Context occupancy after one API request. An assistant message's `usage`
 * describes only that request: the full prompt (fresh + cache-read +
 * cache-written input) plus this response's output — exactly what now sits
 * in the context window. The result message's `usage` instead sums these
 * per-request counts across the whole run, so a multi-request turn
 * re-counts cached context once per request and quickly exceeds the real
 * window; it must never be treated as occupancy.
 */
export function contextOccupancyTokens(
  usage:
    | {
        input_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        cache_creation_input_tokens?: number | null;
        output_tokens?: number | null;
      }
    | null
    | undefined,
) {
  if (!usage || typeof usage.input_tokens !== "number") return undefined;
  const count = (value: number | null | undefined) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return (
    count(usage.input_tokens) +
    count(usage.cache_read_input_tokens) +
    count(usage.cache_creation_input_tokens) +
    count(usage.output_tokens)
  );
}

function resultContextWindow(result: SDKResultMessage) {
  return Object.values(result.modelUsage)[0]?.contextWindow;
}

function waitBounded(operation: Promise<unknown>, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return Promise.race([operation.then(() => true, () => true), timeout]).finally(
    () => {
      if (timer) clearTimeout(timer);
    },
  );
}

// --- The session -------------------------------------------------------------

interface NativeQueuedMessage extends QueuedMessage {
  readonly uuid: string;
}

const makeClaudeSession = (
  task: SpawnTask,
  dependencies: ClaudeBackendDependencies,
  restored?: RestoreTask,
): Effect.Effect<SubagentSession, SpawnError, Scope.Scope> =>
  Effect.gen(function* () {
    const nativeSessionId = restored?.meta.nativeSessionId;
    if (restored && !nativeSessionId) {
      return yield* new SpawnError({
        message: "Claude restore requires a native session id.",
      });
    }
    let historyRows: SessionMessage[] = [];
    if (nativeSessionId) {
      historyRows = yield* Effect.tryPromise({
        try: () =>
          dependencies.getSessionMessages(nativeSessionId, {
            dir: task.cwd,
            limit: 512,
            includeSystemMessages: true,
          }),
        catch: (error) => new SpawnError({ message: boundedError(error) }),
      });
    }
    if (restored) {
      historyRows = yield* Effect.try({
        try: () => validateClaudeHistory(historyRows, nativeSessionId!, task.cwd),
        catch: (error) => new SpawnError({ message: boundedError(error) }),
      });
    }
    const input = new ClaudeInput();
    const abortController = new AbortController();
    const events = yield* Queue.make<SubagentEvent, Cause.Done>();
    const emit = (event: SubagentEvent) => {
      Queue.offerUnsafe(events, event);
    };

    const state = {
      closed: false,
      activeRun: false,
      interruptRequested: false,
      runVersion: 0,
      lastSettledVersion: 0,
      queued: [] as NativeQueuedMessage[],
      submittedUuids: new Set<string>(),
      seenNativeUuids: new Set(historyRows.map((message) => message.uuid)),
      nativeError: undefined as string | undefined,
      resumeError: undefined as string | undefined,
      provisionalSessionId: undefined as string | undefined,
      currentText: "",
      liveText: "",
      tools: new Map<string, string>(),
      settleWaiters: new Set<() => void>(),
      meta: {
        backend: "claude",
        modelLabel: restored?.meta.modelLabel ?? task.model,
        contextWindow:
          restored?.meta.contextWindow ?? CLAUDE_CONTEXT_WINDOW,
        nativeSessionId,
        sessionFilePath: restored?.meta.sessionFilePath,
      } satisfies SubagentMeta as SubagentMeta,
    };

    const thinkingBudget = task.reasoningEffort
      ? THINKING_BUDGETS[task.reasoningEffort]
      : undefined;
    const claudeBinary = resolveClaudeBinary();
    const nativeQuery = yield* Effect.try({
      try: () =>
        dependencies.query({
          prompt: input,
          options: {
            cwd: task.cwd,
            ...buildClaudePermissionOptions(task),
            // For cwds pi marked untrusted, restrict to user-level settings so
            // an untrusted project's config cannot reconfigure the child.
            ...(task.parent.projectTrusted
              ? {}
              : { settingSources: ["user" as const] }),
            includePartialMessages: true,
            abortController,
            ...(claudeBinary
              ? { pathToClaudeCodeExecutable: claudeBinary }
              : {}),
            ...(task.model ? { model: task.model } : {}),
            ...(nativeSessionId ? { resume: nativeSessionId } : {}),
            ...(thinkingBudget !== undefined
              ? { maxThinkingTokens: thinkingBudget }
              : {}),
          },
        }),
      catch: (error) => new SpawnError({ message: boundedError(error) }),
    });

    let resolvePumpDone: (() => void) | undefined;
    const pumpDone = new Promise<void>((resolve) => {
      resolvePumpDone = resolve;
    });

    const queuedView = (): ReadonlyArray<QueuedMessage> =>
      state.queued.map(({ text, kind }) => ({ text, kind }));

    const notifySettled = () => {
      for (const waiter of state.settleWaiters) waiter();
      state.settleWaiters.clear();
    };

    const partialText = () => state.liveText || state.currentText || undefined;

    const settle = (outcome: RunOutcome) => {
      if (!state.activeRun) return;
      emit({ _tag: "RunSettled", runToken: state.runVersion, outcome });
      state.activeRun = false;
      state.lastSettledVersion = state.runVersion;
      state.interruptRequested = false;
      state.liveText = "";
      notifySettled();
    };

    const updateMeta = (patch: Partial<SubagentMeta>) => {
      state.meta = { ...state.meta, ...patch };
      emit({ _tag: "MetaChanged", meta: patch });
    };

    const beginQueuedRunIfNeeded = () => {
      if (state.activeRun || state.queued.length === 0) return false;
      // A steer arriving too late for the prior turn becomes a fresh queued
      // turn. Shift exactly one owner so later queued turns keep their order.
      const [next, ...remaining] = state.queued;
      state.queued = remaining;
      emit({ _tag: "QueueChanged", queued: queuedView() });
      state.activeRun = true;
      state.runVersion++;
      state.currentText = "";
      state.liveText = "";
      state.nativeError = undefined;
      state.resumeError = undefined;
      emit({
        _tag: "RunStarted",
        runToken: state.runVersion,
        input: next!.text,
      });
      return true;
    };

    const failureFields = (message: unknown) => {
      const data = object(message);
      if (!data) return undefined;
      const listed = Array.isArray(data.errors)
        ? data.errors
            .map((error) =>
              typeof error === "string" ? error.trim() : safeJson(error),
            )
            .filter((error): error is string => Boolean(error))
        : [];
      const scalarErrors = [data.error, data.error_message, data.errorMessage]
        .map((error) =>
          typeof error === "string" &&
          error.trim() &&
          error !== "max_output_tokens"
            ? error.trim()
            : undefined,
        )
        .filter((error): error is string => Boolean(error));
      const apiStatus = data.api_error_status;
      const hasApiStatus =
        (typeof apiStatus === "string" && apiStatus.trim().length > 0) ||
        (typeof apiStatus === "number" && Number.isFinite(apiStatus));
      const terminalReason =
        typeof data.terminal_reason === "string" &&
        data.terminal_reason !== "completed"
          ? `terminal reason ${data.terminal_reason}`
          : undefined;
      const permissionDenials = Array.isArray(data.permission_denials)
        ? data.permission_denials
            .map((denial) => safeJson(denial))
            .filter((denial): denial is string => Boolean(denial))
        : [];
      const recoveredWithResult =
        data.subtype === "success" &&
        data.is_error !== true &&
        typeof data.result === "string" &&
        data.result.trim().length > 0;
      const fatalPermissionDenials = recoveredWithResult
        ? []
        : permissionDenials;
      const fastModeError = object(data.fast_mode_state)?.errorCode;
      const fastModeFailure =
        typeof fastModeError === "string" && fastModeError.trim()
          ? `fast mode error ${fastModeError}`
          : undefined;
      if (
        data.is_error !== true &&
        !hasApiStatus &&
        listed.length === 0 &&
        scalarErrors.length === 0 &&
        !terminalReason &&
        fatalPermissionDenials.length === 0 &&
        !fastModeFailure
      ) {
        return undefined;
      }
      return [
        hasApiStatus ? `API status ${String(apiStatus)}` : undefined,
        ...listed,
        ...scalarErrors,
        terminalReason,
        ...fatalPermissionDenials.map((denial) => `permission denied ${denial}`),
        fastModeFailure,
        data.is_error === true ? "Claude Code reported is_error" : undefined,
      ]
        .filter((part): part is string => Boolean(part))
        .join(": ");
    };

    const isAuthenticationFailure = (message: string) =>
      /auth|oauth|unauthori[sz]ed|forbidden|\b401\b|\b403\b/i.test(message);

    const recordNativeFailure = (message: string) => {
      state.nativeError = message;
      if (isAuthenticationFailure(message)) state.resumeError = message;
    };

    const handleAssistant = (message: SDKAssistantMessage) => {
      const shapedFailure = failureFields(message);
      if (shapedFailure) {
        recordNativeFailure(`Claude Code assistant error: ${shapedFailure}`);
      }
      if (message.error && message.error !== "max_output_tokens") {
        recordNativeFailure(`Claude Code assistant error: ${message.error}`);
      }
      const parts = assistantParts(message);
      if (parts.length > 0) emit({ _tag: "AssistantMessage", parts });

      // Top-level messages only: subagent (sidechain) requests have their own
      // context and must not overwrite this conversation's occupancy.
      if (message.parent_tool_use_id == null) {
        const tokens = contextOccupancyTokens(message.message.usage);
        if (tokens !== undefined) emit({ _tag: "UsageChanged", tokens });
      }

      const text = message.message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (text) state.currentText = text;
      state.liveText = "";

      if (message.message.model !== state.meta.modelLabel) {
        updateMeta({ modelLabel: message.message.model });
      }
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        state.tools.set(block.id, block.name);
        emit({
          _tag: "ToolStart",
          toolId: block.id,
          name: block.name,
          argsPreview: safeJson(block.input),
        });
      }
    };

    const handleUser = (message: SDKUserMessage) => {
      const content = message.message.content;
      if (!Array.isArray(content)) return;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        const name = state.tools.get(block.tool_use_id) ?? "Tool";
        state.tools.delete(block.tool_use_id);
        emit({
          _tag: "ToolEnd",
          toolId: block.tool_use_id,
          name,
          isError: block.is_error ?? false,
          outputPreview: outputPreview(block.content),
        });
      }
      // External prompts are emitted synchronously by submit(); ignoring text
      // here prevents a future CLI echo from duplicating the transcript row.
    };

    const handleResult = (result: SDKResultMessage) => {
      // result.usage is a whole-run aggregate, not occupancy (see
      // contextOccupancyTokens); only the capacity is trustworthy here. The
      // occupancy itself was already emitted by the last assistant message.
      const contextWindow = resultContextWindow(result);
      emit({
        _tag: "UsageChanged",
        contextWindow: contextWindow ?? state.meta.contextWindow,
      });
      if (
        contextWindow !== undefined &&
        contextWindow !== state.meta.contextWindow
      ) {
        updateMeta({ contextWindow });
      }

      const shapedFailure = failureFields(result);
      if (shapedFailure) {
        recordNativeFailure(`Claude Code result error: ${shapedFailure}`);
      } else if (
        Array.isArray(result.permission_denials) &&
        result.permission_denials.length > 0
      ) {
        const denials = result.permission_denials
          .map((denial) => safeJson(denial))
          .filter((denial): denial is string => Boolean(denial));
        if (denials.length > 0) {
          emit({
            _tag: "BackendError",
            message: boundedError(
              `Claude Code recovered after permission denial: ${denials.join("; ")}`,
            ),
          });
        }
      }

      if (state.interruptRequested) {
        settle({ _tag: "Interrupted", partialText: partialText() });
      } else if (state.nativeError) {
        settle({
          _tag: "Failed",
          errorText: boundedError(state.nativeError),
          partialText: partialText(),
        });
      } else if (result.subtype === "success") {
        settle({
          _tag: "Completed",
          finalText: result.result.trim() || state.currentText,
        });
      } else {
        const details =
          result.errors.filter((error) => error.trim()).join("\n") ||
          result.stop_reason ||
          `Claude Code ended with ${result.subtype}`;
        settle({
          _tag: "Failed",
          errorText: boundedError(details),
          partialText: partialText(),
        });
      }
      if (state.resumeError) {
        const message = state.resumeError;
        emit({ _tag: "ResumeUnavailable", message });
        state.closed = true;
        input.end();
        abortController.abort();
        nativeQuery.close();
        Queue.endUnsafe(events);
      }
    };

    const invalidateLiveSession = (message: string) => {
      state.nativeError = message;
      state.queued = [];
      emit({ _tag: "QueueChanged", queued: [] });
      if (state.activeRun) {
        settle({
          _tag: "Failed",
          errorText: message,
          partialText: partialText(),
        });
      }
      emit({ _tag: "ResumeUnavailable", message });
      state.closed = true;
      input.end();
      abortController.abort();
      nativeQuery.close();
      Queue.endUnsafe(events);
    };

    const handleMessage = (message: SDKMessage) => {
      if (
        state.closed ||
        (message as SDKMessage & { isReplay?: boolean }).isReplay === true
      ) {
        return;
      }
      const carriedSessionId = (message as SDKMessage & { session_id?: unknown })
        .session_id;
      const expectedSessionId = state.meta.nativeSessionId;
      const preInitHook =
        message.type === "system" &&
        (message.subtype === "hook_started" ||
          message.subtype === "hook_progress" ||
          message.subtype === "hook_response");
      const initMessage = message.type === "system" && message.subtype === "init";
      const validCarriedId =
        typeof carriedSessionId === "string" &&
        carriedSessionId.length > 0 &&
        carriedSessionId.length <= NATIVE_ID_MAX_LENGTH;
      const provenanceMatches =
        validCarriedId &&
        (expectedSessionId !== undefined
          ? carriedSessionId === expectedSessionId
          : state.provisionalSessionId !== undefined
            ? carriedSessionId === state.provisionalSessionId
            : initMessage || preInitHook);
      if (!provenanceMatches) {
        invalidateLiveSession(
          `Claude live message does not belong to native session "${expectedSessionId ?? state.provisionalSessionId ?? "uninitialized"}".`,
        );
        return;
      }
      if (
        !expectedSessionId &&
        preInitHook &&
        typeof carriedSessionId === "string"
      ) {
        state.provisionalSessionId = carriedSessionId;
      }
      const uuid = "uuid" in message ? message.uuid : undefined;
      if (
        uuid &&
        state.seenNativeUuids.has(uuid) &&
        message.type !== "system"
      ) {
        return;
      }
      if (uuid) state.seenNativeUuids.add(uuid);
      if (message.type === "auth_status" && message.error) {
        invalidateLiveSession(
          `Claude Code authentication failed: ${message.error}`,
        );
        return;
      }
      // A queued steer's turn normally announces itself with a repeated
      // system/init, but any turn activity is an equally valid begin signal —
      // without this, a missed init would stream events into a "done" run
      // that could then never settle.
      if (
        message.type === "stream_event" ||
        message.type === "assistant" ||
        message.type === "result"
      ) {
        beginQueuedRunIfNeeded();
      }
      if (message.type === "system" && message.subtype === "init") {
        if (
          typeof message.session_id !== "string" ||
          (nativeSessionId !== undefined && message.session_id !== nativeSessionId) ||
          (state.provisionalSessionId !== undefined &&
            message.session_id !== state.provisionalSessionId) ||
          typeof message.cwd !== "string" ||
          message.cwd.length === 0 ||
          message.cwd.length > NATIVE_CWD_MAX_LENGTH ||
          path.resolve(message.cwd) !== path.resolve(task.cwd)
        ) {
          invalidateLiveSession(
            `Claude init mismatch for session "${nativeSessionId ?? state.meta.nativeSessionId ?? "uninitialized"}" and cwd "${task.cwd}".`,
          );
          return;
        }
        beginQueuedRunIfNeeded();
        updateMeta({
          modelLabel: message.model,
          nativeSessionId: message.session_id,
          sessionFilePath: sessionFilePath(message.cwd, message.session_id),
          contextWindow: CLAUDE_CONTEXT_WINDOW,
        });
      } else if (message.type === "stream_event") {
        if (message.parent_tool_use_id !== null) return;
        if (message.event.type === "content_block_delta") {
          const delta = message.event.delta;
          if (delta.type === "text_delta") {
            state.liveText += delta.text;
            emit({ _tag: "AssistantDelta", kind: "text", delta: delta.text });
          } else if (delta.type === "thinking_delta") {
            emit({
              _tag: "AssistantDelta",
              kind: "thinking",
              delta: delta.thinking,
            });
          }
        }
      } else if (message.type === "assistant") {
        handleAssistant(message);
      } else if (message.type === "user") {
        handleUser(message);
      } else if (message.type === "result") {
        handleResult(message);
      }
    };

    const pump = async () => {
      let failure: string | undefined;
      try {
        for await (const message of nativeQuery) handleMessage(message);
      } catch (error) {
        if (!state.closed && !abortController.signal.aborted) {
          failure = boundedError(error);
        }
      } finally {
        if (!state.closed) {
          const message = failure
            ? `Claude Code query failed: ${failure}`
            : "Claude Code query ended unexpectedly";
          state.queued = [];
          emit({ _tag: "QueueChanged", queued: [] });
          if (state.activeRun) {
            settle(
              state.interruptRequested
                ? { _tag: "Interrupted", partialText: partialText() }
                : {
                    _tag: "Failed",
                    errorText: message,
                    partialText: partialText(),
                  },
            );
          }
          emit({ _tag: "ResumeUnavailable", message });
          state.closed = true;
          input.end();
          Queue.endUnsafe(events);
        }
        resolvePumpDone?.();
      }
    };

    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        // Settle before marking closed: the pump's finally skips settlement
        // once closed, and every run must end in a RunSettled even when the
        // scope closes mid-run.
        if (state.activeRun) {
          settle({ _tag: "Interrupted", partialText: partialText() });
        }
        state.closed = true;
        input.end();
        abortController.abort();
        nativeQuery.close();
        await waitBounded(pumpDone, INTERRUPT_TIMEOUT_MS);
        Queue.endUnsafe(events);
      }),
    );

    void pump();

    const submit = (text: string) => {
      const queuedBehindEarlierWork =
        state.activeRun || state.queued.length > 0;
      const message = input.push(text);
      if (!message) return false;
      if (!queuedBehindEarlierWork) {
        state.activeRun = true;
        state.runVersion++;
        state.currentText = "";
        state.liveText = "";
        state.nativeError = undefined;
        state.resumeError = undefined;
      }
      state.submittedUuids.add(message.uuid ?? "");
      // Idle restarts flip status synchronously (like pi's startRun); a steer
      // into an active run must NOT re-emit RunStarted — its own turn begins
      // later via beginQueuedRunIfNeeded.
      if (!queuedBehindEarlierWork) {
        emit({ _tag: "RunStarted", runToken: state.runVersion, input: text });
      }
      emit({ _tag: "UserMessage", text });
      if (queuedBehindEarlierWork) {
        state.queued.push({
          text,
          kind: "steer",
          uuid: message.uuid ?? "",
        });
        emit({ _tag: "QueueChanged", queued: queuedView() });
      }
      return true;
    };

    const waitForVersion = (version: number) => {
      if (state.lastSettledVersion >= version) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const waiter = () => {
          if (state.lastSettledVersion < version && !state.closed) return;
          state.settleWaiters.delete(waiter);
          resolve();
        };
        state.settleWaiters.add(waiter);
      });
    };

    emit({ _tag: "MetaChanged", meta: state.meta });
    if (!restored) submit(task.prompt);

    return {
      meta: Effect.sync(() => state.meta),
      events: Stream.fromQueue(events),
      history: restored
        ? Effect.succeed(normalizeClaudeHistory(historyRows))
        : undefined,
      send: (text) =>
        Effect.suspend((): Effect.Effect<void, SendError> => {
          if (state.closed) {
            return new SendError({ message: "Subagent session is closed." });
          }
          return submit(text)
            ? Effect.void
            : new SendError({ message: "Subagent session is closed." });
        }),
      interrupt: Effect.promise(async () => {
        if (state.closed) return;
        const hadQueuedWork = state.queued.length > 0;
        if (!state.activeRun && !hadQueuedWork) return;
        const version = state.runVersion;
        state.interruptRequested = state.activeRun;
        input.clear();
        state.queued = [];
        emit({ _tag: "QueueChanged", queued: [] });

        let interruptFailed = false;
        const interruptAndSettle = (async () => {
          try {
            const receipt = await nativeQuery.interrupt();
            const nativeQueueStillOwnsWork = receipt?.still_queued?.some((uuid) =>
              state.submittedUuids.has(uuid),
            );
            if (hadQueuedWork || nativeQueueStillOwnsWork) {
              // The SDK has no public per-message cancel operation. Closing is
              // the only deterministic way to cancel accepted queued prompts.
              input.end();
              nativeQuery.close();
            }
          } catch (error) {
            interruptFailed = true;
            if (!state.closed) {
              emit({ _tag: "BackendError", message: boundedError(error) });
            }
          }
          if (!interruptFailed && state.activeRun) await waitForVersion(version);
        })();

        const finished = await waitBounded(
          interruptAndSettle,
          INTERRUPT_TIMEOUT_MS,
        );
        if (!state.closed && state.activeRun && state.runVersion === version) {
          settle({ _tag: "Interrupted", partialText: partialText() });
        }
        if ((hadQueuedWork || interruptFailed || !finished) && !state.closed) {
          // A failed or timed-out interrupt cannot leave a query able to emit a
          // late terminal result into the next logical run.
          state.closed = true;
          input.end();
          abortController.abort();
          nativeQuery.close();
          Queue.endUnsafe(events);
          notifySettled();
        }
      }),
    } satisfies SubagentSession;
  });

// --- Backend -----------------------------------------------------------------

export function createClaudeBackend(
  dependencies: ClaudeBackendDependencies = defaultClaudeDependencies,
): SubagentBackend {
  return {
    name: "claude",
    capabilities: {
      steering: false,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.sync(() => resolveClaudeBinary() !== undefined),
    spawn: (task) => makeClaudeSession(task, dependencies),
    inspectRestore: (task) =>
      Effect.tryPromise({
        try: async () => {
          const nativeSessionId = task.meta.nativeSessionId;
          if (!nativeSessionId) {
            throw new Error("Claude restore requires a native session id.");
          }
          const messages = await dependencies.getSessionMessages(
            nativeSessionId,
            {
              dir: task.cwd,
              limit: 512,
              includeSystemMessages: true,
            },
          );
          const validated = validateClaudeHistory(
            messages,
            nativeSessionId,
            task.cwd,
          );
          return { history: normalizeClaudeHistory(validated) };
        },
        catch: (error) => new SendError({ message: boundedError(error) }),
      }),
    restore: (task) =>
      makeClaudeSession(task, dependencies, task).pipe(
        Effect.mapError((error) => new SendError({ message: error.message })),
      ),
  };
}

export const claudeBackend = createClaudeBackend();
