import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket } from "ws";
import { loadConfig } from "../src/config.ts";
import { Gate } from "../src/gate.ts";
import { listenAgent } from "../src/agent.ts";
import { server } from "../src/http.ts";
import { protocol } from "../src/session-socket.ts";
import type { Command } from "../src/store.ts";
import type { T3 } from "../src/t3.ts";

export const secret = () => randomBytes(32).toString("base64url");
const current = { Gate, server, listenAgent, loadConfig };
export type GateModules = typeof current;

export async function fixture(t: TestContext, duration = 3600, v2 = false, initialV1?: GateModules) {
  const root = mkdtempSync(join(tmpdir(), "gate-stream-"));
  const shutdown = new Set<() => Promise<void>>();
  t.after(async () => {
    for (const close of shutdown) await close();
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-keyout", "key", "-out", "cert", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1"], { cwd: root, stdio: "ignore" });
  const cert = readFileSync(join(root, "cert")), key = readFileSync(join(root, "key"));
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
  const settings = {
    listen: { port: 0, tls: { certFile: "cert", keyFile: "key", clientCaFile: "cert" } },
    t3: { origin: "http://localhost", tokenFile: "unused" },
    profiles: { demo: {
      mode: "session", workspace: root, prompt: "test",
      session: { maxDurationSeconds: duration, mcp: { server: "demo", instructions: "test", contract: 1, clientContext: true } },
    }, "inset-v2": {
      mode: "session", workspace: root, prompt: "v2",
      session: { maxDurationSeconds: duration, mcp: { server: "inset", instructions: "test", contract: 2, clientContext: true } },
    } }, grants: {},
  };
  writeFileSync(join(root, "config"), JSON.stringify(settings));
  if (initialV1) writeFileSync(join(root, "v1-config"), JSON.stringify({
    ...settings, profiles: { demo: settings.profiles.demo },
  }));
  const config = loadConfig(join(root, "config"));
  const threads = new Set<string>();
  const owners = new Map<string, string>();
  type Status = "running" | "completed" | "interrupted";
  const witnesses = new Map<string, (status: Status) => void>();
  async function sample(session: string, status: Status = "running") {
    for (let i = 0; i < 120 && !witnesses.has(session); i++) await sleep(20);
    const see = witnesses.get(session);
    assert.ok(see);
    see(status);
  }
  const fake = {
    health: async () => "env",
    prepare: async () => ({
      root, env: "env",
      cmd: { projectId: "p", commandId: randomUUID(), threadId: randomUUID(),
        initialMessage: { messageId: randomUUID() } } as Command,
    }),
    follow: async (row, send, emit) => {
      threads.add(row.threadId);
      owners.set(row.id, row.threadId);
      send();
      emit({ status: "completed", started: true, created: true, runId: "r" });
    },
    interact: async (row, signal, step) => {
      witnesses.set(row.id, status => step({
        thread: {}, runs: [{ id: "r", status, userMessageId: row.messageId }],
        runtimeRequests: [], turnItems: [],
      } as unknown as Parameters<typeof step>[0]));
      if (!signal.aborted) await once(signal, "abort");
      witnesses.delete(row.id);
    },
  } satisfies Pick<T3, "health" | "prepare" | "follow" | "interact">;
  const device = secret();
  const socketPath = join(root, "agent.sock");
  async function start(legacy?: GateModules) {
    const modules = legacy ?? current;
    const cfg = legacy ? legacy.loadConfig(join(root, "v1-config")) : config;
    const gate = new modules.Gate(cfg, fake);
    const app = modules.server(cfg, gate);
    const agent = v2 ? await modules.listenAgent(socketPath, gate.sessions) : undefined;
    if (!v2) {
      app.removeAllListeners("request");
      app.on("request", (_, res) => { res.writeHead(405).end(); assert.fail("HTTP fallback"); });
    }
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const addr = app.address();
    assert(addr && typeof addr !== "string");
    const url = "wss://127.0.0.1:" + addr.port + "/v1/session-ws";
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      agent?.close();
      agent?.closeAllConnections();
      app.closeSessions();
      app.close();
      app.closeAllConnections();
      await gate.close();
    }
    shutdown.add(close);
    const dial = (auth: string, d = device, version: string | string[] = protocol, path = url) =>
      new WebSocket(path, version, { ca: cert, key, cert, headers: { Authorization: auth, "X-Gate-Device-Key": d } });
    async function connect(auth: string, d = device, version = protocol) {
      const ws = dial(auth, d, version);
      await once(ws, "open");
      let id = 0;
      const send = (op: string, fields: object = {}) => {
        const n = ++id;
        const p = new Promise<any>((resolve, reject) => {
          function message(data: Buffer) {
            const frame = JSON.parse(data.toString());
            if (frame.id !== n && frame.id !== 0) return;
            ws.off("message", message);
            ws.off("close", failed);
            resolve(frame);
          }
          function failed() { ws.off("message", message); reject(Error("no receipt")); }
          ws.on("message", message);
          ws.once("close", failed);
        });
        ws.send(JSON.stringify({ id: n, op, ...fields }));
        return p;
      };
      return { ws, send };
    }
    return { connect, dial, gate, close, url, port: addr.port };
  }
  const service = await start(initialV1);
  const issue = (certificate = pin, limits: Record<string, number> = { maxLaunches: 1 }, expiresAt?: string) => service.gate.invitations.issue(config, {
    name: "test", profile: "demo", clientCertSha256: certificate, limits, expiresAt,
  });
  const invitation = issue();
  return { ...service, root, config, socketPath, key, cert, pin, device, start, sample, threads, owners, issue, invitation, auth: "Invitation " + invitation.token,
    attempt: { profile: "demo", key: randomUUID() } };
}
