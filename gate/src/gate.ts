import { bindingAdmin, type Binding } from "./bindings.ts";
import type { Access } from "./invitations.ts";
import { Settlements } from "./settlements.ts";
import { Sessions } from "./sessions.ts";
import { instructions } from "./agent.ts";
import { Audit } from "./audit.ts";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  hash,
  parseInput,
  Problem,
  render,
  type Config,
  type Grant,
} from "./config.ts";
import { Store, terminal, type Receipt, type Run } from "./store.ts";
import type { T3 } from "./t3.ts";

export type Wait = "accepted" | "created" | "started";
export function reached(run: Run, wait: Wait) {
  return (
    terminal(run.status) ||
    wait === "accepted" ||
    (wait === "created" ? !!run.createdAt : !!run.startedAt)
  );
}

export function problem(err: unknown) {
  if (err instanceof Problem) return err;
  const tag = err && typeof err === "object" && "_tag" in err ? err._tag : null;
  if (tag === "OrchestrationV2ThreadLaunchError")
    return new Problem(503, "launch_error");
  if (tag === "EnvironmentAuthorizationError")
    return new Problem(503, "t3_unauthorized");
  return new Problem(503, "t3_unavailable");
}

export class Gate {
  private readonly config: Config;
  private readonly store: Store;
  readonly sessions: Sessions;
  private readonly settlements: Settlements;
  readonly audit: Audit;
  private readonly t3: Pick<T3, "prepare" | "health" | "follow"> &
    Partial<Pick<T3, "interact" | "bindingTarget" | "bindingThreads" | "restoreBinding" | "attention" | "threadTitle">>;
  private readonly stop = new AbortController();
  private readonly workers = new Set<Promise<void>>();
  private readonly updates = new EventEmitter().setMaxListeners(0);
  private probe?: { at: number; ready: Promise<string> };

  constructor(config: Config, t3: Gate["t3"], deferRecovery = false) {
    this.config = config;
    this.t3 = t3;
    this.store = new Store(config.database);
    this.audit = new Audit(config.database);
    this.sessions = new Sessions(this.store, config, this.audit, t3);
    this.settlements = new Settlements(
      this.store,
      this.audit,
      t3,
      this.stop.signal,
    );
    if (!deferRecovery) this.recover();
  }
  private resumed = false;
  recover() {
    if (this.resumed) return;
    this.resumed = true;
    for (const id of this.settlements.ready()) this.settle(id);
    for (const binding of this.sessions.bindings.pendingRestore()) this.restoreBinding(binding);
    for (const id of this.sessions.active()) this.watchSession(id);
    for (const run of this.store.active()) {
      this.audit.run("recovery.started", run);
      this.watch(run.id);
    }
  }
  async close() {
    this.stop.abort();
    this.sessions.close();
    await Promise.allSettled([...this.workers]);
    this.store.close();
  }
  async binding(header: string | undefined, data: unknown) {
    const parsed = bindingAdmin.safeParse(data);
    if (!parsed.success) throw new Problem(422, "invalid_binding_request");
    const req = parsed.data;
    const grant = this.config.authorize(header, req.profile);
    const bindings = this.sessions.bindings;
    const list = bindings.list(grant, req);
    const describe = (binding: Binding) => {
      const { deliveryPolicy, inboundSuspended, threadDeleted } = this.sessions.snapshot(binding.id);
      return { ...binding, deliveryPolicy, inboundSuspended, threadDeleted };
    };
    if (req.action === "list") return list.map(describe);
    if (req.action === "disconnect" || req.action === "policy") {
      if (!list.some(b => b.id === req.id)) throw new Problem(404, "binding_not_found");
      if (req.action === "policy")
        return { deliveryPolicy: this.sessions.setPolicy(req.id, req.deliveryPolicy) };
      this.sessions.disconnect(req.id);
      return { disconnected: true };
    }
    const profile = this.config.profiles[req.profile]!;
    if (profile.mode !== "session" || !profile.session?.notify || profile.concurrency)
      throw new Problem(409, "incompatible_binding_profile");
    this.sessions.checkProfile(req.profile, 1, false);
    const env = this.store.environment();
    const signal = this.stop.signal;
    if (!this.t3.bindingThreads || !this.t3.bindingTarget)
      throw new Problem(503, "binding_unavailable");
    if (req.action === "threads") return this.t3.bindingThreads(env, signal);
    const prior = list.find(b => b.threadId === req.threadId);
    if (prior && req.action === "attach" && prior.destination === req.destination) return describe(prior);
    bindings.check(grant, req.threadId, req.action === "attach" ? req : undefined);
    const dest = await this.t3.bindingTarget(req.threadId, req.server, env, signal);
    if (req.action === "check") {
      const { title, project, runtimeMode } = dest;
      return { title, project, runtimeMode };
    }
    const binding = bindings.create(grant, profile, req, dest);
    this.audit.write("binding.attached", { id: binding.id });
    this.watchSession(binding.id);
    return describe(binding);
  }

  async health() {
    if (!this.probe || Date.now() - this.probe.at > 2000) {
      const ready = this.t3
        .health(this.store.environment(), this.stop.signal)
        .then((env) => {
          this.store.pin(env);
          return env;
        });
      this.probe = { at: Date.now(), ready };
    }
    return this.probe.ready;
  }
  read(grant: Grant, id: string) {
    const run = this.store.get(id);
    if (run.grantId !== grant.id || !grant.profiles.includes(run.profile))
      throw new Problem(404, "run_not_found");
    return run;
  }
  get invitations() {
    return this.store.invitations;
  }
  // An attempt key can be probed after a process restart. This path never
  // prepares a thread, reserves a slot or consumes another launch.
  lookupSession(grant: Access, profile: string, key: string, body: unknown, version: 1 | 2 = 1) {
    if (!Object.hasOwn(this.config.profiles, profile) ||
        this.config.profiles[profile]?.mode !== "session" ||
        !grant.profiles.includes(profile))
      throw new Problem(403, "profile_forbidden");
    this.sessions.checkProfile(profile, version, !!grant.device);
    const receipt = this.store.lookup({
      grant, profile, key,
      fingerprint: hash(JSON.stringify(["session", profile, parseInput(body)])),
    });
    if (!receipt) {
      this.store.checkNewLaunch(grant);
      throw new Problem(404, "session_not_found");
    }
    this.sessions.checkVersion(receipt.run.id, version);
    const prior = this.sessions.snapshot(receipt.run.id);
    if (prior.state !== "open" ||
        (prior.expiresAt && Date.parse(prior.expiresAt) <= Date.now())) {
      this.store.checkNewLaunch(grant);
      if (prior.expiresAt && Date.parse(prior.expiresAt) <= Date.now())
        throw new Problem(403, "session_expired");
      throw new Problem(409, "session_closed");
    }
    return receipt;
  }

  async spawn(
    grant: Access,
    profile: string,
    key: string,
    body: unknown,
    mode: "spawn" | "session" = "spawn",
    version: 1 | 2 = 1,
  ): Promise<Receipt> {
    if (
      !Object.hasOwn(this.config.profiles, profile) ||
      !grant.profiles.includes(profile)
    )
      throw new Problem(403, "profile_forbidden");
    const p = this.config.profiles[profile]!;
    if (p.mode !== mode) throw new Problem(403, "wrong_profile_mode");
    if (mode === "session") this.sessions.checkProfile(profile, version, !!grant.device);
    const input = parseInput(body);
    const ticket = {
      grant,
      key,
      profile,
      fingerprint: hash(
        JSON.stringify(
          mode === "session" ? [mode, profile, input] : [profile, input],
        ),
      ),
    };
    const existing = this.store.lookup(ticket);
    if (existing) {
      if (mode === "session") this.sessions.checkVersion(existing.run.id, version);
      this.audit.run("spawn.reused", existing.run);
      return existing;
    }
    if (grant.device) this.invitations.check(grant.id, grant.device);
    const prepared = render(p, input);
    if (p.session)
      prepared.prompt +=
        "\n\n" +
        instructions(this.config.database, p.session.notify, p.session.mcp);
    else if (p.attentionMcp)
      prepared.prompt += "\n\nIf there is unresolved work or a decision requiring the owner's attention, " +
        "use the gate MCP tool request_attention with a short reason before ending the turn. " +
        "Leave routine successful runs unmarked. Find the tool via tool discovery if needed.";
    if (this.config.ownerNotifications && (p.attentionMcp || p.session?.mcp === true) && !grant.device)
      prepared.prompt += "\nUse notify_owner for a private alert outside T3 when warranted. Use urgent only when delay matters. An attention tag alone is enough for routine review.";
    let delivery;
    try {
      delivery = await this.t3.prepare(
        p,
        prepared,
        this.store.environment(),
        this.stop.signal,
      );
    } catch (err) {
      const raced = this.store.lookup(ticket);
      if (raced) {
        if (mode === "session") this.sessions.checkVersion(raced.run.id, version);
        this.audit.run("spawn.reused", raced.run);
        return raced;
      }
      throw problem(err);
    }
    this.stop.signal.throwIfAborted();
    const { env, root, cmd } = delivery;
    const receipt = this.store.reserve(
      ticket,
      p,
      prepared.group,
      env,
      root,
      cmd,
    );
    if (mode === "session") this.sessions.checkVersion(receipt.run.id, version);
    this.audit.run(
      receipt.reused ? "spawn.reused" : "spawn.accepted",
      receipt.run,
    );
    if (!receipt.reused) this.watch(receipt.run.id);
    if (!receipt.reused && p.session) this.watchSession(receipt.run.id);
    return receipt;
  }

  wait(
    id: string,
    stage: Wait,
    ms: number,
    disconnected: AbortSignal,
  ): Promise<Run> {
    const current = this.store.get(id);
    if (
      ms <= 0 ||
      reached(current, stage) ||
      disconnected.aborted ||
      this.stop.signal.aborted
    )
      return Promise.resolve(current);
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        this.updates.off(id, changed);
        disconnected.removeEventListener("abort", finish);
        this.stop.signal.removeEventListener("abort", finish);
        resolve(this.store.get(id));
      };
      const changed = (row: Run) => {
        if (reached(row, stage)) finish();
      };
      const timer = setTimeout(finish, ms);
      this.updates.on(id, changed);
      disconnected.addEventListener("abort", finish, { once: true });
      this.stop.signal.addEventListener("abort", finish, { once: true });
    });
  }

  private settle(id: string) {
    if (this.stop.signal.aborted) return;
    const worker = this.settlements
      .process(id)
      .catch(() => {
        if (!this.stop.signal.aborted) this.audit.write("settle.error", { id });
      })
      .finally(() => this.workers.delete(worker));
    this.workers.add(worker);
  }

  private restoreBinding(binding: { id: string; threadId: string; server: string; previous: number | null }) {
    const signal = this.stop.signal;
    const restore = async () => {
      if (!this.t3.restoreBinding) return;
      const row = this.store.get(binding.id);
      let retry = 1500;
      while (!signal.aborted) {
        try {
          if (await this.t3.restoreBinding(row, binding.threadId, binding.server, binding.previous, signal)) {
            this.sessions.bindings.restored(binding.id);
            return;
          }
        } catch {
          if (retry === 1500) this.audit.write("binding.restore_pending", { id: binding.id });
        }
        await delay(retry, undefined, { signal });
        retry = Math.min(60000, retry * 2);
      }
    };
    const worker = restore().catch(() => {
      if (!signal.aborted) this.audit.write("binding.restore_failed", { id: binding.id });
    }).finally(() => this.workers.delete(worker));
    this.workers.add(worker);
  }
  private watchSession(id: string) {
    const binding = this.sessions.bindings.get(id);
    const worker = this.sessions
      .supervise(id, this.t3, this.stop.signal)
      .then(() => {
        if (!binding) this.settle(id);
        else if (!this.stop.signal.aborted && binding.previous !== 1 && !this.sessions.snapshot(id).threadDeleted)
          this.restoreBinding(binding);
      })
      .catch((err) => {
        if (!this.stop.signal.aborted)
          this.audit.write("session.worker_failed", {
            id,
            issue: problem(err).message,
          });
      })
      .finally(() => this.workers.delete(worker));
    this.workers.add(worker);
  }
  private watch(id: string) {
    const worker = this.monitor(id)
      .then(() => this.settle(id))
      .catch((err) => {
        if (!this.stop.signal.aborted)
          console.error("monitor stopped", id, problem(err).message);
      })
      .finally(() => this.workers.delete(worker));
    this.workers.add(worker);
  }

  private async monitor(id: string) {
    const { signal } = this.stop;
    let backoff = 500;
    while (!signal.aborted) {
      let row = this.store.get(id);
      if (terminal(row.status)) return;
      try {
        await this.t3.follow(
          row,
          (continuation) => {
            if (row.grantId.startsWith("invite:"))
              this.sessions.checkDelivery(id);
            if (continuation) return;
            this.store.sending(id);
            this.audit.run(
              row.attempts ? "delivery.retry" : "delivery.started",
              this.store.get(id),
            );
          },
          (obs) => {
            if (signal.aborted || terminal(row.status)) return;
            if (
              row.status === obs.status &&
              !row.issue &&
              (!obs.started || !!row.startedAt) &&
              row.t3RunId === (obs.runId ?? null)
            )
              return;
            const previous = row;
            row = this.store.record(id, obs);
            if (!previous.createdAt && row.createdAt)
              this.audit.run("thread.created", row, obs);
            if (!previous.startedAt && row.startedAt)
              this.audit.run("run.started", row, obs);
            if (previous.status === "unknown")
              this.audit.run("recovery.completed", row, obs);
            this.audit.run("run." + row.status, row, obs);
            this.updates.emit(id, row);
            backoff = 500;
          },
          signal,
        );
        if (terminal(row.status)) return;
        throw new Problem(503, "stream_closed");
      } catch (err) {
        if (signal.aborted) return;
        row = this.store.get(id);
        if (terminal(row.status)) return;
        const issue = problem(err).message;
        const expired =
          Date.now() >= row.deadline ||
          ["invitation_revoked", "session_closed", "session_disabled"].includes(
            issue,
          );
        // Zero transmissions is the only locally provable failure. A lost reply
        // can mean a live agent, so keep its slot until T3 confirms the outcome.
        const status = issue === "thread_deleted" || (expired && !row.attempts && !row.createdAt)
          ? "failed" : "unknown";
        if (row.status !== status || issue !== row.issue) {
          row = this.store.record(id, { status, issue });
          this.updates.emit(id, row);
          this.audit.run("run." + status, row);
        }
        if (status === "failed") return;
        const pause =
          row.attempts || expired
            ? backoff
            : Math.min(backoff, row.deadline - Date.now());
        await delay(Math.max(1, pause), undefined, { signal });
        backoff = Math.min(backoff * 2, 30000);
      }
    }
  }
}
