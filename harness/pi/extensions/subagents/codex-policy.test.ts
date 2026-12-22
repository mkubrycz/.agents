import assert from "node:assert/strict";
import test from "node:test";
import { buildCodexThreadStartParams } from "./src/backends/codex.ts";

test("Codex thread/start defaults to read-only and never requests danger-full-access", () => {
  assert.deepEqual(
    buildCodexThreadStartParams({ cwd: "/tmp/project" }),
    {
      cwd: "/tmp/project",
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: false,
    },
  );
  assert.deepEqual(
    buildCodexThreadStartParams({
      cwd: "/tmp/project",
      model: "gpt-6.1-sol",
      permissionMode: "workspace-write",
    }),
    {
      cwd: "/tmp/project",
      approvalPolicy: "never",
      sandbox: "workspace-write",
      ephemeral: false,
      model: "gpt-6.1-sol",
    },
  );
});
