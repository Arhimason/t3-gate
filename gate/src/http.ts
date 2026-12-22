import { adapterMessage } from "./bindings.ts";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { fileInfo } from "./artifacts.ts";
import { listenPrivate } from "./local-socket.ts";
import { attachSessionSocket, peerCredentials } from "./session-socket.ts";
import { readFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTlsServer } from "node:https";
import { deliveryPolicy, Problem, type Config } from "./config.ts";
import { type Gate, problem, reached } from "./gate.ts";
import { publicRun } from "./store.ts";

const maxBytes = 256 * 1024;
async function json(req: IncomingMessage) {
  if (
    req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  )
    throw new Problem(415, "json_required");
  if (Number(req.headers["content-length"]) > maxBytes)
    throw new Problem(413, "body_too_large");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new Problem(413, "body_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    throw new Problem(400, "invalid_json");
  }
}
function send(res: ServerResponse, code: number, body: unknown) {
  if (res.destroyed) return;
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(code === 413 ? { connection: "close" } : {}),
  });
  res.end(JSON.stringify(body) + "\n");
}

export function server(config: Config, gate: Gate) {
  async function route(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(
      req.url ?? "/",
      "http://localhost",
    );
    const expect = req.headers.expect?.toLowerCase() === "100-continue";
    const upload = req.method === "POST" && pathname.endsWith("/artifacts");
    if (expect && !upload) res.writeContinue();
    if (req.method === "GET" && pathname === "/health") {
      try {
        await gate.health();
        send(res, 200, { ready: true });
      } catch (err) {
        send(res, 503, { ready: false, error: problem(err).message });
      }
      return;
    }
    if (pathname === "/v1/sessions" || pathname.startsWith("/v1/sessions/")) {
      const api = gate.sessions;
      if (pathname === "/v1/sessions/bindings" && req.method === "GET") {
        const profile = searchParams.get("profile");
        const server = searchParams.get("server");
        const account = searchParams.get("account");
        if (!profile || !server || !account)
          throw new Problem(400, "invalid_binding_scope");
        const grant = config.authorize(req.headers.authorization, profile);
        return send(res, 200, api.bindings.list(grant, { profile, server, account })
          .map(({ id, route, since }) => ({ id, route, since, token: api.token(id) })));
      }
      if (pathname.startsWith("/v1/sessions/owner/")) {
        const grant = config.authorize(req.headers.authorization);
        const path = pathname.slice("/v1/sessions/owner/".length);
        if (req.method === "GET" && path === "next") return send(res, 200, api.owner.next(grant.id));
        const item = /^([a-f0-9-]{36})\/(sent|failed|[a-f0-9-]{36})$/.exec(path);
        if (!item) throw new Problem(404, "not_found");
        const [, id, part] = item;
        if (req.method === "POST" && (part === "sent" || part === "failed"))
          return send(res, 200, api.owner.complete(grant.id, id!, part));
        if (req.method !== "GET") throw new Problem(404, "not_found");
        const file = api.owner.file(grant.id, id!, part!);
        res.writeHead(200, {
          "content-type": file.mimeType, "content-length": file.size,
          "cache-control": "no-store", "x-content-type-options": "nosniff",
          "content-disposition": "attachment",
        });
        return pipeline(createReadStream(file.path), res);
      }
      const credentials = peerCredentials(req);
      const key = () => {
        const k = req.headers["idempotency-key"];
        if (typeof k !== "string" || !/^[A-Za-z0-9:_.-]{1,200}$/.test(k))
          throw new Problem(400, "invalid_idempotency_key");
        return k;
      };
      if (pathname === "/v1/sessions" && req.method === "POST") {
        const invitation = /^Invitation (invite:[\w-]{43})$/i.exec(
          req.headers.authorization ?? "",
        )?.[1];
        const staticGrant = invitation
          ? undefined
          : config.authorize(req.headers.authorization);
        const body = await json(req);
        if (
          !body ||
          typeof body.profile !== "string" ||
          Object.keys(body).some(
            (k) =>
              !["profile", "input"].includes(k) &&
              !(invitation && k === "fingerprint"),
          )
        )
          throw new Problem(422, "invalid_session");
        const receipt = await gate.spawn(
          staticGrant ??
            gate.invitations.authorize(
              invitation!,
              credentials,
              body.fingerprint,
            ),
          body.profile,
          key(),
          body.input ?? {},
          "session",
        );
        const id = receipt.run.id;
        return send(res, receipt.reused ? 200 : 201, {
          ...api.snapshot(id),
          sessionToken: api.token(id, credentials),
          reused: receipt.reused,
        });
      }
      const match =
        /^\/v1\/sessions\/([a-f0-9-]{36})(?:\/(messages|events|finish|cancel|adapter-messages|artifacts(?:\/([0-9a-f-]{36}))?))?$/.exec(
          pathname,
        );
      if (!match) throw new Problem(404, "not_found");
      const id = match[1]!,
        action = match[2];
      if (req.method === "POST" && action === "adapter-messages") {
        // Never promote author fields from the ordinary session-token API.
        const authorizeAdapter = () => {
          const grant = config.authorize(req.headers.authorization);
          gate.read(grant, id);
          api.checkVersion(id, 1);
        };
        authorizeAdapter();
        const parsed = adapterMessage.safeParse(await json(req));
        if (!parsed.success) throw new Problem(422, "invalid_adapter_message");
        authorizeAdapter();
        api.checkHttpWriter(id);
        const receipt = api.enqueue(id, key(), "messages", parsed.data.data, parsed.data.metadata);
        return send(res, receipt.reused ? 200 : 202, receipt);
      }
      const authorize = () => {
        api.authorize(id, req.headers.authorization, credentials);
        api.checkVersion(id, 1);
      };
      authorize();
      if (req.method === "POST" && action === "artifacts") {
        const name = req.headers["x-file-name"];
        if (typeof name !== "string") throw new Problem(422, "invalid_filename");
        let filename;
        try { filename = decodeURIComponent(name); }
        catch { throw new Problem(422, "invalid_filename"); }
        const info = fileInfo(filename, req.headers["content-type"]);
        const limit = api.fileOptions(id).maxFileSizeMB * 1_000_000;
        res.setHeader("X-Max-File-Bytes", String(limit));
        if (Number(req.headers["content-length"]) > limit) throw new Problem(413, "file_too_large");
        const k = key();
        if (expect) {
          api.checkUpload(id);
          res.writeContinue();
        }
        const result = await api.upload(id, k, info, req.iterator({ destroyOnReturn: false }), authorize);
        return send(res, result.reused ? 200 : 201, result);
      }
      if (req.method === "GET" && match[3]) {
        api.fileOptions(id);
        const file = api.artifacts.find(id, match[3]);
        res.writeHead(200, {
          "content-type": file.mimeType, "content-length": file.size,
          "cache-control": "no-store", "x-content-type-options": "nosniff",
          "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename),
        });
        return pipeline(createReadStream(file.path), res);
      }
      if (req.method === "GET" && !action)
        return send(res, 200, api.snapshot(id));
      if ((req.method === "GET" || req.method === "POST") && action === "events") {
        const after = searchParams.get("after") ?? "0",
          wait = searchParams.get("wait") ?? "0";
        if (
          !/^\d{1,15}$/.test(after) ||
          !/^\d{1,2}$/.test(wait) ||
          Number(wait) > 30 ||
          [...searchParams.keys()].some(
            (k) =>
              !["wait", "after"].includes(k) ||
              searchParams.getAll(k).length > 1,
          )
        )
          throw new Problem(400, "invalid_cursor");
        // Authenticated poll with an optional private, transient context. Never
        // put client state in the URL, the thread, the inbox or the event log.
        let context: unknown;
        if (req.method === "POST") {
          const body = await json(req);
          authorize();
          if (!body || typeof body !== "object" || Object.keys(body).length !== 1 ||
              !Object.hasOwn(body, "context"))
            throw new Problem(400, "invalid_context");
          api.checkHttpWriter(id);
          context = body.context;
        }
        const abort = new AbortController();
        res.once("close", () => abort.abort());
        const page = await api.page(
          id,
          Number(after),
          Number(wait),
          abort.signal,
          context,
        );
        authorize();
        return send(res, 200, page);
      }
      if (
        req.method === "POST" &&
        (action === "messages" || action === "finish" || action === "cancel")
      ) {
        const k = key();
        const data = action === "messages" ? await json(req) : {};
        authorize();
        api.checkHttpWriter(id);
        const receipt = api.enqueue(id, k, action, data);
        return send(res, receipt.reused ? 200 : 202, receipt);
      }
      throw new Problem(404, "not_found");
    }
    const id = /^\/v1\/runs\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
    if (req.method === "GET" && id) {
      const grant = config.authorize(req.headers.authorization);
      return send(res, 200, publicRun(gate.read(grant, id)));
    }
    const profile = /^\/v1\/spawn\/([\w.-]+)$/.exec(pathname)?.[1];
    if (req.method !== "POST" || !profile) throw new Problem(404, "not_found");
    gate.audit.write("spawn.received");
    const grant = config.authorize(req.headers.authorization, profile);
    gate.audit.write("spawn.authorized", { grant: grant.id, profile });
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !/^[A-Za-z0-9:_.-]{1,200}$/.test(key))
      throw new Problem(400, "invalid_idempotency_key");
    const wait = searchParams.get("wait") ?? "started";
    const timeout = searchParams.get("timeout") ?? "30";
    if (
      (wait !== "accepted" && wait !== "created" && wait !== "started") ||
      !/^\d{1,3}$/.test(timeout) ||
      Number(timeout) > 120 ||
      [...searchParams.keys()].some(
        (k) =>
          !["wait", "timeout"].includes(k) || searchParams.getAll(k).length > 1,
      )
    )
      throw new Problem(400, "invalid_wait");
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    const body = await json(req);
    const deadline = Date.now() + Number(timeout) * 1000;
    const receipt = await gate.spawn(grant, profile, key, body);
    const row = await gate.wait(
      receipt.run.id,
      wait,
      deadline - Date.now(),
      abort.signal,
    );
    send(res, reached(row, wait) ? 200 : 202, {
      ...publicRun(row),
      reused: receipt.reused,
    });
  }
  function handle(req: IncomingMessage, res: ServerResponse) {
    route(req, res).catch((err) => {
      if (req.method === "POST")
        gate.audit.write(
          req.url?.startsWith("/v1/sessions")
            ? "session.rejected"
            : "spawn.rejected",
          {
            code: err instanceof Problem ? err.message : "internal_error",
          },
        );
      if (err instanceof Problem) send(res, err.status, { error: err.message });
      else {
        console.error(
          "HTTP request failed",
          err instanceof Error ? err.name : "unknown",
        );
        send(res, 500, { error: "internal_error" });
      }
    });
  }
  const tls = config.listen.tls;
  const app = tls
    ? createTlsServer(
        {
          cert: readFileSync(tls.certFile),
          key: readFileSync(tls.keyFile),
          ...(tls.clientCaFile
            ? {
                ca: readFileSync(tls.clientCaFile),
                requestCert: true,
                rejectUnauthorized: true,
              }
            : {}),
        },
        handle,
      )
    : createServer(handle);
  // Validate file limits and authorization before the adapter streams its body.
  app.on("checkContinue", handle);
  app.requestTimeout = 15000;
  app.headersTimeout = 10000;
  const closeSessions = tls ? attachSessionSocket(app, config, gate) : () => {};
  return Object.assign(app, { closeSessions });
}

// Local administration is authenticated by the filesystem (owner-only socket).
// This handler is never mounted on the client listener.
export async function listenAdmin(path: string, config: Config, gate: Gate) {
  const app = createServer(async (req, res) => {
    try {
      const policy = /^\/admin\/v1\/sessions\/([a-f0-9-]{36})\/delivery-policy$/.exec(req.url ?? "");
      if (policy && req.method === "POST") {
        const patch = deliveryPolicy.safeParse(await json(req));
        if (!patch.success) throw new Problem(422, "invalid_delivery_policy");
        const id = policy[1]!;
        gate.read(config.authorize(req.headers.authorization), id);
        if (gate.sessions.bindings.get(id)) throw new Problem(409, "attached_thread");
        return send(res, 200, { deliveryPolicy: gate.sessions.setPolicy(id, patch.data) });
      }
      if (req.url === "/admin/v1/bindings" && req.method === "POST") {
        const data = await json(req);
        const result = await gate.binding(req.headers.authorization, data).catch(err => { throw problem(err); });
        return send(res, 200, result);
      }
      const api = gate.invitations;
      if (req.url === "/admin/v1/invitations") {
        if (req.method === "GET") return send(res, 200, api.list());
        if (req.method === "POST") {
          const packet = api.issue(config, await json(req));
          gate.audit.write("invitation.issued", {
            id: packet.id,
            profile: packet.profile,
          });
          return send(res, 201, packet);
        }
      }
      const match =
        /^\/admin\/v1\/invitations\/(invite:[a-f0-9-]{36})(\/revoke)?$/.exec(
          req.url ?? "",
        );
      if (match) {
        const id = match[1]!;
        if (req.method === "GET" && !match[2])
          return send(res, 200, api.inspect(id));
        if (req.method === "POST" && match[2]) {
          const info = api.revoke(id);
          gate.audit.write("invitation.revoked", { id });
          return send(res, 200, info);
        }
      }
      throw new Problem(404, "not_found");
    } catch (err) {
      if (err instanceof Problem) send(res, err.status, { error: err.message });
      else send(res, 500, { error: "internal_error" });
    }
  });
  return listenPrivate(app, path, "Admin");
}
