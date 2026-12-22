import { linkedRuns } from "./session-runs.ts";
import { attentionTag } from "./controls.ts";
import { Problem } from "./config.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { DateTime } from "effect";
import {
  CommandId,
  ThreadId,
  type OrchestrationV2ThreadProjection as Projection,
} from "@t3tools/contracts";
import type { Audit } from "./audit.ts";
import type { Store } from "./store.ts";
import type { T3 } from "./t3.ts";

// A session may outlive its first run by days. Only its terminal state
// releases the settlement job. The opt-in is recorded at reservation time.
const readySql = `
  SELECT j.id, s.state, coalesce(s.lastRun,r.t3RunId) AS expectedRun
  FROM pending_settlements j JOIN runs r USING(id)
  LEFT JOIN sessions s USING(id)
  WHERE ((s.id IS NULL AND r.finishedAt IS NOT NULL)
      OR s.state NOT IN ('open','closing','cancelling'))`;

export function skipReason(
  p: Projection,
  expectedRun: string,
  cancelled: boolean,
  owned: Set<string>,
) {
  const t = p.thread;
  if (t.settledOverride === "settled") return "already_settled";
  if (t.tags?.includes(attentionTag)) return "attention_required";
  if (
    t.settledOverride ||
    t.archivedAt ||
    t.pinnedAt ||
    t.autoSettleDisabledAt ||
    t.snoozedUntil ||
    t.pullRequests?.some((link) => link.watch)
  )
    return "protected";
  const latest = p.runs.at(-1);
  const { runs, continuations } = linkedRuns(p, owned);
  if (!latest || latest.id !== expectedRun || !runs.has(latest.id))
    return "different_run";
  // A manual steer can arrive inside the same run.
  if (
    p.turnItems.some(
      (i) => i.type === "user_message" && !owned.has(i.messageId) && !continuations.has(i.messageId),
    )
  )
    return "manual_message";
  if (
    p.runtimeRequests.some((r) => r.status === "pending") ||
    p.runs.some((r) =>
      ["queued", "preparing", "starting", "running", "waiting"].includes(
        r.status,
      ),
    )
  )
    return "busy";
  if (
    latest.status !== "completed" &&
    !(cancelled && ["interrupted", "cancelled"].includes(latest.status))
  )
    return "unsuccessful";
  return null;
}

export class Settlements {
  private readonly store: Store;
  private readonly audit: Audit;
  private readonly t3: Partial<Pick<T3, "interact">>;
  private readonly signal: AbortSignal;
  private readonly active = new Set<string>();
  constructor(
    store: Store,
    audit: Audit,
    t3: Partial<Pick<T3, "interact">>,
    signal: AbortSignal,
  ) {
    this.store = store;
    this.audit = audit;
    this.t3 = t3;
    this.signal = signal;
  }
  ready() {
    return this.store.db
      .prepare(readySql)
      .all()
      .map((row) => String(row.id));
  }
  async process(id: string) {
    const { db } = this.store;
    const job = db.prepare(readySql + " AND j.id=?").get(id);
    if (!job || this.active.has(id)) return;
    const row = this.store.get(id);
    const done = (reason: string | null) => {
      this.audit.write(reason ? "settle.skipped" : "thread.settled", {
        id,
        threadId: row.threadId,
        reason,
      });
      db.prepare("DELETE FROM pending_settlements WHERE id=?").run(id);
    };
    const state = job.state;
    if (
      !job.expectedRun ||
      (state === null
        ? row.status !== "completed"
        : !["finished", "cancelled", "expired"].includes(String(state)))
    )
      return done("unsuccessful");
    const owned = new Set([row.messageId]);
    for (const m of db
      .prepare("SELECT messageId FROM inbox WHERE id=?")
      .all(id))
      owned.add(String(m.messageId));
    this.active.add(id);
    try {
      if (!this.t3.interact) return done("unsupported");
      let stale: Projection["thread"] | undefined;
      for (let attempt = 0; !this.signal.aborted; attempt++) {
        let reason: string | null = "unconfirmed";
        let snapshot: Projection["thread"] | undefined;
        try {
          await this.t3.interact(
            row,
            this.signal,
            (p) => {
              reason = skipReason(
                p,
                String(job.expectedRun),
                state === "cancelled",
                owned,
              );
              if (reason) return null;
              // Completion bookkeeping can advance updatedAt just after a run
              // ends. Retry once only when every other thread field is intact.
              if (
                stale &&
                (DateTime.toEpochMillis(p.thread.updatedAt) <= DateTime.toEpochMillis(stale.updatedAt) ||
                  !isDeepStrictEqual({ ...stale, updatedAt: p.thread.updatedAt }, p.thread))
              ) {
                reason = "server_refused";
                return null;
              }
              snapshot = p.thread;
              reason = "unconfirmed";
              return {
                type: "thread.auto-settle",
                threadId: ThreadId.make(row.threadId),
                // T3 replays rejections by command ID. Only a confirmed stale
                // snapshot gets a new ID. Transport retries keep the same one.
                commandId: CommandId.make("gate-settle:" + id + (stale ? ":retry" : "")),
                snapshotAt: p.thread.updatedAt,
              };
            },
            () => {
              reason = null;
            },
          );
          if (!this.signal.aborted) done(reason);
          return;
        } catch (e) {
          if (this.signal.aborted) return;
          if (e instanceof Problem && e.message === "thread_deleted") return done("thread_deleted");
          if (
            e &&
            typeof e === "object" &&
            "_tag" in e &&
            e._tag === "OrchestrationV2DispatchCommandError"
          ) {
            if (!stale && snapshot && "detail" in e &&
                e.detail === `Thread ${row.threadId} changed before automatic settlement.`) {
              stale = snapshot;
              continue;
            }
            return done("server_refused");
          }
          if (attempt >= 5) return done("rpc_unavailable");
          await delay(500 * 2 ** attempt, undefined, { signal: this.signal });
        }
      }
    } finally {
      this.active.delete(id);
    }
  }
}
