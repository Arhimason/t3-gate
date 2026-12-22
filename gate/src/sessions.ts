import { ThreadBindings, eventText, type Metadata } from "./bindings.ts";
import { htmlAvailable, sendHtml } from "./html.ts";
import { message, prepareFiles, publishedFiles, type Message } from "./outgoing.ts";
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
import { agentRequestLimit, Problem, hash, type Config } from "./config.ts";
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
};

const live = (s: Row) => ["open", "closing", "cancelling"].includes(s.state);
const finishPrompt =
  "The client has finished sending events. Complete final checks and use the session finish tool or CLI, or end your final answer with __SESSION__FINISHED__ on its own line.";
export class Sessions {
  readonly bindings: ThreadBindings;
  readonly support: Support;
  readonly artifacts: Artifacts;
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
  private readonly stop = new AbortController();
  private readonly db;
  constructor(store: Store, config: Config, audit: Audit) {
    this.store = store;
    this.config = config;
    this.audit = audit;
    this.db = store.db;
    this.bindings = new ThreadBindings(store);
    this.artifacts = new Artifacts(this.db);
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
    return {
      sessionId: id,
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
    return this.db
      .prepare(
        "SELECT * FROM inbox WHERE id=? AND text IS NOT NULL ORDER BY n LIMIT 1",
      )
      .get(id) as Pending | undefined;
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
      if (action === "messages")
        this.write(s, "message.accepted", { messageId });
      else {
        s.state = action === "finish" ? "closing" : "cancelling";
        this.write(s, "session." + s.state);
      }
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
  subscribe(thread: string, data: unknown, signal: AbortSignal) {
    return this.support.subscribe(this.fromThread(thread), data, signal);
  }
  fileOptions(id: string) {
    const opts = this.options(id).artifacts;
    if (!opts?.enabled) throw new Problem(403, "artifacts_disabled");
    if (this.get(id).state === "revoked") throw new Problem(403, "session_revoked");
    return opts;
  }
  upload(
    id: string, key: string, info: ReturnType<typeof fileInfo>,
    source: AsyncIterable<Buffer>, authorize: () => void,
  ) {
    const opts = this.fileOptions(id);
    const check = () => {
      this.checkHttpWriter(id);
      if (this.get(id).state !== "open") throw new Problem(409, "session_closed");
      this.checkDelivery(id);
    };
    check();
    return this.artifacts.stage(source, info, opts.maxFileSizeMB * 1_000_000, file => {
      authorize();
      check();
      const receipt = this.artifacts.insert(id, file, opts.retentionHours, key);
      return { reused: receipt.reused, value: { ...receipt, ...info, size: file.size } };
    });
  }
  async agentFile(thread: string, action: string, data: unknown, binding?: unknown) {
    const id = this.fromThread(thread, binding);
    this.checkVersion(id, 1);
    this.checkDelivery(id);
    this.fileOptions(id);
    if (action === "file_tools") return { send: this.options(id).notify, html: htmlAvailable };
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
    if (action === "send_message") {
      const input = message.safeParse(data);
      if (!input.success) throw new Problem(422, "invalid_message");
      if (input.data.attachments) return this.publish(thread, input.data, bindingId);
      action = "message";
      data = input.data;
    }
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
      this.db.prepare("UPDATE inbox SET text=NULL WHERE id=?").run(id);
      this.write(s, "session." + state, s.result ? JSON.parse(s.result) : {});
    });
    this.audit.write("session." + state, { id });
  }
  private accepted(id: string, c: Command) {
    if (c.type !== "message.dispatch") return;
    this.change(id, (s) => {
      const { changes } = this.db
        .prepare("UPDATE inbox SET text=NULL WHERE id=? AND messageId=? AND text IS NOT NULL")
        .run(id, c.messageId);
      if (!changes) return;
      this.write(s, "message.dispatched", {
        messageId: c.messageId,
        mode: c.dispatchMode.type,
      });
    });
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
    const mode = item.mode
      ? JSON.parse(item.mode)
      : active && !queued && this.options(id).delivery === "auto"
        ? { type: "steer_active", targetRunId: active.id }
        : active || queued || waiting
          ? { type: "queue_after_active" }
          : { type: "start_immediately" };
    if (!item.mode)
      this.db
        .prepare("UPDATE inbox SET mode=? WHERE messageId=?")
        .run(JSON.stringify(mode), item.messageId);
    const dispatch: Extract<Command, {type: "message.dispatch"}> = {
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "server",
      threadId,
      commandId: CommandId.make(item.commandId),
      messageId: MessageId.make(item.messageId),
      text: item.text,
      attachments: [],
      dispatchMode: mode,
      ...(mode.type === "steer_active" ? { deliveryIntent: "auto" as const } : {}),
    };
    // If T3 already projected this message before its RPC receipt was
    // lost, record delivery without issuing another command.
    if (item.mode && (p.runs.some(r => r.userMessageId === item.messageId) ||
        p.turnItems.some(i => i.type === "user_message" && i.messageId === item.messageId))) {
      this.accepted(id, dispatch);
      return 0;
    }
    return dispatch;
  }
  private sharedStep(row: Run, p: Projection, s: Row): Command | number {
    const active = p.runs.find(r => ["running", "starting", "preparing", "waiting"].includes(r.status));
    const queued = p.runs.some(r => r.status === "queued");
    const waiting = active?.status === "waiting" || p.runtimeRequests.some(r => r.status === "pending");
    const agent = waiting ? "waiting" : active || queued ? "running" : "idle";
    if (s.agent !== agent) this.change(row.id, state => {
      state.agent = agent;
      this.write(state, agent === "running" ? "agent.started" : "agent." + agent);
    });
    return this.dispatch(row.id, ThreadId.make(row.threadId), p, active, queued, waiting)
      ?? (agent === "idle" ? 1500 : 700);
  }
  private step(row: Run, p: Projection): Command | number | null {
    const id = row.id;
    const threadId = ThreadId.make(row.threadId);
    const s = this.get(id);
    if (!live(s)) return null;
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
    if (!owned.has(current.id) ||
        p.runs.some(r => r.status === "queued" && !owned.has(r.id))) {
      this.unavailable(id, s);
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
    const dispatch = this.dispatch(id, threadId, p, active, !!queued, waiting);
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
      } catch {
        if (signal.aborted) return;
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
