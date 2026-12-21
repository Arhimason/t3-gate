import type { IncomingMessage, Server } from "node:http";
import { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { Problem, type Config } from "./config.ts";
import type { Gate } from "./gate.ts";
import { supportId } from "./support.ts";

export const protocol = "gate.session.v1";
export const protocolV2 = "gate.session.v2";
const maxBytes = 256 * 1024;
const key = z.string().regex(/^[A-Za-z0-9:_.-]{1,200}$/);
const id = z.int().positive();
const start = { id, key, profile: z.string().min(1).max(80), input: z.unknown().optional() };
const commands = [
  z.strictObject({ ...start, op: z.literal("open") }),
  z.strictObject({ ...start, op: z.literal("lookup") }),
  z.strictObject({ id, op: z.literal("resume"), sessionId: z.uuid() }),
  z.strictObject({ id, op: z.literal("snapshot") }),
  z.strictObject({ id, op: z.literal("events"), after: z.int().nonnegative() }),
  z.strictObject({ id, op: z.literal("context"), data: z.unknown() }),
  z.strictObject({ id, op: z.literal("message"), key, data: z.unknown() }),
  z.strictObject({ id, op: z.literal("finish"), key }),
  z.strictObject({ id, op: z.literal("cancel"), key }),
  z.strictObject({ id, op: z.literal("pause") }),
] as const;
const command = z.discriminatedUnion("op", commands);
const commandV2 = z.discriminatedUnion("op", [
  ...commands,
  z.strictObject({ id, op: z.literal("prepareContext"), slotId: supportId, supportGrantId: supportId }),
  z.strictObject({ id, op: z.literal("clearContext"), supportGrantId: supportId }),
  z.strictObject({ id, op: z.literal("seen"), supportGrantId: supportId, operationId: supportId }),
]);
type Frame = z.infer<typeof commandV2>;

export function peerCredentials(req: IncomingMessage) {
  const device = req.headers["x-gate-device-key"];
  return {
    deviceKey: typeof device === "string" ? device : undefined,
    certificate: req.socket instanceof TLSSocket && req.socket.authorized
      ? req.socket.getPeerCertificate()?.fingerprint256?.replaceAll(":", "").toLowerCase()
      : undefined,
  };
}

// Each stream owns one session. Only a journal read can wait, independently
// of the command receipt and the private context/withdrawal lane.
function serve(ws: WebSocket, req: IncomingMessage, cfg: Config, gate: Gate) {
  const api = gate.sessions;
  const version = ws.protocol === protocolV2 ? 2 : 1;
  const schema = version === 2 ? commandV2 : command;
  const credentials = peerCredentials(req);
  const auth = req.headers.authorization;
  const abort = new AbortController();
  let owner = "", bearer = "", last = 0, deadline = Date.now() + 10000;
  let reading = false, opening = false;
  function release() {
    if (owner) api.releaseSocket(owner);
    owner = "";
    bearer = "";
    abort.abort();
    clearInterval(timer);
  }
  function stop() {
    release();
    ws.terminate();
  }
  function verify() {
    if (!owner || abort.signal.aborted) throw new Problem(401, "unauthorized");
    api.authorize(owner, bearer, credentials);
    const snapshot = api.socketSnapshot(owner);
    if (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now())
      throw new Problem(403, "session_expired");
    return snapshot;
  }
  function send(frame: object) {
    if (abort.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 2 * 1024 * 1024) return stop();
    ws.send(JSON.stringify(frame), (err) => { if (err) stop(); });
  }
  function reject(id: number, err: unknown) {
    if (abort.signal.aborted) return;
    const problem = err instanceof Problem ? err : new Problem(503, "internal_error");
    const { status, message: error } = problem;
    send({ id, status, error });
    if (status === 401 || status === 403 || !owner) {
      release();
      ws.close(1008, "session unavailable");
    }
  }
  const timer = setInterval(() => {
    if (Date.now() >= deadline) return stop();
    if (owner) {
      try { verify(); } catch (err) { reject(0, err); }
    }
  }, 1000).unref();
  ws.once("error", stop);
  ws.once("close", release);

  async function handle(c: Frame) {
    const { id, op } = c;
    if (op === "open" || op === "resume" || op === "lookup") {
      if (owner || opening) throw new Problem(409, "already_bound");
      opening = true;
      let session: string;
      let token: string | undefined, reused = true;
      if (op === "resume") {
        session = c.sessionId;
        api.authorize(session, auth, credentials);
        api.checkVersion(session, version);
        bearer = auth!;
      } else {
        const invitation = /^Invitation (invite:[\w-]{43})$/i.exec(auth ?? "")?.[1];
        const grant = invitation
          ? gate.invitations.authorize(invitation, credentials, undefined)
          : cfg.authorize(auth, c.profile);
        const receipt = op === "lookup"
          ? gate.lookupSession(grant, c.profile, c.key, c.input ?? {}, version)
          : await gate.spawn(grant, c.profile, c.key, c.input ?? {}, "session", version);
        // Admission may commit after a disconnect. Only the next connection
        // with the original attempt key can recover that receipt.
        if (abort.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
        session = receipt.run.id;
        token = api.token(session, credentials);
        bearer = "Bearer " + token;
        reused = receipt.reused;
      }
      const snapshot = api.socketSnapshot(session);
      if (snapshot.expiresAt && Date.parse(snapshot.expiresAt) <= Date.now())
        throw new Problem(403, "session_expired");
      if (op !== "lookup") {
        api.claimSocket(session);
        owner = session;
      }
      const capabilities = ["cursor", "receipts", "lookup", "pause", "context"];
      if (version === 2) capabilities.push("contextV2");
      send({ id, result: { ...snapshot, sessionToken: token, reused, capabilities } });
      if (op === "lookup") {
        release();
        ws.close(1000);
      }
      return;
    }
    const snapshot = verify();
    const ready = snapshot.state === "open" &&
      ["running", "waiting", "idle"].includes(snapshot.agentState);
    if (op === "events") {
      if (reading) throw new Problem(409, "read_pending");
      reading = true;
      try {
        const page = await api.page(owner, c.after, 1, abort.signal);
        if (abort.signal.aborted) return;
        const state = verify();
        send({ id, result: { ...page, state: state.state, agentState: state.agentState } });
      } finally { reading = false; }
    } else if (op === "snapshot") {
      send({ id, result: snapshot });
    } else if (op === "pause") {
      const result = { state: snapshot.state, paused: true };
      send({ id, result });
      release();
      ws.close(1000);
    } else if (op === "prepareContext") {
      send({ id, result: api.support.prepare(owner, c.slotId, c.supportGrantId, ready) });
    } else if (op === "clearContext") {
      send({ id, result: api.support.clear(owner, c.supportGrantId) });
    } else if (op === "seen") {
      send({ id, result: api.support.seen(owner, c.supportGrantId) });
    } else if (op === "context") {
      if (!Object.hasOwn(c, "data")) throw new Problem(400, "invalid_context");
      const result = version === 2 ? api.support.activate(owner, c.data, ready)
        : { active: api.updateContext(owner, c.data) };
      send({ id, result });
    } else {
      if (op === "message" && !Object.hasOwn(c, "data"))
        throw new Problem(400, "invalid_message");
      const result = api.enqueue(owner, c.key, op === "message" ? "messages" : op,
        op === "message" ? c.data : {});
      send({ id, result });
    }
  }
  ws.on("message", (data, binary) => {
    if (abort.signal.aborted) return;
    if (binary) return stop();
    let frame: Frame;
    try {
      frame = schema.parse(JSON.parse(data.toString()));
      if (frame.id <= last) throw Error();
    } catch {
      release();
      ws.close(1008, "invalid frame");
      return;
    }
    last = frame.id;
    deadline = Date.now() + 12000;
    handle(frame).catch((err) => reject(frame.id, err));
  });
}

// This endpoint is for native clients only. The admin socket, plain HTTP
// listeners, browsers and URLs containing query parameters cannot upgrade.
export function attachSessionSocket(app: Server, cfg: Config, gate: Gate) {
  const wss = new WebSocketServer({
    noServer: true, maxPayload: maxBytes, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(protocolV2) ? protocolV2 : protocol,
  });
  app.on("upgrade", (req, socket, head) => {
    if (!(req.socket instanceof TLSSocket) || req.url !== "/v1/session-ws" ||
        req.headers.origin !== undefined || !req.headers.authorization ||
        (req.headers["sec-websocket-protocol"] !== protocol &&
          req.headers["sec-websocket-protocol"] !== protocolV2) || wss.clients.size >= 256) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, req, cfg, gate));
  });
  return () => {
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}
