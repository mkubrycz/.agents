# CLI, services, and appliances

Use the real supported command, API, or appliance path. Record executable or service revision, effective non-secret configuration, working directory, ports, fixture, and environment. Start an isolated instance when the project supports one. Health-check it before driving it and again after a surprising failure.

## Select checks from the change

- CLI: call it as a user does and capture arguments, stdout, stderr, exit status, and resulting files. Check one valid input and a meaningful invalid input. Inspect output content, not only exit zero.
- API or daemon: exercise the request and read the resulting state through the supported consumer path. Check readiness, failure behavior, persistence, or restart only when relevant. Do not infer an end-to-end pass from one healthy component.
- Retries or recovery: use disposable fixtures to verify repeated execution, partial failure, cleanup, and evidence survival. Distinguish a collector's exit status from the command result it captured. Inspect the actual state after an uncertain write.
- Appliances and Pi audio: distinguish transport connection, routing, and actual output. Verify the requested source and destination. Audible output needs capture or human confirmation on that path. A Bluetooth link or active PipeWire node alone is insufficient.

## Evidence and stopping

Keep commands, statuses, output, relevant before/after state, and identifiers. Preserve evidence before teardown. Stop only processes started by this run. Preserve pre-existing data, services, and device configuration. Persistent appliance changes, reboot, flashing, network repair, or production writes must fit explicit authorization. Report missing hardware or human observation as BLOCKED.
