import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

// Only these short codes may escape to a remote client. Never serialize an RPC error.
export class Problem extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export const agentRequestLimit = 256 * 1024;

export function validMessageType(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z][\w.-]{0,79}$/.test(value);
}

const name = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,79}$/)
  .refine((s) => !Object.hasOwn(Object.prototype, s));
const text = z.string().trim().min(1);
const count = z.int().positive();
export const deliveryPolicy = z.strictObject({
  allowSettled: z.boolean().optional(),
  allowSnoozed: z.boolean().optional(),
});
export type DeliveryPolicy = Required<z.infer<typeof deliveryPolicy>>;
const parameter = z.strictObject({
  type: z.literal("string").default("string"),
  required: z.boolean().default(false),
  pattern: text
    .transform((source) => new RegExp("^(?:" + source + ")$", "u"))
    .optional(),
  enum: z.array(text).min(1).optional(),
  maxLength: count.max(120000).default(4096),
});
const profileSchema = z.strictObject({
  autoSettle: z.boolean().optional(),
  attentionMcp: z.boolean().optional(),
  mode: z.enum(["spawn", "session"]).default("spawn"),
  session: z
    .strictObject({
      mcp: z.union([
        z.boolean(),
        z.strictObject({
          server: name,
          contract: z.literal([1, 2]).optional(),
          clientContext: z.boolean().optional(),
          instructions: text.max(2000),
        }).refine(mcp => mcp.contract !== 2 ||
          (mcp.server === "inset" && mcp.clientContext === true)),
      ]).optional(),
      delivery: z.enum(["steer", "auto", "queue"]).default("steer"),
      deliveryPolicy: deliveryPolicy.optional(),
      maxMessages: count.optional(),
      maxNotifications: count.optional(),
      maxDurationSeconds: count.max(31536000).optional(),
      notify: z.boolean().default(true),
      artifacts: z.strictObject({
        enabled: z.boolean().default(false),
        maxFileSizeMB: count.max(2000).default(50),
        retentionHours: count.max(87600).default(24),
      }).optional(),
    })
    .optional(),
  workspace: text.refine(isAbsolute).optional(),
  projectId: text.optional(),
  title: text.optional(),
  prompt: text.optional(),
  promptFile: text.optional(),
  model: z
    .strictObject({
      instanceId: text,
      model: text,
      options: z.record(text, z.union([text, z.boolean()])).optional(),
    })
    .optional(),
  runtimeMode: z
    .enum(["approval-required", "auto-accept-edits", "auto", "full-access"])
    .optional(),
  interactionMode: z.enum(["default", "plan"]).default("default"),
  input: z
    .strictObject({
      message: z.enum(["disabled", "optional", "required"]).default("disabled"),
      parameters: z.record(name, parameter).default({}),
    })
    .prefault({}),
  concurrency: z
    .strictObject({
      key: text,
      max: count.default(1),
      onConflict: z.enum(["reuse", "reject"]).default("reject"),
    })
    .optional(),
  startup: z
    .strictObject({
      timeoutSeconds: count.max(3600).default(90),
      retries: z.int().min(0).max(10).default(3),
    })
    .prefault({}),
});
const grantSchema = z.strictObject({
  keyFile: text,
  enabled: z.boolean().default(true),
  profiles: z.array(name).min(1),
  limits: z
    .strictObject({
      concurrent: count.optional(),
      launches: count.optional(),
      expiresAt: z.iso.datetime({ offset: true }).optional(),
    })
    .prefault({}),
});
const ownerRoute = z.strictObject({ grant: name, destination: name });
const configSchema = z.strictObject({
  publisher: z.strictObject({
    origin: z.url(), keyFile: text, caFile: text.optional(),
    profiles: z.array(name).min(1),
  }).optional(),
  ownerNotifications: z.strictObject({
    normal: ownerRoute, urgent: ownerRoute,
    maxFileSizeMB: count.max(50).default(50),
  }).optional(),
  listen: z
    .strictObject({
      host: text.default("127.0.0.1"),
      port: z.int().min(0).max(65535).default(9343),
      tls: z
        .strictObject({
          certFile: text,
          keyFile: text,
          clientCaFile: text.optional(),
        })
        .optional(),
    })
    .prefault({}),
  adminSocket: text.optional(),
  database: text.default("state/gate.sqlite"),
  t3: z.strictObject({
    origin: z.url(),
    environmentId: text.optional(),
    tokenFile: text,
  }),
  profiles: z.record(name, profileSchema),
  grants: z.record(name, grantSchema),
});
export type Profile = z.output<typeof profileSchema>;
export type Grant = z.output<typeof grantSchema> & { id: string };
export type Config = ReturnType<typeof loadConfig>;

export function hash(s: string) {
  return createHash("sha256").update(s).digest("hex");
}

const local = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function loadConfig(file: string) {
  const path = (s: string) => resolve(dirname(file), s);
  const data = configSchema.parse(
    parse(readFileSync(file, "utf8"), { maxAliasCount: 0 }),
  );
  const { t3, listen, profiles, grants } = data;
  const origin = new URL(t3.origin);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    origin.username ||
    origin.password ||
    (!local.has(origin.hostname) && origin.protocol !== "https:")
  )
    throw Error("t3.origin requires a bare HTTPS or local HTTP origin");
  if (!listen.tls && !local.has(listen.host))
    throw Error("External listener requires TLS");
  if (listen.tls) {
    listen.tls.certFile = path(listen.tls.certFile);
    listen.tls.keyFile = path(listen.tls.keyFile);
    if (listen.tls.clientCaFile)
      listen.tls.clientCaFile = path(listen.tls.clientCaFile);
  }
  t3.origin = origin.origin;
  t3.tokenFile = path(t3.tokenFile);
  if (!Object.keys(profiles).length) throw Error("No profiles");
  for (const [id, p] of Object.entries(profiles)) {
    if (p.mode === "session") {
      if (p.attentionMcp !== undefined)
        throw Error(id + ": attentionMcp is for spawn profiles, use session.mcp for sessions");
      p.session ??= { delivery: "steer", notify: true };
      if (typeof p.session.mcp === "object" && p.session.mcp.contract === 2 && !p.session.notify)
        throw Error(id + ": inset contract 2 requires public notifications");
      if (p.session.artifacts?.enabled && typeof p.session.mcp === "object" && p.session.mcp.contract === 2)
        throw Error(id + ": artifacts require session v1");
      if (p.concurrency?.onConflict === "reuse")
        throw Error(id + ": sessions require separate admission");
    } else if (p.session)
      throw Error(id + ": session settings require mode session");
    if (!!p.workspace === !!p.projectId)
      throw Error(id + ": specify either workspace or projectId");
    if (p.prompt && p.promptFile)
      throw Error(id + ": choose prompt or promptFile");
    if (p.promptFile)
      p.prompt = readFileSync(path(p.promptFile), "utf8").trim();
    if (!p.prompt && p.input.message !== "required")
      throw Error(id + ": missing initial prompt");
    p.title ??= id;
    for (const template of [p.title, p.prompt, p.concurrency?.key]) {
      if (!template) continue;
      for (const match of template.matchAll(/{{([^{}]*)}}/g)) {
        const key = match[1]!;
        const rule =
          Object.hasOwn(p.input.parameters, key) && p.input.parameters[key];
        if (!rule) throw Error(id + ": undeclared parameter " + key);
        if (template === p.concurrency?.key && !rule.required)
          throw Error(id + ": concurrency key requires mandatory parameters");
      }
    }
  }
  const publisher = data.publisher;
  if (publisher) {
    const url = new URL(publisher.origin);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && local.has(url.hostname))))
      throw Error("publisher requires HTTPS or local HTTP");
    publisher.origin = url.origin;
    publisher.keyFile = path(publisher.keyFile);
    if (publisher.caFile) publisher.caFile = path(publisher.caFile);
    for (const name of publisher.profiles)
      if (!profiles[name]?.session?.artifacts?.enabled) throw Error("Publisher requires session files");
    if (!/^[!-~]{32,512}$/.test(readFileSync(publisher.keyFile,"utf8").trim()))
      throw Error("Invalid publisher key");
    if (publisher.caFile) readFileSync(publisher.caFile);
  }
  const keys = new Map<Grant, Buffer>();
  for (const [id, g] of Object.entries(grants)) {
    for (const profile of g.profiles) {
      if (!Object.hasOwn(profiles, profile))
        throw Error(id + ": unknown profile " + profile);
    }
    if (!g.enabled) continue;
    const key = readFileSync(path(g.keyFile), "utf8").trim();
    if (!/^[!-~]{32,512}$/.test(key)) throw Error(id + ": invalid grant key");
    const digest = Buffer.from(hash(key), "hex");
    if ([...keys.values()].some((d) => d.equals(digest)))
      throw Error("Grant keys must be unique");
    keys.set({ id, ...g }, digest);
  }
  if (data.ownerNotifications) {
    for (const route of [data.ownerNotifications.normal, data.ownerNotifications.urgent])
      if (!grants[route.grant]?.enabled) throw Error("Unknown or disabled owner notification grant");
  }
  function authorize(header: string | undefined, profile?: string): Grant {
    const raw = /^Bearer ([!-~]{32,512})$/i.exec(header ?? "")?.[1];
    if (!raw) throw new Problem(401, "unauthorized");
    const digest = Buffer.from(hash(raw), "hex");
    for (const [grant, expected] of keys) {
      if (!timingSafeEqual(digest, expected)) continue;
      if (
        grant.limits.expiresAt &&
        Date.parse(grant.limits.expiresAt) <= Date.now()
      )
        throw new Problem(403, "grant_expired");
      if (profile && !grant.profiles.includes(profile))
        throw new Problem(403, "profile_forbidden");
      return grant;
    }
    throw new Problem(401, "unauthorized");
  }
  function grantDigest(grantId: string, profile: string, mode: Profile["mode"]) {
    for (const [g, digest] of keys) {
      if (
        g.id === grantId &&
        g.profiles.includes(profile) &&
        profiles[profile]?.mode === mode &&
        (!g.limits.expiresAt || Date.parse(g.limits.expiresAt) > Date.now())
      )
        return digest;
    }
    throw new Problem(403, "grant_revoked");
  }
  function sessionToken(grantId: string, profile: string, id: string) {
    return createHmac("sha256", grantDigest(grantId, profile, "session"))
      .update(JSON.stringify(["session", grantId, profile, id]))
      .digest("base64url");
  }
  return {
    listen,
    t3,
    publisher,
    ownerNotifications: data.ownerNotifications,
    adminSocket: data.adminSocket ? path(data.adminSocket) : undefined,
    database: path(data.database),
    profiles,
    authorize,
    sessionToken,
    checkSpawn(grantId: string, profile: string) {
      grantDigest(grantId, profile, "spawn");
    },
  };
}

const requestSchema = z.strictObject({
  parameters: z.record(name, z.string()).default({}),
  message: z.string().optional(),
});
export function parseInput(body: unknown) {
  const parsed = requestSchema.safeParse(body);
  if (
    !parsed.success ||
    (typeof body === "object" && body && Object.hasOwn(body, "__proto__"))
  )
    throw new Problem(422, "invalid_input");
  const { parameters, message } = parsed.data;
  return {
    parameters: Object.fromEntries(
      Object.entries(parameters).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    ),
    message,
  };
}

export function render(p: Profile, input: ReturnType<typeof parseInput>) {
  const { parameters, message } = input;
  if (message !== undefined && p.input.message === "disabled")
    throw new Problem(422, "message_disabled");
  if (p.input.message === "required" && !message?.trim())
    throw new Problem(422, "message_required");
  for (const key of Object.keys(parameters)) {
    if (!Object.hasOwn(p.input.parameters, key))
      throw new Problem(422, "unknown_parameter");
  }
  for (const [key, rule] of Object.entries(p.input.parameters)) {
    const value = parameters[key];
    if (
      (rule.required && !value?.trim()) ||
      (value !== undefined &&
        (value.length > rule.maxLength ||
          (rule.pattern && !rule.pattern.test(value)) ||
          (rule.enum && !rule.enum.includes(value))))
    )
      throw new Problem(422, "invalid_parameter");
  }
  const expand = (template: string) =>
    template
      .replace(/{{([^{}]*)}}/g, (_, key: string) => parameters[key] ?? "")
      .trim();
  const prompt = [expand(p.prompt ?? ""), message?.trim()]
    .filter(Boolean)
    .join("\n\n");
  const title = expand(p.title!);
  const group = p.concurrency ? expand(p.concurrency.key) : null;
  if (
    !prompt ||
    prompt.length > 120000 ||
    !title ||
    title.length > 200 ||
    /[\r\n]/.test(title) ||
    (group !== null && (!group || group.length > 512))
  )
    throw new Problem(422, "invalid_template_result");
  return { title, prompt, group };
}
