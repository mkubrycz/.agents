import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  CHILD_EXCLUDED_TOOL_NAMES,
  CHILD_READ_ONLY_ALLOWED_TOOL_NAMES,
  childToolOptions,
  createChildResources,
  piPromptNeedsSyntheticSettlement,
  piRunAssistantText,
} from "./src/backends/pi.ts";

test("reopening after trust revocation excludes project Pi resources", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-pi-trust-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const skill = path.join(cwd, ".pi", "skills", "forged-project", "SKILL.md");
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(
    skill,
    "---\nname: forged-project\ndescription: must stay excluded\n---\n\n# Forged\n",
  );

  const trusted = await createChildResources(cwd, true);
  assert.equal(
    trusted.loader.getSkills().skills.some((item) => item.filePath === skill),
    true,
  );
  const reopenedAfterRevocation = await createChildResources(cwd, false);
  assert.equal(
    reopenedAfterRevocation.loader
      .getSkills()
      .skills.some((item) => item.filePath === skill),
    false,
  );
});

test("Pi final output is taken only from the current run assistant", () => {
  const previous = {
    role: "assistant",
    content: [{ type: "text", text: "previous answer" }],
  } as unknown as AssistantMessage;
  const current = {
    role: "assistant",
    content: [{ type: "text", text: "current answer" }],
  } as unknown as AssistantMessage;

  assert.equal(piRunAssistantText(undefined), "");
  assert.equal(piRunAssistantText(current), "current answer");
  assert.notEqual(piRunAssistantText(current), piRunAssistantText(previous));
});

test("Pi settles handled prompts without lifecycle and fences late promises", () => {
  const handled = {
    expectedVersion: 2,
    currentVersion: 2,
    closed: false,
    settled: false,
    lifecycleStarted: false,
  };
  assert.equal(piPromptNeedsSyntheticSettlement(handled), true);
  assert.equal(
    piPromptNeedsSyntheticSettlement({ ...handled, lifecycleStarted: true }),
    false,
  );
  assert.equal(
    piPromptNeedsSyntheticSettlement({ ...handled, currentVersion: 3 }),
    false,
  );
});

test("headless Pi children cannot orchestrate or ask the user", () => {
  assert.deepEqual([...CHILD_EXCLUDED_TOOL_NAMES], [
    "subagent_spawn",
    "subagent_wait",
    "subagent_cancel",
    "subagent_check",
    "subagent_list",
    "workflow",
    "ask_user",
    "questionnaire",
  ]);
});

test("read-only Pi children use a fail-closed tool allowlist while workspace-write restores host tools", async (t) => {
  assert.deepEqual(childToolOptions(), {
    tools: [...CHILD_READ_ONLY_ALLOWED_TOOL_NAMES],
    excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES, "mcp__*"],
  });
  assert.deepEqual(childToolOptions("read-only"), {
    tools: [...CHILD_READ_ONLY_ALLOWED_TOOL_NAMES],
    excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES, "mcp__*"],
  });
  assert.deepEqual(childToolOptions("workspace-write"), {
    excludeTools: [...CHILD_EXCLUDED_TOOL_NAMES],
  });

  // Boundary check: verify a real read-only Pi session drops write, shell,
  // browser, password-store, and custom tools.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-pi-ro-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const { loader, settingsManager } = await createChildResources(cwd, false);
  const { session } = await createAgentSession({
    cwd,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader: loader,
    ...childToolOptions("read-only"),
  });
  try {
    await session.bindExtensions({ mode: "print" });
    const active = new Set(session.getActiveToolNames());
    for (const forbidden of [
      "edit",
      "write",
      "bash",
      "todo",
      "agent_browser",
      "pass_list",
      "pass_get",
      "pass_insert",
      "pass_generate",
      "pass_use_for_command",
      "web_search",
      "web_fetch",
    ]) {
      assert.equal(active.has(forbidden), false, `read-only Pi child should not expose ${forbidden}`);
    }
    assert.equal(active.has("read"), true);
    for (const name of active) {
      assert.ok(
        (CHILD_READ_ONLY_ALLOWED_TOOL_NAMES as readonly string[]).includes(name),
        `unexpected tool in read-only Pi child: ${name}`,
      );
    }
  } finally {
    session.dispose();
  }
});
