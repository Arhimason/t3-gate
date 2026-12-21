import type { OrchestrationV2ThreadProjection as Projection } from "@t3tools/contracts";

type Turn = Projection["runs"][number];

// Mirror the named automatic continuations in Forge 0003. A manual
// continuation alone is deliberately insufficient to establish ownership.
function source(r: Turn) {
  if (r.restartContinuationOfRunId) return r.restartContinuationOfRunId;
  if (r.manualContinuationOfRunId &&
      r.userMessageId === "resolver-resume:" + r.manualContinuationOfRunId)
    return r.manualContinuationOfRunId;
  if (r.usageLimitContinuationOfRunId &&
      r.userMessageId.startsWith("limit-resume:" + r.threadId + ":" + r.usageLimitContinuationOfRunId + ":"))
    return r.usageLimitContinuationOfRunId;
}

// Projection runs are ordered by ordinal. A missing predecessor or a cycle
// never confers ownership. Keep provider identities out of events and snapshots.
export function linkedRuns(p: Projection, messages: ReadonlySet<string>) {
  const runs = new Set<string>();
  const continuations = new Set<string>();
  for (const run of p.runs) {
    const parent = source(run);
    if (parent && runs.has(parent)) {
      runs.add(run.id);
      continuations.add(run.userMessageId);
    } else if (messages.has(run.userMessageId)) {
      runs.add(run.id);
    }
  }
  return { runs, continuations };
}
