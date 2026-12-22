import type { DatabaseSync } from "node:sqlite";
import type { OrchestrationV2ThreadProjection as Projection } from "@t3tools/contracts";
import { DateTime } from "effect";
import { Problem, type DeliveryPolicy } from "./config.ts";

export type Rejection = "thread_deleted" | "thread_archived" | "thread_settled" |
  "thread_snoozed" | "inbound_suspended";

export function initInbound(db: DatabaseSync, id: string, policy?: Partial<DeliveryPolicy>) {
  db.prepare(`INSERT INTO session_inbound(id,allowSettled,allowSnoozed) VALUES (?,?,?)
    ON CONFLICT(id) DO NOTHING`)
    .run(id, Number(policy?.allowSettled ?? false), Number(policy?.allowSnoozed ?? false));
}

// A manual owner turn can resume a suspended session. This exception ends
// with that turn and never allows steering it or interpreting its answer.
export function resumedDuring(db: DatabaseSync, id: string, run: Projection["runs"][number]) {
  if (run.status !== "completed" || !run.startedAt || !run.completedAt) return false;
  return !!db.prepare("SELECT 1 FROM session_inbound WHERE id=? AND resumedAt BETWEEN ? AND ?")
    .get(id, DateTime.toEpochMillis(run.startedAt), DateTime.toEpochMillis(run.completedAt));
}

export function inbound(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT * FROM session_inbound WHERE id=?").get(id);
  if (!row) throw new Problem(404, "session_not_found");
  return {
    deliveryPolicy: { allowSettled: !!row.allowSettled, allowSnoozed: !!row.allowSnoozed },
    suspended: row.suspendedAt !== null,
    suspendedAt: row.suspendedAt as string | null,
    reason: row.reason as string | null,
    deleted: !!row.deleted,
  };
}

// T3 keeps the snooze timestamp even when a new request or failure wakes the thread.
function snoozed(p: Projection) {
  const { snoozedUntil, snoozedAt } = p.thread;
  if (!snoozedUntil || DateTime.toEpochMillis(snoozedUntil) <= Date.now()) return false;
  const newer = (at: DateTime.Utc) => !snoozedAt || DateTime.toEpochMillis(at) > DateTime.toEpochMillis(snoozedAt);
  if (p.runtimeRequests.some(r => r.status === "pending" &&
      (r.kind !== "user_input" || newer(r.createdAt)))) return false;
  const latest = p.runs.at(-1);
  return !(latest?.status === "failed" && (!snoozedAt || (latest.completedAt && newer(latest.completedAt))));
}

export function rejection(p: Projection, state: ReturnType<typeof inbound>): Rejection | null {
  if (state.deleted || p.thread.deletedAt) return "thread_deleted";
  if (state.suspended) return "inbound_suspended";
  if (p.thread.archivedAt) return "thread_archived";
  const { allowSettled, allowSnoozed } = state.deliveryPolicy;
  if (!allowSettled && (p.thread.settledOverride === "settled" || p.thread.settledAt))
    return "thread_settled";
  if (!allowSnoozed && snoozed(p)) return "thread_snoozed";
  return null;
}
