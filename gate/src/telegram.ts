import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hash, Problem, type Grant, type Profile } from "./config.ts";
import type { Store } from "./store.ts";

const scope = { profile: z.string().min(1), bot: z.int().positive(), owner: z.int().positive() };
const threadId = z.string().trim().min(1).max(256);
const mode = z.enum(["all", "mention"]);
export const telegramAdmin = z.discriminatedUnion("action", [
  z.strictObject({ ...scope, action: z.literal("list") }),
  z.strictObject({ ...scope, action: z.literal("threads") }),
  z.strictObject({ ...scope, action: z.literal("check"), threadId }),
  z.strictObject({ ...scope, action: z.literal("disconnect"), id: z.uuid() }),
  z.strictObject({ ...scope, action: z.literal("attach"), threadId,
    chat: z.int().negative(), title: z.string().trim().min(1).max(256), mode: mode.default("all") }),
]);
type Request = z.infer<typeof telegramAdmin>;
type Attach = Extract<Request, { action: "attach" }>;
export type Binding = Omit<Attach, "action"> & {
  id: string; grantId: string; since: number; signature: string; ready: number; previous: number | null;
};
export type Destination = {
  env: string; projectId: string; root: string; signature: string; previous: boolean | null;
};

const query = `SELECT b.*,r.profile,r.grantId FROM telegram_bindings b
  JOIN runs r USING(id) JOIN sessions s USING(id) WHERE s.state='open'`;

export class TelegramBindings {
  readonly store: Store;
  constructor(store: Store) {
    this.store = store;
    store.db.exec(`CREATE TABLE IF NOT EXISTS telegram_bindings (
      id TEXT PRIMARY KEY REFERENCES sessions(id), threadId TEXT NOT NULL,
      bot INTEGER NOT NULL, owner INTEGER NOT NULL, chat INTEGER NOT NULL,
      title TEXT NOT NULL, mode TEXT NOT NULL, since INTEGER NOT NULL, signature TEXT NOT NULL, ready INTEGER NOT NULL, previous INTEGER, restored INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS telegram_thread ON telegram_bindings(threadId);`);
  }
  pendingRestore() {
    return this.store.db.prepare(`SELECT b.id,b.threadId,b.previous FROM telegram_bindings b JOIN sessions s USING(id)
      WHERE b.restored=0 AND b.previous IS NOT 1 AND s.state!='open'`).all() as
        { id: string; threadId: string; previous: number | null }[];
  }
  restored(id: string) {
    this.store.db.prepare("UPDATE telegram_bindings SET restored=1 WHERE id=?").run(id);
  }
  byThread(thread: string) {
    return this.store.db.prepare(query + " AND b.threadId=?").get(thread) as Binding | undefined;
  }
  get(id: string) {
    return this.store.db.prepare(query + " AND b.id=?").get(id) as Binding | undefined;
  }
  list(grant: Grant, req: Pick<Request, "profile" | "owner" | "bot">) {
    return this.store.db.prepare(query + " AND r.grantId=? AND r.profile=? AND b.owner=? AND b.bot=?")
      .all(grant.id, req.profile, req.owner, req.bot) as Binding[];
  }
  setMode(id: string, value: unknown) {
    if (!this.get(id) || !mode.safeParse(value).success) throw new Problem(422, "invalid_mode");
    this.store.db.prepare("UPDATE telegram_bindings SET mode=? WHERE id=?").run(String(value), id);
  }
  check(grant: Grant, thread: string, chat?: number) {
    const db = this.store.db;
    if (this.pendingRestore().some(b => b.threadId === thread)) throw new Problem(409, "telegram_detaching");
    if (this.byThread(thread) || db.prepare(`SELECT 1 FROM runs r LEFT JOIN sessions s USING(id)
      WHERE r.threadId=? AND (r.finishedAt IS NULL OR s.state IN ('open','closing','cancelling')
      OR r.id IN (SELECT id FROM pending_settlements))`).get(thread))
      throw new Problem(409, "thread_busy");
    if (chat && db.prepare(query + " AND b.chat=?").get(chat))
      throw new Problem(409, "chat_busy");
    this.store.checkNewLaunch(grant);
  }
  create(grant: Grant, p: Profile, req: Attach, dest: Destination) {
    const db = this.store.db;
    const id = randomUUID();
    const now = new Date().toISOString();
    const ttl = p.session?.maxDurationSeconds;
    db.exec("BEGIN IMMEDIATE");
    try {
      this.check(grant, req.threadId, req.chat);
      this.store.pin(dest.env);
      // runs.threadId is a unique launch receipt. An attachment can be repeated
      // and never owns a launch, so keep its actual destination separately.
      db.prepare(`INSERT INTO runs
        (id,grantId,profile,revision,fingerprint,environmentId,projectId,root,threadId,
        messageId,commandId,status,maxAttempts,deadline,acceptedAt,createdAt,finishedAt,updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,'completed',0,0,?,?,?,?)`)
        .run(id, grant.id, req.profile, hash(JSON.stringify(p)), hash(JSON.stringify(req)),
          dest.env, dest.projectId, dest.root, "attachment:" + id, randomUUID(), randomUUID(), now, now, now, now);
      db.prepare("INSERT INTO sessions(id,state,agent,seq,updated,expires) VALUES (?,'open','starting',1,?,?)")
        .run(id, now, ttl ? Date.now() + ttl * 1000 : null);
      db.prepare("INSERT INTO events VALUES (?,1,?,'session.created','{}')").run(id, now);
      db.prepare("INSERT INTO telegram_bindings VALUES (?,?,?,?,?,?,?,?,?,0,?,0)")
        .run(id, req.threadId, req.bot, req.owner, req.chat, req.title, req.mode, Date.now(), dest.signature, dest.previous === null ? null : Number(dest.previous));
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return this.get(id)!;
  }
}
