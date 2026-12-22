import { OwnerQueue } from "./owner.ts";
import { htmlAvailable, sendHtml } from "./html.ts";
import { ThreadBindings, eventText, type Metadata } from "./bindings.ts";
import { inbound, initInbound, rejection, resumedDuring, type Rejection } from "./inbound.ts";
import { attentionTools, controls, type Control } from "./controls.ts";
import { manageInput, Publisher } from "./publisher.ts";
import { message, ownerInput, prepareFiles, publishedFiles, type Message } from "./outgoing.ts";
import { Artifacts, fileInfo, getFile, sendAlbum, sendFile, workspaceFile } from "./artifacts.ts";
import { linkedRuns } from "./session-runs.ts";
import { Support } from "./support.ts";
import { parseActivity } from "./activity.ts";
import type { Credentials } from "./invitations.ts";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Command as Command,
  type OrchestrationV2ThreadProjection as Projection,
} from "@t3tools/contracts";
import { agentRequestLimit, Problem, hash, type Config, type DeliveryPolicy } from "./config.ts";
import type { Store, Run } from "./store.ts";
import type { T3 } from "./t3.ts";
import type { Audit } from "./audit.ts";

type Row = {
  id: string;
  state: string;
  agent: string;
  seq: number;
  result: string | null;
  lastRun: string | null;
  updated: string;
  notifications: number;
  expires: number | null;
};
type Pending = {
  messageId: string;
  commandId: string;
  text: string;
  mode: string | null;
  sourceMessageId: string | null;
  suspended: number | null;
};

const inbox = `SELECT i.*,d.sourceMessageId,d.suspended FROM inbox i
  LEFT JOIN inbox_delivery d USING(messageId) WHERE i.id=? AND i.text IS NOT NULL ORDER BY i.n`;

const live = (s: Row) => ["open", "closing", "cancelling"].includes(s.state);
const finishPrompt =
  "The client has finished sending events. Complete final checks and use the session finish tool or CLI, or end your final answer with __SESSION__FINISHED__ on its own line.";
export class Sessions {
  readonly bindings: ThreadBindings;
  readonly support: Support;
  readonly artifacts: Artifacts;
  readonly owner: OwnerQueue;
  // Renewed by invitation clients on each poll. Deliberately lost on restart.
  private readonly contexts = new Map<string, {
    value: object; until: number; timer: NodeJS.Timeout;
  }>();
  // A persisted state is useful for journal replay, but cannot by itself
  // establish that this server has actually seen the active T3 turn.
  private readonly observed = new Map<string, number>();
  private readonly gaps = new Map<string, { run: string; since: number }>();
  private readonly events = new EventEmitter().setMaxListeners(0);
  private readonly store: Store;
  private readonly config: Config;
  private readonly audit: Audit;
  private readonly t3: Partial<Pick<T3, "attention" | "threadTitle">>;
  private readonly stop = new AbortController();
  private readonly attentionBusy = new Set<string>();
  private readonly db;
  constructor(store: Store, config: Config, audit: Audit, t3: Partial<Pick<T3, "attention" | "threadTitle">> = {}) {
    this.store = store;
    this.config = config;
    this.audit = audit;
    this.t3 = t3;
    this.db = store.db;
    this.bindings = new ThreadBindings(store);
    // Snapshot the profile once for sessions and attachments from older Gate versions.
    const missing = this.db.prepare(`SELECT s.id,r.profile FROM sessions s JOIN runs r USING(id)
        LEFT JOIN session_inbound i USING(id) WHERE i.id IS NULL`).all();
    if (missing.length) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        for (const row of missing)
          initInbound(this.db, String(row.id), config.profiles[String(row.profile)]?.session?.deliveryPolicy);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
    this.artifacts = new Artifacts(this.db);
    this.owner = new OwnerQueue(this.db, config, audit, this.artifacts);
    this.support = new Support(this.db, config);
    store.invitations.onRevoke = id => this.support.revoked(id);
  }
  close() {
    this.stop.abort();
    this.store.invitations.onRevoke = undefined;
    this.artifacts.close();
    this.support.close();
    for (const id of this.contexts.keys()) this.clearContext(id);
  }
  checkProfile(profile: string, version: 1 | 2, invited: boolean) {
    const mcp = this.config.profiles[profile]?.session?.mcp;
    const v2 = typeof mcp === "object" && mcp.contract === 2;
    if (v2 !== (version === 2)) throw new Problem(409, "contract_mismatch");
    if (v2 && !invited) throw new Problem(403, "invitation_required");
  }
  checkVersion(id: string, version: 1 | 2) {
    const binding = this.db.prepare("SELECT server,contract FROM session_mcp WHERE id=?").get(id);
    if ((binding?.contract ?? 1) !== version ||
        (version === 2 && binding?.server !== "inset"))
      throw new Problem(409, "contract_mismatch");
    const run = this.store.get(id);
    this.checkProfile(run.profile, version, run.grantId.startsWith("invite:"));
  }
  active() {
    return this.db
      .prepare(
        "SELECT id FROM sessions WHERE state IN ('open','closing','cancelling')",
      )
      .all()
      .map((r) => String(r.id));
  }
  private get(id: string) {
    const s = this.db.prepare("SELECT * FROM sessions WHERE id=?").get(id) as
      | Row
      | undefined;
    if (!s) throw new Problem(404, "session_not_found");
    return s;
  }
  checkDelivery(id: string) {
    this.token(id);
    const s = this.get(id);
    if (
      !["open", "closing"].includes(s.state) ||
      (s.expires && Date.now() >= s.expires)
    )
      throw new Problem(403, "session_closed");
  }
  token(id: string, credentials?: Credentials) {
    const r = this.store.get(id);
    if (r.grantId.startsWith("invite:")) {
      this.options(id);
      if (credentials) {
        const { expires } = this.get(id);
        if (expires && Date.now() >= expires)
          throw new Problem(403, "session_expired");
      }
      return this.store.invitations.token(r.grantId, id, credentials);
    }
    return this.config.sessionToken(r.grantId, r.profile, id);
  }
  authorize(id: string, header?: string, credentials: Credentials = {}) {
    const raw = Buffer.from(header ?? "");
    const expected = Buffer.from("Bearer " + this.token(id, credentials));
    if (raw.length !== expected.length || !timingSafeEqual(raw, expected))
      throw new Problem(401, "unauthorized");
    this.get(id);
  }
  snapshot(id: string) {
    const s = this.get(id);
    const { deliveryPolicy, suspended, deleted } = inbound(this.db, id);
    return {
      sessionId: id,
      deliveryPolicy,
      inboundSuspended: suspended,
      threadDeleted: deleted,
      expiresAt: s.expires ? new Date(s.expires).toISOString() : null,
      state: s.state,
      agentState: s.agent,
      lastSeq: s.seq,
      updatedAt: s.updated,
      result: s.state === "finished" && s.result ? JSON.parse(s.result) : null,
    };
  }
  private fresh(id: string) {
    return (this.observed.get(id) ?? 0) > Date.now() - 8000;
  }
  socketSnapshot(id: string) {
    const state = this.snapshot(id);
    if (!this.fresh(id)) {
      this.clearContext(id);
      if (state.agentState !== "starting") state.agentState = "unknown";
    }
    return { ...state, acceptedAt: this.store.get(id).acceptedAt };
  }
  private write(s: Row, type: string, data: unknown = {}) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE sessions SET state=?,agent=?,seq=seq+1,result=?,lastRun=?,updated=?,notifications=? WHERE id=?",
      )
      .run(s.state, s.agent, s.result, s.lastRun, now, s.notifications, s.id);
    this.db
      .prepare("INSERT INTO events VALUES (?,?,?,?,?)")
      .run(s.id, ++s.seq, now, type, JSON.stringify(data));
  }
  private change<T>(id: string, fn: (s: Row) => T) {
    this.db.exec("BEGIN IMMEDIATE");
    let value: T;
    let closed = false;
    try {
      const session = this.get(id);
      const wasOpen = session.state === "open";
      value = fn(session);
      if (wasOpen && session.state !== "open") closed = this.support.closeSession(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    if (closed) this.support.changed(id);
    this.events.emit(id);
    return value;
  }
  private readonly sockets = new Set<string>();
  claimSocket(id: string) {
    this.checkHttpWriter(id);
    this.sockets.add(id);
    this.clearContext(id);
  }
  releaseSocket(id: string) {
    this.clearContext(id);
    this.sockets.delete(id);
  }
  checkHttpWriter(id: string) {
    if (this.sockets.has(id)) throw new Problem(409, "session_busy");
  }
  updateContext(id: string, value: unknown) {
    const { state, agentState } = this.socketSnapshot(id);
    if (value !== null && (state !== "open" ||
        !["running", "waiting", "idle"].includes(agentState))) {
      this.clearContext(id);
      return false;
    }
    this.setContext(id, value, state);
    return value !== null;
  }
  private clearContext(id: string) {
    clearTimeout(this.contexts.get(id)?.timer);
    this.contexts.delete(id);
  }
  private setContext(id: string, value: unknown, state: string) {
    const mcp = this.options(id).mcp;
    if (typeof mcp !== "object" || mcp.contract !== 1 || !mcp.clientContext ||
        !this.store.get(id).grantId.startsWith("invite:") ||
        !this.db.prepare("SELECT 1 FROM session_mcp WHERE id=? AND server=? AND contract=1")
          .get(id, mcp.server))
      throw new Problem(403, "client_context_disabled");
    if (value !== null && (typeof value !== "object" || Array.isArray(value) ||
        Buffer.byteLength(JSON.stringify(value)) > 2048))
      throw new Problem(422, "invalid_context");
    this.clearContext(id);
    if (value === null || state !== "open") return;
    const ttl = 8000;
    const timer = setTimeout(() => this.clearContext(id), ttl).unref();
    this.contexts.set(id, { value, until: Date.now() + ttl, timer });
  }
  async page(id: string, after: number, wait: number, signal: AbortSignal, context?: unknown) {
    const s = this.get(id);
    if (after > s.seq) throw new Problem(400, "invalid_cursor");
    if (context !== undefined) this.setContext(id, context, s.state);
    if (after === s.seq && live(s) && wait && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.events.off(id, done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, wait * 1000);
        this.events.once(id, done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    const rows = this.db.prepare(
      "SELECT seq,time,type,data FROM events WHERE id=? AND seq>? ORDER BY seq LIMIT 100",
    ).iterate(id, after);
    const events = [];
    let lastSeq = after;
    let bytes = Buffer.byteLength('{"events":[],"lastSeq":}');
    for (const row of rows) {
      const seq = Number(row.seq);
      const event = { seq, time: String(row.time), type: String(row.type), data: JSON.parse(String(row.data)) };
      bytes += Buffer.byteLength(JSON.stringify(event)) + (events.length ? 1 : 0);
      // Always advance over the first event, including oversized legacy entries.
      if (events.length && bytes + String(seq).length > 1024 * 1024) break;
      events.push(event);
      lastSeq = seq;
    }
    return { events, lastSeq };
  }
  private options(id: string) {
    const opts = this.config.profiles[this.store.get(id).profile]?.session;
    if (!opts) throw new Problem(403, "session_disabled");
    return opts;
  }
  private pending(id: string) {
    return this.db.prepare(inbox + " LIMIT 1").get(id) as Pending | undefined;
  }
  setPolicy(id: string, patch: Partial<DeliveryPolicy>) {
    if (this.get(id).state !== "open") throw new Problem(409, "session_closed");
    const policy = { ...inbound(this.db, id).deliveryPolicy, ...patch };
    this.db.prepare("UPDATE session_inbound SET allowSettled=?,allowSnoozed=? WHERE id=?")
      .run(Number(policy.allowSettled), Number(policy.allowSnoozed), id);
    this.audit.write("session.policy", { id, allowSettled: +policy.allowSettled, allowSnoozed: +policy.allowSnoozed });
    return policy;
  }
  private received(s: Row, messageId: string, mode: string) {
    if (!this.clearPending(s.id, messageId)) return;
    this.write(s, "message.dispatched", { messageId, mode });
  }
  private clearPending(id: string, messageId: string) {
    const { changes } = this.db
      .prepare("UPDATE inbox SET text=NULL WHERE id=? AND messageId=? AND text IS NOT NULL")
      .run(id, messageId);
    if (changes) this.db.prepare("DELETE FROM inbox_delivery WHERE messageId=?").run(messageId);
    return changes;
  }
  private rejectPending(s: Row, reason: Rejection, p?: Projection) {
    for (const item of this.db.prepare(inbox).all(s.id) as Pending[]) {
      const { messageId } = item;
      if (item.mode && reason !== "thread_deleted") {
        if (!p) {
          // The RPC may already be on the wire. Even a quick resume must not
          // retry it if the next projection shows that it wasn't delivered.
          this.db.prepare(`INSERT INTO inbox_delivery(messageId,suspended) VALUES (?,1)
            ON CONFLICT(messageId) DO UPDATE SET suspended=1`).run(messageId);
          continue;
        }
        if (this.projected(p, messageId)) {
          this.received(s, messageId, JSON.parse(item.mode).type);
          continue;
        }
      }
      this.reject(s, item, item.suspended ? "inbound_suspended" : reason);
    }
  }
  private reject(s: Row, item: Pick<Pending, "messageId" | "sourceMessageId" | "text">, reason: Rejection) {
    const { messageId, sourceMessageId } = item;
    if (!this.clearPending(s.id, messageId)) return;
    this.write(s, "message.rejected", {
      messageId, reason, retryable: false, ...(sourceMessageId && { sourceMessageId }),
    });
    // A client-requested finish is itself a prompt. Never wake a protected
    // thread or leave the session closing forever when that prompt is refused.
    if (item.text === finishPrompt && s.state === "closing") {
      s.state = "failed";
      this.write(s, "session.failed");
    }
  }
  private projected(p: Projection, messageId: string) {
    return p.runs.some(r => r.userMessageId === messageId) ||
      p.turnItems.some(i => i.type === "user_message" && i.messageId === messageId);
  }
  private checkInbound(s: Row, p: Projection) {
    if (p.thread.deletedAt) {
      this.deleted(s.id);
      return "thread_deleted";
    }
    const reason = rejection(p, inbound(this.db, s.id));
    const item = this.pending(s.id);
    if (item && reason) this.change(s.id, current => this.rejectPending(current, reason, p));
    else if (item?.suspended) this.change(s.id, current => {
      if (this.projected(p, item.messageId))
        this.received(current, item.messageId, JSON.parse(item.mode!).type);
      else this.reject(current, item, "inbound_suspended");
    });
    return reason;
  }
  disconnect(id: string) {
    if (!this.bindings.get(id)) throw new Problem(404, "binding_not_found");
    this.end(id, "cancelled");
  }
  enqueue(
    id: string,
    key: string,
    action: "messages" | "finish" | "cancel",
    body: unknown,
    metadata?: Metadata,
  ) {
    const attached = this.bindings.get(id);
    if (attached && action === "finish") throw new Problem(409, "attached_thread");
    if (attached && action === "cancel") {
      this.disconnect(id);
      return { messageId: id, reused: false };
    }
    const fingerprint = hash(JSON.stringify(metadata ? [action, body, metadata] : [action, body]));
    return this.change(id, (s) => {
      const prev = this.db
        .prepare("SELECT fingerprint,messageId FROM inbox WHERE id=? AND key=?")
        .get(id, key);
      if (prev) {
        if (prev.fingerprint !== fingerprint)
          throw new Problem(409, "key_conflict");
        return { messageId: prev.messageId, reused: true };
      }
      if (s.state !== "open" && !(action === "cancel" && s.state === "closing"))
        throw new Problem(409, "session_closed");
      if (s.expires && Date.now() >= s.expires)
        throw new Problem(409, "session_expired");
      const limit = this.options(id).maxMessages;
      if (
        action === "messages" &&
        limit &&
        Number(
          this.db
            .prepare("SELECT count(*) AS count FROM inbox WHERE id=?")
            .get(id)!.count,
        ) >= limit
      )
        throw new Problem(429, "message_limit");
      const messageId = randomUUID();
      const text =
        action === "messages"
          ? eventText(body, attached, metadata, attached?.server ?? (metadata && this.store.get(id).grantId))
          : action === "finish"
            ? finishPrompt
            : null;
      if (text && text.length > 60000)
        throw new Problem(413, "message_too_large");
      this.support.checkPublic(id, { key, data: body });
      this.db
        .prepare(
          "INSERT INTO inbox(id,key,fingerprint,messageId,commandId,text) VALUES (?,?,?,?,?,?)",
        )
        .run(id, key, fingerprint, messageId, randomUUID(), text);
      if (metadata?.messageId)
        this.db.prepare("INSERT INTO inbox_delivery(messageId,sourceMessageId) VALUES (?,?)")
          .run(messageId, metadata.messageId);
      if (action === "messages")
        this.write(s, "message.accepted", { messageId });
      else {
        s.state = action === "finish" ? "closing" : "cancelling";
        this.write(s, "session." + s.state);
      }
      const { suspended, deleted } = inbound(this.db, id);
      if (text && (deleted || suspended))
        this.reject(s, { messageId, text, sourceMessageId: metadata?.messageId ?? null },
          deleted ? "thread_deleted" : "inbound_suspended");
      return { messageId, reused: false };
    });
  }
  private fromThread(thread: string, binding?: unknown) {
    const attached = this.bindings.byThread(thread);
    if (binding !== undefined || attached) {
      if (!attached || attached.id !== binding) throw new Problem(409, "binding_disconnected");
      return attached.id;
    }
    if (thread.startsWith("attachment:")) throw new Problem(404, "unknown_thread");
    const row = this.db
      .prepare("SELECT id FROM runs WHERE threadId=?")
      .get(thread);
    if (!row) throw new Problem(404, "unknown_thread");
    return String(row.id);
  }
  private controlScope(id: string, bindingId?: unknown) {
    const row = this.store.get(id);
    if (this.db.prepare("SELECT 1 FROM spawn_mcp WHERE id=?").get(id)) {
      this.config.checkSpawn(row.grantId, row.profile);
      if (!this.config.profiles[row.profile]?.attentionMcp) throw new Problem(403, "attention_disabled");
      return { attentionOnly: true, owner: !!this.config.ownerNotifications, html: htmlAvailable };
    }
    this.checkVersion(id, 1);
    const opts = this.options(id);
    if (bindingId === undefined && opts.mcp !== true) throw new Problem(403, "controls_disabled");
    const state = this.get(id).state;
    if (bindingId === undefined && !row.grantId.startsWith("invite:") &&
        ["finished", "cancelled", "failed"].includes(state)) {
      this.token(id);
      return { attentionOnly: true };
    }
    this.checkDelivery(id);
    const publish = !!this.config.publisher?.profiles.includes(row.profile) &&
      !!opts.artifacts?.enabled && opts.notify && !row.grantId.startsWith("invite:");
    return { attentionOnly: false, publish, owner: !!this.config.ownerNotifications && !row.grantId.startsWith("invite:"), html: htmlAvailable, files: !!opts.artifacts?.enabled, send: opts.notify };
  }
  private publisher(thread:string,id:string,binding:unknown,owner:boolean) {
    if (this.fromThread(thread,binding)!==id) throw new Problem(409,"binding_disconnected");
    const cap=this.controlScope(id,binding);
    const config=this.config.publisher;
    if (!config || !cap.publish || (owner && !cap.owner)) throw new Problem(403,"publication_disabled");
    const scope=hash(JSON.stringify([this.store.get(id).environmentId,thread,id,owner?"owner":"chat"]));
    return new Publisher(config,scope,this.stop.signal);
  }

  private async withPublications(thread:string,id:string,binding:unknown,owner:boolean,
    body:Message & {priority?:"normal"|"urgent"}) {
    const publisher=this.publisher(thread,id,binding,owner);
    if (!owner) this.checkNotification(this.get(id));
    const root=this.store.get(id).root;
    const { attachments, ...rest }=body;
    const remaining:NonNullable<Message["attachments"]>=[];
    const links:string[]=[];
    const created:Awaited<ReturnType<Publisher["create"]>>[]=[];
    try {
      for (const item of attachments!) {
        if (!("publish" in item)) { remaining.push(item); continue; }
        const { publish, ...local }=item;
        const result=await publisher.create(root,{path:item.path,...publish});
        created.push(result);
        if ("render" in local) remaining.push(local);
        const label=("render" in local ? undefined : local.caption) ?? publish.title;
        links.push((label ? label+"\n" : "")+result.url);
      }
      this.publisher(thread,id,binding,owner);
      const delivered={ ...rest, text:[body.text,...links].filter(Boolean).join("\n\n"),
        ...(remaining.length && {attachments:remaining}) };
      const receipt=owner ? await this.notifyOwner(thread,id,binding,delivered)
        : remaining.length ? await this.publish(thread,delivered,binding)
        : this.change(id,s=>{
          this.support.checkPublic(id,delivered);
          this.notify(s,delivered);
          return {seq:s.seq};
        });
      // A private link belongs only to the owner queue, never an MCP receipt.
      return {...receipt,publications:created.map(({id,revision,expires})=>({id,revision,expires}))};
    } catch (err) {
      await Promise.allSettled(created.map(p=>publisher.revoke(p.id)));
      throw err;
    }
  }

  private async notifyOwner(thread: string, id: string, binding: unknown, data: unknown) {
    const authorize = () => {
      if (this.fromThread(thread, binding) !== id || !this.controlScope(id, binding).owner)
        throw new Problem(403, "owner_notifications_disabled");
    };
    authorize();
    const row = this.store.get(id);
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(3000)]);
    const title = await this.t3.threadTitle?.({ ...row, threadId: thread }, signal).catch(() => undefined);
    return this.owner.enqueue(data, {
      profile: row.profile, environmentId: row.environmentId, threadId: thread, title,
    }, row.root, this.stop.signal, authorize);
  }
  private async attention(thread: string, id: string, bindingId: unknown, action: Control, reason?: string) {
    if (!this.t3.attention) throw new Problem(503, "attention_unavailable");
    if (this.attentionBusy.has(thread)) throw new Problem(409, "attention_busy");
    this.attentionBusy.add(thread);
    const authorize = () => {
      this.stop.signal.throwIfAborted();
      if (this.fromThread(thread, bindingId) !== id) throw new Problem(409, "binding_disconnected");
      this.controlScope(id, bindingId);
    };
    try {
      const set = action === "get_attention" ? undefined : action === "request_attention";
      const requested = await this.t3.attention({ ...this.store.get(id), threadId: thread },
        set, this.stop.signal, authorize);
      authorize();
      // The T3 tag is authoritative. Only the optional explanation is local.
      if (!requested) this.db.prepare("DELETE FROM thread_attention WHERE threadId=?").run(thread);
      else if (set) this.db.prepare(`INSERT INTO thread_attention(threadId,reason,requestedAt) VALUES (?,?,?)
        ON CONFLICT(threadId) DO UPDATE SET reason=coalesce(excluded.reason,thread_attention.reason)`)
        .run(thread, reason ?? null, new Date().toISOString());
      if (set !== undefined) this.audit.write(action, { id });
      const note = this.db.prepare("SELECT reason,requestedAt FROM thread_attention WHERE threadId=?").get(thread);
      return { requested, reason: note?.reason ?? null, requestedAt: note?.requestedAt ?? null };
    } finally {
      this.attentionBusy.delete(thread);
    }
  }
  private control(thread: string, id: string, bindingId: unknown, action: Control, data: unknown) {
    const parsed = controls[action].input.safeParse(data);
    if (!parsed.success) throw new Problem(422, "invalid_control");
    const reason = "reason" in parsed.data ? parsed.data.reason : undefined;
    const scope = this.controlScope(id, bindingId);
    if (Object.hasOwn(attentionTools, action)) return this.attention(thread, id, bindingId, action, reason);
    if (scope.attentionOnly) throw new Problem(409, "no_active_session");
    if (action === "get_inbound_status") return inbound(this.db, id);
    this.change(id, s => {
      if (action === "suspend_inbound") {
        this.db.prepare(`UPDATE session_inbound SET suspendedAt=coalesce(suspendedAt,?),
          reason=coalesce(?,reason),resumedAt=NULL WHERE id=?`)
          .run(new Date().toISOString(), reason ?? null, id);
        this.rejectPending(s, "inbound_suspended");
      } else {
        this.db.prepare(`UPDATE session_inbound SET suspendedAt=NULL,reason=NULL,resumedAt=?
          WHERE id=? AND suspendedAt IS NOT NULL`).run(Date.now(), id);
      }
    });
    this.audit.write(action, { id });
    return inbound(this.db, id);
  }
  subscribe(thread: string, data: unknown, signal: AbortSignal) {
    return this.support.subscribe(this.fromThread(thread), data, signal);
  }
  fileOptions(id: string) {
    const opts = this.options(id).artifacts;
    if (!opts?.enabled) throw new Problem(403, "artifacts_disabled");
    if (this.get(id).state === "revoked") throw new Problem(403, "session_revoked");
    return opts;
  }
  checkUpload(id: string) {
    this.checkHttpWriter(id);
    if (this.get(id).state !== "open") throw new Problem(409, "session_closed");
    this.checkDelivery(id);
    const { deleted, suspended } = inbound(this.db, id);
    if (deleted || suspended) throw new Problem(409, deleted ? "thread_deleted" : "inbound_suspended");
  }
  upload(
    id: string, key: string, info: ReturnType<typeof fileInfo>,
    source: AsyncIterable<Buffer>, authorize: () => void,
  ) {
    const opts = this.fileOptions(id);
    this.checkUpload(id);
    return this.artifacts.stage(source, info, opts.maxFileSizeMB * 1_000_000, file => {
      authorize();
      this.checkUpload(id);
      const receipt = this.artifacts.insert(id, file, opts.retentionHours, key);
      return { reused: receipt.reused, value: { ...receipt, ...info, size: file.size } };
    });
  }
  async agentFile(thread: string, action: string, data: unknown, binding?: unknown) {
    const id = this.fromThread(thread, binding);
    this.checkVersion(id, 1);
    this.checkDelivery(id);
    this.fileOptions(id);
    if (action === "file_tools") return { send: this.options(id).notify };
    if (action === "get_file") {
      const input = getFile.safeParse(data);
      if (!input.success) throw new Problem(422, "invalid_artifact");
      return this.artifacts.workingCopy(id, input.data.id);
    }
    // Accept old agent socket calls from MCP processes started before the upgrade.
    if (action === "send_html") {
      const input = sendHtml.safeParse(data);
      if (!input.success) throw new Problem(422, "invalid_html");
      const { replyTo, format, ...html } = input.data;
      return this.publish(thread, { replyTo, attachments: [{ ...html, render: format ?? "png" }] }, binding);
    }
    const input = (action === "send_album" ? sendAlbum : sendFile).safeParse(data);
    if (!input.success || (action !== "send_album" && action !== "send_file"))
      throw new Problem(422, "invalid_file");
    const { replyTo, ...body } = input.data;
    return this.publish(thread, { replyTo, attachments: "files" in body ? body.files : [body] }, binding);
  }
  private async publish(thread: string, body: Message, binding?: unknown) {
    const id = this.fromThread(thread, binding);
    this.checkVersion(id, 1);
    const { attachments, ...text } = body;
    if (!attachments) throw new Problem(422, "missing_attachments");
    this.checkDelivery(id);
    const opts = this.fileOptions(id);
    this.checkNotification(this.get(id));
    this.support.checkPublic(id, text);
    const inputs = prepareFiles(this.store.get(id).root, attachments, this.stop.signal);
    return this.artifacts.stageMany(inputs, opts.maxFileSizeMB * 1_000_000,
      files => this.change(id, s => {
        this.fromThread(thread, binding);
        this.checkDelivery(id);
        this.checkNotification(s);
        for (const file of files) this.artifacts.insert(id, file, opts.retentionHours, null);
        const published = publishedFiles(inputs, files);
        // One quota charge and one transaction, including any preceding text.
        s.notifications++;
        if (body.text) this.write(s, "message", text);
        const replyTo = body.text ? undefined : body.replyTo;
        if (files.length > 1) this.write(s, "artifact.album", { files: published, replyTo });
        else this.write(s, "artifact", { ...published[0], replyTo });
        return { reused: false, value: { seq: s.seq, ...(files.length > 1
          ? { ids: files.map(file => file.id) } : { id: files[0]!.id }) } };
      }));
  }
  private checkNotification(s: Row) {
    const opts = this.options(s.id);
    if (!opts.notify) throw new Problem(403, "notify_disabled");
    if (opts.maxNotifications && s.notifications >= opts.maxNotifications)
      throw new Problem(429, "notification_limit");
  }
  private notify(s: Row, data: unknown) {
    this.checkNotification(s);
    s.notifications++;
    this.write(s, "message", data);
  }
  private activity(id: string, data: unknown) {
    this.support.checkActivity(id);
    const { key, message, scope, fingerprint } = parseActivity(id, data);
    return this.change(id, s => {
      const prior = this.db.prepare("SELECT seq,fingerprint FROM activity_receipts WHERE id=? AND key=?")
        .get(id, key);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Problem(409, "key_conflict");
        return { seq: Number(prior.seq) };
      }
      const active = this.support.checkInstallation(id, message.installationId, scope);
      if (!active && message.type === "activity") message.activity.history = true;
      this.support.checkPublic(id, { key, message });
      this.notify(s, message);
      this.db.prepare("INSERT INTO activity_receipts(id,key,fingerprint,seq) VALUES (?,?,?,?)")
        .run(id, key, fingerprint, s.seq);
      return { seq: s.seq };
    });
  }
  agent(thread: string, action: string, data: unknown, result?: string, bindingId?: unknown) {
    if (action === "binding") {
      const binding = this.bindings.byThread(thread);
      if (!binding || binding.server !== data) throw new Problem(409, "binding_disconnected");
      this.checkDelivery(binding.id);
      return { id: binding.id };
    }
    const id = this.fromThread(thread, bindingId);
    if (action === "manage_artifact") {
      const input=manageInput.safeParse(data);
      if (!input.success) throw new Problem(422,"invalid_publication");
      return this.publisher(thread,id,bindingId,input.data.audience==="owner")
        .manage(this.store.get(id).root,input.data);
    }
    if (action === "send_message") {
      const input = message.safeParse(data);
      if (!input.success) throw new Problem(422, "invalid_message");
      if (input.data.attachments?.some(a=>"publish" in a))
        return this.withPublications(thread,id,bindingId,false,input.data);
      if (input.data.attachments) return this.publish(thread, input.data, bindingId);
      action = "message";
      data = input.data;
    }
    if (action === "notify_owner") {
      const input=ownerInput(htmlAvailable,true).safeParse(data);
      if (input.success && input.data.attachments?.some(a=>"publish" in a))
        return this.withPublications(thread,id,bindingId,true,input.data);
      return this.notifyOwner(thread,id,bindingId,data);
    }
    if (action === "control_tools") return this.controlScope(id, bindingId);
    if (typeof action === "string" && Object.hasOwn(controls, action))
      return this.control(thread, id, bindingId, action as Control, data);
    if (bindingId !== undefined) {
      this.checkDelivery(id);
      if (action === "binding_info") {
        return { route: this.bindings.get(id)!.route, files: !!this.options(id).artifacts?.enabled };
      }
      if (action !== "message") throw new Problem(409, "attached_thread");
    }
    if (action === "contextClosed") return this.support.acknowledge(id, data);
    if (action === "activity") return this.activity(id, data);
    if (action === "describe") {
      this.checkDelivery(id);
      const binding = this.db
        .prepare("SELECT server,contract FROM session_mcp WHERE id=?")
        .get(id);
      if (!binding || binding.contract !== 1 || binding.contract !== data)
        throw new Problem(409, "contract_mismatch");
      const run = this.store.get(id);
      const opts = this.options(id);
      const { expires, state } = this.get(id);
      const context = this.contexts.get(id);
      return {
        ...(typeof opts.mcp === "object" && opts.mcp.clientContext &&
          opts.mcp.server === binding.server && state === "open" && this.get(id).agent !== "unknown" &&
          (!this.sockets.has(id) || this.fresh(id)) &&
          context && context.until > Date.now() && { clientContext: context.value }),
        contract: binding.contract,
        server: binding.server,
        sessionId: id,
        profile: run.profile,
        workspace: run.root,
        capabilities: {
          message: opts.notify,
          finish: true,
          maxPayloadBytes: agentRequestLimit,
          maxNotifications: opts.maxNotifications ?? null,
          expiresAt: expires === null ? null : new Date(expires).toISOString(),
        },
      };
    }
    this.token(id);
    if (action === "finish" && (typeof data !== "string" || data.length > 2000))
      throw new Problem(422, "invalid_text");
    this.support.checkPublic(id, data);
    return this.change(id, (s) => {
      if (
        !["open", "closing"].includes(s.state) ||
        (s.expires && s.expires <= Date.now())
      )
        throw new Problem(409, "session_closed");
      if (action === "message" && data !== undefined) {
        // The Go decoder matches field names case-insensitively. Reserve the
        // two journal types regardless of how the type key was capitalized.
        if (data && typeof data === "object" && Object.entries(data).some(([key, type]) =>
            key.toLowerCase() === "type" && (type === "activity" || type === "activity.gap")) &&
            this.db.prepare("SELECT 1 FROM support_sessions WHERE id=?").get(id))
          throw new Problem(422, "invalid_activity");
        this.notify(s, data);
      } else if (
        action === "finish" &&
        (result === "success" || result === "failure")
      ) {
        if (this.pending(id)) throw new Problem(409, "messages_pending");
        if (s.result) throw new Problem(409, "finish_pending");
        s.result = JSON.stringify({ result, summary: data });
        s.state = "closing";
        this.write(s, "agent.finish_requested");
      } else throw new Problem(422, "invalid_command");
      return { seq: s.seq };
    });
  }
  private end(id: string, state: string) {
    this.gaps.delete(id);
    this.observed.delete(id);
    this.clearContext(id);
    this.change(id, (s) => {
      s.state = state;
      if (state !== "finished") s.result = null;
      this.db.prepare("DELETE FROM inbox_delivery WHERE messageId IN (SELECT messageId FROM inbox WHERE id=?)").run(id);
      this.db.prepare("UPDATE inbox SET text=NULL WHERE id=?").run(id);
      this.write(s, "session." + state, s.result ? JSON.parse(s.result) : {});
    });
    this.audit.write("session." + state, { id });
  }
  private accepted(id: string, c: Command) {
    if (c.type !== "message.dispatch") return;
    this.change(id, s => this.received(s, c.messageId, c.dispatchMode.type));
  }
  private deleted(id: string) {
    this.change(id, s => {
      this.db.prepare("UPDATE session_inbound SET deleted=1 WHERE id=?").run(id);
      this.db.prepare("UPDATE thread_bindings SET restored=1 WHERE id=?").run(id);
      if (s.agent !== "unknown") {
        s.agent = "unknown";
        this.write(s, "agent.unknown");
      }
      this.rejectPending(s, "thread_deleted");
    });
    this.observed.delete(id);
    this.clearContext(id);
    this.audit.write("session.thread_deleted", { id });
  }
  private unavailable(id: string, s: Row) {
    this.observed.delete(id);
    this.clearContext(id);
    if (s.agent !== "unknown") this.change(id, (state) => {
      state.agent = "unknown";
      this.write(state, "agent.unknown");
    });
  }
  private dispatch(id: string, threadId: ThreadId, p: Projection,
    active: Projection["runs"][number] | undefined, queued: boolean, waiting: boolean) {
    const item = this.pending(id);
    if (!item) return null;
    type Dispatch = Extract<Command, { type: "message.dispatch" }>;
    let mode: Dispatch["dispatchMode"];
    let intent: "steer" | "auto" | undefined;
    if (item.mode) {
      // Pre-steer journals stored only the mode and always used auto.
      const { deliveryIntent, ...saved } = JSON.parse(item.mode);
      mode = saved;
      if (mode.type === "steer_active") intent = deliveryIntent ?? "auto";
    } else {
      const delivery = this.options(id).delivery;
      // Explicit steer lets T3 deliver as soon as the provider starts. A
      // deferred steer can itself appear as queued in the next projection.
      const blocked = queued && (delivery !== "steer" ||
        p.runs.some(r => r.status === "queued" && r.queueHeld));
      if (active && !waiting && !blocked && delivery !== "queue") {
        mode = { type: "steer_active", targetRunId: active.id };
        intent = delivery;
      } else {
        mode = active || queued || waiting ? { type: "queue_after_active" } : { type: "start_immediately" };
      }
      this.db
        .prepare("UPDATE inbox SET mode=? WHERE messageId=?")
        .run(JSON.stringify({ ...mode, deliveryIntent: intent }), item.messageId);
    }
    const dispatch: Dispatch = {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "server",
      threadId,
      commandId: CommandId.make(item.commandId),
      messageId: MessageId.make(item.messageId),
      text: item.text,
      attachments: [],
      dispatchMode: mode,
      ...(intent && { deliveryIntent: intent }),
    };
    // If T3 already projected this message before its RPC receipt was
    // lost, record delivery without issuing another command.
    if (item.mode && this.projected(p, item.messageId)) {
      this.accepted(id, dispatch);
      return 0;
    }
    return dispatch;
  }
  private sharedStep(row: Run, p: Projection, s: Row): Command | number | null {
    const blocked = this.checkInbound(s, p);
    if (blocked === "thread_deleted") return null;
    if (p.thread.archivedAt) {
      this.unavailable(row.id, s);
      return 1500;
    }
    const active = p.runs.find(r => ["running", "starting", "preparing", "waiting"].includes(r.status));
    const queued = p.runs.some(r => r.status === "queued");
    const waiting = active?.status === "waiting" || p.runtimeRequests.some(r => r.status === "pending");
    const agent = waiting ? "waiting" : active || queued ? "running" : "idle";
    if (s.agent !== agent) this.change(row.id, state => {
      state.agent = agent;
      this.write(state, agent === "running" ? "agent.started" : "agent." + agent);
    });
    const command = blocked ? null : this.dispatch(row.id, ThreadId.make(row.threadId), p, active, queued, waiting);
    return command ?? (agent === "idle" ? 1500 : 700);
  }
  private step(row: Run, p: Projection): Command | number | null {
    const id = row.id;
    const threadId = ThreadId.make(row.threadId);
    const s = this.get(id);
    if (!live(s)) return null;
    const blocked = this.checkInbound(s, p);
    if (blocked === "thread_deleted" || (s.state === "closing" && !live(this.get(id)))) return null;
    if (p.thread.archivedAt) {
      if (s.state === "cancelling") {
        this.end(id, "cancelled");
        return null;
      }
      this.unavailable(id, s);
      return 1500;
    }
    const latest = p.runs.at(-1);
    if (!latest) return 300;
    const messages = new Set([row.messageId]);
    for (const m of this.db.prepare("SELECT messageId FROM inbox WHERE id=?").all(id))
      messages.add(String(m.messageId));
    const { runs: owned, continuations } = linkedRuns(p, messages);
    const active = p.runs.find((r) =>
      ["running", "starting", "preparing", "waiting"].includes(r.status),
    );
    const queued = p.runs.find((r) => r.status === "queued" && owned.has(r.id));
    const current = active ?? queued ?? latest;
    const recovery = p.thread.limitRecovery;
    const armed = recovery?.runId === latest.id && recovery.autoResume && owned.has(latest.id);
    if (s.state === "cancelling") {
      if (active && owned.has(active.id)) return {
        type: "run.interrupt", threadId, runId: active.id, holdQueue: true,
        commandId: CommandId.make("gate-cancel:" + id + ":" + active.id),
      };
      if (queued) return {
        type: "queued-run.cancel", threadId, runId: queued.id,
        commandId: CommandId.make("gate-dequeue:" + id + ":" + queued.id),
      };
      if (armed) return {
        type: "thread.metadata.update", threadId,
        limitRecovery: { runId: latest.id, resetAt: recovery.resetAt, autoResume: false },
        commandId: CommandId.make("gate-disarm:" + id + ":" + latest.id),
      };
      this.end(id, "cancelled");
      return null;
    }
    // A manual turn is never a delivery target or a public completion.
    // Pause rather than steering the user's work or forwarding their answer.
    const foreignQueue = p.runs.some(r => r.status === "queued" && !owned.has(r.id));
    if (!owned.has(current.id) || foreignQueue) {
      this.unavailable(id, s);
      if (!blocked && !active && !queued && !foreignQueue &&
          !p.runtimeRequests.some(r => r.status === "pending") && resumedDuring(this.db, id, latest))
        return this.dispatch(id, threadId, p, undefined, false, false) ?? 1000;
      return 1000;
    }
    const failure = p.turnItems.findLast(i => i.runId === latest.id && i.type === "error");
    if (!active && !queued && latest.status === "failed" &&
        (armed || (failure?.type === "error" && failure.failure.class === "usage_limit"))) {
      // Resolver commits can appear in two projections. Do not close, drain
      // the inbox, or publish an extra agent.started in the intervening gap.
      if (this.gaps.get(id)?.run !== latest.id)
        this.gaps.set(id, { run: latest.id, since: Date.now() });
      const elapsed = Date.now() - this.gaps.get(id)!.since;
      if (elapsed < 15000) return 350;
      if (armed && Date.parse(recovery.resetAt) + 60000 > Date.now()) {
        this.unavailable(id, s);
        return 1500;
      }
      this.end(id, "failed");
      return null;
    }
    this.gaps.delete(id);
    this.observed.set(id, Date.now());
    const waiting = p.runtimeRequests.some((r) => r.status === "pending") ||
      active?.status === "waiting";
    const agent = waiting ? "waiting" : active || queued ? "running" : "idle";
    if (s.agent !== agent) {
      this.change(id, (state) => {
        if (state.lastRun !== current.id && agent === "idle" && !continuations.has(current.userMessageId))
          this.write(state, "agent.started");
        state.agent = agent;
        state.lastRun = current.id;
        this.write(state, agent === "running" ? "agent.started" : "agent." + agent);
      });
    } else if (s.lastRun !== current.id) {
      // Internal cursor only. An automatic handoff is not a new public turn.
      this.db.prepare("UPDATE sessions SET lastRun=? WHERE id=?").run(current.id, id);
    }
    const dispatch = blocked ? null : this.dispatch(id, threadId, p, active, !!queued, waiting);
    if (dispatch !== null) return dispatch;
    if (agent === "idle") {
      if (latest.status !== "completed") {
        this.end(id, "failed");
        return null;
      }
      const final = p.turnItems.findLast(
        (i) =>
          i.runId === latest.id &&
          i.type === "assistant_message" &&
          i.phase === "final_answer",
      );
      if (
        s.result ||
        (final?.type === "assistant_message" &&
          !final.streaming &&
          final.status === "completed" &&
          final.text.trimEnd().split(/\r?\n/).at(-1) ===
            "__SESSION__FINISHED__")
      ) {
        this.end(id, "finished");
        return null;
      }
    }
    return agent === "idle" ? 3000 : 700;
  }
  async supervise(
    id: string,
    t3: Partial<Pick<T3, "interact">>,
    signal: AbortSignal,
  ) {
    let retry = 500;
    while (!signal.aborted) {
      const s = this.get(id);
      if (!live(s)) return;
      try {
        this.token(id);
      } catch {
        this.end(id, "revoked");
        return;
      }
      if (s.expires && Date.now() >= s.expires) {
        this.end(id, "expired");
        return;
      }
      const binding = this.bindings.get(id);
      const row = this.store.get(id);
      if (binding) row.threadId = binding.threadId;
      if (inbound(this.db, id).deleted) {
        if (s.state === "cancelling") this.end(id, "cancelled");
        else if (s.state === "closing") this.end(id, "failed");
        else await delay(1500, undefined, { signal });
        continue;
      }
      if (!row.createdAt) {
        if (row.finishedAt) {
          this.end(id, "failed");
          return;
        }
        await delay(200, undefined, { signal });
        continue;
      }
      if (!t3.interact) throw new Error("session transport missing");
      try {
        await t3.interact(
          row,
          signal,
          (p) => {
            retry = 500;
            // A healthy RPC connection can outlive the grant.
            try {
              this.token(id);
            } catch {
              this.end(id, "revoked");
              return null;
            }
            if (s.expires && Date.now() >= s.expires) return null;
            if (binding) {
              const state = this.get(id);
              if (!live(state)) return null;
              return this.sharedStep(row, p, state);
            }
            return this.step(row, p);
          },
          (c) => this.accepted(id, c),
          binding && { ...binding,
            connected: () => {
              try { this.checkDelivery(id); return true; } catch { return false; }
            },
            needsHistory: () => !!this.pending(id)?.mode,
            activate: () => this.db.prepare("UPDATE thread_bindings SET ready=1 WHERE id=?").run(id) },
        );
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof Problem && err.message === "thread_deleted") {
          if (live(this.get(id))) this.deleted(id);
          continue;
        }
        if (this.get(id).agent !== "unknown") {
          this.unavailable(id, this.get(id));
          this.audit.write("session.rpc_unavailable", { id });
        }
        await delay(retry, undefined, { signal });
        retry = Math.min(15000, retry * 2);
      }
    }
  }
}
