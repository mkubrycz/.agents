export interface SpawnAdmission {
  run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  reset(reason: string): void;
}

interface AdmissionLane {
  readonly controller: AbortController;
  tail: Promise<void>;
}

function abortReason(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function waitForTurn(
  previous: Promise<void>,
  laneSignal: AbortSignal,
  callerSignal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const signals = callerSignal ? [laneSignal, callerSignal] : [laneSignal];
    const cleanup = () => {
      for (const signal of signals) signal.removeEventListener("abort", onAbort);
    };
    const finish = (next: () => void) => {
      cleanup();
      next();
    };
    const onAbort = () => {
      const signal = signals.find((candidate) => candidate.aborted)!;
      finish(() => reject(abortReason(signal, "Subagent admission aborted.")));
    };

    for (const signal of signals) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    previous.then(
      () => finish(resolve),
      (error) => finish(() => reject(error)),
    );
  });
}

function lane(): AdmissionLane {
  return { controller: new AbortController(), tail: Promise.resolve() };
}

/**
 * Serializes child setup through its initial durable checkpoint. The child run
 * continues independently after the admitted operation returns.
 */
export function createSpawnAdmission(): SpawnAdmission {
  let current = lane();

  return {
    async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const admittedLane = current;
      const previous = admittedLane.tail;
      let release!: () => void;
      admittedLane.tail = new Promise<void>((resolve) => {
        release = resolve;
      });

      try {
        await waitForTurn(previous, admittedLane.controller.signal, signal);
        return await operation();
      } finally {
        release();
      }
    },

    reset(reason: string): void {
      current.controller.abort(new Error(reason));
      current = lane();
    },
  };
}
