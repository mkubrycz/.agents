import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  MAX_RUNS_PER_CHILD,
  deliveryKey,
  resultBelongsToBranch,
} from "./persistence.ts";

export const MAX_DEFERRED_RESULTS = 64 * MAX_RUNS_PER_CHILD;

export interface DeferredResultIdentity {
  readonly id: string;
  readonly instanceId: string;
  readonly runId: string;
}

export interface BranchOwnedResultIdentity extends DeferredResultIdentity {
  readonly parentLeafId: string | null;
}

export function createDeferredResultDelivery<T extends BranchOwnedResultIdentity>(
  capacity = MAX_DEFERRED_RESULTS,
) {
  const pending = new Map<string, T>();
  const takeEligible = (isEligible: (result: T) => boolean) => {
    const results: T[] = [];
    for (const [key, result] of pending) {
      if (!isEligible(result)) continue;
      pending.delete(key);
      results.push(result);
    }
    return results;
  };

  return {
    /** False means the durable checkpoint must remain the source for redelivery. */
    defer(result: T) {
      const key = deliveryKey(result.instanceId, result.runId);
      if (!pending.has(key) && pending.size >= capacity) return false;
      pending.set(key, result);
      return true;
    },
    /**
     * Prefer a result owned by the active branch over an in-memory result from
     * another branch. The evicted result remains recoverable from its durable
     * pending checkpoint when that branch is selected again.
     */
    deferForBranch(result: T, branch: ReadonlyArray<SessionEntry>) {
      const key = deliveryKey(result.instanceId, result.runId);
      if (pending.has(key) || pending.size < capacity) {
        pending.set(key, result);
        return true;
      }
      if (!resultBelongsToBranch(result, branch)) return false;
      for (const [pendingKey, deferred] of pending) {
        if (resultBelongsToBranch(deferred, branch)) continue;
        pending.delete(pendingKey);
        pending.set(key, result);
        return true;
      }
      return false;
    },
    consume(results: Iterable<DeferredResultIdentity>) {
      for (const result of results) {
        pending.delete(deliveryKey(result.instanceId, result.runId));
      }
    },
    takeForBranch(branch: ReadonlyArray<SessionEntry>) {
      return takeEligible((result) => resultBelongsToBranch(result, branch));
    },
    takeEligible,
    drain() {
      const results = [...pending.values()];
      pending.clear();
      return results;
    },
    clear() {
      pending.clear();
    },
  };
}
