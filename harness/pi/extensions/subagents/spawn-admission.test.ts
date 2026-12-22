import assert from "node:assert/strict";
import test from "node:test";
import { createSpawnAdmission } from "./src/spawn-admission.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("same-turn spawns checkpoint against the leaf left by prior admissions", async () => {
  const admission = createSpawnAdmission();
  let liveLeaf = "assistant-turn";
  const staleToolLeaves = ["assistant-turn", "assistant-turn", "assistant-turn"];
  const parents: string[] = [];
  const childRuns = [deferred(), deferred(), deferred()];

  const spawns = childRuns.map((child, index) =>
    admission.run(async () => {
      assert.equal(staleToolLeaves[index], "assistant-turn");
      const parentLeafId = liveLeaf;
      parents.push(parentLeafId);
      await Promise.resolve();
      liveLeaf = `checkpoint-${index + 1}`;
      return { id: `sa-${index + 1}`, child: child.promise };
    }),
  );

  const admitted = await Promise.all(spawns);

  assert.deepEqual(parents, [
    "assistant-turn",
    "checkpoint-1",
    "checkpoint-2",
  ]);
  assert.deepEqual(
    admitted.map(({ id }) => id),
    ["sa-1", "sa-2", "sa-3"],
  );

  const running = await Promise.race([
    Promise.all(admitted.map(({ child }) => child)).then(() => false),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(true))),
  ]);
  assert.equal(running, true, "admission must not wait for child completion");

  for (const child of childRuns) child.resolve();
  await Promise.all(admitted.map(({ child }) => child));
});

test("a failed admission releases the next spawn", async () => {
  const admission = createSpawnAdmission();
  const failed = admission.run(async () => {
    throw new Error("checkpoint rejected");
  });
  const next = admission.run(async () => "admitted");

  await assert.rejects(failed, /checkpoint rejected/);
  assert.equal(await next, "admitted");
});

test("a lifecycle reset rejects queued admissions without waiting for a hung spawn", async () => {
  const admission = createSpawnAdmission();
  const blocker = deferred();
  const active = admission.run(async () => {
    await blocker.promise;
    return "old";
  });
  const stale = admission.run(async () => "stale");

  await new Promise<void>((resolve) => setImmediate(resolve));
  admission.reset("Parent session changed.");

  await assert.rejects(stale, /Parent session changed/);
  assert.equal(await admission.run(async () => "new"), "new");
  blocker.resolve();
  assert.equal(await active, "old");
});

test("caller cancellation rejects a queued admission", async () => {
  const admission = createSpawnAdmission();
  const blocker = deferred();
  const active = admission.run(async () => {
    await blocker.promise;
  });
  const controller = new AbortController();
  const cancelled = admission.run(async () => "unexpected", controller.signal);

  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(new Error("Tool call cancelled."));

  await assert.rejects(cancelled, /Tool call cancelled/);
  blocker.resolve();
  await active;
});
