import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { hash, Problem, type Config } from "./config.ts";

export const supportId = z.string().regex(/^[0-9a-f]{32}$/);
const context = z.strictObject({
  supportGrantId: supportId,
  installationId: supportId,
  nodeId: z.string().regex(/^[a-zA-Z0-9@$]{64}$/),
  untilMs: z.int().positive(),
  scope: z.enum(["device", "lab"]),
});
const subscription = z.strictObject({
  server: z.literal("inset"),
  contract: z.literal(2),
  after: z.int().nonnegative().optional(),
});
const acknowledgement = z.strictObject({
  sessionId: z.uuid(),
  supportGrantId: supportId,
});

type State = "empty" | "active" | "revoked" | "expired" | "closed";
type Binding = {
  id: string;
  profile: string;
  revision: number;
  state: State;
  releasedGrantId: string | null;
  open: number;
  expires: number | null;
  untilMs: number | null;
};
type Grant = {
  id: string;
  supportGrantId: string;
  slotHash: string | null;
  phase: "waiting" | "prepared" | "active" | "retired";
  issued: number;
  untilMs: number | null;
};

// The database is exclusively owned by this Gate. No async work may intervene
// between checking an owner and committing a change, or before registering a wait.
export class Support {
  private readonly db: DatabaseSync;
  private readonly config: Config;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private stopped = false;

  constructor(db: DatabaseSync, config: Config) {
    this.db = db;
    this.config = config;
    for (const row of db.prepare("SELECT id FROM support_sessions WHERE state!='closed'").all())
      this.refresh(String(row.id));
  }

  close() {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const listeners of this.waiters.values())
      for (const done of listeners) done();
  }

  private binding(id: string) {
    const row = this.db.prepare(`
      SELECT b.*,r.profile,s.expires,g.untilMs,
        (s.state='open' AND i.id IS NOT NULL AND i.revokedAt IS NULL) AS open
      FROM support_sessions b
      JOIN session_mcp m ON m.id=b.id AND m.contract=2 AND m.server='inset'
      JOIN sessions s ON s.id=b.id JOIN runs r ON r.id=b.id
      LEFT JOIN invitation_sessions d ON d.id=b.id AND d.invitation=r.grantId
      LEFT JOIN invitations i ON i.id=d.invitation
      LEFT JOIN support_grants g ON g.id=b.id AND g.phase='active'
      WHERE b.id=?`).get(id) as Binding | undefined;
    if (!row) throw new Problem(409, "contract_mismatch");
    return row;
  }

  private grant(grantId: string) {
    return this.db.prepare(`SELECT id,supportGrantId,slotHash,phase,issued,untilMs
      FROM support_grants WHERE supportGrantId=?`).get(grantId) as Grant | undefined;
  }

  private mutate<T>(fn: (changed: Set<string>) => T): T {
    const changed = new Set<string>();
    this.db.exec("BEGIN IMMEDIATE");
    let value: T;
    try {
      value = fn(changed);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    for (const id of changed) this.changed(id);
    return value;
  }

  // Also used from the transaction which writes the public session closure.
  // A pending prepare must never overwrite an earlier, unacknowledged release.
  private retire(id: string, state: "revoked" | "expired" | "closed") {
    const previous = this.db.prepare(`UPDATE support_grants SET phase='retired',nodeId=NULL
      WHERE id=? AND phase!='retired' RETURNING supportGrantId,issued`).get(id);
    return this.db.prepare(`UPDATE support_sessions
      SET state=?,revision=revision+1,releasedGrantId=coalesce(?,releasedGrantId)
      WHERE id=? AND state!='closed' AND (state!=? OR ? IS NOT NULL)`)
      .run(state, previous?.issued ? previous.supportGrantId! : null, id, state,
        previous?.issued ? previous.supportGrantId! : null).changes !== 0;
  }

  closeSession(id: string) {
    return this.retire(id, "closed");
  }

  revoked(invitation: string) {
    const rows = this.db.prepare(`SELECT b.id FROM support_sessions b
      JOIN invitation_sessions d USING(id)
      WHERE d.invitation=? AND b.state!='closed'`).all(invitation);
    if (!rows.length) return;
    this.mutate(changed => {
      for (const row of rows) {
        const id = String(row.id);
        if (this.closeSession(id)) changed.add(id);
      }
    });
  }

  changed(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.schedule(this.binding(id));
    const listeners = this.waiters.get(id);
    if (listeners) for (const done of listeners) done();
  }

  private schedule(b: Binding) {
    if (this.stopped || b.state === "closed" || this.timers.has(b.id)) return;
    const deadline = Math.min(b.expires ?? Infinity, b.untilMs ?? Infinity);
    if (!Number.isFinite(deadline)) return;
    const wake = () => {
      this.timers.delete(b.id);
      try {
        this.refresh(b.id);
      } catch {
        // Never serve a stale snapshot on a storage error. A future request
        // also checks the deadline independently of this idle cleanup timer.
        if (!this.stopped) this.timers.set(b.id, setTimeout(wake, 1000).unref());
      }
    };
    this.timers.set(b.id, setTimeout(wake, Math.min(2_147_483_647,
      Math.max(1, deadline - Date.now()))).unref());
  }

  private refresh(id: string) {
    if (this.stopped) throw new Problem(503, "gate_unavailable");
    const b = this.binding(id);
    if (b.state === "closed") return b;
    const mcp = this.config.profiles[b.profile]?.session?.mcp;
    const now = Date.now();
    const closed = !b.open || (b.expires !== null && b.expires <= now) ||
      typeof mcp !== "object" || mcp.server !== "inset" || mcp.contract !== 2 || !mcp.clientContext;
    if (closed || (b.untilMs !== null && b.untilMs <= now)) {
      this.mutate(changed => {
        if (this.retire(id, closed ? "closed" : "expired")) changed.add(id);
      });
      return this.binding(id);
    }
    this.schedule(b);
    return b;
  }

  private live(id: string) {
    const b = this.refresh(id);
    if (b.state === "closed") throw new Problem(409, "session_closed");
    return b;
  }

  private blocked(id: string, slotHash: string) {
    return !!this.db.prepare(`SELECT 1 FROM support_grants g
      JOIN support_sessions b ON b.releasedGrantId=g.supportGrantId AND b.id=g.id
      WHERE (g.id=? OR g.slotHash=?) AND g.untilMs>? LIMIT 1`).get(id, slotHash, Date.now());
  }

  prepare(id: string, slotId: string, grantId: string, ready: boolean) {
    this.live(id);
    if (slotId === grantId) throw new Problem(422, "invalid_context");
    const slot = hash(slotId);
    const prior = this.grant(grantId);
    if (prior) {
      if (prior.id !== id || prior.phase === "retired" || prior.slotHash !== slot)
        throw new Problem(409, "grant_conflict");
      if (prior.phase !== "waiting")
        return { prepared: prior.phase === "active" || ready, revision: this.binding(id).revision };
    }
    return this.mutate(changed => {
      if (!prior) {
        // Both dimensions matter. The device can get a new invitation and
        // the session can get a different local MeshAgent profile.
        const obsolete = this.db.prepare(`SELECT id,untilMs FROM support_grants
          WHERE phase!='retired' AND (id=? OR slotHash=?)`).all(id, slot);
        for (const old of obsolete) {
          const owner = String(old.id);
          const expired = old.untilMs !== null && Number(old.untilMs) <= Date.now();
          if (this.retire(owner, expired ? "expired" : "revoked")) changed.add(owner);
        }
        this.db.prepare(`INSERT INTO support_grants(supportGrantId,id,slotHash,phase)
          VALUES (?,?,?,'waiting')`).run(grantId, id, slot);
      }
      const prepared = ready && !this.blocked(id, slot);
      if (prepared)
        this.db.prepare("UPDATE support_grants SET phase='prepared' WHERE supportGrantId=?")
          .run(grantId);
      return { prepared, revision: this.binding(id).revision };
    });
  }

  activate(id: string, value: unknown, ready: boolean) {
    const parsed = context.safeParse(value);
    if (!parsed.success) throw new Problem(422, "invalid_context");
    const { supportGrantId, installationId, scope, nodeId, untilMs } = parsed.data;
    const b = this.live(id);
    const grant = this.grant(supportGrantId);
    if (!grant || grant.id !== id || grant.phase === "waiting")
      throw new Problem(409, "context_not_prepared");
    if (grant.phase === "retired") throw new Problem(409, "grant_conflict");
    if (grant.phase === "active") {
      if (!this.db.prepare(`SELECT 1 FROM support_grants WHERE supportGrantId=?
        AND installationId=? AND scope=? AND nodeId=? AND untilMs=?`)
        .get(supportGrantId, installationId, scope, nodeId, untilMs))
        throw new Problem(409, "grant_conflict");
      return { active: true, revision: b.revision };
    }
    if (installationId === supportGrantId || hash(installationId) === grant.slotHash)
      throw new Problem(422, "invalid_context");
    if (!ready) throw new Problem(409, "agent_unavailable");
    const now = Date.now();
    if (untilMs <= now || untilMs > now + 7_200_000 ||
        (b.expires !== null && untilMs > b.expires))
      throw new Problem(422, "invalid_deadline");
    if (this.blocked(id, grant.slotHash!)) throw new Problem(409, "context_not_prepared");
    const nodeHash = hash(nodeId);
    // A changed slot is not a supported way to take over the same node.
    if (this.db.prepare(`SELECT 1 FROM support_grants g JOIN support_sessions b USING(id)
      WHERE g.nodeHash=? AND g.untilMs>? AND
        (g.phase='active' OR b.releasedGrantId=g.supportGrantId)`).get(nodeHash, now))
      throw new Problem(409, "node_busy");
    return this.mutate(changed => {
      this.db.prepare(`UPDATE support_grants SET phase='active',installationId=?,scope=?,
        nodeId=?,nodeHash=?,untilMs=? WHERE supportGrantId=?`)
        .run(installationId, scope, nodeId, nodeHash, untilMs, supportGrantId);
      this.db.prepare(`UPDATE support_sessions SET state='active',revision=revision+1,
        releasedGrantId=NULL WHERE id=?`).run(id);
      changed.add(id);
      return { active: true, revision: b.revision + 1 };
    });
  }

  clear(id: string, grantId: string) {
    this.refresh(id);
    const grant = this.grant(grantId);
    if (grant && grant.id !== id) throw new Problem(409, "grant_conflict");
    if (!grant) {
      // Withdrawal can overtake setup. Remember it even if prepare was lost.
      this.db.prepare(`INSERT INTO support_grants(supportGrantId,id,phase)
        VALUES (?,?,'retired')`).run(grantId, id);
    } else if (grant.phase !== "retired") {
      this.mutate(changed => {
        if (this.retire(id, "revoked")) changed.add(id);
      });
    }
    return { active: false, revision: this.binding(id).revision };
  }

  seen(id: string, grantId: string) {
    this.live(id);
    if (this.grant(grantId)?.id !== id) throw new Problem(409, "grant_conflict");
    return { seen: true };
  }

  checkActivity(id: string) {
    this.live(id);
  }

  checkInstallation(id: string, installation: string, scope: string | null) {
    // Keep the last issued installation eligible for delayed delivery after
    // withdrawal, but do not append its queue to a replacement installation.
    const grant = this.db.prepare(`SELECT installationId,scope,issued,phase FROM support_grants
      WHERE id=? AND installationId IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get(id);
    if (!grant?.issued || grant.installationId !== installation ||
        (scope !== null && grant.scope !== scope))
      throw new Problem(409, "context_mismatch");
    return grant.phase === "active";
  }

  // Neither ordinary messages nor a malformed journal sender can move
  // private binding fields into the public cursor or the T3 inbox.
  checkPublic(id: string, data: unknown) {
    if (!this.db.prepare("SELECT 1 FROM support_sessions WHERE id=?").get(id)) return;
    const value = JSON.stringify(data, (key, v) => {
      if (/^(?:node_?id|(?:(?:support|released)_?)?grant_?id|slot_?id|client_?context)$/i.test(key))
        throw new Problem(422, "invalid_message");
      return v;
    });
    if (!value) return;
    // The slot and retired nodes are only available as digests. Consider
    // overlapping substrings too (e.g. a surrounding label without spaces).
    const grants = new Set<string>(), slots = new Set<string>(), nodes = new Set<string>();
    for (const row of this.db.prepare(`SELECT supportGrantId,slotHash,nodeHash
      FROM support_grants WHERE id=?`).iterate(id)) {
      grants.add(String(row.supportGrantId));
      if (row.slotHash) slots.add(String(row.slotHash));
      if (row.nodeHash) nodes.add(String(row.nodeHash));
    }
    if (grants.size)
      for (const [, candidate] of value.matchAll(/(?=([a-f0-9]{32}))/g))
        if (grants.has(candidate!) || slots.has(hash(candidate!)))
          throw new Problem(422, "invalid_message");
    if (nodes.size)
      for (const [, candidate] of value.matchAll(/(?=([a-zA-Z0-9@$]{64}))/g))
        if (nodes.has(hash(candidate!))) throw new Problem(422, "invalid_message");
  }

  acknowledge(id: string, value: unknown) {
    const parsed = acknowledgement.safeParse(value);
    if (!parsed.success || parsed.data.sessionId !== id)
      throw new Problem(422, "invalid_ack");
    this.refresh(id);
    const grant = this.grant(parsed.data.supportGrantId);
    if (!grant || grant.id !== id || grant.phase !== "retired" || !grant.issued)
      throw new Problem(409, "grant_conflict");
    const result = this.db.prepare(`UPDATE support_sessions
      SET releasedGrantId=NULL,revision=revision+1 WHERE id=? AND releasedGrantId=?`)
      .run(id, grant.supportGrantId);
    if (result.changes) this.changed(id);
    return { closed: true };
  }

  private wait(id: string, signal: AbortSignal) {
    const listeners = this.waiters.get(id) ?? new Set<() => void>();
    if (listeners.size >= 8) throw new Problem(429, "subscription_limit");
    this.waiters.set(id, listeners);
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        listeners.delete(done);
        if (!listeners.size) this.waiters.delete(id);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, 25_000);
      listeners.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  async subscribe(id: string, value: unknown, signal: AbortSignal) {
    const parsed = subscription.safeParse(value);
    if (!parsed.success) throw new Problem(409, "contract_mismatch");
    signal.throwIfAborted();
    let b = this.refresh(id);
    const { after } = parsed.data;
    if (after !== undefined && after > b.revision) throw new Problem(400, "invalid_cursor");
    if (after === b.revision && b.state !== "closed") {
      // No await between reading the revision and installing the listener.
      await this.wait(id, signal);
      signal.throwIfAborted();
      b = this.refresh(id);
    }
    let clientContext = null;
    if (b.state === "active") {
      // A lost response also counts as issued. Never let a replacement through
      // between committing this flag and writing the private HTTP response.
      this.db.prepare(`UPDATE support_grants SET issued=1
        WHERE id=? AND phase='active' AND issued=0`).run(id);
      b = this.refresh(id);
      if (b.state === "active") {
        clientContext = this.db.prepare(`SELECT supportGrantId,installationId,nodeId,untilMs,scope
          FROM support_grants WHERE id=? AND phase='active'`).get(id);
        if (!clientContext) throw new Problem(503, "gate_unavailable");
      }
    }
    return {
      contract: 2, server: "inset", profile: b.profile, sessionId: id,
      revision: b.revision, state: b.state, clientContext,
      ...(b.releasedGrantId && { releasedGrantId: b.releasedGrantId }),
      capabilities: {
        message: this.config.profiles[b.profile]?.session?.notify ?? false,
        expiresAt: b.expires === null ? null : new Date(b.expires).toISOString(),
      },
    };
  }
}
