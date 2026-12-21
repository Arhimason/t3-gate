import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import {
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import { Gate } from "../src/gate.ts";
import { listenAdmin, server } from "../src/http.ts";
import type { Command } from "../src/store.ts";
import type { T3 } from "../src/t3.ts";

const secret = () => randomBytes(32).toString("base64url");
const fake = {
  health: async () => "env",
  prepare: async () => ({
    root: "/tmp",
    env: "env",
    cmd: {
      projectId: "p",
      commandId: randomUUID(),
      threadId: randomUUID(),
      initialMessage: { messageId: randomUUID() },
    } as Command,
  }),
  follow: async (_row, send, emit, signal) => {
    send();
    emit({ status: "completed", started: true, created: true, runId: "r" });
  },
  interact: async (_row, signal) => {
    await once(signal, "abort");
  },
} satisfies Pick<T3, "health" | "prepare" | "follow" | "interact">;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "invite-"));
  const path = join(root, "config.yaml");
  writeFileSync(
    path,
    JSON.stringify({
      adminSocket: "admin.sock",
      t3: { origin: "http://localhost", tokenFile: "token" },
      profiles: {
        demo: {
          mode: "session",
          workspace: "/tmp",
          prompt: "test",
          session: { maxDurationSeconds: 3600 },
        },
      },
      grants: {},
    }),
  );
  const config = loadConfig(path);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return config;
}
const spec = { name: "Demo", profile: "demo" };
test("owner socket issues once, recovery after activation expiry survives Gate restart, revoke blocks access", async (t) => {
  const config = fixture(t);
  const socketPath = config.adminSocket!;
  const admin = (method: string, suffix = "", data?: unknown) =>
    new Promise<any>((resolve, reject) => {
      const req = request(
        {
          socketPath,
          path: "/admin/v1/invitations" + suffix,
          method,
          agent: false,
          headers: { "content-type": "application/json" },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => resolve(JSON.parse(body)));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(data));
    });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const key = secret();
  const start = async () => {
    const gate = new Gate(config, fake);
    const local = await listenAdmin(socketPath, config, gate);
    await assert.rejects(
      listenAdmin(socketPath, config, gate),
      /already in use/,
    );
    const app = server(config, gate).listen(0, "127.0.0.1");
    await once(app, "listening");
    const addr = app.address();
    assert.ok(addr && typeof addr !== "string");
    const url = "http://127.0.0.1:" + addr.port;
    const close = async () => {
      app.close();
      app.closeAllConnections();
      local.close();
      local.closeAllConnections();
      await gate.close();
    };
    return { url, close };
  };
  let instance = await start();
  t.after(async () => instance.close());
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.equal(
    (await fetch(instance.url + "/admin/v1/invitations")).status,
    404,
  );
  const packet = await admin("POST", "", {
    ...spec,
    expiresAt: new Date(now + 10000).toISOString(),
    limits: { maxDevices: 1, maxLaunches: 1, maxSessionDuration: 60 },
  });
  assert.ok(packet.token);
  const create = async (device = key, operation = "op") =>
    (
      await fetch(instance.url + "/v1/sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": operation,
          "X-Gate-Device-Key": device,
          Authorization: "Invitation " + packet.token,
        },
        body: JSON.stringify({ profile: "demo", fingerprint: "optional" }),
      })
    ).json() as Promise<any>;
  const first = await create();
  assert.ok(first.sessionToken);
  assert.equal(first.reused, false);
  const read = async (device = key) =>
    fetch(instance.url + "/v1/sessions/" + first.sessionId, {
      headers: {
        Authorization: "Bearer " + first.sessionToken,
        "X-Gate-Device-Key": device,
      },
    });
  assert.equal((await read(secret())).status, 401);
  assert.equal((await create(secret())).error, "key_conflict");
  const info = await admin("GET", "/" + packet.id);
  assert.equal(info.sessions.length, 1);
  assert.equal(info.sessions[0].fingerprint, "optional");
  assert.equal(
    Date.parse(first.expiresAt) - Date.parse(info.sessions[0].acceptedAt),
    60000,
  );
  assert.ok(!JSON.stringify(info).includes(key));
  assert.ok(!JSON.stringify(await admin("GET")).includes(packet.token));
  await instance.close();
  now += 20000;
  instance = await start();
  const retry = await create();
  assert.equal(retry.reused, true);
  assert.equal(retry.sessionId, first.sessionId);
  assert.equal(retry.sessionToken, first.sessionToken);
  assert.equal(retry.expiresAt, first.expiresAt);
  assert.equal((await read()).status, 200);
  assert.equal((await create(key, "second")).error, "invitation_expired");
  await admin("POST", "/" + packet.id + "/revoke");
  assert.equal((await read()).status, 403);
  assert.equal((await create()).error, "invitation_revoked");
});

test("atomic device admission, profile cap, concurrency and total quota", async (t) => {
  const config = fixture(t);
  const gate = new Gate(config, fake);
  t.after(() => gate.close());
  const api = gate.invitations;
  const { token } = api.issue(config, {
    ...spec,
    limits: {
      maxDevices: 1,
      maxLaunchesPerDevice: 1,
      maxSessionDuration: 7200,
    },
  });
  const admit = (token: string, deviceKey: string, key = randomUUID()) =>
    gate.spawn(
      api.authorize(token, { deviceKey }, undefined),
      "demo",
      key,
      {},
      "session",
    );
  const devices = [secret(), secret()];
  const results = await Promise.allSettled(devices.map((d) => admit(token, d)));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const [i, result] of results.entries()) {
    if (result.status === "rejected")
      assert.match(result.reason.message, /device_limit/);
    else {
      await assert.rejects(admit(token, devices[i]!), /device_launch_limit/);
      const { run } = result.value;
      assert.equal(
        Date.parse(gate.sessions.snapshot(run.id).expiresAt!) -
          Date.parse(run.acceptedAt),
        3600000,
      );
    }
  }
  for (const [limit, error] of [
    ["maxConcurrentSessions", /concurrent_limit/],
    ["maxLaunches", /launch_limit/],
  ] as const) {
    const packet = api.issue(config, { ...spec, limits: { [limit]: 1 } });
    await admit(packet.token, secret());
    await assert.rejects(admit(packet.token, secret()), error);
    assert.equal(api.inspect(packet.id).sessions.length, 1);
  }
  const packet = api.issue(config, spec);
  const pending = admit(packet.token, secret());
  api.revoke(packet.id);
  await assert.rejects(pending, /invitation_revoked/);
  assert.equal(api.inspect(packet.id).sessions.length, 0);
});

test("mTLS certificate pin is mandatory on creation and subsequent access", async (t) => {
  const config = fixture(t);
  config.listen.tls = { certFile: "cert", keyFile: "key", clientCaFile: "ca" };
  const gate = new Gate(config, fake);
  t.after(() => gate.close());
  const api = gate.invitations;
  assert.throws(() => api.issue(config, spec), /invalid_certificate_binding/);
  const certificate = "a".repeat(64);
  const { token } = api.issue(config, {
    ...spec,
    clientCertSha256: certificate,
  });
  const deviceKey = secret();
  assert.throws(
    () => api.authorize(token, { deviceKey }, undefined),
    /certificate_mismatch/,
  );
  const access = api.authorize(token, { deviceKey, certificate }, undefined);
  const { run } = await gate.spawn(access, "demo", "op", {}, "session");
  const bearer = "Bearer " + gate.sessions.token(run.id);
  assert.throws(
    () =>
      gate.sessions.authorize(run.id, bearer, {
        deviceKey,
        certificate: "b".repeat(64),
      }),
    /certificate_mismatch/,
  );
  gate.sessions.authorize(run.id, bearer, { deviceKey, certificate });
  t.mock.method(Date, "now", () => Date.parse(run.acceptedAt) + 3600000);
  assert.throws(
    () => gate.sessions.authorize(run.id, bearer, { deviceKey, certificate }),
    /session_expired/,
  );
});

test("HTTPS requires the pinned client even when both certificates are trusted", async (t) => {
  const config = fixture(t);
  const cwd = dirname(config.adminSocket!);
  for (const name of ["gate", "client", "other"])
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=" + name,
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        name + ".key",
        "-out",
        name + ".pem",
      ],
      { cwd, stdio: "ignore" },
    );
  const file = (name: string) => readFileSync(join(cwd, name));
  writeFileSync(
    join(cwd, "ca"),
    Buffer.concat([file("client.pem"), file("other.pem")]),
  );
  config.listen.tls = {
    certFile: join(cwd, "gate.pem"),
    keyFile: join(cwd, "gate.key"),
    clientCaFile: join(cwd, "ca"),
  };
  const gate = new Gate(config, fake);
  const app = server(config, gate).listen(0, "127.0.0.1");
  t.after(async () => {
    app.close();
    app.closeAllConnections();
    await gate.close();
  });
  await once(app, "listening");
  const addr = app.address();
  assert.ok(addr && typeof addr !== "string");
  const { token } = gate.invitations.issue(config, {
    ...spec,
    clientCertSha256: new X509Certificate(file("client.pem")).fingerprint256
      .replaceAll(":", "")
      .toLowerCase(),
  });
  const key = secret();
  const call = (
    name: string,
    s?: { sessionId: string; sessionToken: string },
  ) =>
    new Promise<any>((resolve, reject) => {
      const req = httpsRequest(
        {
          agent: false,
          hostname: "127.0.0.1",
          port: addr.port,
          method: s ? "GET" : "POST",
          path: "/v1/sessions" + (s ? "/" + s.sessionId : ""),
          key: file(name + ".key"),
          cert: file(name + ".pem"),
          ca: file("gate.pem"),
          headers: {
            Authorization: s
              ? "Bearer " + s.sessionToken
              : "Invitation " + token,
            "X-Gate-Device-Key": key,
            "Idempotency-Key": "op",
            "Content-Type": "application/json",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () =>
            resolve({ code: res.statusCode, ...JSON.parse(body) }),
          );
        },
      );
      req.on("error", reject);
      req.end(s ? undefined : JSON.stringify({ profile: "demo" }));
    });
  assert.equal((await call("other")).code, 403);
  const s = await call("client");
  assert.equal(s.code, 201);
  assert.equal((await call("other", s)).code, 403);
  assert.equal((await call("client", s)).code, 200);
});

test("private poll context is bound to an invitation and expires outside the thread and event log", async t => {
  const config = fixture(t);
  const mcp = {server:"inset", contract:1 as const, instructions:"Test.", clientContext:false};
  config.profiles.demo!.session!.mcp = mcp;
  const gate = new Gate(config, fake);
  const app = server(config, gate).listen(0, "127.0.0.1");
  await once(app, "listening");
  t.after(() => { app.close(); app.closeAllConnections(); gate.close(); });
  const addr = app.address();
  assert.ok(addr && typeof addr === "object");
  const { token } = gate.invitations.issue(config, spec);
  const deviceKey = secret();
  const access = gate.invitations.authorize(token, {deviceKey}, undefined);
  const {run} = await gate.spawn(access,"demo","test-context",{},"session");
  const other = await gate.spawn(access,"demo","other-context",{},"session");
  const poll = async (context:unknown, key = deviceKey) =>
    fetch(`http://127.0.0.1:${addr.port}/v1/sessions/${run.id}/events`, {
      method:"POST", headers:{"Content-Type":"application/json",
        Authorization:"Bearer "+gate.sessions.token(run.id), "X-Gate-Device-Key": key},
      body: JSON.stringify({context}),
    });
  const read = (thread = run.threadId) => (gate.sessions.agent(thread,"describe",1) as any).clientContext;
  const context = {value:secret()};
  assert.equal((await poll(context)).status,403);
  mcp.clientContext = true;
  assert.equal((await poll(context, secret())).status,401);
  assert.equal((await poll({data:".".repeat(2048)})).status,422);
  assert.equal((await poll([])).status,422);
  assert.equal(read(), undefined);
  const response = await poll(context);
  assert.equal(response.status,200);
  assert.ok(!(await response.text()).includes(context.value));
  assert.deepEqual(read(),context);
  assert.equal(read(other.run.threadId),undefined);
  assert.ok(!JSON.stringify(gate.sessions.snapshot(run.id)).includes(context.value));
  assert.equal((await poll(null)).status,200);
  assert.equal(read(),undefined);
  await poll(context);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 8001);
  assert.equal(read(),undefined);
  await poll(context);
  gate.sessions.enqueue(run.id, "finish-ctx","finish",{});
  assert.equal(read(),undefined);
});
