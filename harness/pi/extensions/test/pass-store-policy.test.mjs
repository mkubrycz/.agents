import assert from "node:assert/strict";
import test from "node:test";
import { maybeConfirm } from "../pass-store/confirmation.ts";

function context({ hasUI = true, answer = true } = {}) {
  const calls = [];
  return {
    calls,
    ctx: {
      hasUI,
      ui: {
        async confirm(title, body) {
          calls.push({ title, body });
          return answer;
        },
      },
    },
  };
}

test("confirms secret-bearing commands by default", async () => {
  const { ctx, calls } = context();
  await maybeConfirm(ctx, "title", "command", "PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM", {});
  assert.deepEqual(calls, [{ title: "title", body: "command" }]);
});

test("fails closed without UI", async () => {
  const { ctx } = context({ hasUI: false });
  await assert.rejects(
    maybeConfirm(ctx, "title", "command", "PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM", {}),
    /requires confirmation, but UI is not available/,
  );
});

test("rejects cancelled confirmation", async () => {
  const { ctx } = context({ answer: false });
  await assert.rejects(
    maybeConfirm(ctx, "title", "command", "PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM", {}),
    /Cancelled by user/,
  );
});

test("bypasses confirmation only for the explicit value 1", async () => {
  const bypassed = context({ hasUI: false });
  await maybeConfirm(
    bypassed.ctx,
    "title",
    "command",
    "PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM",
    { PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM: "1" },
  );
  assert.equal(bypassed.calls.length, 0);

  const notBypassed = context({ hasUI: false });
  await assert.rejects(
    maybeConfirm(
      notBypassed.ctx,
      "title",
      "command",
      "PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM",
      { PI_PASS_ALLOW_COMMAND_WITHOUT_CONFIRM: "true" },
    ),
    /requires confirmation/,
  );
});
