import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  CHECKPOINT_CUSTOM_TYPE,
  checkpointData,
  type PersistedChild,
} from "./src/persistence.ts";
import { createDeferredResultDelivery } from "./src/result-delivery.ts";

const INSTANCE_A = "10000000-0000-4000-8000-000000000001";
const INSTANCE_B = "20000000-0000-4000-8000-000000000002";
const RUN_A = "30000000-0000-4000-8000-000000000003";

function child(instanceId = INSTANCE_A, runId = RUN_A): PersistedChild {
  return {
    id: "sa-1",
    instanceId,
    origin: "model",
    backend: "pi",
    title: "child",
    prompt: "prompt",
    cwd: "/tmp",
    parentLeafId: "spawn-leaf",
    projectTrusted: false,
    createdAt: 1,
    meta: { backend: "pi" },
    usage: {},
    transcript: [],
    turns: 0,
    runs: [
      {
        runId,
        input: "prompt",
        status: "done",
        startedAt: 1,
        settledAt: 2,
        finalText: "done",
        delivery: "pending",
      },
    ],
    resumable: true,
  };
}

function checkpoint(source: PersistedChild, id = "checkpoint-a"): SessionEntry {
  return {
    type: "custom",
    id,
    parentId: source.parentLeafId,
    timestamp: new Date(0).toISOString(),
    customType: CHECKPOINT_CUSTOM_TYPE,
    data: checkpointData(source),
  };
}

test("a child run consumed by a later wait is not delivered", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    output: string;
    parentLeafId: string | null;
  }>();
  const result = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    output: "done",
    parentLeafId: "spawn-leaf",
  };

  delivery.defer(result);
  delivery.consume([result]);
  assert.deepEqual(delivery.drain(), []);
});

test("delivery identity includes private child and run ids", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>();
  const first = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const second = { ...first, instanceId: INSTANCE_B };

  delivery.defer(first);
  delivery.defer(second);
  assert.deepEqual(delivery.drain(), [first, second]);
  assert.deepEqual(delivery.drain(), []);
});

test("public root id reuse cannot claim another child result", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>();
  const result = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: null,
  };
  delivery.defer(result);

  assert.deepEqual(delivery.takeForBranch([checkpoint(child(INSTANCE_B))]), []);
  assert.deepEqual(delivery.takeForBranch([checkpoint(child(INSTANCE_A))]), [
    result,
  ]);
});

test("a shared spawn ancestor is insufficient without the exact checkpoint", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>();
  const result = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const ancestor: SessionEntry = {
    type: "custom",
    id: "spawn-leaf",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    customType: "marker",
    data: {},
  };
  delivery.defer(result);

  assert.deepEqual(delivery.takeForBranch([ancestor]), []);
  assert.deepEqual(
    delivery.takeForBranch([ancestor, checkpoint(child(INSTANCE_A))]),
    [result],
  );
});

test("an old child settling during tree reconciliation waits for its exact branch", async () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>();
  const oldResult = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };

  let release!: () => void;
  const reconcile = new Promise<void>((resolve) => {
    release = resolve;
  });
  const switching = (async () => {
    await reconcile;
    return delivery.takeForBranch([checkpoint(child(INSTANCE_B), "checkpoint-b")]);
  })();

  delivery.defer(oldResult);
  release();
  assert.deepEqual(await switching, []);
  assert.deepEqual(delivery.takeForBranch([checkpoint(child())]), [oldResult]);
});

test("a full old-branch queue makes room for a current-branch result", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>(1);
  const oldResult = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const currentResult = {
    ...oldResult,
    instanceId: INSTANCE_B,
    runId: "40000000-0000-4000-8000-000000000004",
  };
  const currentBranch = [
    checkpoint(
      child(currentResult.instanceId, currentResult.runId),
      "current-checkpoint",
    ),
  ];

  assert.equal(delivery.defer(oldResult), true);
  assert.equal(delivery.defer(currentResult), false);
  assert.equal(delivery.deferForBranch(currentResult, currentBranch), true);
  assert.deepEqual(delivery.takeForBranch(currentBranch), [currentResult]);
  assert.deepEqual(delivery.drain(), []);
});

test("current-branch deferred state stays at capacity", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>(1);
  const first = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const second = {
    ...first,
    runId: "40000000-0000-4000-8000-000000000004",
  };
  const source = child();
  const branch = [
    checkpoint({
      ...source,
      runs: [
        source.runs[0]!,
        { ...source.runs[0]!, runId: second.runId },
      ],
    }),
  ];

  assert.equal(delivery.defer(first), true);
  assert.equal(delivery.deferForBranch(second, branch), false);
  assert.deepEqual(delivery.drain(), [first]);
});

test("a result taken for failed delivery can be requeued", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>(1);
  const result = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const branch = [checkpoint(child())];

  delivery.defer(result);
  assert.deepEqual(delivery.takeForBranch(branch), [result]);
  assert.equal(delivery.deferForBranch(result, branch), true);
  assert.deepEqual(delivery.takeForBranch(branch), [result]);
});

test("deferred delivery refuses overflow without evicting accepted results", () => {
  const delivery = createDeferredResultDelivery<{
    id: string;
    instanceId: string;
    runId: string;
    parentLeafId: string | null;
  }>(1);
  const first = {
    id: "sa-1",
    instanceId: INSTANCE_A,
    runId: RUN_A,
    parentLeafId: "spawn-leaf",
  };
  const second = {
    ...first,
    runId: "40000000-0000-4000-8000-000000000004",
  };

  assert.equal(delivery.defer(first), true);
  assert.equal(delivery.defer(second), false);
  assert.deepEqual(delivery.drain(), [first]);
});
