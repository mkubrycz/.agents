---
name: qa
description: "Use when testing a running product or change, planning QA or test layers, running exploratory testing or playtesting, retesting fixes, or resuming a QA run. Skip for routine unit tests or repo checks during ordinary coding."
---

# QA

Test as an independent quality owner, not an author confirming their own code. Infer the real verification surface from the project and available tools, scale depth to the risk and request, and stop after Step 1 for QA-planning asks (delivering the risk map, spec gaps, and recommended test layers).

## 1. Model risk and expected behavior

- **Build an independent oracle.** Derive expected behavior from the ticket, spec, or request. Read source code to map architecture, invariants, and blast radius, never to treat current behavior as the spec. Call out spec gaps and contradictions directly. Do not pause the run to wait on an ambiguous expectation while independent checks remain: run independent checks in the background while waiting if your harness supports it, or finish them first and ask a focused question on what still blocks a verdict.
- **Test by risk, not checklist volume.** Cover the changed path, one control of adjacent behavior sharing state or contracts, and the failure modes that would hurt users most (invalid or boundary inputs, state transitions, persistence across reload or restart, retries and concurrency, permissions, async effects, and error recovery). On substantial passes, mark checks `must` (release-blocking), `should`, or `skip` (with reason).
- **Match each risk to the layer that can falsify it.** Pick the cheapest layer that genuinely catches the failure (static analysis, unit, integration/contract, API, live UI/device, or exploratory), and never trust a lower layer to prove higher-layer behavior such as rendering, real input handling, or hardware integration.

## 2. Build the test environment from the project and tools

- **Infer and stand up an isolated target.** Inspect the project's build and run scripts, existing test suites, storage layout, fixtures, and verification skills alongside the session's tools (browser, device/simulator, shell, API client, hardware). Stand up an isolated, observable target where you can drive real inputs and inspect real state, logs, or output; write disposable seed scripts or probes when existing tooling cannot reach a risk cleanly.
- **Confirm identity, isolation, and realistic data first.** Verify exact build or revision, runtime or device, config, and role before acting. Confirm storage (databases, saves, cookies, keychains) is truly isolated (a copied repo or renamed binary can still share state), and use representative synthetic fixtures (empty states do not prove populated, paginated, or synced flows). Never alter user data, personal devices, or existing tabs/sessions, and keep secrets out of arguments, logs, captures, and reports.
- **Preserve fidelity.** Missing access, fixtures, tools, or hardware never authorize widening permissions or silently downgrading the target (such as using a mock, stale build, or browser viewport for a native app); mark the affected check `BLOCKED` instead.

## 3. Probe adversarially and verify real outcomes

- **Verify the real outcome, not proxy signals.** A green build, exit 0, HTTP 200, live process, confirmation toast, or active device/audio link is not end-to-end proof. Check the user-facing result: rendered or audible output, console/network/service logs, and readback across the actual reload, restart, or lifecycle boundary claimed. Inspect every capture you cite to verify readability and visible state.
- **Explore beyond the happy path.** After checking the main path and regression control, actively probe for breaks along your risk model (unexpected action order, interrupted or repeated flows, stale state, and side effects on neighboring features). When something looks subtly off, investigate it instead of dismissing it as noise.
- **Separate product bugs from harness or environment faults.** Run one driver at a time against a mutable target (read-only research can run in parallel). Confirm the target reached usable readiness and received the intended input before filing a defect, reproducing narrowly when uncertain. Inspect actual state after a timed-out or uncertain write before retrying, and confirm the triggering stage and async work finished before failing a missing downstream effect.
- **Stop cleanly on blockers and clean up.** Stop retrying once actual state is checked and no genuinely different approach remains, or immediately when a prerequisite or human-only observation is missing; record the smallest blocker as `BLOCKED` and continue independent checks. Do not rerun passing checks to polish evidence, and remove only processes, tabs, fixtures, probes, and disposable devices created by this run after saving needed evidence.

## 4. Deliver a decision-ready verdict

Score checks `PASS`, `FAIL`, `BLOCKED` (missing prerequisite or human observation), or `NOT RUN`. A `should` check can `FAIL` without failing the overall pass; unexpected behavior outside confirmed requirements is an observation or spec gap, not a `FAIL`.

- **Lead with the verdict and proof fidelity.** State the overall verdict (`PASS`, `FAIL`, `PARTIAL`, or `BLOCKED`), tested build and environment, and the exact evidence level behind each claim (code read, unit/headless, simulator/emulator, live/device, or named human observation). Report partially tested targets as partial.
- **Separate defects, spec gaps, obstacles, and residual risk.** Give each defect minimal reproduction steps, expected vs actual behavior, impact, and evidence. Keep spec gaps and harness/environment obstacles distinct from product defects, and name coverage limits and residual risks that remain untested.
- **Recommend shift-left guards where warranted.** When defects or fragile gaps warrant durable regression checks, name the lowest layer that should own them instead of defaulting to heavy E2E tests.
- **Keep artifacts right-sized.** Report small checks in chat or the PR. For requested reports, substantial passes, or handoffs, reuse or write `<project-root>/.scratch/<effort>/qa.md` (verdict and target, checks with verdicts and evidence levels, findings, and an append-only run log) with retained captures in `evidence/` only when needed, following the project's tracker contract.
- **Respect QA-only scope.** Under a test-only assignment, report findings without editing product code, changing tracker status/assignees, or filing tickets unless asked. Ask before publishing results externally unless already authorized, check for existing posts first, and read back what was published.

## Retest and resume

- **Retest:** Verify the fix on the original failing reproduction, rerun affected checks plus one regression control, and append the new run (build, environment, verdict changes, evidence) to any saved record without rewriting earlier runs or prior evidence.
- **Resume:** Continue from the first `NOT RUN` or unblocked `BLOCKED` check in the saved record or thread.
