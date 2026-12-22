import { resolve } from "node:path";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { DateTime, Effect, Layer, Schedule, Schema, Stream } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import {
  isProviderNativeSubagentThread,
  isLiveSubagentShell,
  AuthSessionState,
  CommandId,
  MessageId,
  ModelSelection,
  ProjectSnapshot,
  ThreadId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS as rpc,
  WS_METHODS,
  OrchestrationV2ThreadLaunchInput,
  WsRpcGroup,
  sessionGrantsScope,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type Project,
  type AgentToolsMcpServer,
  type ServerSettings,
  mcpServerTransportSummary,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { hash, Problem, type Config, type Profile, type render } from "./config.ts";
import { attentionTag } from "./controls.ts";
import { terminal, type Command, type Observation, type Run } from "./store.ts";

type Prepared = { env: string; root: string; cmd: Command };
type Session = { env: string; token: string; signal: AbortSignal };
const client = RpcClient.make(WsRpcGroup);
const decodeProjects = Schema.decodeUnknownSync(
  Schema.toCodecJson(ProjectSnapshot),
);
const decodeSession = Schema.decodeUnknownSync(
  Schema.toCodecJson(AuthSessionState),
);
const decodeModel = Schema.decodeUnknownSync(
  Schema.toCodecJson(ModelSelection),
);
const decodeLaunch = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadLaunchInput),
);

// tools.list resolves file entries, local overrides and switches, but exposes
// only a display string for transport. Check its source before allowing stdio.
const readFileServers = Schema.decodeUnknownSync(fromLenientJson(Schema.Struct({
  mcpServers: Schema.Record(Schema.String, Schema.Struct({
    command: Schema.optional(Schema.String),
    args: Schema.optional(Schema.Array(Schema.String)),
    url: Schema.optional(Schema.String),
  })),
})));

function fileCommand(root: string, name: string) {
  try {
    const file = readFileServers(readFileSync(resolve(root, "t3.json"), "utf8"));
    const entry = file.mcpServers[name];
    if (!entry?.command?.trim() || entry.url !== undefined) return;
    return [entry.command.trim(), ...(entry.args ?? [])]
      .map((v) => /^\.{1,2}[/\\]/.test(v) ? resolve(root, v) : v)
      .join(" ");
  } catch {
    return undefined;
  }
}

function fingerprint(entry: AgentToolsMcpServer) {
  return hash(JSON.stringify([entry.definedBy, entry.summary]));
}

export function checkProjectMcp(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  projectId: Project["id"],
  root: string,
  name: string,
  servers: readonly AgentToolsMcpServer[],
) {
  const entry = servers.find((s) => s.name === name);
  if (!entry || entry.enabled || entry.settingsEnabled)
    throw new Problem(503, "gate_mcp_not_configured");
  const transport = entry.definedBy === "project"
    ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
    : settings.mcpServers[name]?.transport;
  const summary = transport?.type === "stdio" ? mcpServerTransportSummary(transport)
    : !transport && entry.definedBy === "project" ? fileCommand(root, name)
    : undefined;
  if (!summary || summary !== entry.summary)
    throw new Problem(503, "gate_mcp_not_configured");
  return fingerprint(entry);
}

function busy(p: OrchestrationV2ThreadProjection) {
  return p.runs.some(r => !["completed","failed","cancelled","interrupted","rolled_back"].includes(r.status))
    || p.runtimeRequests.some(r => r.status === "pending")
    || p.providerThreads.some(t => (t.pendingBackgroundTasks?.length ?? 0) > 0);
}

function canonical(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

export function resolveProject(
  projects: readonly Project[],
  p: Pick<Profile, "workspace" | "projectId">,
) {
  const root = p.workspace ? canonical(p.workspace) : undefined;
  const found = projects.filter(
    (project) =>
      !project.deletedAt &&
      !project.archivedAt &&
      (p.projectId
        ? p.projectId === project.id
        : root && root === canonical(project.workspaceRoot)),
  );
  const project = found[0];
  const actual = project && canonical(project.workspaceRoot);
  if (!project || !actual || found.length !== 1)
    throw new Problem(422, "project_not_unique_or_missing");
  return { project, root: actual };
}

// A request for approval can coexist with a running Run. Follow the first user
// message, not the most recent turn in a thread the owner can continue manually.
export function runState(
  run: OrchestrationV2Run,
  pending: boolean,
): Observation {
  const status =
    run.status === "rolled_back" || run.status === "cancelled"
      ? "interrupted"
      : ["preparing", "starting", "queued"].includes(run.status)
        ? "created"
        : run.status === "running"
          ? "running"
          : run.status === "completed" ||
              run.status === "failed" ||
              run.status === "interrupted"
            ? run.status
            : "waiting";
  return {
    status: pending && !terminal(status) ? "waiting" : status,
    created: true,
    started:
      status === "running" || status === "completed" || status === "waiting",
    runId: run.id,
    provider: run.providerInstanceId,
    model: run.modelSelection.model,
  };
}

export class T3 {
  private readonly config: Config["t3"];
  constructor(config: Config["t3"]) {
    this.config = config;
  }

  private async request(
    path: string,
    signal: AbortSignal,
    token?: string,
    method = "GET",
  ) {
    const response = await fetch(this.config.origin + path, {
      method,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
    });
    if (response.status === 401 || response.status === 403)
      throw new Problem(503, "t3_unauthorized");
    if (
      response.status === 404 &&
      path.startsWith("/api/orchestration/threads/") &&
      (await response.json()).reason === "thread_not_found"
    )
      return null;
    if (!response.ok) throw new Problem(503, "t3_unavailable");
    return response.json();
  }

  private async connect(
    expected: string | undefined,
    signal: AbortSignal,
  ): Promise<Session> {
    const descriptor = await this.request(
      "/.well-known/t3/environment",
      signal,
    );
    const env = descriptor.environmentId;
    if (
      typeof env !== "string" ||
      !env ||
      descriptor.orchestrationProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION
    )
      throw new Problem(503, "incompatible_protocol");
    if (
      (expected && env !== expected) ||
      (this.config.environmentId && env !== this.config.environmentId)
    )
      throw new Problem(503, "environment_changed");
    const token = readFileSync(this.config.tokenFile, "utf8").trim();
    const auth = decodeSession(
      await this.request("/api/auth/session", signal, token),
    );
    if (
      !sessionGrantsScope(auth, "orchestration:read") ||
      !sessionGrantsScope(auth, "orchestration:operate")
    )
      throw new Problem(503, "t3_unauthorized");
    return { env, token, signal };
  }

  private async transport(session: Session) {
    const { ticket } = await this.request(
      "/api/auth/websocket-ticket/rpc",
      session.signal,
      session.token,
      "POST",
    );
    const url = new URL("/ws", this.config.origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("wsTicket", ticket);
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    return RpcClient.layerProtocolSocket({
      retryPolicy: Schedule.recurs(0),
      retryTransientErrors: false,
    }).pipe(
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(Socket.layerWebSocket(url.href)),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
    );
  }

  async health(expected: string | undefined, signal: AbortSignal) {
    const session = await this.connect(expected, signal);
    const probe = Effect.flatMap(client, (t3) =>
      t3[WS_METHODS.serverProbe]({}),
    );
    await Effect.runPromise(
      probe.pipe(
        Effect.provide(await this.transport(session)),
        Effect.scoped,
        Effect.timeout("5 seconds"),
      ),
      { signal },
    );
    return session.env;
  }

  private async projects(session: Session) {
    return decodeProjects(
      await this.request("/api/projects", session.signal, session.token),
    ).projects;
  }

  private async missingThread(err: unknown, session: Session, threadId: string) {
    // The projection RPC wraps storage failures and missing threads in the same error.
    // Only the authenticated bounded endpoint distinguishes a confirmed deletion.
    if (!err || typeof err !== "object" || !("_tag" in err) ||
        err._tag !== "OrchestrationV2GetThreadProjectionError") return false;
    return (await this.request("/api/orchestration/threads/" + encodeURIComponent(threadId) + "/bounded",
      session.signal, session.token)) === null;
  }

  async threadTitle(row: Run, signal: AbortSignal) {
    const session = await this.connect(row.environmentId, signal);
    const read = Effect.gen(function* () {
      const t3 = yield* client;
      const { thread } = yield* t3[rpc.getThreadProjection]({ threadId: ThreadId.make(row.threadId), fields: [] });
      return thread.projectId === row.projectId && !thread.deletedAt ? thread.title : undefined;
    });
    return Effect.runPromise(read.pipe(Effect.provide(await this.transport(session)), Effect.scoped), { signal });
  }

  async attention(row: Run, requested: boolean | undefined, signal: AbortSignal, authorize: () => void) {
    const session = await this.connect(row.environmentId, signal);
    const threadId = ThreadId.make(row.threadId);
    const change = Effect.gen(function* () {
      const t3 = yield* client;
      const read = () => t3[rpc.getThreadProjection]({ threadId, fields: [] });
      const { thread } = yield* read();
      if (thread.id !== threadId || thread.projectId !== row.projectId || thread.deletedAt)
        throw new Problem(409, "thread_unavailable");
      authorize();
      const current = thread.tags?.includes(attentionTag) ?? false;
      if (requested === undefined || current === requested) return current;
      yield* t3[rpc.dispatchCommand]({
        type: "thread.tag.set", commandId: CommandId.make(randomUUID()), threadId,
        tag: attentionTag, tagged: requested,
      });
      const result = yield* read();
      if ((result.thread.tags?.includes(attentionTag) ?? false) !== requested)
        throw new Problem(409, "attention_changed");
      return requested;
    });
    return Effect.runPromise(change.pipe(
      Effect.provide(await this.transport(session)), Effect.scoped, Effect.timeout("15 seconds")), { signal });
  }

  // Changing the tool set detaches the provider, so retry only after work ends.
  async restoreBinding(row: Run, id: string, server: string, previous: number | null, signal: AbortSignal) {
    const session = await this.connect(row.environmentId, signal);
    const threadId = ThreadId.make(id);
    const restore = Effect.gen(function* () {
      const t3 = yield* client;
      const p = yield* t3[rpc.getThreadProjection]({ threadId, fields: ["runs","runtimeRequests"] });
      const overrides = p.thread.toolOverrides;
      if (p.thread.projectId !== row.projectId || overrides?.mcpServers?.[server] !== true) return true;
      if (busy(p)) return false;
      const mcpServers = { ...overrides.mcpServers };
      if (previous === null) delete mcpServers[server];
      else mcpServers[server] = false;
      yield* t3[rpc.dispatchCommand]({
        type: "thread.tool-overrides.set", threadId,
        commandId: CommandId.make("detach:" + row.id),
        toolOverrides: { ...overrides, mcpServers },
      });
      return true;
    });
    try {
      return await Effect.runPromise(restore.pipe(
        Effect.provide(await this.transport(session)), Effect.scoped, Effect.timeout("15 seconds")), { signal });
    } catch (err) {
      if (await this.missingThread(err, session, threadId)) return true;
      throw err;
    }
  }

  async bindingThreads(expected: string | undefined, signal: AbortSignal) {
    const session = await this.connect(expected, signal);
    const projects = new Map((await this.projects(session))
      .filter(p => !p.archivedAt && !p.deletedAt).map(p => [p.id, p.title]));
    const read = Effect.gen(function* () {
      const t3 = yield* client;
      return yield* Stream.runHead(t3[rpc.subscribeShell]({}));
    });
    const first = await Effect.runPromise(read.pipe(
      Effect.provide(await this.transport(session)), Effect.scoped, Effect.timeout("15 seconds")), { signal });
    if (first._tag !== "Some" || first.value.kind !== "snapshot")
      throw new Problem(503, "missing_shell_snapshot");
    return first.value.snapshot.threads
      .filter(t => projects.has(t.projectId) && !isProviderNativeSubagentThread(t)
        && t.handoff?.state !== "departed" && t.handoff?.state !== "departing")
      .map(t => ({ threadId: t.id, title: t.title, project: projects.get(t.projectId),
        updated: DateTime.formatIso(t.updatedAt), runtimeMode: t.runtimeMode, busy: isLiveSubagentShell(t) }))
      .sort((a,b) => b.updated.localeCompare(a.updated));
  }

  async bindingTarget(id: string, server: string, expected: string | undefined, signal: AbortSignal) {
    const session = await this.connect(expected, signal);
    const projects = await this.projects(session);
    const threadId = ThreadId.make(id);
    const read = Effect.gen(function* () {
      const t3 = yield* client;
      const projection = yield* t3[rpc.getThreadProjection]({
        threadId, fields: ["runs", "runtimeRequests", "providerThreads"],
      });
      const { thread } = projection;
      const config = yield* t3[WS_METHODS.serverGetConfig]({});
      const tools = yield* t3[WS_METHODS.toolsList]({ projectId: thread.projectId });
      return { thread, config, tools, occupied: busy(projection) };
    });
    const { thread, config, tools, occupied } = await Effect.runPromise(read.pipe(
      Effect.provide(await this.transport(session)), Effect.scoped, Effect.timeout("15 seconds")), { signal });
    if (config.environment.environmentId !== session.env) throw new Problem(503, "environment_changed");
    if (occupied) throw new Problem(409, "thread_busy");
    if (thread.id !== id || thread.archivedAt || isProviderNativeSubagentThread(thread)
        || thread.handoff?.state === "departing" || thread.handoff?.state === "departed")
      throw new Problem(409, "thread_unavailable");
    const { project, root } = resolveProject(projects, { projectId: thread.projectId });
    const workspace = thread.worktreePath ? canonical(thread.worktreePath) : root;
    if (!workspace) throw new Problem(409, "workspace_unavailable");
    const signature = checkProjectMcp(config.settings, project.id, project.workspaceRoot, server, tools.mcpServers);
    return { env: session.env, projectId: project.id, root: workspace, signature,
      title: thread.title, project: project.title, runtimeMode: thread.runtimeMode,
      previous: thread.toolOverrides?.mcpServers?.[server] ?? null };
  }

  async prepare(
    p: Profile,
    message: Pick<ReturnType<typeof render>, "title" | "prompt">,
    expected: string | undefined,
    signal: AbortSignal,
  ): Promise<Prepared> {
    const session = await this.connect(expected, signal);
    const { project, root } = resolveProject(await this.projects(session), p);
    const transport = p.session?.mcp ?? p.attentionMcp;
    const getConfig = Effect.gen(function* () {
      const t3 = yield* client;
      const config = yield* t3[WS_METHODS.serverGetConfig]({});
      const tools = transport
        ? yield* t3[WS_METHODS.toolsList]({ projectId: project.id })
        : undefined;
      return { config, tools };
    });
    const { config, tools } = await Effect.runPromise(
      getConfig.pipe(
        Effect.provide(await this.transport(session)),
        Effect.scoped,
        Effect.timeout("10 seconds"),
      ),
      { signal },
    );
    if (config.environment.environmentId !== session.env)
      throw new Problem(503, "environment_changed");
    const { settings } = resolveProjectSettings(
      config.settings,
      project.id,
      project,
    );
    const serverName = typeof transport === "object" ? transport.server : "gate";
    const gateMcpFingerprint = tools && checkProjectMcp(
      config.settings, project.id, project.workspaceRoot, serverName, tools.mcpServers,
    );
    const modelSelection = p.model
      ? decodeModel(p.model)
      : resolveNewThreadModelSelection({
          providers: config.providers,
          settings,
          projectId: project.id,
          now: Date.now(),
          defaultSelection: settings.defaultModelSelection,
          fallbackSelection: settings.fallbackModelSelection,
        }).selection;
    if (!modelSelection) throw new Problem(422, "no_default_model");
    const cmd: Command = {
      ...(transport && { gateMcp: "thread.create" as const, gateMcpServer: serverName, gateMcpFingerprint }),
      commandId: CommandId.make(randomUUID()),
      threadId: ThreadId.make(randomUUID()),
      projectId: project.id,
      title: message.title,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: p.runtimeMode ?? settings.defaultRuntimeMode,
      interactionMode: p.interactionMode,
      initialMessage: {
        messageId: MessageId.make(randomUUID()),
        text: message.prompt,
        attachments: [],
      },
    };
    decodeLaunch(cmd);
    return { env: session.env, root, cmd };
  }

  // Keep a single RPC connection for the lifetime of an open session. Commands
  // are journalled by the caller before dispatch, including the selected target.
  async interact(
    row: Run,
    signal: AbortSignal,
    step: (
      p: OrchestrationV2ThreadProjection,
    ) => OrchestrationV2Command | number | null,
    accepted: (c: OrchestrationV2Command) => void,
    binding?: { server: string; signature: string; ready: number; connected(): boolean; activate(): void; needsHistory(): boolean },
  ) {
    const session = await this.connect(row.environmentId, signal);
    const { root } = resolveProject(await this.projects(session), {
      projectId: row.projectId,
    });
    if (!binding && root !== row.root) throw new Problem(503, "workspace_changed");
    const threadId = ThreadId.make(row.threadId);
    const loop = Effect.gen(function* () {
      const t3 = yield* client;
      let verified = false;
      while (!signal.aborted) {
        const p = yield* t3[rpc.getThreadProjection]({
          threadId,
          fields: binding && !binding.needsHistory() ? ["runs", "runtimeRequests"]
            : ["runs", "runtimeRequests", "turnItems"],
        }).pipe(Effect.timeout("10 seconds"));
        if (signal.aborted) return;
        if (p.thread.id !== threadId || p.thread.projectId !== row.projectId)
          throw new Problem(503, "thread_mismatch");
        if (binding && !p.thread.archivedAt && !p.thread.deletedAt) {
          const server = binding.server;
          if (!binding.connected()) return;
          if ((p.thread.worktreePath ? canonical(p.thread.worktreePath) : root) !== row.root)
            throw new Problem(409, "thread_unavailable");
          const previous = p.thread.toolOverrides;
          if (previous?.mcpServers?.[server] !== true) {
            if (verified || binding.ready) throw new Problem(409, "binding_disabled");
            // T3 cannot replace a provider's tool set until its current work ends.
            if (busy(p)) {
              yield* Effect.sleep(1000);
              continue;
            }
            yield* t3[rpc.dispatchCommand]({
              type: "thread.tool-overrides.set", threadId,
              commandId: CommandId.make("attach:" + row.id),
              toolOverrides: { ...previous, mcpServers: { ...previous?.mcpServers, [server]: true } },
            }).pipe(Effect.timeout("10 seconds"));
            continue;
          }
          if (!verified) {
            const tools = yield* t3[WS_METHODS.toolsList]({ threadId }).pipe(Effect.timeout("10 seconds"));
            if (!tools.mcpServers.some(s => s.name === server && s.enabled &&
                !s.settingsEnabled && fingerprint(s) === binding.signature))
              throw new Problem(503, "gate_mcp_unavailable");
            if (!binding.connected()) return;
            binding.activate();
            verified = true;
          }
        }
        const action = step(p);
        if (action === null) return;
        if (typeof action === "number") {
          yield* Effect.sleep(action);
          continue;
        }
        yield* t3[rpc.dispatchCommand](action).pipe(
          Effect.timeout("15 seconds"),
        );
        if (!signal.aborted) accepted(action);
        if (action.type === "thread.auto-settle") return;
      }
    });
    try {
      await Effect.runPromise(
        loop.pipe(Effect.provide(await this.transport(session)), Effect.scoped),
        { signal },
      );
    } catch (err) {
      if (await this.missingThread(err, session, threadId)) throw new Problem(404, "thread_deleted");
      throw err;
    }
  }

  async follow(
    row: Run,
    sending: (continuation?: boolean) => void,
    emit: (obs: Observation) => void,
    signal: AbortSignal,
  ) {
    const session = await this.connect(row.environmentId, signal);
    const threadId = ThreadId.make(row.threadId);
    // Persist the chosen launch protocol across config changes and lost replies.
    const stored = row.command ? JSON.parse(row.command) : null;
    const legacyMcp = stored?.gateMcp === true;
    const mcp = legacyMcp || stored?.gateMcp === "thread.create";
    const serverName: string = stored?.gateMcpServer ?? "gate";
    let launch = !row.createdAt;
    if (launch && row.attempts > 0) {
      // A failed RPC alone cannot distinguish a lost reply from a missing thread.
      // Only an explicit thread_not_found permits re-sending the stored command.
      const snapshot = await this.request(
        "/api/orchestration/threads/" + threadId + "/bounded",
        signal,
        session.token,
      );
      launch = snapshot === null;
    }
    if (launch || mcp) {
      if (
        launch &&
        (!row.command ||
          row.attempts >= row.maxAttempts ||
          Date.now() >= row.deadline)
      )
        throw new Problem(503, "delivery_exhausted");
      const { root } = resolveProject(await this.projects(session), {
        projectId: row.projectId,
      });
      if (root !== row.root) throw new Problem(503, "workspace_changed");
    }
    const protocol = await this.transport(session);
    const track = Effect.gen(function* () {
      const t3 = yield* client;
      let current: OrchestrationV2Run | undefined;
      const pending = new Set<string>();
      const nodes = new Set<string>();
      const observe = (p: OrchestrationV2ThreadProjection) => {
        if (p.thread.id !== threadId || p.thread.projectId !== row.projectId)
          throw new Problem(503, "thread_mismatch");
        current = p.runs.find((r) => r.userMessageId === row.messageId);
        if (row.t3RunId && current?.id !== row.t3RunId)
          throw new Problem(503, "run_mismatch");
        pending.clear();
        nodes.clear();
        if (current) {
          for (const n of p.nodes) if (n.runId === current.id) nodes.add(n.id);
          for (const req of p.runtimeRequests)
            if (req.status === "pending" && nodes.has(req.nodeId))
              pending.add(req.id);
        }
      };
      const report = () => {
        const observation: Observation = current
          ? runState(current, pending.size > 0)
          : { status: "created", created: true };
        emit(observation);
        return terminal(observation.status);
      };
      const snapshot = () =>
        t3[rpc.getThreadProjection]({
          threadId,
          fields: ["runs", "nodes", "runtimeRequests"],
        }).pipe(Effect.timeout("10 seconds"));
      if (launch || mcp) {
        const cmd = decodeLaunch(stored);
        if (
          cmd.threadId !== row.threadId ||
          cmd.initialMessage?.messageId !== row.messageId ||
          cmd.projectId !== row.projectId ||
          cmd.commandId !== row.commandId
        )
          throw new Problem(503, "command_mismatch");
        if (mcp) {
          // Keep the prompt in the journal until T3 confirms the first run.
          if (launch) {
            sending();
            if (legacyMcp) {
              const { initialMessage: _first, ...empty } = cmd;
              yield* t3[rpc.launchThread](empty).pipe(
                Effect.timeout("20 seconds"),
              );
            } else {
              yield* t3[rpc.dispatchCommand]({
                type: "thread.create",
                commandId: cmd.commandId,
                threadId,
                projectId: cmd.projectId,
                createdBy: "user",
                creationSource: "server",
                title: cmd.title,
                modelSelection: cmd.modelSelection,
                runtimeMode: cmd.runtimeMode,
                interactionMode: cmd.interactionMode,
                branch: null,
                worktreePath: null,
                toolOverrides: { mcpServers: { [serverName]: true } },
              }).pipe(Effect.timeout("20 seconds"));
            }
          }
          let p = yield* snapshot();
          observe(p);
          if (!current) {
            if (
              p.runs.length ||
              p.thread.runtimeMode !== cmd.runtimeMode ||
              p.thread.worktreePath
            )
              throw new Problem(503, "gate_mcp_thread_changed");
            if (
              Date.now() >= row.deadline ||
              (!launch && row.attempts >= row.maxAttempts)
            )
              throw new Problem(503, "delivery_exhausted");
            if (p.thread.toolOverrides?.mcpServers?.[serverName] !== true) {
              const previous = p.thread.toolOverrides;
              if (previous?.mcpServers?.[serverName] === false)
                throw new Problem(503, "gate_mcp_disabled");
              // Only an old two-step launch can legitimately lack the switch.
              if (!legacyMcp) throw new Problem(503, "gate_mcp_thread_changed");
              yield* t3[rpc.dispatchCommand]({
                type: "thread.tool-overrides.set",
                threadId,
                commandId: CommandId.make("gate-tools:" + row.commandId),
                toolOverrides: {
                  ...previous,
                  mcpServers: { ...previous?.mcpServers, [serverName]: true },
                },
              }).pipe(Effect.timeout("10 seconds"));
              p = yield* snapshot();
              observe(p);
              if (
                p.runs.length ||
                p.thread.toolOverrides?.mcpServers?.[serverName] !== true
              )
                throw new Problem(503, "gate_mcp_thread_changed");
            }
            const tools = yield* t3[WS_METHODS.toolsList]({ threadId }).pipe(
              Effect.timeout("10 seconds"),
            );
            if (
              !tools.mcpServers.some(
                (s) => s.name === serverName && s.enabled && !s.settingsEnabled &&
                  (!stored.gateMcpFingerprint || fingerprint(s) === stored.gateMcpFingerprint),
              )
            )
              throw new Problem(503, "gate_mcp_unavailable");
            if (Date.now() >= row.deadline)
              throw new Problem(503, "delivery_exhausted");
            // Recheck access after MCP setup without counting a second transmission.
            sending(launch);
            yield* t3[rpc.dispatchCommand]({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "server",
              threadId,
              commandId: CommandId.make("gate-start:" + row.commandId),
              messageId: MessageId.make(row.messageId),
              text: cmd.initialMessage.text,
              attachments: cmd.initialMessage.attachments,
              dispatchMode: { type: "start_immediately" },
            }).pipe(Effect.timeout("15 seconds"));
            observe(yield* snapshot());
            if (!current) throw new Problem(503, "gate_start_unconfirmed");
          }
        } else {
          if (Date.now() >= row.deadline)
            throw new Problem(503, "delivery_exhausted");
          sending();
          const result = yield* t3[rpc.launchThread](cmd).pipe(
            Effect.timeout(
              Math.max(1, Math.min(20000, row.deadline - Date.now())),
            ),
          );
          observe(result.projection);
        }
      } else observe(yield* snapshot());
      if (report()) return;
      // Subscribe with a fresh snapshot, covering transitions since launch or reconnection.
      yield* t3[rpc.subscribeThread]({
        threadId,
        acceptBoundedSnapshot: true,
      }).pipe(
        Stream.takeUntil((item) => {
          if (item.kind === "snapshot") observe(item.projection);
          else if (item.kind === "event") {
            const e = item.event;
            if (
              (e.type === "run.updated" || e.type === "run.created") &&
              e.payload.userMessageId === row.messageId
            ) {
              if (current && current.id !== e.payload.id) return false;
              current = e.payload;
            } else if (
              e.type === "node.updated" &&
              current &&
              e.payload.runId === current.id
            ) {
              nodes.add(e.payload.id);
              return false;
            } else if (
              e.type === "runtime-request.updated" &&
              nodes.has(e.payload.nodeId)
            ) {
              if (e.payload.status === "pending") pending.add(e.payload.id);
              else pending.delete(e.payload.id);
            } else return false;
          } else return false;
          return report();
        }),
        Stream.runDrain,
      );
    });
    try {
      await Effect.runPromise(
        track.pipe(Effect.provide(protocol), Effect.scoped),
        { signal },
      );
    } catch (err) {
      if (row.createdAt && await this.missingThread(err, session, threadId))
        throw new Problem(404, "thread_deleted");
      throw err;
    }
  }
}
