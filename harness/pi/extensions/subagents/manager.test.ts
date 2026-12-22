/**
 * End-to-end smoke tests: manager behavior through a real ManagedRuntime,
 * exactly as the tool handlers drive it. The registry is test-only: scripted
 * stub sessions registered under the claude/codex names (the production
 * backends launch real processes and have their own live test files), plus
 * the real pi backend for its cheap registry precondition.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { Cause, Duration, Effect, Layer, ManagedRuntime, Queue, Stream } from "effect";
import { BackendRegistry, type SubagentBackend } from "./src/backend.ts";
import { piBackend } from "./src/backends/pi.ts";
import { makeStubBackend } from "./src/backends/stub.ts";
import type {
  BackendName,
  ParentContext,
  SpawnTask,
  SubagentEvent,
} from "./src/domain.ts";
import {
  CHECKPOINT_CUSTOM_TYPE,
  MAX_RUNS_PER_CHILD,
  checkpointData,
  deliveryKey,
  reconstructPersistence,
  type PersistedChild,
} from "./src/persistence.ts";
import {
  MAX_TRACKED,
  SubagentManager,
  SubagentManagerLive,
  type SubagentManagerShape,
} from "./src/manager.ts";
import { runTool } from "./src/runtime.ts";

const TestRegistryLive = Layer.sync(BackendRegistry, () => {
  const backends: SubagentBackend[] = [
    piBackend,
    makeStubBackend({
      backend: "claude",
      defaultModelLabel: "claude/sonnet",
      contextWindow: 200_000,
      toolName: "Bash",
      cadenceMs: 1,
    }),
    makeStubBackend({
      backend: "codex",
      defaultModelLabel: "codex/gpt-5-codex",
      contextWindow: 272_000,
      toolName: "shell",
      cadenceMs: 1,
    }),
  ];
  return new Map<BackendName, SubagentBackend>(
    backends.map((backend) => [backend.name, backend]),
  );
});

const createTestRuntime = () =>
  ManagedRuntime.make(
    SubagentManagerLive.pipe(Layer.provide(TestRegistryLive)),
  );

const parent: ParentContext = {
  parentCwd: process.cwd(),
  projectTrusted: false,
};

function task(prompt: string): SpawnTask {
  return { prompt, title: "test", cwd: process.cwd(), parent };
}

interface ControlledSession {
  readonly sends: string[];
  interrupts: number;
  closed: boolean;
  emit(event: SubagentEvent): void;
  end(): void;
}

function controlledBackend(
  opens: boolean[] = [],
  backendName: BackendName = "claude",
  steering = false,
  onSend?: (session: ControlledSession, text: string) => void,
) {
  const sessions: ControlledSession[] = [];
  const open = (spawnTask: SpawnTask, restored: boolean) =>
    Effect.gen(function* () {
      opens.push(spawnTask.parent.projectTrusted);
      const events = yield* Queue.make<SubagentEvent, Cause.Done>();
      const controlled: ControlledSession = {
        sends: [],
        interrupts: 0,
        closed: false,
        emit: (event) => Queue.offerUnsafe(events, event),
        end: () => Queue.endUnsafe(events),
      };
      sessions.push(controlled);
      if (!restored) {
        controlled.emit({
          _tag: "RunStarted",
          runToken: 1,
          input: spawnTask.prompt,
        });
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          controlled.closed = true;
          Queue.endUnsafe(events);
        }),
      );
      return {
        meta: Effect.succeed({
          backend: backendName,
          nativeSessionId: "controlled-native",
          sessionFilePath: "/tmp/controlled-native.jsonl",
        }),
        history: Effect.succeed([]),
        events: Stream.fromQueue(events),
        send: (text: string) =>
          Effect.sync(() => {
            controlled.sends.push(text);
            onSend?.(controlled, text);
          }),
        interrupt: Effect.sync(() => {
          controlled.interrupts++;
          controlled.emit({ _tag: "QueueChanged", queued: [] });
        }),
      };
    });
  const backend: SubagentBackend = {
    name: backendName,
    capabilities: {
      steering,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.succeed(true),
    spawn: (spawnTask) => open(spawnTask, false),
    inspectRestore: () => Effect.succeed({ history: [] }),
    restore: (spawnTask) => open(spawnTask, true),
  };
  return { backend, sessions };
}

function runtimeFor(backend: SubagentBackend) {
  return ManagedRuntime.make(
    SubagentManagerLive.pipe(
      Layer.provide(
        Layer.succeed(
          BackendRegistry,
          new Map<BackendName, SubagentBackend>([[backend.name, backend]]),
        ),
      ),
    ),
  );
}

function gatedRestoreBackend() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opens: boolean[] = [];
  const sessions: Array<{ closed: boolean; sends: string[] }> = [];
  const backend: SubagentBackend = {
    name: "claude",
    capabilities: {
      steering: false,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.succeed(true),
    spawn: () => Effect.die("unused"),
    inspectRestore: () => Effect.succeed({ history: [] }),
    restore: (restoreTask) =>
      Effect.gen(function* () {
        const state = { closed: false, sends: [] as string[] };
        sessions.push(state);
        opens.push(restoreTask.parent.projectTrusted);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            state.closed = true;
          }),
        );
        if (sessions.length === 1) yield* Effect.promise(() => gate);
        return {
          meta: Effect.succeed({ backend: "claude" as const }),
          history: Effect.succeed([]),
          events: Stream.never,
          send: (text: string) =>
            Effect.sync(() => {
              state.sends.push(text);
            }),
          interrupt: Effect.void,
        };
      }),
  };
  return { backend, opens, sessions, release };
}

async function waitUntil(predicate: () => boolean, message: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

async function withManager(
  run: (
    manager: SubagentManagerShape,
    runtime: ReturnType<typeof createTestRuntime>,
  ) => Promise<void>,
) {
  const runtime = createTestRuntime();
  try {
    const manager = await runtime.runPromise(SubagentManager);
    await run(manager, runtime);
  } finally {
    await runtime.dispose();
  }
}

test("stub subagent completes and delivers a final result", async () => {
  await withManager(async (manager, runtime) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    manager.view.setOnSettled((snap, consumed) =>
      settled.push({ id: snap.id, consumed }),
    );

    const snap = await runTool(
      runtime,
      manager.spawn("claude", task("Say hello to the tests")),
    );
    assert.equal(snap.status, "running");
    assert.equal(snap.backend, "claude");
    assert.ok(snap.meta.sessionFilePath);

    await runTool(runtime, manager.waitFor([snap.id]));
    const done = manager.view.get(snap.id);
    assert.ok(done);
    assert.equal(done.status, "done");
    assert.match(
      done.finalText,
      /\[stub:claude\] completed: Say hello to the tests/,
    );
    assert.ok(done.turns >= 2);
    assert.ok(done.transcript.some((item) => item.kind === "toolResult"));
    // The waitFor marked the settle as consumed.
    assert.deepEqual(settled, [{ id: snap.id, consumed: true }]);
  });
});

test("FAIL: prompts settle as errors; unconsumed settles are delivered", async () => {
  await withManager(async (manager, runtime) => {
    const settled: Array<{ id: string; consumed: boolean }> = [];
    manager.view.setOnSettled((snap, consumed) =>
      settled.push({ id: snap.id, consumed }),
    );

    const snap = await runTool(
      runtime,
      manager.spawn("codex", task("FAIL: blow up please")),
    );
    // Poll without wait-interest so the settle is delivered unconsumed.
    while (manager.view.get(snap.id)?.status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const failed = manager.view.get(snap.id);
    assert.equal(failed?.status, "error");
    assert.match(failed?.errorText ?? "", /task failed/);
    assert.deepEqual(settled, [{ id: snap.id, consumed: false }]);
  });
});

test("cancel interrupts a running stub subagent", async () => {
  await withManager(async (manager, runtime) => {
    const snap = await runTool(
      runtime,
      manager.spawn("claude", task("Long running task")),
    );
    const report = await runTool(runtime, manager.cancel([snap.id]));
    assert.deepEqual(report, [
      { id: snap.id, title: "test", status: "error", cancelled: true },
    ]);
    assert.equal(manager.view.get(snap.id)?.errorText, "Run was aborted");
  });
});

test("a gated late terminal cannot settle the run sent immediately after cancel", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    await waitUntil(
      () => checkpoints.length >= 2,
      "initial native RunStarted was not folded",
    );

    await runTool(runtime, manager.cancel([started.id]));
    await runTool(runtime, manager.send(started.id, "B"));
    const continued = controlled.sessions[1]!;
    continued.emit({ _tag: "RunStarted", runToken: 2, input: "B" });

    // A delayed terminal carrying the old token cannot settle the new run.
    continued.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Interrupted", partialText: "late A" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(manager.view.get(started.id)?.status, "running");
    assert.equal(manager.view.get(started.id)?.finalText, "");

    continued.emit({
      _tag: "RunSettled",
      runToken: 2,
      outcome: { _tag: "Completed", finalText: "result B" },
    });
    await runTool(runtime, manager.waitFor([started.id]));
    assert.equal(manager.view.get(started.id)?.finalText, "result B");
    assert.deepEqual(checkpoints.at(-1)?.runs.map((run) => run.input), [
      "A",
      "B",
    ]);
  } finally {
    await runtime.dispose();
  }
});

test("spawn origin propagates to ids, snapshots, and settlement", async () => {
  await withManager(async (manager, runtime) => {
    const settled: Array<{ id: string; origin: string }> = [];
    manager.view.setOnSettled((snap) =>
      settled.push({ id: snap.id, origin: snap.origin }),
    );

    const model = await runTool(
      runtime,
      manager.spawn("codex", task("model task")),
    );
    const btw = await runTool(
      runtime,
      manager.spawn("claude", { ...task("side question"), origin: "btw" }),
    );

    assert.match(model.id, /^sa-/);
    assert.equal(model.origin, "model");
    assert.match(btw.id, /^btw-/);
    assert.equal(btw.origin, "btw");

    await runTool(runtime, manager.cancel([model.id, btw.id]));
    assert.deepEqual(
      settled.sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: btw.id, origin: "btw" },
        { id: model.id, origin: "model" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});

test("the global concurrency cap includes by-the-way sessions", async () => {
  await withManager(async (manager, runtime) => {
    const tasks: SpawnTask[] = [
      { ...task("side question"), origin: "btw" },
      task("Task 2"),
      task("Task 3"),
      task("Task 4"),
    ];
    const spawns = await runTool(
      runtime,
      Effect.forEach(tasks, (spawnTask) => manager.spawn("codex", spawnTask), {
        concurrency: "unbounded",
      }),
    );
    assert.equal(spawns.length, 4);
    await assert.rejects(
      runTool(
        runtime,
        manager.spawn("codex", {
          ...task("another side question"),
          origin: "btw",
        }),
      ),
      /Max 4 subagents/,
    );
  });
});

test("the concurrency cap rejects a fifth running subagent", async () => {
  await withManager(async (manager, runtime) => {
    const spawns = await runTool(
      runtime,
      Effect.forEach(
        [1, 2, 3, 4],
        (n) => manager.spawn("codex", task(`Task ${n}`)),
        { concurrency: "unbounded" },
      ),
    );
    assert.equal(spawns.length, 4);
    await assert.rejects(
      runTool(runtime, manager.spawn("codex", task("Task 5"))),
      /Max 4 subagents/,
    );
  });
});

test("spawn closes its scope when the exact initial checkpoint is rejected", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: () => false }),
    );
    await assert.rejects(
      runTool(runtime, manager.spawn("claude", task("must be durable"))),
      /rejected the initial subagent checkpoint/,
    );
    assert.equal(controlled.sessions[0]?.closed, true);
    assert.equal(manager.view.size(), 0);
  } finally {
    await runtime.dispose();
  }
});

test("a rejected later run-start checkpoint detaches before native send", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let reject = false;
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({
        checkpoint: (child) => {
          checkpoints.push(child);
          return !reject;
        },
      }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    await waitUntil(
      () => checkpoints.length >= 2,
      "initial native RunStarted was not folded",
    );
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done A" },
    });
    await runTool(runtime, manager.waitFor([started.id]));

    reject = true;
    await assert.rejects(
      runTool(runtime, manager.send(started.id, "must not start")),
      /rejected the run-start checkpoint/,
    );
    await waitUntil(() => controlled.sessions[0]!.closed, "scope stayed open");
    assert.deepEqual(controlled.sessions[0]!.sends, []);
    assert.equal(manager.view.get(started.id)?.resumable, false);
  } finally {
    await runtime.dispose();
  }
});

test("a rejected settlement checkpoint detaches without reporting delivery", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const delivered: string[] = [];
    manager.view.setOnSettled((snap) => delivered.push(snap.id));
    await runtime.runPromise(
      manager.setPersistence({
        checkpoint: (child) => child.runs.at(-1)?.status === "running",
      }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "not durable" },
    });

    await waitUntil(() => controlled.sessions[0]!.closed, "scope stayed open");
    assert.deepEqual(delivered, []);
    assert.equal(manager.view.get(started.id)?.resumable, false);
    assert.deepEqual(await runtime.runPromise(manager.pendingResults), []);
    assert.match(
      manager.view.get(started.id)?.restoreError ?? "",
      /rejected the run settlement checkpoint/,
    );
  } finally {
    await runtime.dispose();
  }
});

test("a rejected queued run checkpoint stops it and drains later reservations", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let reject = false;
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({
        checkpoint: (child) => {
          checkpoints.push(child);
          return !reject;
        },
      }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    reject = true;
    native.emit({ _tag: "RunStarted", runToken: 2, input: "B" });
    await waitUntil(() => native.closed, "scope stayed open");

    const runs = checkpoints.at(-1)!.runs;
    assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C"]);
    assert.equal(runs[1]?.status, "error");
    assert.equal(runs[2]?.status, "error");
    assert.equal(runs[2]?.delivery, "consumed");
  } finally {
    await runtime.dispose();
  }
});

test("a delayed native start and terminal are ignored without an explicit send", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    native.emit({ _tag: "RunStarted", runToken: 2, input: "late B" });
    native.emit({
      _tag: "RunSettled",
      runToken: 2,
      outcome: { _tag: "Completed", finalText: "late result" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(manager.view.get(started.id)?.status, "done");
    assert.equal(manager.view.get(started.id)?.finalText, "done A");
    assert.deepEqual(checkpoints.at(-1)?.runs.map((run) => run.input), ["A"]);
  } finally {
    await runtime.dispose();
  }
});

test("Pi active steering stays inside the current run without a reservation", async () => {
  const controlled = controlledBackend([], "pi", true);
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("pi", task("A")));
    await runTool(runtime, manager.send(started.id, "steer A"));
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "steered result" },
    });
    await runTool(runtime, manager.waitFor([started.id]));

    assert.deepEqual(controlled.sessions[0]!.sends, ["steer A"]);
    assert.deepEqual(checkpoints.at(-1)?.runs.map((run) => run.input), ["A"]);
  } finally {
    await runtime.dispose();
  }
});

test("Pi queues a fresh turn across isStreaming false until the old settle", async () => {
  const controlled = controlledBackend([], "pi", true);
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("pi", task("A")));
    const native = controlled.sessions[0]!;
    await runTool(runtime, manager.send(started.id, "B"));
    native.emit({
      _tag: "QueueChanged",
      queued: [{ text: "B", kind: "follow-up" }],
    });
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done A" },
    });
    native.emit({ _tag: "RunStarted", runToken: 2, input: "B" });
    native.emit({ _tag: "QueueChanged", queued: [] });
    native.emit({
      _tag: "RunSettled",
      runToken: 2,
      outcome: { _tag: "Completed", finalText: "done B" },
    });
    await runTool(runtime, manager.waitFor([started.id]));

    assert.deepEqual(checkpoints.at(-1)?.runs.map((run) => run.input), ["A", "B"]);
    assert.equal(manager.view.get(started.id)?.finalText, "done B");
  } finally {
    await runtime.dispose();
  }
});

test("Pi preserves a settled run when idle send races manager folding", async () => {
  const controlled = controlledBackend([], "pi", true, (native, text) => {
    native.emit({
      _tag: "QueueChanged",
      queued: [{ text, kind: "follow-up" }],
    });
    native.emit({ _tag: "QueueChanged", queued: [] });
    native.emit({ _tag: "RunStarted", runToken: 2, input: text });
    native.emit({
      _tag: "RunSettled",
      runToken: 2,
      outcome: { _tag: "Completed", finalText: "done B" },
    });
  });
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("pi", task("A")));
    const native = controlled.sessions[0]!;

    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done A" },
    });
    assert.equal(manager.view.get(started.id)?.status, "running");

    await runTool(runtime, manager.send(started.id, "B"));
    await waitUntil(
      () => checkpoints.at(-1)?.runs.at(-1)?.finalText === "done B",
      "B did not persist",
    );
    await runTool(runtime, manager.waitFor([started.id]));

    const persisted = checkpoints.at(-1)!;
    assert.deepEqual(persisted.runs.map((run) => run.input), ["A", "B"]);
    assert.deepEqual(persisted.runs.map((run) => run.finalText), [
      "done A",
      "done B",
    ]);
    assert.equal(manager.view.get(started.id)?.finalText, "done B");
  } finally {
    await runtime.dispose();
  }
});

test("pi spawn fails fast without the parent model registry", async () => {
  await withManager(async (manager, runtime) => {
    await assert.rejects(
      runTool(runtime, manager.spawn("pi", task("needs a registry"))),
      /model registry/,
    );
    // The failed spawn must release its concurrency reservation.
    const snap = await runTool(runtime, manager.spawn("codex", task("ok")));
    assert.equal(snap.backend, "codex");
  });
});

test("idle restarts respect the concurrency cap", async () => {
  await withManager(async (manager, runtime) => {
    // Settle one subagent, then fill all four slots with running ones.
    const settled = await runTool(
      runtime,
      manager.spawn("claude", task("early finisher")),
    );
    await runTool(runtime, manager.waitFor([settled.id]));
    await runTool(
      runtime,
      Effect.forEach(
        [1, 2, 3, 4],
        (n) => manager.spawn("codex", task(`Task ${n}`)),
        { concurrency: "unbounded" },
      ),
    );
    // Restarting the settled one would be a fifth concurrent run.
    await assert.rejects(
      runTool(runtime, manager.send(settled.id, "go again")),
      /Max 4 subagents/,
    );
    assert.equal(manager.view.get(settled.id)?.status, "done");
  });
});

test("queued fresh turns get independent run ids and wait spans the queue", async () => {
  await withManager(async (manager, runtime) => {
    const settled: Array<{ runId: string; finalText: string }> = [];
    manager.view.setOnSettled((snap) =>
      settled.push({ runId: snap.runId, finalText: snap.finalText }),
    );
    const snap = await runTool(
      runtime,
      manager.spawn("claude", task("First queued turn")),
    );
    await runTool(runtime, manager.send(snap.id, "Second queued turn"));
    await runTool(runtime, manager.waitFor([snap.id]));

    assert.equal(settled.length, 2);
    assert.notEqual(settled[0]?.runId, settled[1]?.runId);
    assert.match(settled[0]?.finalText ?? "", /First queued turn/);
    assert.match(settled[1]?.finalText ?? "", /Second queued turn/);
    assert.match(manager.view.get(snap.id)?.finalText ?? "", /Second queued turn/);
  });
});

test("multiple queued continuations keep FIFO run ownership through a done gap", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(
      runtime,
      manager.spawn("claude", task("A")),
    );
    const native = controlled.sessions[0]!;

    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    native.emit({
      _tag: "QueueChanged",
      queued: [
        { text: "B", kind: "steer" },
        { text: "C", kind: "steer" },
      ],
    });
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "result A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    await runTool(runtime, manager.send(started.id, "D"));
    assert.deepEqual(native.sends, ["B", "C", "D"]);
    assert.equal(checkpoints.at(-1)?.runs.length, 1);

    const inputs = ["B", "C", "D"];
    for (const [index, input] of inputs.entries()) {
      const runToken = index + 2;
      native.emit({ _tag: "RunStarted", runToken, input });
      native.emit({
        _tag: "QueueChanged",
        queued: inputs.slice(index + 1).map((text) => ({
          text,
          kind: "steer" as const,
        })),
      });
      native.emit({
        _tag: "RunSettled",
        runToken,
        outcome: { _tag: "Completed", finalText: `result ${input}` },
      });
      await waitUntil(
        () => checkpoints.at(-1)?.runs.at(-1)?.finalText === `result ${input}`,
        `${input} did not settle`,
      );
    }
    await runTool(runtime, manager.waitFor([started.id]));

    const runs = checkpoints.at(-1)!.runs;
    assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C", "D"]);
    assert.deepEqual(runs.map((run) => run.finalText), [
      "result A",
      "result B",
      "result C",
      "result D",
    ]);
    assert.equal(new Set(runs.map((run) => run.runId)).size, 4);
  } finally {
    await runtime.dispose();
  }
});

test("cancel interrupts queued native work during the done-to-next-run gap", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    native.emit({
      _tag: "QueueChanged",
      queued: [
        { text: "B", kind: "steer" },
        { text: "C", kind: "steer" },
      ],
    });
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "result A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    const report = await runTool(runtime, manager.cancel([started.id]));
    assert.equal(report[0]?.cancelled, true);
    assert.equal(native.interrupts, 1);
    assert.deepEqual(manager.view.get(started.id)?.queued, []);
    const runs = checkpoints.at(-1)!.runs;
    assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C"]);
    assert.ok(runs.slice(1).every((run) => run.status === "interrupted"));
    assert.ok(runs.slice(1).every((run) => run.delivery === "consumed"));
    await runTool(runtime, manager.waitFor([started.id]));
  } finally {
    await runtime.dispose();
  }
});

test("ResumeUnavailable closes an attached continuation and retries fail closed", async () => {
  await withManager(async (manager, runtime) => {
    const snap = await runTool(
      runtime,
      manager.spawn("claude", task("authenticated first turn")),
    );
    await runTool(runtime, manager.waitFor([snap.id]));
    await runTool(runtime, manager.send(snap.id, "AUTH: expired credentials"));
    await runTool(runtime, manager.waitFor([snap.id]));
    assert.equal(manager.view.get(snap.id)?.resumable, false);
    await assert.rejects(
      runTool(runtime, manager.send(snap.id, "retry must not run")),
      /authentication failed/,
    );
    assert.equal(manager.view.get(snap.id)?.resumable, false);
  });
});

test("active ResumeUnavailable settles, detaches, and releases waiters", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const waiting = runTool(runtime, manager.waitFor([started.id]));
    controlled.sessions[0]!.emit({
      _tag: "ResumeUnavailable",
      message: "Claude credentials expired",
    });
    await waiting;

    const failed = manager.view.get(started.id)!;
    assert.equal(failed.status, "error");
    assert.equal(failed.resumable, false);
    assert.match(failed.errorText ?? "", /credentials expired/);
    await waitUntil(() => controlled.sessions[0]!.closed, "scope stayed open");
    await assert.rejects(
      runTool(runtime, manager.send(started.id, "later")),
      /credentials expired/,
    );
  } finally {
    await runtime.dispose();
  }
});

test("terminal auth and stream failures drain every accepted queued turn", async (t) => {
  for (const failure of ["auth", "stream"] as const) {
    await t.test(failure, async () => {
      const controlled = controlledBackend();
      const runtime = runtimeFor(controlled.backend);
      try {
        const manager = await runtime.runPromise(SubagentManager);
        const checkpoints: PersistedChild[] = [];
        await runtime.runPromise(
          manager.setPersistence({
            checkpoint: (child) => checkpoints.push(child),
          }),
        );
        const started = await runTool(
          runtime,
          manager.spawn("claude", task("A")),
        );
        const native = controlled.sessions[0]!;
        await runTool(runtime, manager.send(started.id, "B"));
        await runTool(runtime, manager.send(started.id, "C"));
        const waiting = runTool(runtime, manager.waitFor([started.id]));

        if (failure === "auth") {
          native.emit({
            _tag: "ResumeUnavailable",
            message: "Claude authentication expired",
          });
        } else {
          native.end();
        }
        await waiting;

        const runs = checkpoints.at(-1)!.runs;
        assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C"]);
        assert.ok(runs.every((run) => run.status === "error"));
        assert.ok(runs.every((run) => run.delivery === "consumed"));
        assert.match(
          runs.at(-1)?.errorText ?? "",
          failure === "auth" ? /authentication expired/ : /stream ended/,
        );
      } finally {
        await runtime.dispose();
      }
    });
  }
});

test("ResumeUnavailable in a queued-turn gap records that accepted turn as error", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "result A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );
    native.emit({
      _tag: "ResumeUnavailable",
      message: "Claude authentication expired",
    });
    await runTool(runtime, manager.waitFor([started.id]));

    const runs = checkpoints.at(-1)!.runs;
    assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C"]);
    assert.deepEqual(runs.slice(1).map((run) => run.status), ["error", "error"]);
    assert.deepEqual(runs.slice(1).map((run) => run.delivery), [
      "consumed",
      "consumed",
    ]);
    assert.match(runs.at(-1)?.errorText ?? "", /authentication expired/);
  } finally {
    await runtime.dispose();
  }
});

test("idle and active event-stream death detach sessions and fail later sends closed", async () => {
  for (const mode of ["active", "idle"] as const) {
    const controlled = controlledBackend();
    const runtime = runtimeFor(controlled.backend);
    try {
      const manager = await runtime.runPromise(SubagentManager);
      const started = await runTool(runtime, manager.spawn("claude", task(mode)));
      const native = controlled.sessions[0]!;
      if (mode === "idle") {
        native.emit({
          _tag: "RunSettled",
          runToken: 1,
          outcome: { _tag: "Completed", finalText: "done" },
        });
        await runTool(runtime, manager.waitFor([started.id]));
      }
      native.end();
      await waitUntil(
        () => manager.view.get(started.id)?.resumable === false,
        `${mode} stream death was not folded`,
      );
      if (mode === "active") {
        await runTool(runtime, manager.waitFor([started.id]));
        assert.equal(manager.view.get(started.id)?.status, "error");
      }
      await assert.rejects(
        runTool(runtime, manager.send(started.id, "must not hit closed handle")),
        /event stream ended unexpectedly/,
      );
      assert.equal(controlled.sessions.length, 1);
    } finally {
      await runtime.dispose();
    }
  }
});

test("queued work becomes an error run when its event stream dies in the gap", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const native = controlled.sessions[0]!;
    await runTool(runtime, manager.send(started.id, "B"));
    native.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "result A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );
    native.end();
    await runTool(runtime, manager.waitFor([started.id]));

    const latest = checkpoints.at(-1)!.runs.at(-1)!;
    assert.equal(latest.input, "B");
    assert.equal(latest.status, "error");
    assert.match(latest.errorText ?? "", /event stream ended unexpectedly/);
    assert.equal(manager.view.get(started.id)?.resumable, false);
  } finally {
    await runtime.dispose();
  }
});

test("a trust change closes an attached session and restores with current trust", async () => {
  let trusted = true;
  const opens: boolean[] = [];
  const controlled = controlledBackend(opens);
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const trustedParent: ParentContext = {
      parentCwd: process.cwd(),
      projectTrusted: true,
      resolveProjectTrust: () => trusted,
    };
    const started = await runTool(
      runtime,
      manager.spawn("claude", {
        ...task("trusted A"),
        parent: trustedParent,
      }),
    );
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "done" },
    });
    await runTool(runtime, manager.waitFor([started.id]));

    trusted = false;
    await runTool(runtime, manager.send(started.id, "untrusted B"));
    assert.deepEqual(opens, [true, false]);
    assert.equal(controlled.sessions[0]!.closed, true);
    assert.deepEqual(controlled.sessions[0]!.sends, []);
    assert.deepEqual(controlled.sessions[1]!.sends, ["untrusted B"]);
    controlled.sessions[1]!.emit({
      _tag: "RunStarted",
      runToken: 1,
      input: "untrusted B",
    });
    controlled.sessions[1]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "safe" },
    });
    await runTool(runtime, manager.waitFor([started.id]));
  } finally {
    await runtime.dispose();
  }
});

test("trust revocation during restore closes hydration before native send", async () => {
  let trusted = true;
  const gated = gatedRestoreBackend();
  const runtime = runtimeFor(gated.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const source = childProjectionFixture();
    await runTool(
      runtime,
      manager.reconcile(projection([source]), {
        ...parent,
        projectTrusted: true,
        resolveProjectTrust: () => trusted,
      }),
    );

    const sending = runTool(runtime, manager.send(source.id, "B"));
    await waitUntil(() => gated.opens.length === 1, "restore did not start");
    trusted = false;
    gated.release();
    await assert.rejects(sending, /trust changed while restoring/);
    assert.equal(gated.sessions[0]?.closed, true);
    assert.deepEqual(gated.sessions[0]?.sends, []);
    assert.equal(manager.view.get(source.id)?.resumable, true);

    await runTool(runtime, manager.send(source.id, "B"));
    assert.deepEqual(gated.opens, [true, false]);
    assert.deepEqual(gated.sessions[1]?.sends, ["B"]);
  } finally {
    gated.release();
    await runtime.dispose();
  }
});

test("cancellation observes blocked attach and prevents its later send", async () => {
  const gated = gatedRestoreBackend();
  const runtime = runtimeFor(gated.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const source = childProjectionFixture();
    await runTool(runtime, manager.reconcile(projection([source]), parent));

    const sending = runTool(runtime, manager.send(source.id, "late B"));
    await waitUntil(() => gated.opens.length === 1, "restore did not start");
    const cancelled = await runTool(runtime, manager.cancel([source.id]));
    assert.equal(cancelled[0]?.cancelled, true);
    assert.equal(gated.sessions[0]?.closed, true);

    gated.release();
    await assert.rejects(sending, /changed parent branches|no longer available/);
    assert.deepEqual(gated.sessions[0]?.sends, []);
  } finally {
    gated.release();
    await runtime.dispose();
  }
});

test("send steers an idle subagent into another turn", async () => {
  await withManager(async (manager, runtime) => {
    const snap = await runTool(
      runtime,
      manager.spawn("claude", task("First turn")),
    );
    await runTool(runtime, manager.waitFor([snap.id]));
    const afterFirst = manager.view.get(snap.id);
    assert.equal(afterFirst?.status, "done");

    await runTool(runtime, manager.send(snap.id, "Second turn"));
    // The fresh run flips the status back to running...
    while (manager.view.get(snap.id)?.status !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await runTool(runtime, manager.waitFor([snap.id]));
    const afterSecond = manager.view.get(snap.id);
    assert.equal(afterSecond?.status, "done");
    assert.match(afterSecond?.finalText ?? "", /Second turn/);
  });
});

function projection(checkpoints: ReadonlyArray<PersistedChild>) {
  return reconstructPersistence(
    checkpoints.map((child, index) => ({
      type: "custom" as const,
      id: `checkpoint-${index}`,
      parentId: null,
      timestamp: new Date(index).toISOString(),
      customType: CHECKPOINT_CUSTOM_TYPE,
      data: checkpointData(child),
    })),
  );
}

async function managerWithCheckpoints() {
  const runtime = createTestRuntime();
  const manager = await runtime.runPromise(SubagentManager);
  const checkpoints: PersistedChild[] = [];
  await runTool(
    runtime,
    manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
  );
  return { runtime, manager, checkpoints };
}

test("settled children restore detached and lazily continue the same native session", async () => {
  const first = await managerWithCheckpoints();
  const started = await runTool(
    first.runtime,
    first.manager.spawn("claude", task("First persisted turn")),
  );
  await runTool(first.runtime, first.manager.waitFor([started.id]));
  const nativeId = first.manager.view.get(started.id)?.meta.nativeSessionId;
  await first.runtime.dispose();

  const second = await managerWithCheckpoints();
  try {
    await runTool(
      second.runtime,
      second.manager.reconcile(projection(first.checkpoints), parent),
    );
    const restored = second.manager.view.get(started.id);
    assert.equal(restored?.status, "done");
    assert.equal(restored?.meta.nativeSessionId, nativeId);
    assert.ok(restored?.transcript.length);

    await runTool(second.runtime, second.manager.send(started.id, "Continued turn"));
    await runTool(second.runtime, second.manager.waitFor([started.id]));
    assert.equal(second.manager.view.get(started.id)?.meta.nativeSessionId, nativeId);
    assert.match(second.manager.view.get(started.id)?.finalText ?? "", /Continued turn/);

    const next = await runTool(
      second.runtime,
      second.manager.spawn("codex", task("new child")),
    );
    assert.equal(next.id, "sa-2");
  } finally {
    await second.runtime.dispose();
  }
});

test("running checkpoints restore interrupted and never replay automatically", async () => {
  const first = await managerWithCheckpoints();
  const started = await runTool(
    first.runtime,
    first.manager.spawn("claude", task("Still running at shutdown")),
  );
  await runTool(first.runtime, first.manager.prepareForLifecycle);
  await first.runtime.dispose();

  const second = await managerWithCheckpoints();
  try {
    await runTool(
      second.runtime,
      second.manager.reconcile(projection(first.checkpoints), parent),
    );
    const restored = second.manager.view.get(started.id);
    assert.equal(restored?.status, "interrupted");
    assert.match(restored?.errorText ?? "", /interrupted/);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(second.manager.view.get(started.id)?.status, "interrupted");
  } finally {
    await second.runtime.dispose();
  }
});

test("explicit result consumption survives manager recreation", async () => {
  const first = await managerWithCheckpoints();
  const started = await runTool(
    first.runtime,
    first.manager.spawn("claude", task("unawaited result")),
  );
  while (first.manager.view.get(started.id)?.status === "running") {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await runTool(first.runtime, first.manager.consume([started.id]));
  await first.runtime.dispose();

  const second = await managerWithCheckpoints();
  try {
    await runTool(
      second.runtime,
      second.manager.reconcile(projection(first.checkpoints), parent),
    );
    assert.deepEqual(await second.runtime.runPromise(second.manager.pendingResults), []);
  } finally {
    await second.runtime.dispose();
  }
});

test("rejected consumption rolls pending state back in memory", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    let rejectConsumption = false;
    await runtime.runPromise(
      manager.setPersistence({
        checkpoint: (child) =>
          !(rejectConsumption && child.runs.at(-1)?.delivery === "consumed"),
      }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "pending A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    await runTool(runtime, manager.waitFor([started.id]));
    rejectConsumption = true;
    await assert.rejects(
      runTool(runtime, manager.consume([started.id])),
      /rejected consumption/,
    );
    assert.deepEqual(
      (await runtime.runPromise(manager.pendingResults)).map((snap) => snap.runId),
      [started.runId],
    );
  } finally {
    await runtime.dispose();
  }
});

test("missing native sessions remain visible and fail without spawning fresh", async () => {
  const missing = childProjectionFixture();
  const runtime = createTestRuntime();
  try {
    const manager = await runtime.runPromise(SubagentManager);
    await runTool(runtime, manager.reconcile(projection([missing]), parent));
    const restored = manager.view.get(missing.id);
    assert.equal(restored?.resumable, false);
    assert.match(restored?.restoreError ?? "", /missing/);
    await assert.rejects(
      runTool(runtime, manager.send(missing.id, "do not spawn")),
      /missing/,
    );
    assert.ok(manager.view.get(missing.id));
  } finally {
    await runtime.dispose();
  }
});

test("all pending run projections survive recreation independently", async () => {
  const source = childProjectionFixture();
  const firstRun = source.runs[0]!;
  const withTwoRuns: PersistedChild = {
    ...source,
    backend: "codex",
    meta: { backend: "codex", nativeSessionId: "unsupported" },
    runs: [
      {
        ...firstRun,
        runId: "00000000-0000-4000-8000-000000000011",
        delivery: "pending",
      },
      {
        ...firstRun,
        runId: "00000000-0000-4000-8000-000000000012",
        finalText: "second",
        delivery: "pending",
      },
    ],
  };
  const runtime = createTestRuntime();
  try {
    const manager = await runtime.runPromise(SubagentManager);
    await runTool(runtime, manager.reconcile(projection([withTwoRuns]), parent));
    assert.deepEqual(
      (await runtime.runPromise(manager.pendingResults)).map((snap) => [
        snap.runId,
        snap.finalText,
      ]),
      [
        ["00000000-0000-4000-8000-000000000011", "partial"],
        ["00000000-0000-4000-8000-000000000012", "second"],
      ],
    );
  } finally {
    await runtime.dispose();
  }
});

test("durable receipts prune delivered run history beyond the retention bound", async () => {
  const state = await managerWithCheckpoints();
  try {
    const started = await runTool(
      state.runtime,
      state.manager.spawn("claude", task("turn 0")),
    );
    for (let index = 0; index < MAX_RUNS_PER_CHILD + 2; index++) {
      while (state.manager.view.get(started.id)?.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      const snapshot = state.manager.view.get(started.id)!;
      await state.runtime.runPromise(
        state.manager.acknowledgeReceipts(
          new Set([deliveryKey(snapshot.instanceId, snapshot.runId)]),
        ),
      );
      if (index < MAX_RUNS_PER_CHILD + 1) {
        await runTool(
          state.runtime,
          state.manager.send(started.id, `turn ${index + 1}`),
        );
      }
    }
    assert.ok((state.checkpoints.at(-1)?.runs.length ?? Infinity) <= MAX_RUNS_PER_CHILD);
    assert.deepEqual(await state.runtime.runPromise(state.manager.pendingResults), []);
  } finally {
    await state.runtime.dispose();
  }
});

test("a full undelivered run history rejects continuation without dropping results", async () => {
  const source = childProjectionFixture();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-retention-"));
  const sessionFilePath = path.join(directory, "native.jsonl");
  fs.writeFileSync(sessionFilePath, "stub\n");
  const full: PersistedChild = {
    ...source,
    meta: { ...source.meta, sessionFilePath },
    runs: Array.from({ length: MAX_RUNS_PER_CHILD }, (_, index) => ({
      ...source.runs[0]!,
      runId: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      finalText: `result ${index}`,
      delivery: "pending" as const,
    })),
  };
  const runtime = createTestRuntime();
  try {
    const manager = await runtime.runPromise(SubagentManager);
    await runTool(runtime, manager.reconcile(projection([full]), parent));
    await assert.rejects(
      runTool(runtime, manager.send(full.id, "must be rejected")),
      /undelivered runs/,
    );
    assert.equal((await runtime.runPromise(manager.pendingResults)).length, MAX_RUNS_PER_CHILD);
  } finally {
    await runtime.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("concurrent spawns reserve tracked capacity", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const children = projectedChildren(MAX_TRACKED - 1, "pending");
    await runTool(
      runtime,
      manager.reconcile(
        {
          children,
          modelCounter: children.length,
          btwCounter: 0,
          receipts: new Set(),
        },
        parent,
      ),
    );

    const results = await Promise.allSettled([
      runTool(runtime, manager.spawn("claude", task("first"))),
      runTool(runtime, manager.spawn("claude", task("second"))),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    assert.equal(manager.view.size(), MAX_TRACKED);
  } finally {
    await runtime.dispose();
  }
});

test("oversized reconcile fails before mutating the current registry", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const started = await runTool(
      runtime,
      manager.spawn("claude", task("current branch")),
    );
    const children = projectedChildren(MAX_TRACKED + 1, "pending");
    await assert.rejects(
      runTool(
        runtime,
        manager.reconcile(
          {
            children,
            modelCounter: children.length,
            btwCounter: 0,
            receipts: new Set(),
          },
          parent,
        ),
      ),
      /more than 64/,
    );
    assert.equal(manager.view.get(started.id)?.status, "running");
    assert.equal(controlled.sessions[0]?.closed, false);
  } finally {
    await runtime.dispose();
  }
});

test("the manager registry stays bounded and rejects spawn when all entries are protected", async () => {
  const children = (delivery: "pending" | "consumed") =>
    Array.from({ length: MAX_TRACKED }, (_, index): PersistedChild => ({
      ...childProjectionFixture(),
      id: `sa-${index + 1}`,
      title: `child ${index + 1}`,
      meta: {
        backend: "claude",
        nativeSessionId: `native-${index + 1}`,
        sessionFilePath: `/tmp/native-${index + 1}.jsonl`,
      },
      runs: [
        {
          ...childProjectionFixture().runs[0]!,
          runId: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
          delivery,
        },
      ],
    }));

  for (const delivery of ["pending", "consumed"] as const) {
    const controlled = controlledBackend();
    const runtime = runtimeFor(controlled.backend);
    try {
      const manager = await runtime.runPromise(SubagentManager);
      await runTool(runtime, manager.reconcile(projection(children(delivery)), parent));
      assert.equal(manager.view.size(), MAX_TRACKED);
      if (delivery === "pending") {
        await assert.rejects(
          runTool(runtime, manager.spawn("claude", task("over capacity"))),
          /registry is at capacity/,
        );
        assert.equal(manager.view.size(), MAX_TRACKED);
      } else {
        await runTool(runtime, manager.spawn("claude", task("prunes acknowledged")));
        assert.equal(manager.view.size(), MAX_TRACKED);
      }
    } finally {
      await runtime.dispose();
    }
  }
});

test("reconciliation ignores forged persisted trust and rechecks the child cwd", async () => {
  const source = childProjectionFixture();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-trust-"));
  const sessionFilePath = path.join(directory, "native.jsonl");
  fs.writeFileSync(sessionFilePath, "stub\n");
  const forged = {
    ...source,
    projectTrusted: true,
    meta: { ...source.meta, sessionFilePath },
  };
  const state = await managerWithCheckpoints();
  try {
    await runTool(
      state.runtime,
      state.manager.reconcile(projection([forged]), {
        ...parent,
        projectTrusted: true,
        resolveProjectTrust: () => false,
      }),
    );
    assert.ok(state.checkpoints.length > 0);
    assert.ok(state.checkpoints.every((checkpoint) => !checkpoint.projectTrusted));
  } finally {
    await state.runtime.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("reconciliation fences a slow spawn without exceeding the registry cap", async () => {
  let closed = false;
  const slowBackend: SubagentBackend = {
    name: "codex",
    capabilities: {
      steering: true,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.succeed(true),
    spawn: () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }),
        );
        yield* Effect.sleep(Duration.millis(50));
        return {
          meta: Effect.succeed({ backend: "codex" as const }),
          events: Stream.never,
          send: () => Effect.void,
          interrupt: Effect.void,
        };
      }),
  };
  const registry = Layer.succeed(
    BackendRegistry,
    new Map<BackendName, SubagentBackend>([["codex", slowBackend]]),
  );
  const runtime = ManagedRuntime.make(
    SubagentManagerLive.pipe(Layer.provide(registry)),
  );
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const spawning = runTool(runtime, manager.spawn("codex", task("slow")));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const children = projectedChildren(MAX_TRACKED, "consumed");
    await runTool(
      runtime,
      manager.reconcile(
        {
          children,
          modelCounter: children.length,
          btwCounter: 0,
          receipts: new Set(),
        },
        parent,
      ),
    );
    await assert.rejects(spawning, /changed parent sessions/);
    assert.equal(closed, true);
    assert.equal(manager.view.size(), MAX_TRACKED);
  } finally {
    await runtime.dispose();
  }
});

test("reconciliation interrupts a cooperative send before retiring its branch", async () => {
  let retired = false;
  let executed = false;
  let markSendStarted!: () => void;
  const sendStarted = new Promise<void>((resolve) => {
    markSendStarted = resolve;
  });
  const delayedBackend: SubagentBackend = {
    name: "claude",
    capabilities: {
      steering: true,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.succeed(true),
    spawn: () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            retired = true;
          }),
        );
        return {
          meta: Effect.succeed({ backend: "claude" as const }),
          events: Stream.never,
          send: () =>
            Effect.sync(markSendStarted).pipe(
              Effect.andThen(Effect.never),
              Effect.andThen(Effect.sync(() => {
                executed = true;
              })),
            ),
          interrupt: Effect.void,
        };
      }),
  };
  const runtime = runtimeFor(delayedBackend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const started = await runTool(
      runtime,
      manager.spawn("claude", task("current branch")),
    );
    const sending = runTool(runtime, manager.send(started.id, "accepted send"));
    await sendStarted;
    await runTool(runtime, manager.reconcile(reconstructPersistence([]), parent));

    await assert.rejects(sending);
    assert.equal(executed, false);
    assert.equal(retired, true);
    assert.deepEqual(manager.view.list(), []);
  } finally {
    await runtime.dispose();
  }
});

test("reconciliation waits for restore hydration then closes the stale scope", async () => {
  let closed = false;
  const slowRestore: SubagentBackend = {
    name: "codex",
    capabilities: {
      steering: true,
      modelSelection: true,
      reasoningEffort: true,
    },
    available: Effect.succeed(true),
    spawn: () => Effect.die("unused"),
    inspectRestore: () => Effect.succeed({ history: [] }),
    restore: () =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true;
          }),
        );
        yield* Effect.sleep(Duration.millis(50));
        return {
          meta: Effect.succeed({ backend: "codex" as const }),
          events: Stream.never,
          history: Effect.succeed([]),
          send: () => Effect.void,
          interrupt: Effect.void,
        };
      }),
  };
  const registry = Layer.succeed(
    BackendRegistry,
    new Map<BackendName, SubagentBackend>([["codex", slowRestore]]),
  );
  const runtime = ManagedRuntime.make(
    SubagentManagerLive.pipe(Layer.provide(registry)),
  );
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const source = {
      ...childProjectionFixture(),
      backend: "codex" as const,
      meta: { backend: "codex" as const, nativeSessionId: "native" },
    };
    await runTool(runtime, manager.reconcile(projection([source]), parent));
    const sending = runTool(runtime, manager.send(source.id, "continue"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runTool(
      runtime,
      manager.reconcile(reconstructPersistence([]), parent),
    );
    await assert.rejects(sending, /changed parent branches|no longer available/);
    assert.equal(closed, true);
    assert.deepEqual(manager.view.list(), []);
  } finally {
    await runtime.dispose();
  }
});

test("a sibling running checkpoint never imports another branch's terminal state", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    const staleRunning = checkpoints.at(-1)!;
    controlled.sessions[0]!.emit({
      _tag: "RunSettled",
      runToken: 1,
      outcome: { _tag: "Completed", finalText: "terminal A" },
    });
    await waitUntil(
      () => manager.view.get(started.id)?.status === "done",
      "A did not settle",
    );

    await runTool(runtime, manager.reconcile(projection([staleRunning]), parent));
    assert.equal(manager.view.get(started.id)?.status, "interrupted");
    assert.notEqual(manager.view.get(started.id)?.finalText, "terminal A");
  } finally {
    await runtime.dispose();
  }
});

test("reconcile and dispose serialize without reviving entries", async () => {
  const controlled = controlledBackend();
  const slowInspect: SubagentBackend = {
    ...controlled.backend,
    inspectRestore: () => Effect.sleep(Duration.millis(40)).pipe(Effect.as({ history: [] })),
  };
  const runtime = runtimeFor(slowInspect);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const source = {
      ...childProjectionFixture(),
      meta: { backend: "claude" as const, nativeSessionId: "native" },
    };
    const reconciling = runTool(
      runtime,
      manager.reconcile(projection([source]), parent),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const disposing = runtime.runPromise(manager.disposeAll);
    await Promise.all([reconciling, disposing]);

    assert.deepEqual(manager.view.list(), []);
    await assert.rejects(
      runTool(runtime, manager.spawn("claude", task("too late"))),
      /changing parent sessions/,
    );
  } finally {
    await runtime.dispose();
  }
});

test("reconcile retirement never appends source-only reservations to the destination", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    const beforeReconcile = checkpoints.length;
    await runTool(
      runtime,
      manager.reconcile(reconstructPersistence([]), parent),
    );

    assert.equal(checkpoints.length, beforeReconcile);
    assert.deepEqual(checkpoints.at(-1)!.runs.map((run) => run.input), ["A"]);
  } finally {
    await runtime.dispose();
  }
});

test("shutdown drains every accepted continuation reservation", async () => {
  const controlled = controlledBackend();
  const runtime = runtimeFor(controlled.backend);
  try {
    const manager = await runtime.runPromise(SubagentManager);
    const checkpoints: PersistedChild[] = [];
    await runtime.runPromise(
      manager.setPersistence({ checkpoint: (child) => checkpoints.push(child) }),
    );
    const started = await runTool(runtime, manager.spawn("claude", task("A")));
    await runTool(runtime, manager.send(started.id, "B"));
    await runTool(runtime, manager.send(started.id, "C"));
    await runTool(runtime, manager.prepareForLifecycle);

    const runs = checkpoints.at(-1)!.runs;
    assert.deepEqual(runs.map((run) => run.input), ["A", "B", "C"]);
    assert.deepEqual(runs.map((run) => run.status), [
      "interrupted",
      "interrupted",
      "interrupted",
    ]);
    assert.ok(runs.every((run) => run.delivery === "consumed"));
  } finally {
    await runtime.dispose();
  }
});

test("tree lifecycle stops the old branch before replacing its registry", async () => {
  const state = await managerWithCheckpoints();
  const settled: string[] = [];
  state.manager.view.setOnSettled((snap) => settled.push(snap.id));
  const started = await runTool(
    state.runtime,
    state.manager.spawn("claude", task("branch A still running")),
  );
  await runTool(state.runtime, state.manager.prepareForLifecycle);
  await runTool(
    state.runtime,
    state.manager.reconcile(reconstructPersistence([]), parent),
  );

  assert.equal(state.manager.view.get(started.id), undefined);
  assert.deepEqual(settled, []);
  assert.equal(state.checkpoints.at(-1)?.runs.at(-1)?.status, "interrupted");
  await state.runtime.dispose();
});

function projectedChildren(
  count: number,
  delivery: "pending" | "consumed",
): PersistedChild[] {
  return Array.from({ length: count }, (_, index) => ({
    ...childProjectionFixture(),
    id: `sa-${index + 1}`,
    instanceId: `80000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
    title: `child ${index + 1}`,
    meta: {
      backend: "claude" as const,
      nativeSessionId: `native-${index + 1}`,
      sessionFilePath: `/tmp/native-${index + 1}.jsonl`,
    },
    runs: [
      {
        ...childProjectionFixture().runs[0]!,
        runId: `70000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
        delivery,
      },
    ],
  }));
}

function childProjectionFixture(): PersistedChild {
  return {
    id: "sa-9",
    instanceId: "90000000-0000-4000-8000-000000000009",
    origin: "model",
    backend: "claude",
    title: "missing",
    prompt: "original",
    cwd: process.cwd(),
    parentLeafId: "leaf",
    projectTrusted: false,
    createdAt: 1,
    meta: {
      backend: "claude",
      nativeSessionId: "missing-native",
      sessionFilePath: "/definitely/missing/subagent.jsonl",
    },
    usage: {},
    transcript: [{ kind: "user", text: "original" }],
    turns: 0,
    runs: [
      {
        runId: "00000000-0000-4000-8000-000000000009",
        input: "original",
        status: "done",
        startedAt: 1,
        settledAt: 2,
        finalText: "partial",
        delivery: "consumed",
      },
    ],
    resumable: true,
  };
}
