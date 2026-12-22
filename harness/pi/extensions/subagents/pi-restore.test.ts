import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import {
  PI_RESTORE_MAX_BRANCH_DEPTH,
  PI_RESTORE_MAX_BYTES,
  PI_RESTORE_MAX_ENTRIES,
  piBackend,
} from "./src/backends/pi.ts";
import type { RestoreTask } from "./src/backend.ts";

function sessionDirectory() {
  return fs.mkdtempSync(
    path.join(getAgentDir(), "sessions", "subagent-pi-restore-"),
  );
}

function writeSession(directory: string, id = "native-pi-id") {
  const file = path.join(directory, "child.jsonl");
  const entries = [
    {
      type: "session",
      version: 3,
      id,
      timestamp: new Date(0).toISOString(),
      cwd: directory,
    },
    {
      type: "message",
      id: "user0001",
      parentId: null,
      timestamp: new Date(1).toISOString(),
      message: { role: "user", content: "original prompt", timestamp: 1 },
    },
    {
      type: "message",
      id: "asst0001",
      parentId: "user0001",
      timestamp: new Date(2).toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "saved answer" }],
        api: "test",
        provider: "test",
        model: "test",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 2,
      },
    },
  ];
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

function restoreTask(cwd: string, sessionFilePath: string, nativeSessionId: string): RestoreTask {
  return {
    prompt: "original prompt",
    title: "restored pi",
    cwd,
    parent: { parentCwd: cwd, projectTrusted: false },
    meta: { backend: "pi", sessionFilePath, nativeSessionId },
  };
}

test("Pi restore inspection validates native id and hydrates history without writing", async (t) => {
  const directory = sessionDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = writeSession(directory);
  const before = fs.readFileSync(file, "utf8");

  const inspection = await Effect.runPromise(
    piBackend.inspectRestore!(restoreTask(directory, file, "native-pi-id")),
  );

  assert.deepEqual(inspection.history, [
    { kind: "user", text: "original prompt" },
    { kind: "assistant", parts: [{ type: "text", text: "saved answer" }] },
  ]);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("Pi restore inspection rejects missing and mismatched native sessions", async (t) => {
  const directory = sessionDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = writeSession(directory);

  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, path.join(directory, "missing.jsonl"), "native-pi-id")),
    ),
    /ENOENT|missing/,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, file, "different-id")),
    ),
    /id mismatch/,
  );
});

test("Pi restore accepts a user-only exact active branch", async (t) => {
  const directory = sessionDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = writeSession(directory);
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  const user = JSON.parse(lines[1]!);
  const assistant = JSON.parse(lines[2]!);
  const alternateUser = {
    ...user,
    id: "user0002",
    parentId: user.id,
    message: { ...user.message, content: "active branch prompt" },
  };
  const activeLeaf = {
    type: "session_info",
    id: "info0002",
    parentId: alternateUser.id,
    timestamp: new Date(3).toISOString(),
    name: "active branch without answer",
  };
  fs.writeFileSync(
    file,
    `${[JSON.parse(lines[0]!), user, assistant, alternateUser, activeLeaf]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`,
  );

  const inspection = await Effect.runPromise(
    piBackend.inspectRestore!(restoreTask(directory, file, "native-pi-id")),
  );
  assert.deepEqual(inspection.history, [
    { kind: "user", text: "original prompt" },
    { kind: "user", text: "active branch prompt" },
  ]);
});

test("Pi restore accepts a large linear active branch within explicit bounds", async (t) => {
  const directory = sessionDirectory();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = writeSession(directory);
  const entries = fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  let parentId = entries.at(-1)!.id;
  for (let index = 0; index < 10_000; index++) {
    const id = `custom-${index.toString().padStart(5, "0")}`;
    entries.push({
      type: "custom",
      id,
      parentId,
      timestamp: new Date(3 + index).toISOString(),
      customType: "large-chain-probe",
      data: { index },
    });
    parentId = id;
  }
  fs.writeFileSync(
    file,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );

  const inspection = await Effect.runPromise(
    piBackend.inspectRestore!(restoreTask(directory, file, "native-pi-id")),
  );
  assert.equal(inspection.history?.length, 2);
});

test("Pi restore preflight rejects malformed, cyclic, disconnected, bogus, oversized, and outside-root files", async (t) => {
  const directory = sessionDirectory();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-pi-outside-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

  const malformed = writeSession(directory);
  fs.appendFileSync(malformed, "{not json}\n");
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, malformed, "native-pi-id")),
    ),
    /malformed JSONL/,
  );

  const cyclic = writeSession(directory);
  const lines = fs.readFileSync(cyclic, "utf8").trim().split("\n");
  const entry = JSON.parse(lines[1]!);
  entry.parentId = entry.id;
  lines[1] = JSON.stringify(entry);
  fs.writeFileSync(cyclic, `${lines.join("\n")}\n`);
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, cyclic, "native-pi-id")),
    ),
    /cycle/,
  );

  const disconnected = writeSession(directory);
  fs.appendFileSync(
    disconnected,
    `${JSON.stringify({
      type: "session_info",
      id: "trailing-root",
      parentId: null,
      timestamp: new Date(3).toISOString(),
      name: "detached",
    })}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, disconnected, "native-pi-id")),
    ),
    /disconnected trailing root/,
  );

  const bogus = writeSession(directory);
  fs.appendFileSync(
    bogus,
    `${JSON.stringify({
      type: "custom",
      id: "bogus-node",
      parentId: "asst0001",
      timestamp: new Date(3).toISOString(),
    })}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, bogus, "native-pi-id")),
    ),
    /invalid entry/,
  );

  const deep = writeSession(directory);
  let nested: Record<string, unknown> = {};
  for (let index = 0; index < 70; index++) nested = { nested };
  fs.appendFileSync(
    deep,
    `${JSON.stringify({
      type: "custom",
      id: "deep-node",
      parentId: "asst0001",
      timestamp: new Date(3).toISOString(),
      customType: "deep",
      data: nested,
    })}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, deep, "native-pi-id")),
    ),
    /JSON depth bounds/,
  );

  const headerOnly = path.join(directory, "header-only.jsonl");
  fs.writeFileSync(
    headerOnly,
    `${JSON.stringify({ type: "session", id: "native-pi-id", timestamp: new Date(0).toISOString(), cwd: directory })}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, headerOnly, "native-pi-id")),
    ),
    /no usable user message/,
  );

  const tooDeep = writeSession(directory);
  const depthSeed = fs.readFileSync(tooDeep, "utf8").trim().split("\n");
  let depthParent = "asst0001";
  const deepBranch: string[] = [];
  for (let index = 0; index < PI_RESTORE_MAX_BRANCH_DEPTH; index++) {
    const id = `depth-${index}`;
    deepBranch.push(
      JSON.stringify({
        type: "custom",
        id,
        parentId: depthParent,
        timestamp: new Date(3 + index).toISOString(),
        customType: "branch-depth-bound",
      }),
    );
    depthParent = id;
  }
  fs.writeFileSync(
    tooDeep,
    `${depthSeed.join("\n")}\n${deepBranch.join("\n")}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, tooDeep, "native-pi-id")),
    ),
    /exceeds active branch depth 20000/,
  );

  const tooManyEntries = writeSession(directory);
  const seedLines = fs.readFileSync(tooManyEntries, "utf8").trim().split("\n");
  let previous = "asst0001";
  const excess: string[] = [];
  for (let index = 0; index < PI_RESTORE_MAX_ENTRIES; index++) {
    const id = `excess-${index}`;
    excess.push(
      JSON.stringify({
        type: "custom",
        id,
        parentId: previous,
        timestamp: new Date(3 + index).toISOString(),
        customType: "entry-bound",
      }),
    );
    previous = id;
  }
  fs.writeFileSync(
    tooManyEntries,
    `${seedLines.join("\n")}\n${excess.join("\n")}\n`,
  );
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, tooManyEntries, "native-pi-id")),
    ),
    /exceeds 50000 entries/,
  );

  const oversized = writeSession(directory);
  fs.truncateSync(oversized, PI_RESTORE_MAX_BYTES + 1);
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(directory, oversized, "native-pi-id")),
    ),
    /exceeds/,
  );

  const outsideFile = writeSession(outside);
  await assert.rejects(
    Effect.runPromise(
      piBackend.inspectRestore!(restoreTask(outside, outsideFile, "native-pi-id")),
    ),
    /outside the sessions root/,
  );
});
