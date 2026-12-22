import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  CHECKPOINT_CUSTOM_TYPE,
  MAX_CHECKPOINT_BYTES,
  checkpointBelongsToBranch,
  checkpointData,
  deliveryKey,
  parseCheckpoint,
  reconstructPersistence,
  resultBelongsToBranch,
  type PersistedChild,
} from "./src/persistence.ts";

function child(id = "sa-4"): PersistedChild {
  return {
    id,
    instanceId: "10000000-0000-4000-8000-000000000004",
    origin: id.startsWith("btw-") ? "btw" : "model",
    backend: "pi",
    title: "persist me",
    prompt: "original prompt",
    cwd: "/tmp/project",
    parentLeafId: "parent-leaf",
    requestedModel: "provider/model",
    reasoningEffort: "high",
    projectTrusted: false,
    inheritedModel: { provider: "provider", id: "model" },
    inheritedThinkingLevel: "medium",
    createdAt: 10,
    meta: {
      backend: "pi",
      modelLabel: "provider/model",
      contextWindow: 100_000,
      sessionFilePath: "/tmp/child.jsonl",
      nativeSessionId: "native-1",
    },
    usage: { tokens: 123, contextWindow: 100_000 },
    transcript: [
      { kind: "user", text: "original prompt" },
      { kind: "assistant", parts: [{ type: "text", text: "answer" }] },
    ],
    turns: 1,
    runs: [
      {
        runId: "00000000-0000-4000-8000-000000000001",
        input: "original prompt",
        status: "done",
        startedAt: 11,
        settledAt: 12,
        finalText: "answer",
        delivery: "pending",
      },
    ],
    resumable: true,
  };
}

function custom(data: unknown, id: string): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: CHECKPOINT_CUSTOM_TYPE,
    data,
  };
}

function legacyCheckpointData(source: PersistedChild) {
  const { instanceId, ...legacyChild } = checkpointData(source).child;
  void instanceId;
  return { version: 1, child: legacyChild };
}

test("versioned checkpoints round-trip bounded child and run state", () => {
  const source = child();
  const checkpoint = checkpointData(source);
  assert.equal(checkpoint.version, 2);
  assert.deepEqual(parseCheckpoint(checkpoint), checkpoint);
  assert.equal(checkpoint.child.runs[0]?.runId, source.runs[0]?.runId);
});

test("v1 checkpoint sequences and receipts migrate to one v2 private identity", () => {
  const first = child();
  const secondRun = {
    ...first.runs[0]!,
    runId: "00000000-0000-4000-8000-000000000002",
    input: "continue",
    status: "running" as const,
    startedAt: 13,
    settledAt: undefined,
    finalText: "",
    delivery: "none" as const,
  };
  const later = { ...first, turns: 2, runs: [...first.runs, secondRun] };
  const firstLegacy = legacyCheckpointData(first);
  const laterLegacy = legacyCheckpointData(later);
  const receipt: SessionEntry = {
    type: "custom_message",
    id: "legacy-result",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: { id: first.id, runId: first.runs[0]!.runId },
  };

  const migratedFirst = parseCheckpoint(firstLegacy);
  const migratedLater = parseCheckpoint(laterLegacy);
  assert.ok(migratedFirst);
  assert.ok(migratedLater);
  assert.equal(migratedFirst.version, 2);
  assert.equal(migratedFirst.child.instanceId, migratedLater.child.instanceId);

  const projection = reconstructPersistence([
    custom(firstLegacy, "legacy-1"),
    receipt,
    custom(laterLegacy, "legacy-2"),
  ]);
  assert.equal(projection.children.length, 1);
  assert.equal(
    projection.children[0]?.instanceId,
    migratedFirst.child.instanceId,
  );
  assert.equal(projection.children[0]?.runs[0]?.delivery, "delivered");
  assert.equal(projection.children[0]?.runs[1]?.delivery, "none");

  const rewritten = checkpointData(projection.children[0]!);
  assert.equal(rewritten.version, 2);
  assert.deepEqual(parseCheckpoint(rewritten), rewritten);
});

test("e73d5bd receipts without run ids bind to one prior pending v1 run", () => {
  const source = child();
  const subagentReceipt: SessionEntry = {
    type: "custom_message",
    id: "legacy-subagent-result",
    parentId: null,
    timestamp: new Date(2).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: { id: source.id, title: source.title, status: "done" },
  };
  const btwSource = { ...source, id: "btw-1", origin: "btw" as const };
  const btwReceipt: SessionEntry = {
    type: "custom",
    id: "legacy-btw-result",
    parentId: null,
    timestamp: new Date(3).toISOString(),
    customType: "btw-result",
    data: {
      id: btwSource.id,
      title: btwSource.title,
      status: "done",
      errorText: undefined,
      prompt: btwSource.prompt,
      answer: "done",
      sessionFilePath: "/tmp/native.jsonl",
    },
  };

  const projection = reconstructPersistence([
    custom(legacyCheckpointData(source), "legacy-subagent"),
    subagentReceipt,
    custom(legacyCheckpointData(btwSource), "legacy-btw"),
    btwReceipt,
  ]);
  assert.deepEqual(
    projection.children.map((item) => item.runs[0]?.delivery),
    ["delivered", "delivered"],
  );
});

test("e73d5bd receipts fail closed when prior v1 run ownership is ambiguous", () => {
  const source = child();
  const duplicate = {
    ...source.runs[0]!,
    runId: "00000000-0000-4000-8000-000000000002",
  };
  const receipt: SessionEntry = {
    type: "custom_message",
    id: "legacy-result",
    parentId: null,
    timestamp: new Date(2).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: { id: source.id, title: source.title, status: "done" },
  };
  const projection = reconstructPersistence([
    custom(
      legacyCheckpointData({ ...source, runs: [source.runs[0]!, duplicate] }),
      "legacy",
    ),
    receipt,
  ]);

  assert.deepEqual(
    projection.children[0]?.runs.map((run) => run.delivery),
    ["pending", "pending"],
  );
  assert.equal(projection.receipts.size, 0);
});

test("legacy receipts cannot be claimed by a reused public child id", () => {
  const legacy = child();
  const receipt: SessionEntry = {
    type: "custom_message",
    id: "legacy-result",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: { id: legacy.id, title: legacy.title, status: "done" },
  };
  const reused = {
    ...legacy,
    instanceId: "20000000-0000-4000-8000-000000000002",
  };

  const projection = reconstructPersistence([
    custom(legacyCheckpointData(legacy), "legacy"),
    receipt,
    custom(checkpointData(reused), "reused"),
  ]);
  assert.equal(projection.children[0]?.instanceId, reused.instanceId);
  assert.equal(projection.children[0]?.runs[0]?.delivery, "pending");
  assert.equal(projection.receipts.size, 1);
});

test("malformed and unknown checkpoint versions fail closed", () => {
  assert.equal(parseCheckpoint({ version: 3, child: child() }), undefined);
  assert.equal(
    parseCheckpoint({ version: 2, child: { ...child(), id: "../../oops" } }),
    undefined,
  );
  assert.equal(
    parseCheckpoint({
      version: 2,
      child: { ...child(), prompt: "x".repeat(64 * 1024 + 1) },
    }),
    undefined,
  );
  assert.equal(
    parseCheckpoint({
      version: 2,
      child: { ...child(), runs: [child().runs[0], child().runs[0]] },
    }),
    undefined,
  );
});

test("latest valid checkpoint wins and counters survive recreation", () => {
  const first = child("sa-4");
  const latest = { ...first, title: "latest" };
  const projection = reconstructPersistence([
    custom(checkpointData(first), "a"),
    custom({ version: 99 }, "bad"),
    custom(checkpointData(latest), "b"),
    custom(checkpointData(child("sa-12")), "c"),
    custom(checkpointData(child("btw-7")), "d"),
  ]);

  assert.equal(projection.children.find((entry) => entry.id === "sa-4")?.title, "latest");
  assert.equal(projection.modelCounter, 12);
  assert.equal(projection.btwCounter, 7);
});

test("durable result entries are delivery receipts keyed by child and run", () => {
  const first = child().runs[0]!;
  const second = {
    ...first,
    runId: "00000000-0000-4000-8000-000000000002",
  };
  const source = { ...child(), runs: [first, second] };
  const result: SessionEntry = {
    type: "custom_message",
    id: "result",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: {
      id: source.id,
      instanceId: source.instanceId,
      runId: first.runId,
    },
  };
  const projection = reconstructPersistence([
    custom(checkpointData(source), "checkpoint"),
    result,
  ]);

  assert.equal(projection.children[0]?.runs[0]?.delivery, "delivered");
  assert.equal(projection.children[0]?.runs[1]?.delivery, "pending");
  assert.ok(
    projection.receipts.has(deliveryKey(source.instanceId, first.runId)),
  );
});

test("checkpoint validation rejects non-latest running runs", () => {
  const source = child();
  const running = {
    ...source.runs[0]!,
    status: "running" as const,
    settledAt: undefined,
    delivery: "none" as const,
  };
  const terminal = {
    ...source.runs[0]!,
    runId: "00000000-0000-4000-8000-000000000002",
  };
  assert.equal(
    parseCheckpoint({
      version: 2,
      child: { ...source, runs: [running, terminal] },
    }),
    undefined,
  );
});

test("reconstruction trusts durable receipts only for terminal runs", () => {
  const source = child();
  const forgedDelivered = {
    ...source,
    runs: [{ ...source.runs[0]!, delivery: "delivered" as const }],
  };
  assert.equal(
    reconstructPersistence([
      custom(checkpointData(forgedDelivered), "checkpoint"),
    ]).children[0]?.runs[0]?.delivery,
    "pending",
  );

  const running = {
    ...source,
    runs: [
      {
        ...source.runs[0]!,
        status: "running" as const,
        settledAt: undefined,
        delivery: "none" as const,
      },
    ],
  };
  const receipt: SessionEntry = {
    type: "custom_message",
    id: "result",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "subagent-result",
    content: "done",
    display: true,
    details: {
      id: source.id,
      instanceId: source.instanceId,
      runId: source.runs[0]!.runId,
    },
  };
  assert.equal(
    reconstructPersistence([
      custom(checkpointData(running), "checkpoint"),
      receipt,
    ]).children[0]?.runs[0]?.delivery,
    "none",
  );
});

test("checkpointing refuses to discard a run beyond the retention bound", () => {
  const source = child();
  assert.throws(
    () =>
      checkpointData({
        ...source,
        runs: Array.from({ length: 65 }, (_, index) => ({
          ...source.runs[0]!,
          runId: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
        })),
      }),
    /Cannot checkpoint 65 runs/,
  );
});

test("checkpoint projection stays within one aggregate byte bound", () => {
  const source = child();
  const large = {
    ...source,
    prompt: "p".repeat(64 * 1_024),
    transcript: Array.from({ length: 256 }, () => ({
      kind: "assistant" as const,
      parts: Array.from({ length: 128 }, () => ({
        type: "text" as const,
        text: "t".repeat(16 * 1_024),
      })),
    })),
    runs: Array.from({ length: 64 }, (_, index) => ({
      ...source.runs[0]!,
      runId: `00000000-0000-4000-8000-${index.toString().padStart(12, "0")}`,
      input: "i".repeat(64 * 1_024),
      finalText: "o".repeat(256 * 1_024),
      errorText: "e".repeat(4 * 1_024),
    })),
  };
  const checkpoint = checkpointData(large);
  assert.ok(Buffer.byteLength(JSON.stringify(checkpoint)) <= MAX_CHECKPOINT_BYTES);
  assert.ok(parseCheckpoint(checkpoint));
});

test("checkpoint writes are fenced by parent branch membership", () => {
  const source = child();
  const ownedBranch = [
    {
      type: "custom" as const,
      id: source.parentLeafId!,
      parentId: null,
      timestamp: new Date(0).toISOString(),
      customType: "marker",
      data: {},
    },
  ];
  assert.equal(checkpointBelongsToBranch(source, ownedBranch), true);
  assert.equal(checkpointBelongsToBranch(source, []), false);
  assert.equal(
    checkpointBelongsToBranch({ ...source, parentLeafId: null }, []),
    true,
  );
  assert.equal(
    checkpointBelongsToBranch(
      { ...source, parentLeafId: null },
      [custom(checkpointData(source), "existing-checkpoint")],
    ),
    true,
  );
});

test("parallel children can join an active checkpoint-only frontier", () => {
  const first = child();
  const parallel = {
    ...child("sa-2"),
    instanceId: "20000000-0000-4000-8000-000000000002",
    parentLeafId: first.parentLeafId,
    runs: [
      {
        ...first.runs[0]!,
        runId: "40000000-0000-4000-8000-000000000004",
      },
    ],
  };
  const spawnEntry: SessionEntry = {
    type: "custom",
    id: first.parentLeafId!,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "assistant-turn",
    data: {},
  };
  const firstCheckpoint = custom(checkpointData(first), "first-checkpoint");

  assert.equal(
    checkpointBelongsToBranch(parallel, [spawnEntry, firstCheckpoint]),
    true,
  );
  assert.equal(
    checkpointBelongsToBranch(parallel, [
      spawnEntry,
      custom({ version: 999 }, "invalid-checkpoint"),
    ]),
    false,
  );
  assert.equal(
    checkpointBelongsToBranch(parallel, [
      spawnEntry,
      { ...spawnEntry, id: "tool-result", customType: "other" },
    ]),
    false,
  );
});

test("shared ancestors and reused public ids cannot claim later checkpoints or results", () => {
  const source = child();
  const reused = {
    ...source,
    instanceId: "20000000-0000-4000-8000-000000000002",
  };
  const ancestor: SessionEntry = {
    type: "custom",
    id: source.parentLeafId!,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "marker",
    data: {},
  };
  const sourceCheckpoint = custom(checkpointData(source), "source-checkpoint");

  assert.equal(checkpointBelongsToBranch(source, [ancestor]), true);
  assert.equal(
    checkpointBelongsToBranch(source, [ancestor, { ...ancestor, id: "fork" }]),
    false,
  );
  assert.equal(
    resultBelongsToBranch(
      { id: source.id, instanceId: source.instanceId, runId: source.runs[0]!.runId },
      [sourceCheckpoint],
    ),
    true,
  );
  assert.equal(
    resultBelongsToBranch(
      { id: reused.id, instanceId: reused.instanceId, runId: source.runs[0]!.runId },
      [sourceCheckpoint],
    ),
    false,
  );
});

test("btw result entries are model-hidden delivery receipts", () => {
  const source = child("btw-3");
  const runId = source.runs[0]!.runId;
  const btwResult: SessionEntry = {
    type: "custom",
    id: "btw-result",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "btw-result",
    data: { id: source.id, instanceId: source.instanceId, runId },
  };
  const projection = reconstructPersistence([
    custom(checkpointData(source), "checkpoint"),
    btwResult,
  ]);

  assert.equal(projection.children[0]?.origin, "btw");
  assert.equal(projection.children[0]?.runs[0]?.delivery, "delivered");
});

test("checkpoint persistence preserves permissionMode and rejects invalid values", () => {
  const writeChild = { ...child(), permissionMode: "workspace-write" as const };
  const parsed = parseCheckpoint(checkpointData(writeChild));
  assert.equal(parsed?.child.permissionMode, "workspace-write");

  const legacy = parseCheckpoint(checkpointData(child()));
  assert.equal(legacy?.child.permissionMode, undefined);

  const invalid = parseCheckpoint({
    ...checkpointData(child()),
    child: { ...child(), permissionMode: "danger-full-access" },
  });
  assert.equal(invalid, undefined);
});
