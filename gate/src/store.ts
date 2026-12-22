import { Invitations, type Access } from "./invitations.ts";
import { initInbound } from "./inbound.ts";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash, Problem, type Profile } from "./config.ts";
import type { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts";

export type Status =
  | "accepted"
  | "created"
  | "running"
  | "waiting"
  | "completed"
  | "interrupted"
  | "failed"
  | "unknown";
export const terminal = (status: Status) =>
  ["completed", "interrupted", "failed"].includes(status);

export type Command = OrchestrationV2ThreadLaunchInput & {
  // Older journal entries used launchThread followed by thread.tool-overrides.set.
  gateMcp?: true | "thread.create";
  gateMcpServer?: string;
  gateMcpFingerprint?: string;
  threadId: string;
  initialMessage: { messageId: string };
};
export type Run = {
  id: string;
  grantId: string;
  profile: string;
  revision: string;
  fingerprint: string;
  groupKey: string | null;
  environmentId: string;
  projectId: string;
  root: string;
  threadId: string;
  messageId: string;
  commandId: string;
  command: string | null;
  t3RunId: string | null;
  status: Status;
  issue: string | null;
  attempts: number;
  maxAttempts: number;
  deadline: number;
  acceptedAt: string;
  createdAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
};
export type Receipt = { run: Run; reused: boolean };
export type Ticket = {
  grant: Access;
  key: string;
  fingerprint: string;
  profile: string;
};
export type Observation = {
  status: Status;
  issue?: string;
  runId?: string;
  provider?: string;
  model?: string;
  created?: boolean;
  started?: boolean;
};

export function publicRun(r: Run) {
  return {
    id: r.id,
    profile: r.profile,
    status: r.status,
    threadId: r.createdAt ? r.threadId : null,
    acceptedAt: r.acceptedAt,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    updatedAt: r.updatedAt,
    issue: r.issue,
  };
}

export class Store {
  readonly invitations: Invitations;
  readonly db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:")
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    // One local supervisor owns this file, including while recovering after a crash.
    this.db.exec(`
      PRAGMA locking_mode=EXCLUSIVE;
      -- Exclusive locking can keep an invalidated rollback journal around.
      -- Truncate it on commit so an old page cannot retain a withdrawn node.
      PRAGMA journal_mode=DELETE;
      PRAGMA journal_size_limit=0;
      PRAGMA synchronous=FULL;
      PRAGMA secure_delete=ON;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, grantId TEXT NOT NULL, profile TEXT NOT NULL, revision TEXT NOT NULL,
        fingerprint TEXT NOT NULL, groupKey TEXT, environmentId TEXT NOT NULL,
        projectId TEXT NOT NULL, root TEXT NOT NULL, threadId TEXT NOT NULL UNIQUE,
        messageId TEXT NOT NULL UNIQUE, commandId TEXT NOT NULL UNIQUE, command TEXT, t3RunId TEXT,
        status TEXT NOT NULL, issue TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        maxAttempts INTEGER NOT NULL, deadline INTEGER NOT NULL,
        acceptedAt TEXT NOT NULL, createdAt TEXT, startedAt TEXT, finishedAt TEXT, updatedAt TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending_settlements (
        id TEXT PRIMARY KEY REFERENCES runs(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        grantId TEXT NOT NULL, requestKey TEXT NOT NULL, runId TEXT NOT NULL REFERENCES runs(id),
        PRIMARY KEY(grantId,requestKey)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_grant ON runs(grantId,finishedAt);
      CREATE INDEX IF NOT EXISTS by_group ON runs(groupKey) WHERE finishedAt IS NULL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY REFERENCES runs(id), state TEXT NOT NULL, agent TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0, result TEXT, lastRun TEXT, updated TEXT NOT NULL,
        notifications INTEGER NOT NULL DEFAULT 0, expires INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id),
        direction TEXT NOT NULL, requestKey TEXT, filename TEXT NOT NULL, mimeType TEXT NOT NULL,
        size INTEGER NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL, retention INTEGER NOT NULL,
        UNIQUE(session,requestKey)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner_notifications (
        id TEXT PRIMARY KEY, grantId TEXT NOT NULL, destination TEXT NOT NULL,
        priority TEXT NOT NULL, created INTEGER NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS owner_queue ON owner_notifications(grantId, priority DESC, created);
      CREATE TABLE IF NOT EXISTS owner_files (
        id TEXT PRIMARY KEY, notification TEXT NOT NULL REFERENCES owner_notifications(id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS owner_file_lookup ON owner_files(notification);
      CREATE TABLE IF NOT EXISTS session_mcp (
        id TEXT PRIMARY KEY REFERENCES sessions(id), server TEXT NOT NULL, contract INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        id TEXT REFERENCES sessions(id), seq INTEGER, time TEXT NOT NULL, type TEXT NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(id,seq)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS inbox (
        n INTEGER PRIMARY KEY, id TEXT REFERENCES sessions(id), key TEXT NOT NULL,
        fingerprint TEXT NOT NULL, messageId TEXT UNIQUE NOT NULL, commandId TEXT NOT NULL,
        text TEXT, mode TEXT, UNIQUE(id,key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending ON inbox(id,n) WHERE text IS NOT NULL;
      CREATE TABLE IF NOT EXISTS session_inbound (
        id TEXT PRIMARY KEY REFERENCES sessions(id),
        allowSettled INTEGER NOT NULL, allowSnoozed INTEGER NOT NULL,
        suspendedAt TEXT, reason TEXT, resumedAt INTEGER, deleted INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS inbox_delivery (
        messageId TEXT PRIMARY KEY REFERENCES inbox(messageId),
        sourceMessageId TEXT, suspended INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS spawn_mcp (
        id TEXT PRIMARY KEY REFERENCES runs(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS thread_attention (
        threadId TEXT PRIMARY KEY, reason TEXT, requestedAt TEXT NOT NULL
      ) STRICT;
      -- Additive migration. Do not change the positional inserts used by v1.
      -- Public event cursors and private context revisions are independent.
      CREATE TABLE IF NOT EXISTS support_sessions (
        id TEXT PRIMARY KEY REFERENCES session_mcp(id),
        revision INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'empty'
          CHECK(state IN ('empty','active','revoked','expired','closed')),
        releasedGrantId TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS support_grants (
        supportGrantId TEXT PRIMARY KEY,
        id TEXT NOT NULL REFERENCES support_sessions(id),
        slotHash TEXT, phase TEXT NOT NULL
          CHECK(phase IN ('waiting','prepared','active','retired')),
        issued INTEGER NOT NULL DEFAULT 0 CHECK(issued IN (0,1)),
        installationId TEXT, scope TEXT, untilMs INTEGER, nodeId TEXT, nodeHash TEXT,
        CHECK((phase='active') = (nodeId IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS support_owner ON support_grants(id)
        WHERE phase!='retired';
      CREATE UNIQUE INDEX IF NOT EXISTS support_slot ON support_grants(slotHash)
        WHERE phase!='retired';
      CREATE INDEX IF NOT EXISTS support_by_slot ON support_grants(slotHash,untilMs);
      CREATE INDEX IF NOT EXISTS support_by_node ON support_grants(nodeHash,untilMs);
      CREATE INDEX IF NOT EXISTS support_by_session ON support_grants(id);
      CREATE TABLE IF NOT EXISTS activity_receipts (
        id TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, seq INTEGER NOT NULL,
        PRIMARY KEY(id,key), FOREIGN KEY(id,seq) REFERENCES events(id,seq)
      ) STRICT;
      COMMIT;
    `);
    this.invitations = new Invitations(this.db);
  }
  close() {
    this.db.close();
  }
  environment(): string | undefined {
    return this.db
      .prepare("SELECT value FROM metadata WHERE key='environment'")
      .get()?.value as string | undefined;
  }
  pin(id: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO metadata VALUES ('environment',?)")
      .run(id);
    if (this.environment() !== id)
      throw new Problem(503, "environment_changed");
  }
  get(id: string): Run {
    const row = this.db.prepare("SELECT * FROM runs WHERE id=?").get(id);
    if (!row) throw new Problem(404, "run_not_found");
    return row as Run;
  }
  active(): Run[] {
    return this.db
      .prepare("SELECT * FROM runs WHERE finishedAt IS NULL")
      .all() as Run[];
  }
  lookup(ticket: Ticket): Receipt | undefined {
    const row = this.db
      .prepare("SELECT runId FROM receipts WHERE grantId=? AND requestKey=?")
      .get(ticket.grant.id, ticket.key);
    if (ticket.grant.device && row)
      this.invitations.check(
        ticket.grant.id,
        ticket.grant.device,
        String(row.runId),
      );
    if (!row) return;
    const run = this.get(String(row.runId));
    if (
      run.fingerprint !== ticket.fingerprint ||
      run.profile !== ticket.profile
    )
      throw new Problem(409, "key_conflict");
    return { run, reused: true };
  }

  // An advisory check for the "use another launch?" UI. reserve() checks
  // everything again in the transaction. This neither reserves nor queues.
  checkNewLaunch(grant: Access) {
    if (grant.limits.expiresAt && Date.parse(grant.limits.expiresAt) <= Date.now())
      throw new Problem(403, "grant_expired");
    if (grant.device) this.invitations.check(grant.id, grant.device);
    this.checkQuota(grant);
  }

  private checkQuota(grant: Access) {
    const limits = grant.limits;
    const usage = this.db
      .prepare(
        "SELECT count(*) AS total,count(*) FILTER(WHERE finishedAt IS NULL OR id IN (SELECT id FROM sessions WHERE state IN ('open','closing','cancelling'))) AS active FROM runs WHERE grantId=?",
      )
      .get(grant.id)!;
    if (limits.launches && Number(usage.total) >= limits.launches)
      throw new Problem(429, "launch_limit");
    if (limits.concurrent && Number(usage.active) >= limits.concurrent)
      throw new Problem(429, "concurrent_limit");
  }

  // The entire admission decision is synchronous. Recheck receipts after async T3 preflight.
  reserve(
    ticket: Ticket,
    p: Profile,
    group: string | null,
    env: string,
    root: string,
    cmd: Command,
  ): Receipt {
    const { grant, key, profile, fingerprint } = ticket;
    const limits = grant.limits;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.lookup(ticket);
      if (prior) {
        this.db.exec("COMMIT");
        return prior;
      }
      if (limits.expiresAt && Date.parse(limits.expiresAt) <= Date.now())
        throw new Problem(403, "grant_expired");
      const cap = grant.device
        ? this.invitations.check(grant.id, grant.device)
        : undefined;
      this.pin(env);
      const busy =
        group === null
          ? []
          : (this.db
              .prepare(
                "SELECT * FROM runs WHERE groupKey=? AND (finishedAt IS NULL OR id IN (SELECT id FROM sessions WHERE state IN ('open','closing','cancelling')))",
              )
              .all(group) as Run[]);
      let id: string;
      let reused = false;
      if (p.concurrency && busy.length >= p.concurrency.max) {
        const match = busy.find(
          (r) =>
            r.grantId === grant.id &&
            r.profile === profile &&
            r.fingerprint === fingerprint,
        );
        if (p.concurrency.onConflict !== "reuse" || !match)
          throw new Problem(409, "group_busy");
        id = match.id;
        reused = true;
      } else {
        this.checkQuota(grant);
        id = randomUUID();
        const now = new Date().toISOString();
        this.db
          .prepare(
            `INSERT INTO runs
          (id,grantId,profile,revision,fingerprint,groupKey,environmentId,projectId,root,threadId,
           messageId,commandId,command,status,maxAttempts,deadline,acceptedAt,updatedAt)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'accepted',?,?,?,?)`,
          )
          .run(
            id,
            grant.id,
            profile,
            hash(
              JSON.stringify(p, (_, v) => (v instanceof RegExp ? v.source : v)),
            ),
            fingerprint,
            group,
            env,
            cmd.projectId,
            root,
            cmd.threadId,
            cmd.initialMessage.messageId,
            cmd.commandId,
            JSON.stringify(cmd),
            1 + p.startup.retries,
            Date.now() + p.startup.timeoutSeconds * 1000,
            now,
            now,
          );
      }
      if (!reused && p.autoSettle)
        this.db
          .prepare("INSERT INTO pending_settlements(id) VALUES (?)")
          .run(id);
      if (!reused && p.mode === "spawn" && p.attentionMcp)
        this.db.prepare("INSERT INTO spawn_mcp(id) VALUES (?)").run(id);
      if (p.mode === "session") {
        const now = this.get(id).acceptedAt;
        const duration = Math.min(
          cap ?? Infinity,
          p.session?.maxDurationSeconds ?? Infinity,
        );
        this.db
          .prepare(
            "INSERT INTO sessions(id,state,agent,seq,updated,expires) VALUES (?,'open','starting',1,?,?)",
          )
          .run(
            id,
            now,
            Number.isFinite(duration)
              ? Date.parse(now) + duration * 1000
              : null,
          );
        initInbound(this.db, id, p.session?.deliveryPolicy);
        // Launch commands are discarded after delivery. Keep negotiated MCP
        // versions for the entire session, including recovery after a restart.
        const mcp = p.session?.mcp;
        if (typeof mcp === "object" && mcp.contract)
          this.db
            .prepare("INSERT INTO session_mcp VALUES (?,?,?)")
            .run(id, mcp.server, mcp.contract);
        if (typeof mcp === "object" && mcp.contract === 2) {
          if (!grant.device) throw new Problem(403, "invitation_required");
          this.db.prepare("INSERT INTO support_sessions(id) VALUES (?)").run(id);
        }
        if (grant.device)
          this.db
            .prepare("INSERT INTO invitation_sessions VALUES (?,?,?,?)")
            .run(
              id,
              grant.id,
              grant.device.digest,
              grant.device.fingerprint ?? null,
            );
        this.db
          .prepare("INSERT INTO events VALUES (?,1,?,'session.created','{}')")
          .run(id, now);
      }
      this.db
        .prepare("INSERT INTO receipts VALUES (?,?,?)")
        .run(grant.id, key, id);
      const run = this.get(id);
      this.db.exec("COMMIT");
      return { run, reused };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  sending(id: string) {
    this.db.prepare("UPDATE runs SET attempts=attempts+1 WHERE id=?").run(id);
  }
  record(id: string, obs: Observation): Run {
    const now = new Date().toISOString();
    const end = terminal(obs.status);
    this.db
      .prepare(
        `UPDATE runs SET status=?,issue=?,updatedAt=?,
      createdAt=coalesce(createdAt,?), startedAt=coalesce(startedAt,?),
      finishedAt=?, t3RunId=coalesce(t3RunId,?),
      command=CASE WHEN ? THEN NULL ELSE command END
      WHERE id=? AND finishedAt IS NULL`,
      )
      .run(
        obs.status,
        obs.issue ?? null,
        now,
        obs.created ? now : null,
        obs.started ? now : null,
        end ? now : null,
        obs.runId ?? null,
        Number(obs.created || end),
        id,
      );
    return this.get(id);
  }
}
