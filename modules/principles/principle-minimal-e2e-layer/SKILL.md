---
name: principle-minimal-e2e-layer
description: "Apply when writing, reviewing, or cutting end-to-end and UI automation tests. Keep the suite small, keep business steps visible in the spec, and use the framework's own waiting, assertions, retries, and reporting instead of custom scaffolding."
disable-model-invocation: true
---

# Minimal E2E Layer

An E2E test is the most expensive test you can own. Each one must earn its cost, read top to bottom without archaeology, and fail in a way that routes the problem to an owner. E2E suites rot by accretion: helpers, modes, fallbacks, and fixtures get added to make a flaky test pass, then outlive the reason. The result is a large suite that proves little, hides its own control flow, and can go green while skipping everything.

**The five properties:**

- **Minimal.** Keep a scenario only if it protects a core outcome, is not covered by a cheaper test, has a named owner, produces routable evidence, and costs less than the confidence it adds.
- **Business-focused.** Organize around outcomes, not screens or fields. Validation permutations belong at lower layers.
- **Diagnostic.** A failure names the scenario, failed checkpoint, expected vs observed, and evidence. This is **Defect Localization**; at E2E scope you buy it through the report, not through granularity.
- **Simple.** Direct framework code, explicit steps, visible assertions. Reuse strips repeated technical noise and never hides business behavior or control flow.
- **Self-explanatory.** One spec file, read top to bottom, shows its preconditions, actions, and expected outcomes.

**Shape of a spec.** Select or create a non-PII identity alias; prepare required state and **fail immediately** if preparation is not trustworthy; execute visible business checkpoints in order; assert the final boundary outcome rather than the disappearance of an intermediate control; let a framework hook attach evidence without replacing the original error. Name the **oracle** behind that final assertion — a confirmation banner is the UI vouching for itself. Business steps stay in the spec. Helpers hide repeated technical setup such as auth construction, API state preparation, context discovery, and URL sanitization, and nothing else.

**Reach for the built-in.** Frameworks ship the machinery people hand-roll: auto-waiting assertions on the next observable state, the click/fill primitive's own actionability checks, native step blocks with business titles, the assertion's message argument, framework-level retries, suite selection by stable scenario IDs in test titles, and reporters with failure screenshots and retry traces. Pre-arm event subscriptions — assign the wait promise, act, then await it, because a listener registered after the event fires waits forever; state predicates like "the URL now matches" are idempotent and exempt. An abstraction that duplicates a built-in is a liability even when it is small.

**Anti-patterns:**

- **Silent fallback.** `try { strict() } catch { looser() }` conceals the original failure and usually invalidates correlated state.
- **Error-swallowing helper.** Returning `false` on an unexpected response turns a broken environment into a passing test. Throw.
- **Escape-hatch parameter.** `skipUrlWait` and friends exist to make a red test green. Delete the parameter, not the assertion.
- **Lost test.** A "mocked" mode with no mocks, guarded by a skip hook, reports success having run nothing. Assert the expected test count.
- **Sleepy test.** A fixed sleep standing in for a condition. Polling sleeps too, so the smell is the bare sleep.
- **No-op lifecycle hook.** Setup and teardown whose bodies only log. The names promise more than the bodies deliver.
- **Over-broad predicate.** A URL matcher accepting almost any route cannot prove arrival. Match origin and path.
- **Speculative generality.** Unused locators, dormant choreography, dead flags. A catalog of pre-built test objects is an **Object Mother** and couples every test to its contents; generate a **Fresh Fixture** per test.
- **Conditional test logic.** A parameterized runner hides the sequence each case exists to prove, and stops at the first failure, so it localizes nothing.
- **Documentation that lies.** Two runbooks drift into contradiction. Keep one; reduce the other to a pointer.

**Flakiness.** A test that passes and fails without any change to code, test, or environment does more damage than a failing one: it teaches the team to stop reading failures, and then the suite has stopped being evidence. Retries absorb infrastructure noise but conceal nondeterminism — suppressing a failure until it repeats three times trains people to ignore it and can mask a real race condition. Prefer a reliably red test to an intermittently green one, because the first one names its problem. Quarantine means out of the gating suite with an owner and a cap, not muted in place. Proneness scales with scope, which argues for a smaller suite rather than a higher retry count.

**Deleting is part of writing.** Prove code dead against the **baseline branch**, not your working tree; that discharges Chesterton's Fence by showing the fence carries no traffic on `main`. Distinguish "no callers" from "reachable only through an unentered branch" from "wired in by config", because they need different arguments. Remove a coupled chain as one change, since a half-removed chain leaves commands that lie. Git history is the archive: dormant code kept in case it returns is not coverage, and anything restored follows the current architecture. Adapt developer convenience scripts to the new execution model rather than deleting them silently. Write down what was removed and why, in the same change.

**Evidence.** Attach the smallest useful set: failed checkpoint, expected vs observed, failure screenshot, retained-on-failure trace, and a sanitized record of environment, build, attempt, and timestamps. Traces already carry DOM and network data, so video and separate HAR capture are redundant. Evidence explains a failure; it does not decide one. Identities and credentials are different problems: generate identities belonging to no real person, which makes them **synthetic test data** and beats masking, since an alias that maps back to a person is merely pseudonymized and remains personal data; credentials such as OAuth codes, tokens, and cookies are secrets hygiene and belong in no artifact at any level of sanitization. A failing test must exit non-zero, so reject zero-test, all-skipped, and no-op runs.
