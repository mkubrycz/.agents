---
name: qa
description: "Manually test a product or change, plan QA, retest fixes, or resume a QA run. Report small checks in chat. Save a report when requested or needed for substantial QA or a handoff."
---

# QA a product or change

Use one shared process and the matching product play. The process owns scope, authorization, evidence, verdicts, and delivery. Plays own driving and product-specific proof. Use the project's existing test tools and verification skill when available.

Report small checks in the chat or PR. Use a saved record for requested reports, substantial QA campaigns, or cross-session work that needs a handoff. Reuse an existing record. Otherwise, keep it in `<project-root>/.scratch/<effort>/qa.md`; the [record template](templates/qa.md) is optional. Follow the project's tracker contract when saving or publishing results.

Observe the actual behavior. Observation and capture instructions in the plays do not require saving extra artifacts. Retain evidence when requested, required by the project, needed for diagnosis or comparison, or useful for delivery or a real handoff. Keep retained evidence in the effort's `evidence/` directory.

## Choose a play

| Product or risk | Play |
|---|---|
| Game rules, interaction, saves, rendering, audio, or device behavior | [Games](plays/games.md) |
| Browser journeys, forms, navigation, or web accessibility | [Web apps](plays/web.md) |
| Native mobile interaction, lifecycle, permissions, or device behavior | [Mobile apps](plays/mobile.md) |
| Commands, local APIs, daemons, or appliance integration | [CLI and services](plays/cli-and-services.md) |

Load one play for the main user path. Add another only when a check crosses into it, such as a browser controlling an appliance. A web page at a phone viewport uses the web play. A native app uses the mobile play. A web game uses game expectations and browser driving.

## 1. Intent

Read the supplied issue, spec, relevant comments, or explicit request. Use source code to locate behavior and controls, while keeping implementation separate from requirements. Expand to linked material only when it affects scope. For a tracker, check pagination before claiming complete coverage.

Identify the required behavior and its source. For substantial QA, distinguish **must**, **should**, and **skip** checks. Keep the must list short and explain material skips. An assumption is not a confirmed requirement. If an expected result is genuinely unclear, ask one focused question and continue checks that do not depend on the answer.

Done when the requested scope has confirmed expectations, a selected play, and observable acceptance criteria. Reuse requirements already accepted in the chat.

## 2. Plan and authorization

Choose checks for the accepted behavior, with concrete steps and an observable expected result. Write a plan when its size or a handoff makes one useful. Start with the changed path and one control of existing behavior. Add boundary or failure cases when they can change the conclusion. The play is a selection guide, not a checklist to run exhaustively.

Identify the target revision or build, environment, device or runtime, fixtures, accounts, and effects. Include relevant details in a saved record when one is needed. Reuse the user's existing authorization for local, reversible testing. Ask only when a necessary action exceeds that scope, such as a destructive reset, new recipient, production write, purchase, persistent device change, or external publication. Approval tools and test authorization are separate. Do not ask again for an approved action.

Done when every planned action fits the recorded authority or is explicitly blocked. Missing access does not authorize widening permissions or replacing the intended target silently.

## 3. Run

Follow the selected play and available tool instructions. Confirm the actual target before the first action. Isolate fixtures and resources, preserve pre-existing state, and retain any evidence needed after cleanup. One actor drives a mutable target at a time. Read-only source research can run independently.

Report the checks run, their observed results, and material limits. Include reproduction steps for defects. When keeping a saved run record, append the relevant build, environment, steps, verdict, and evidence links without rewriting earlier runs. Recordings can help reproduce a journey but require outcome assertions before they become automated tests.

| Verdict | Meaning |
|---|---|
| PASS | Evidence shows the confirmed expected result. |
| FAIL | Evidence contradicts the confirmed expected result. |
| BLOCKED | A specific missing capability, fixture, answer, or authorization prevents completion. |
| NOT RUN | The check was not attempted. |

A should check can FAIL without blocking release. Unspecified behavior is an observation. A missing downstream effect is a failure only after the source reached the required lifecycle stage and the expected wait passed. Inspect actual state after an uncertain write before retrying. After two failed attempts at the same obstacle or 30 minutes of preparation, record the smallest blocker and continue independent checks.

Done when every accepted check has a verdict and the evidence appropriate to it. Do not rerun passing checks or expand scope merely to collect nicer evidence.

## 4. Deliver

State the overall result, tested build and environment, each must claim's verdict, reproducible defects, and coverage limits. Describe defects with steps, expected result, actual result, and evidence. Report a partially tested target as partial. Keep source inspection, executed behavior, and human observations distinct.

Update a saved record when one is being maintained. For external delivery, draft for the destination's reader, check for existing results, and publish only when the user authorizes that effect. Read an authorized publication back. Do not change status, assignee, or create fix tickets unless requested. Product defects remain findings under a test-only assignment.

## Retest and resume

Retest affected checks and a relevant control. If keeping a saved record, append the new run there and preserve earlier verdicts. If requirements changed, explain the new judgment without rewriting old evidence. On resume, use the current checkpoint or saved result to continue the first incomplete check.

Keep secrets out of arguments, screenshots, recordings, and reports. Use synthetic data. A human-only observation, such as audible output on a physical device, stays BLOCKED until the human supplies it. Identify who supplied a human observation when relying on it. Note recurring or blocking friction in an existing project record when that helps remaining work.
