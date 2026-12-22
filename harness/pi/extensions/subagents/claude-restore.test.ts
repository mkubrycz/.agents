import assert from "node:assert/strict";
import test from "node:test";
import type {
  SDKMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { Effect, Exit, Fiber, Scope, Stream } from "effect";
import type { RestoreTask, SubagentSession } from "./src/backend.ts";
import {
  buildClaudePermissionOptions,
  createClaudeBackend,
  normalizeClaudeHistory,
  type ClaudeBackendDependencies,
} from "./src/backends/claude.ts";
import type { SubagentEvent } from "./src/domain.ts";

class AsyncMessages implements AsyncIterable<SDKMessage> {
  private pending: SDKMessage[] = [];
  private waiter: ((result: IteratorResult<SDKMessage>) => void) | undefined;
  private closed = false;
  private failure: Error | undefined;

  push(message: SDKMessage) {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter({ value: message, done: false });
    } else {
      this.pending.push(message);
    }
  }

  fail(error: Error) {
    this.failure = error;
    this.finish();
  }

  finish() {
    this.closed = true;
    this.waiter?.({ value: undefined, done: true });
    this.waiter = undefined;
  }

  async *[Symbol.asyncIterator]() {
    while (!this.closed) {
      const pending = this.pending.shift();
      if (pending) {
        yield pending;
        continue;
      }
      const next = await new Promise<IteratorResult<SDKMessage>>((resolve) => {
        this.waiter = resolve;
      });
      if (next.done) {
        if (this.failure) throw this.failure;
        return;
      }
      yield next.value;
    }
    if (this.failure) throw this.failure;
  }
}

const history: SessionMessage[] = [
  {
    type: "user",
    uuid: "history-user",
    session_id: "claude-native",
    parent_tool_use_id: null,
    parent_agent_id: null,
    message: { role: "user", content: "original prompt" },
  },
  {
    type: "assistant",
    uuid: "history-assistant",
    session_id: "claude-native",
    parent_tool_use_id: null,
    parent_agent_id: null,
    message: {
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "historical answer" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  },
];

function assistant(
  uuid: string,
  text: string,
  error?: "authentication_failed" | "max_output_tokens",
  sessionId = "claude-native",
) {
  return {
    type: "assistant",
    uuid,
    session_id: sessionId,
    parent_tool_use_id: null,
    ...(error ? { error } : {}),
    message: {
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text }],
      usage: { input_tokens: 2, output_tokens: 1 },
    },
  } as SDKMessage;
}

function dependencies(
  error?: "authentication_failed" | "max_output_tokens",
  init: { sessionId: string; cwd: string } = {
    sessionId: "claude-native",
    cwd: "/tmp/claude-project",
  },
  resultPatch: Record<string, unknown> = {},
) {
  const output = new AsyncMessages();
  const calls: Array<{ options: Record<string, unknown>; inputs: string[] }> = [];
  const query: ClaudeBackendDependencies["query"] = ((request: {
    prompt: AsyncIterable<{ message: { content: string } }>;
    options: Record<string, unknown>;
  }) => {
    const call = { options: request.options, inputs: [] as string[] };
    calls.push(call);
    void (async () => {
      for await (const input of request.prompt) {
        call.inputs.push(input.message.content);
        output.push({
          type: "system",
          subtype: "init",
          uuid: "new-init",
          session_id: init.sessionId,
          cwd: init.cwd,
          model: "claude-test",
        } as unknown as SDKMessage);
        output.push(assistant("history-assistant", "historical answer"));
        output.push(assistant("new-assistant", "continued answer", error));
        output.push({
          type: "result",
          subtype: "success",
          uuid: "new-result",
          session_id: "claude-native",
          result: "continued answer",
          modelUsage: {},
          ...resultPatch,
        } as unknown as SDKMessage);
      }
    })();
    return Object.assign(output, {
      close: () => output.finish(),
      interrupt: async () => ({ still_queued: [] }),
    });
  }) as unknown as ClaudeBackendDependencies["query"];

  return {
    calls,
    output,
    value: {
      query,
      getSessionMessages: async () => history,
    } satisfies ClaudeBackendDependencies,
  };
}

function manualDependencies(interruptFails = false) {
  const output = new AsyncMessages();
  const inputs: string[] = [];
  let interrupts = 0;
  let closes = 0;
  const query: ClaudeBackendDependencies["query"] = ((request: {
    prompt: AsyncIterable<{ message: { content: string } }>;
  }) => {
    void (async () => {
      for await (const input of request.prompt) {
        inputs.push(input.message.content);
      }
    })();
    return Object.assign(output, {
      close: () => {
        closes++;
        output.finish();
      },
      interrupt: async () => {
        interrupts++;
        if (interruptFails) throw new Error("interrupt transport failed");
        return { still_queued: [] };
      },
    });
  }) as unknown as ClaudeBackendDependencies["query"];
  return {
    output,
    inputs,
    get interrupts() {
      return interrupts;
    },
    get closes() {
      return closes;
    },
    value: {
      query,
      getSessionMessages: async () => history,
    } satisfies ClaudeBackendDependencies,
  };
}

function init(uuid: string, sessionId = "claude-native", cwd = "/tmp/claude-project") {
  return {
    type: "system",
    subtype: "init",
    uuid,
    session_id: sessionId,
    cwd,
    model: "claude-test",
  } as unknown as SDKMessage;
}

function result(uuid: string, text: string, sessionId = "claude-native") {
  return {
    type: "result",
    subtype: "success",
    uuid,
    session_id: sessionId,
    result: text,
    errors: [],
    modelUsage: {},
  } as unknown as SDKMessage;
}

function task(projectTrusted = false): RestoreTask {
  return {
    prompt: "original prompt",
    title: "restored Claude",
    cwd: "/tmp/claude-project",
    parent: { parentCwd: "/tmp/claude-project", projectTrusted },
    meta: {
      backend: "claude",
      nativeSessionId: "claude-native",
      sessionFilePath: "/diagnostic/only.jsonl",
    },
  };
}

async function openSpawned(
  deps: ClaudeBackendDependencies,
): Promise<{ session: SubagentSession; scope: Scope.Closeable; events: SubagentEvent[]; pump: Fiber.Fiber<void> }> {
  const backend = createClaudeBackend(deps);
  const scope = await Effect.runPromise(Scope.make());
  const session = await Effect.runPromise(
    Scope.provide(backend.spawn(task()), scope),
  );
  const events: SubagentEvent[] = [];
  const pump = Effect.runFork(
    Stream.runForEach(session.events, (event) =>
      Effect.sync(() => events.push(event)),
    ),
  );
  return { session, scope, events, pump };
}

async function openRestored(
  deps: ClaudeBackendDependencies,
  restoreTask = task(),
): Promise<{ session: SubagentSession; scope: Scope.Closeable; events: SubagentEvent[]; pump: Fiber.Fiber<void> }> {
  const backend = createClaudeBackend(deps);
  const scope = await Effect.runPromise(Scope.make());
  const session = await Effect.runPromise(
    Scope.provide(backend.restore!(restoreTask), scope),
  );
  const events: SubagentEvent[] = [];
  const pump = Effect.runFork(
    Stream.runForEach(session.events, (event) =>
      Effect.sync(() => events.push(event)),
    ),
  );
  return { session, scope, events, pump };
}

async function waitForEventCount(
  events: SubagentEvent[],
  tag: SubagentEvent["_tag"],
  count: number,
) {
  const deadline = Date.now() + 2_000;
  while (events.filter((event) => event._tag === tag).length < count) {
    if (Date.now() > deadline) {
      throw new Error(`fake Claude stream did not emit ${count} ${tag} events`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function waitForSettlement(events: SubagentEvent[]) {
  await waitForEventCount(events, "RunSettled", 1);
}

test("Claude history normalization is bounded and filters UUID and explicit replay", () => {
  const replay = { ...history[0]!, uuid: "replay", isReplay: true } as SessionMessage;
  assert.deepEqual(normalizeClaudeHistory([...history, history[1]!, replay]), [
    { kind: "user", text: "original prompt" },
    {
      kind: "assistant",
      parts: [{ type: "text", text: "historical answer" }],
    },
  ]);
});

test("Claude restore starts idle then resumes the native id without replaying the prompt", async () => {
  const fake = dependencies();
  const opened = await openRestored(fake.value);
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.calls[0]?.inputs, []);
    assert.equal(fake.calls[0]?.options.resume, "claude-native");
    assert.deepEqual(fake.calls[0]?.options.settingSources, ["user"]);

    await Effect.runPromise(opened.session.send("new continuation"));
    await waitForSettlement(opened.events);

    assert.deepEqual(fake.calls[0]?.inputs, ["new continuation"]);
    assert.deepEqual(
      opened.events.filter((event) => event._tag === "UserMessage"),
      [{ _tag: "UserMessage", text: "new continuation" }],
    );
    const assistantMessages = opened.events.filter(
      (event) => event._tag === "AssistantMessage",
    );
    assert.equal(assistantMessages.length, 1);
    assert.equal((await Effect.runPromise(opened.session.meta)).nativeSessionId, "claude-native");
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude setting sources follow current trust", async () => {
  const fake = dependencies();
  const opened = await openRestored(fake.value, task(true));
  try {
    assert.equal(fake.calls[0]?.options.settingSources, undefined);
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude permission options enforce read-only default and sandboxed workspace-write without bypassing checks", async () => {
  const readOnly = buildClaudePermissionOptions({ cwd: "/tmp/claude-project" });
  assert.equal(readOnly.permissionMode, "dontAsk");
  assert.equal("allowDangerouslySkipPermissions" in readOnly, false);
  assert.deepEqual(readOnly.tools, ["Read", "Glob", "Grep"]);
  assert.deepEqual(readOnly.allowedTools, ["Read", "Glob", "Grep"]);
  assert.ok(readOnly.disallowedTools.includes("Edit"));
  assert.ok(readOnly.disallowedTools.includes("Write"));
  assert.ok(readOnly.disallowedTools.includes("Bash"));
  assert.ok(readOnly.disallowedTools.includes("WebFetch"));
  assert.ok(readOnly.disallowedTools.includes("mcp__*"));

  const workspaceWrite = buildClaudePermissionOptions({
    cwd: "/tmp/claude-project",
    permissionMode: "workspace-write",
  });
  assert.equal(workspaceWrite.permissionMode, "acceptEdits");
  assert.equal("allowDangerouslySkipPermissions" in workspaceWrite, false);
  assert.deepEqual(workspaceWrite.tools, [
    "Read",
    "Glob",
    "Grep",
    "Edit",
    "Write",
    "NotebookEdit",
    "Bash",
  ]);
  assert.deepEqual(workspaceWrite.allowedTools, ["Read", "Glob", "Grep"]);
  assert.deepEqual(workspaceWrite.disallowedTools, [
    "Agent",
    "Task",
    "AskUserQuestion",
    "mcp__*",
  ]);
  assert.deepEqual(workspaceWrite.sandbox, {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    filesystem: { allowWrite: ["/tmp/claude-project"] },
  });
  assert.equal(typeof workspaceWrite.canUseTool, "function");
  const denied = await workspaceWrite.canUseTool!(
    "Bash",
    {},
    {
      signal: new AbortController().signal,
      toolUseID: "tool-1",
      requestId: "req-1",
    },
  );
  assert.equal(denied?.behavior, "deny");

  const fake = dependencies();
  const opened = await openRestored(fake.value, {
    ...task(),
    permissionMode: "read-only",
  });
  try {
    assert.equal(fake.calls[0]?.options.permissionMode, "dontAsk");
    assert.deepEqual(fake.calls[0]?.options.tools, ["Read", "Glob", "Grep"]);
    assert.equal(fake.calls[0]?.options.allowDangerouslySkipPermissions, undefined);
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude restore rejects mixed native histories before opening a query", async () => {
  const fake = dependencies();
  const backend = createClaudeBackend({
    ...fake.value,
    getSessionMessages: async () => [
      history[0]!,
      { ...history[1]!, session_id: "different-native" },
    ],
  });
  await assert.rejects(
    Effect.runPromise(backend.inspectRestore!(task())),
    /does not belong/,
  );
  await assert.rejects(
    Effect.scoped(backend.restore!(task())).pipe(Effect.runPromise),
    /does not belong/,
  );
  assert.equal(fake.calls.length, 0);
});

test("Claude restore rejects a mismatched first live init", async () => {
  const fake = dependencies(undefined, {
    sessionId: "forged-native",
    cwd: "/tmp/other-project",
  });
  const opened = await openRestored(fake.value);
  try {
    await Effect.runPromise(opened.session.send("new continuation"));
    await waitForSettlement(opened.events);
    assert.ok(opened.events.some((event) => event._tag === "ResumeUnavailable"));
    const settled = opened.events.find((event) => event._tag === "RunSettled");
    assert.equal(
      settled?._tag === "RunSettled" ? settled.outcome._tag : undefined,
      "Failed",
    );
    assert.equal((await Effect.runPromise(opened.session.meta)).nativeSessionId, "claude-native");
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude iterator failure while idle marks restore unavailable", async () => {
  const fake = dependencies();
  const opened = await openRestored(fake.value);
  try {
    fake.output.fail(new Error("idle iterator died"));
    const deadline = Date.now() + 2_000;
    while (!opened.events.some((event) => event._tag === "ResumeUnavailable")) {
      if (Date.now() > deadline) throw new Error("idle failure was not emitted");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.match(
      opened.events.find((event) => event._tag === "ResumeUnavailable")?.message ?? "",
      /idle iterator died/,
    );
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude max_output_tokens recovery can still finish successfully", async () => {
  const fake = dependencies("max_output_tokens");
  const opened = await openRestored(fake.value);
  try {
    await Effect.runPromise(opened.session.send("continue recovered output"));
    await waitForSettlement(opened.events);
    assert.equal(
      opened.events.some((event) => event._tag === "ResumeUnavailable"),
      false,
    );
    const settled = opened.events.find((event) => event._tag === "RunSettled");
    assert.equal(
      settled?._tag === "RunSettled" ? settled.outcome._tag : undefined,
      "Completed",
    );
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude queues B, C, and gap-time D as independent FIFO turns", async () => {
  const fake = manualDependencies();
  const opened = await openSpawned(fake.value);
  try {
    await waitForEventCount(opened.events, "RunStarted", 1);
    fake.output.push(init("init-a"));
    await Effect.runPromise(opened.session.send("B"));
    await Effect.runPromise(opened.session.send("C"));
    fake.output.push(assistant("assistant-a", "result A"));
    fake.output.push(result("result-a", "result A"));
    await waitForEventCount(opened.events, "RunSettled", 1);

    // The native result has settled A, but no B activity has arrived yet.
    await Effect.runPromise(opened.session.send("D"));
    for (const [index, text] of ["B", "C", "D"].entries()) {
      fake.output.push(init(`init-${text.toLowerCase()}`));
      fake.output.push(assistant(`assistant-${text.toLowerCase()}`, `result ${text}`));
      fake.output.push(result(`result-${text.toLowerCase()}`, `result ${text}`));
      await waitForEventCount(opened.events, "RunSettled", index + 2);
    }

    assert.deepEqual(
      opened.events.flatMap((event) =>
        event._tag === "RunStarted" ? [event.input] : [],
      ),
      ["original prompt", "B", "C", "D"],
    );
    assert.deepEqual(
      opened.events.flatMap((event) =>
        event._tag === "RunSettled" && event.outcome._tag === "Completed"
          ? [event.outcome.finalText]
          : [],
      ),
      ["result A", "result B", "result C", "result D"],
    );
    assert.deepEqual(fake.inputs, ["original prompt", "B", "C", "D"]);
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude cancellation closes queued native work in the post-result gap", async () => {
  const fake = manualDependencies();
  const opened = await openSpawned(fake.value);
  try {
    fake.output.push(init("init-a"));
    await Effect.runPromise(opened.session.send("B"));
    fake.output.push(result("result-a", "result A"));
    await waitForSettlement(opened.events);

    await Effect.runPromise(opened.session.interrupt);
    assert.equal(fake.interrupts, 1);
    assert.deepEqual(
      opened.events.flatMap((event) =>
        event._tag === "RunStarted" ? [event.input] : [],
      ),
      ["original prompt"],
    );
    await assert.rejects(
      Effect.runPromise(opened.session.send("C")),
      /closed/,
    );
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("fresh Claude sessions accept documented pre-init hooks with matching provenance", async () => {
  const fake = manualDependencies();
  const opened = await openSpawned(fake.value);
  try {
    for (const subtype of ["hook_started", "hook_progress", "hook_response"] as const) {
      fake.output.push({
        type: "system",
        subtype,
        uuid: `hook-${subtype}`,
        session_id: "fresh-native",
        hook_id: "hook-id",
        hook_name: "SessionStart",
        hook_event: "SessionStart",
        ...(subtype === "hook_progress"
          ? { stdout: "", stderr: "", output: "" }
          : {}),
        ...(subtype === "hook_response"
          ? { stdout: "", stderr: "", output: "", outcome: "success" }
          : {}),
      } as unknown as SDKMessage);
    }
    // SDK 0.3.218 emits untyped command_lifecycle messages between the
    // SessionStart hook response and init when using streaming input.
    for (const subtype of ["started", "completed"]) {
      fake.output.push({
        type: "command_lifecycle",
        subtype,
        uuid: `command-${subtype}`,
        session_id: "fresh-native",
      } as unknown as SDKMessage);
    }
    fake.output.push(init("fresh-init", "fresh-native"));
    fake.output.push(assistant("fresh-assistant", "fresh answer", undefined, "fresh-native"));
    fake.output.push(result("fresh-result", "fresh answer", "fresh-native"));
    await waitForSettlement(opened.events);

    assert.equal(
      opened.events.some((event) => event._tag === "ResumeUnavailable"),
      false,
    );
    assert.equal(
      (await Effect.runPromise(opened.session.meta)).nativeSessionId,
      "fresh-native",
    );
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("fresh Claude pre-init messages require non-empty consistent provenance", async (t) => {
  for (const kind of ["empty hook id", "changed command id"] as const) {
    await t.test(kind, async () => {
      const fake = manualDependencies();
      const opened = await openSpawned(fake.value);
      try {
        if (kind === "empty hook id") {
          fake.output.push({
            type: "system",
            subtype: "hook_started",
            uuid: "empty-hook",
            session_id: "",
            hook_id: "hook-id",
            hook_name: "SessionStart",
            hook_event: "SessionStart",
          } as unknown as SDKMessage);
        } else {
          fake.output.push({
            type: "system",
            subtype: "hook_started",
            uuid: "valid-hook",
            session_id: "fresh-native",
            hook_id: "hook-id",
            hook_name: "SessionStart",
            hook_event: "SessionStart",
          } as unknown as SDKMessage);
          fake.output.push({
            type: "command_lifecycle",
            subtype: "started",
            uuid: "wrong-command",
            session_id: "other-native",
          } as unknown as SDKMessage);
        }
        await waitForSettlement(opened.events);
        assert.ok(
          opened.events.some((event) => event._tag === "ResumeUnavailable"),
        );
      } finally {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void));
        await Effect.runPromise(Fiber.await(opened.pump));
      }
    });
  }
});

test("Claude rejects missing provenance after init and on restored sessions", async (t) => {
  for (const kind of ["assistant", "result"] as const) {
    await t.test(kind, async () => {
      const fake = manualDependencies();
      const opened = await openRestored(fake.value);
      try {
        await Effect.runPromise(opened.session.send("continue"));
        fake.output.push(init("valid-init"));
        const message =
          kind === "assistant"
            ? assistant("missing-assistant", "forged")
            : result("missing-result", "forged");
        fake.output.push({ ...message, session_id: undefined } as SDKMessage);
        await waitForSettlement(opened.events);
        assert.ok(
          opened.events.some((event) => event._tag === "ResumeUnavailable"),
        );
      } finally {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void));
        await Effect.runPromise(Fiber.await(opened.pump));
      }
    });
  }
});

test("Claude interrupt failure closes the query and blocks late settlement", async () => {
  const fake = manualDependencies(true);
  const opened = await openSpawned(fake.value);
  try {
    fake.output.push(init("init-a"));
    await Effect.runPromise(opened.session.interrupt);
    await waitForSettlement(opened.events);
    assert.equal(fake.interrupts, 1);
    assert.equal(fake.closes, 1);

    fake.output.push(result("late-result", "must not settle again"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      opened.events.filter((event) => event._tag === "RunSettled").length,
      1,
    );
    await assert.rejects(
      Effect.runPromise(opened.session.send("too late")),
      /closed/,
    );
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude rejects wrong-session mature and restored messages", async (t) => {
  for (const kind of ["assistant", "result", "init", "hook"] as const) {
    await t.test(kind, async () => {
      const fake = manualDependencies();
      const opened = await openRestored(fake.value);
      try {
        await Effect.runPromise(opened.session.send("continue"));
        fake.output.push(init("valid-init"));
        if (kind === "assistant") {
          fake.output.push({
            ...assistant("wrong-assistant", "forged"),
            session_id: "wrong-native",
          } as SDKMessage);
        } else if (kind === "result") {
          fake.output.push(result("wrong-result", "forged", "wrong-native"));
        } else if (kind === "init") {
          fake.output.push(init("wrong-init", "wrong-native"));
        } else {
          fake.output.push({
            type: "system",
            subtype: "hook_started",
            uuid: "wrong-hook",
            session_id: "wrong-native",
            hook_id: "hook-id",
            hook_name: "SessionStart",
            hook_event: "SessionStart",
          } as unknown as SDKMessage);
        }
        await waitForSettlement(opened.events);
        assert.ok(
          opened.events.some((event) => event._tag === "ResumeUnavailable"),
        );
        const settled = opened.events.find((event) => event._tag === "RunSettled");
        assert.equal(
          settled?._tag === "RunSettled" ? settled.outcome._tag : undefined,
          "Failed",
        );
      } finally {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void));
        await Effect.runPromise(Fiber.await(opened.pump));
      }
    });
  }
});

test("Claude success subtype still fails on is_error, api_error_status, or errors", async (t) => {
  const failures: Array<[string, Record<string, unknown>, RegExp]> = [
    ["is_error", { is_error: true }, /is_error/],
    ["api_error_status", { api_error_status: 401 }, /API status 401/],
    ["errors", { errors: ["oauth token expired"] }, /oauth token expired/],
    ["error_message", { error_message: "request failed" }, /request failed/],
    ["terminal_reason", { terminal_reason: "api_error" }, /api_error/],
    [
      "fast_mode_state",
      { fast_mode_state: { errorCode: "credits_required" } },
      /credits_required/,
    ],
    [
      "permission_denials_unrecovered",
      {
        result: "",
        permission_denials: [{ tool_name: "Bash", tool_use_id: "t", tool_input: {} }],
      },
      /permission denied/,
    ],
  ];
  for (const [name, patch, expected] of failures) {
    await t.test(name, async () => {
      const fake = dependencies(undefined, undefined, patch);
      const opened = await openRestored(fake.value);
      try {
        await Effect.runPromise(opened.session.send("continue"));
        await waitForSettlement(opened.events);
        const settled = opened.events.find((event) => event._tag === "RunSettled");
        assert.equal(settled?._tag, "RunSettled");
        if (settled?._tag === "RunSettled") {
          assert.equal(settled.outcome._tag, "Failed");
          if (settled.outcome._tag === "Failed") {
            assert.match(settled.outcome.errorText, expected);
          }
        }
        if (name === "api_error_status" || name === "errors") {
          assert.ok(
            opened.events.some((event) => event._tag === "ResumeUnavailable"),
          );
        }
      } finally {
        await Effect.runPromise(Scope.close(opened.scope, Exit.void));
        await Effect.runPromise(Fiber.await(opened.pump));
      }
    });
  }
});

test("Claude recovered permission_denials on a non-error success complete with a diagnostic", async () => {
  const fake = dependencies(undefined, undefined, {
    permission_denials: [{ tool_name: "WebFetch", tool_use_id: "t", tool_input: {} }],
  });
  const opened = await openRestored(fake.value);
  try {
    await Effect.runPromise(opened.session.send("continue"));
    await waitForSettlement(opened.events);
    const settled = opened.events.find((event) => event._tag === "RunSettled");
    assert.equal(settled?._tag, "RunSettled");
    if (settled?._tag === "RunSettled") {
      assert.equal(settled.outcome._tag, "Completed");
      if (settled.outcome._tag === "Completed") {
        assert.equal(settled.outcome.finalText, "continued answer");
      }
    }
    const diag = opened.events.find((event) => event._tag === "BackendError");
    assert.match(diag?._tag === "BackendError" ? diag.message : "", /permission denial/);
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});

test("Claude assistant authentication errors override nominal success results", async () => {
  const fake = dependencies("authentication_failed");
  const opened = await openRestored(fake.value);
  try {
    await Effect.runPromise(opened.session.send("new continuation"));
    await waitForSettlement(opened.events);
    assert.ok(
      opened.events.some((event) => event._tag === "ResumeUnavailable"),
    );
    assert.ok(
      opened.events.findIndex((event) => event._tag === "RunSettled") <
        opened.events.findIndex((event) => event._tag === "ResumeUnavailable"),
    );
    const settled = opened.events.find((event) => event._tag === "RunSettled");
    assert.equal(settled?._tag, "RunSettled");
    if (settled?._tag === "RunSettled") {
      assert.equal(settled.outcome._tag, "Failed");
      if (settled.outcome._tag === "Failed") {
        assert.match(settled.outcome.errorText, /authentication_failed/);
      }
    }
  } finally {
    await Effect.runPromise(Scope.close(opened.scope, Exit.void));
    await Effect.runPromise(Fiber.await(opened.pump));
  }
});
