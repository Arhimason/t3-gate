// Exercise the actual bundled entrypoint on loopback. Only this test's own
// temporary processes, files, invitations and certificates are involved.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { socketPath } from "../src/agent.ts";
import { protocolV2 } from "../src/session-socket.ts";
import { test } from "node:test";
import {
  ack, activate, checkDatabaseFiles, consent, expectPrivate, hex, open,
  post, resume, setup, subscribe,
} from "./session-v2-fixture.ts";

test("standalone Gate preserves issue, receipt and release through process loss with T3 offline",
  { timeout: 60_000 }, async t => {
    const f = await setup(t);
    const owner = await open(f);
    const grant = await activate(f, owner);
    await f.close();
    const target = { ...f, socketPath: socketPath(f.config.database) };
    const gap = {
      sessionId: owner.sessionId, key: hex(),
      message: { type: "activity.gap", installationId: grant.data.installationId },
    };
    let probes = 0;
    const offline = createServer((req, res) => {
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.url, "/.well-known/t3/environment");
      probes++;
      res.writeHead(503).end();
    }).listen(0, "127.0.0.1");
    await once(offline, "listening");
    const addr = offline.address();
    assert(addr && typeof addr !== "string");
    const isolated = {
      cwd: f.root,
      env: { HOME: f.root, TMPDIR: f.root, PATH: process.env.PATH },
    };
    let processUnderTest: ChildProcess | undefined;
    let output = "";
    async function start() {
      const child = spawn(process.execPath, ["gate.mjs", "serve", "config"], isolated);
      processUnderTest = child;
      const started = Promise.withResolvers<string>();
      const timer = setTimeout(() => started.reject(Error("Gate did not start")), 12_000);
      let log = "";
      child.stdout.setEncoding("utf8").on("data", chunk => {
        output += chunk;
        log += chunk;
        const found = /Gate listening 127\.0\.0\.1 (\d+)\n/.exec(log);
        if (found) started.resolve("wss://127.0.0.1:" + found[1] + "/v1/session-ws");
      });
      child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });
      child.once("error", started.reject);
      child.once("exit", () => started.reject(Error("Gate exited during startup")));
      return started.promise.finally(() => clearTimeout(timer));
    }
    async function stop(signal: "SIGKILL" | "SIGTERM") {
      const child = processUnderTest;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        child.kill(signal);
        const [code, reason] = await closed;
        if (signal === "SIGTERM") assert.equal(code, 0);
        else assert.equal(reason, signal);
      } finally {
        clearTimeout(timer);
        processUnderTest = undefined;
      }
    }

    try {
      const config = JSON.parse(readFileSync(join(f.root, "config"), "utf8"));
      config.t3.origin = "http://127.0.0.1:" + addr.port;
      config.adminSocket = "state/admin.sock";
      writeFileSync(join(f.root, "config"), JSON.stringify(config));
      copyFileSync(join(import.meta.dirname, "../dist/gate.mjs"), join(f.root, "gate.mjs"));
      assert.match(execFileSync(process.execPath, ["gate.mjs", "check", "config"],
        { ...isolated, timeout: 12_000, encoding: "utf8" }), /Configuration OK/);
      await start();
      assert.equal(statSync(target.socketPath).mode & 0o777, 0o600);
      const issued = await subscribe(target, owner);
      assert.deepEqual(issued.clientContext, grant.data);
      const receipt = await post(target, owner.thread, "activity", gap);
      await stop("SIGKILL");

      const url = await start();
      assert.deepEqual(await subscribe(target, owner), issued);
      assert.deepEqual(await post(target, owner.thread, "activity", gap), receipt);
      const client = f.dial(owner.bearer, f.device, protocolV2, url);
      await once(client, "open");
      let id = 0;
      async function send(op: string, args: object) {
        const reply = once(client, "message");
        client.send(JSON.stringify({ id: ++id, op, ...args }));
        const frame = JSON.parse((await reply)[0].toString());
        assert.equal(frame.id, id);
        assert.equal(frame.error, undefined);
        return frame.result;
      }
      assert.equal((await send("resume", { sessionId: owner.sessionId })).agentState, "unknown");
      assert.deepEqual(await send("context", { data: grant.data }), { active: true, revision: issued.revision });
      const pending = subscribe(target, owner, issued.revision);
      assert.deepEqual(await send("clearContext", grant.clear), { active: false, revision: issued.revision + 1 });
      const revoked = await pending;
      assert.equal(revoked.state, "revoked");
      assert.equal(revoked.releasedGrantId, grant.data.supportGrantId);
      client.close();
      await once(client, "close");
      await stop("SIGKILL");
      checkDatabaseFiles(f, [grant.data.nodeId, grant.prepare.slotId]);

      await start();
      assert.deepEqual(await subscribe(target, owner), revoked);
      await stop("SIGTERM");
      assert.ok(probes > 0);
      expectPrivate([owner.invitation.token, owner.snapshot.sessionToken, f.device,
        grant.data.nodeId, grant.data.supportGrantId, grant.prepare.slotId, gap.key], output);
      const recovered = await f.start();
      const live = await resume(recovered, owner);
      const next = consent(grant.prepare.slotId, grant.data.nodeId);
      await f.sample(owner.sessionId);
      assert.equal((await live.send("prepareContext", next.prepare)).result.prepared, false);
      await ack(f, owner, grant);
      assert.equal((await live.send("prepareContext", next.prepare)).result.prepared, true);
      assert.equal(f.threads.size, 1);
      t.diagnostic("2 abrupt stops, 1 graceful stop, 1 thread, 1 activity receipt");
    } finally {
      await stop("SIGKILL");
      offline.close();
      offline.closeAllConnections();
    }
  });
