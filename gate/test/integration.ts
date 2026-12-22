import { WebSocket } from "ws";
// Real server and artifact, private HOME, no user settings or network provider.
import { CommandId, MessageId } from "@t3tools/contracts";
import { request } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { loadConfig } from "../src/config.ts";
import { T3 } from "../src/t3.ts";
import { controls } from "../src/controls.ts";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function freePort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const addr = socket.address();
  assert(addr && typeof addr !== "string");
  socket.close();
  await once(socket, "close");
  return addr.port;
}
async function stop(child?: ChildProcess, hard = false) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill(hard ? "SIGKILL" : "SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
}
async function eventually<T>(
  label: string,
  read: () => Promise<T | undefined>,
  ms = 45000,
): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(150);
  }
  throw Error("Timed out: " + label);
}

test("standalone Gate against an isolated T3 Server", { timeout: 240000 }, async (t) => {
  const pool = process.env.GATE_TEST_VIRTUAL === "1";
  const tmp = mkdtempSync(join(tmpdir(), "gate-rpc-"));
  const cwd = join(tmp, "workspace");
  const data = join(tmp, "t3");
  const server = resolve(process.env.T3_SOURCE ?? process.env.T3_CLIENT_SOURCE ?? "../../t3code", "apps/server");
  const t3Executable = process.env.T3_TEST_BINARY ? resolve(process.env.T3_TEST_BINARY) : process.execPath;
  const t3Args = process.env.T3_TEST_BINARY ? [] : [join(server, "src/bin.ts")];
  const env = {
    PATH: process.env.PATH,
    HOME: join(tmp, "home"),
    T3CODE_HOME: data,
    VITE_DEV_SERVER_URL: "http://127.0.0.1:1",
    T3CODE_LOG_WS_EVENTS: "false",
  };
  let t3: ChildProcess | undefined, gate: ChildProcess | undefined;
  let verified = false;
  t.after(async () => {
    await stop(gate);
    await stop(t3);
    if (!verified) {
      try {
        const folder = join(tmp, "state/gate-events");
        for (const name of readdirSync(folder)) {
          for (const line of readFileSync(join(folder,name),"utf8").trim().split("\n").slice(-24)) {
            const {event,id,reason,issue} = JSON.parse(line);
            t.diagnostic([event,id,reason,issue].filter(Boolean).join(" "));
          }
        }
      } catch { /* Gate may not have started yet. */ }
    }
    rmSync(tmp, { recursive: true, force: true });
  });
  const decisions: string[] = [];
  const resolverPort = await freePort();
  if (pool) {
    // Replay has no subscription, so only the test HTTP fixture may select it.
    const http = await import("node:http");
    const stub = http
      .createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const payload = JSON.parse(raw);
        assert.equal(payload.version, 3);
        if (payload.trigger === "onSelect") {
          decisions.push(payload.commandId ?? payload.requestId);
          assert.equal(payload.selection.virtual.instanceId, "T3__AUTO__POOL__GATEPROBE__");
        }
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify(
            payload.trigger === "onSelect"
              ? { action: "switch", selection: { instanceId: "devReplay", model: "multi-turn" } }
              : { action: "keep" },
          ),
        );
      })
      .listen(resolverPort, "127.0.0.1");
    t.after(() => {
      stub.close();
      stub.closeAllConnections();
    });
    await once(stub, "listening");
  }
  mkdirSync(cwd);
  mkdirSync(env.HOME);
  mkdirSync(join(data, "userdata"), { recursive: true });
  writeFileSync(
    join(data, "userdata/settings.json"),
    JSON.stringify({
      defaultModelSelection: { instanceId: "devReplay", model: "multi-turn" },
      defaultRuntimeMode: "approval-required",
      // Release servers don't ship the development Replay script. Register
      // the same local ACP fixture inside this test's temporary home.
      ...((process.env.T3_TEST_BINARY || pool) && { providerInstances: {
        devReplay: { driver: "acpRegistry", displayName: "Replay (test)",
          config: { source: "local", commandPath: process.execPath,
            commandArgs: [join(server, "scripts/dev-replay-agent.ts")],
            customModels: ["multi-turn", "showcase"] } },
      } }),
      // Disabled fixture in the test's private T3 home. Replay never spawns it.
      mcpServers: {
        relay: {
          enabled: false,
          command: process.execPath,
          args: [join(tmp, "gate.mjs"), "mcp", join(tmp, "state/gate-agent.sock")],
        },
        gate: {
          enabled: false,
          command: process.execPath,
          args: [join(tmp, "gate.mjs"), "mcp", join(tmp, "state/gate-agent.sock")],
        },
      },
      ...(pool && {
        modelResolver: {
          url: "http://127.0.0.1:" + resolverPort + "/v1/resolve",
        },
      }),
    }),
  );
  copyFileSync("dist/gate.mjs", join(tmp, "gate.mjs"));
  const port = await freePort();
  const t3Origin = "http://127.0.0.1:" + port;
  const gatePort = await freePort();
  const origin = "http://127.0.0.1:" + gatePort;
  const cli = (args: string[]) =>
    execFileSync(process.execPath, args, { cwd: tmp, env, encoding: "utf8", timeout: 35000 });
  async function startT3() {
    t3 = spawn(
      t3Executable,
      [...t3Args, "start", "--no-browser", "--host", "127.0.0.1", "--port", String(port), cwd],
      { cwd: tmp, env, stdio: "ignore" },
    );
    await eventually("T3 server startup", async () => {
      assert.equal(t3!.exitCode, null);
      return await fetch(t3Origin + "/.well-known/t3/environment").then(
        (r) => r.ok || undefined,
        () => undefined,
      );
    });
  }
  function issue() {
    const token = execFileSync(t3Executable, [
      ...t3Args,
      "auth",
      "session",
      "issue",
      "--token-only",
      "--ttl",
      "10m",
      "--scope",
      "orchestration:read",
      "--scope",
      "orchestration:operate",
    ], { cwd: tmp, env, encoding: "utf8", timeout: 35000 }).trim();
    writeFileSync(join(tmp, "session"), token, { mode: 0o600 });
  }
  await startT3();
  issue();
  cli(["gate.mjs", "keygen", "grant"]);
  const key = readFileSync(join(tmp, "grant"), "utf8").trim();
  const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
  const config = {
    listen: { port: gatePort },
    adminSocket: "state/admin.sock",
    t3: { origin: t3Origin, tokenFile: "session" },
    profiles: {
      chat: { autoSettle: true, workspace: cwd, prompt: "Session test", mode: "session" },
      bridge: {
        autoSettle: true, workspace: cwd, prompt: "MCP test", mode: "session", session: { mcp: true },
      },
      simple: { autoSettle: true, workspace: cwd, prompt: "Run the first test" },
      review: { autoSettle: true, attentionMcp: true, workspace: cwd, prompt: "Review a repair" },
      approve: {
        autoSettle: true,
        workspace: cwd,
        prompt: "Replay the approval",
        model: { instanceId: "devReplay", model: "showcase" },
        runtimeMode: "approval-required",
        concurrency: { key: "exclusive", onConflict: "reuse" },
      },
    },
    grants: { tester: { keyFile: "grant", profiles: ["simple", "review", "approve", "chat", "bridge"] } },
  };
  const write = () => writeFileSync(join(tmp, "config.yaml"), JSON.stringify(config));
  write();
  assert.match(cli(["gate.mjs", "doctor"]), /simple .*devReplay multi-turn approval-required/);
  async function startGate() {
    gate = spawn(process.execPath, ["gate.mjs", "serve"], {
      cwd: tmp,
      env,
      stdio: ["ignore", "ignore", "inherit"],
    });
    await eventually("Gate startup", async () => {
      assert.equal(gate!.exitCode, null);
      const r = await fetch(origin + "/health").catch(() => undefined);
      if (!r) return;
      assert.equal(r.status, 200, await r.text());
      return true;
    });
  }
  async function post(profile: string, id: string, query = "wait=started&timeout=20") {
    const r = await fetch(origin + "/v1/spawn/" + profile + "?" + query, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": id },
      body: "{}",
    });
    const row = await r.json();
    assert.ok([200, 202].includes(r.status), JSON.stringify(row));
    return row;
  }
  async function get(id: string) {
    const response = await fetch(origin + "/v1/runs/" + id, { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function status(id: string, ...expected: string[]) {
    return eventually("expected " + expected.join("/"), async () => {
      const r = await get(id);
      if (expected.includes(r.status)) return r;
      assert(!["failed", "interrupted"].includes(r.status), JSON.stringify(r));
    });
  }

  // Freeze the durable journal at either side of the RPC boundary. In the
  // second case T3 has the thread but the supervisor never stored its reply.
  const settings = loadConfig(join(tmp, "config.yaml"));
  const transport = new T3(settings.t3);
  const journal = new Store(settings.database);
  const grant = settings.authorize(headers.Authorization);
  const simple = settings.profiles.simple!;
  // Exercise the direct RPC path only against a fork with 0009 installed.
  if (pool) simple.model = { instanceId: "T3__AUTO__POOL__GATEPROBE__", model: "auto" };
  const recovered = [];
  const bridges = [];
  const protectedRuns = new Map<string, string>();
  try {
    for (const phase of ["before", "after", ...(pool ? [] : ["pinned", "continued", "attention"])]) {
      const signal = AbortSignal.timeout(30000);
      const profile = phase === "attention" ? "review" : "simple";
      const launch = settings.profiles[profile]!;
      const { cmd, env, root } = await transport.prepare(
        launch,
        { title: phase, prompt: phase },
        undefined,
        signal,
      );
      const { run } = journal.reserve(
        { grant, key: phase, profile, fingerprint: phase },
        launch,
        null,
        env,
        root,
        cmd,
      );
      recovered.push(run);
      if (phase === "before") journal.sending(run.id);
      else {
        await transport.follow(
          run,
          continuation => { if (!continuation) journal.sending(run.id); },
          (obs) => {
            if (["pinned", "continued", "attention"].includes(phase) && obs.status === "completed")
              journal.record(run.id, obs);
          },
          signal,
        );
        if (["pinned", "continued", "attention"].includes(phase)) {
          // T3 has completed the run and Gate has saved it. Change the thread
          // before the next Gate process picks up the pending settlement.
          protectedRuns.set(run.id,run.threadId);
          let sent=false;
          await transport.interact(run, signal, (p) => {
            if (sent) return null;
            const commandId=CommandId.make(randomUUID());
            const threadId=p.thread.id;
            if (phase === "attention") {
              assert.equal(p.thread.toolOverrides?.mcpServers?.gate, true);
              return { type:"thread.tag.set", threadId, commandId, tag:"gate:attention", tagged:true };
            }
            if (phase === "pinned") return { type:"thread.pin", threadId, commandId };
            return { type:"message.dispatch", threadId, commandId,
              messageId: MessageId.make(randomUUID()), text:"manual follow-up",
              createdBy:"user", creationSource:"web", attachments:[],
              dispatchMode:{type:"start_immediately"} };
          }, () => {sent=true;});
        }
        if (pool) {
          const seen = new Set<string>();
          await transport.follow(
            run,
            () => {},
            (obs) => {
              if (obs.runId) seen.add(obs.runId);
            },
            signal,
          );
          const response = await fetch(
            t3Origin + "/api/orchestration/threads/" + run.threadId + "/bounded",
            {
              headers: {
                Authorization: "Bearer " + readFileSync(join(tmp, "session"), "utf8").trim(),
                "x-t3-orchestration-protocol": "2",
              },
            },
          );
          const { projection } = await response.json();
          assert.equal(projection.runs.length, 1);
          assert(seen.has(projection.runs[0].id));
          assert.equal(projection.runs[0].providerInstanceId, "devReplay");
          assert.equal(projection.runs[0].modelSelection.model, "multi-turn");
          assert.equal(decisions.length, 1);
          t.diagnostic("Virtual RPC pool selected devReplay and replayed one Run");
        }
      }
    }
    // Simulate a stop between creating the thread and dispatching the prompt.
    // Both the new command and a pre-upgrade journal must survive the restart.
    const bridge = settings.profiles.bridge!;
    for (const legacy of [false, true]) {
      const key = legacy ? "legacy-mcp" : "direct-mcp";
      const signal = AbortSignal.timeout(30000);
      const { cmd, env, root } = await transport.prepare(
        { ...bridge, model: simple.model }, { title: key, prompt: key }, undefined, signal,
      );
      assert.equal(cmd.gateMcp, "thread.create");
      if (legacy) cmd.gateMcp = true;
      const { run } = journal.reserve(
        { grant, key, profile: "bridge", fingerprint: key }, bridge, null, env, root, cmd,
      );
      bridges.push(run);
      const selections = decisions.length;
      await assert.rejects(transport.follow(run, (continuation) => {
        if (continuation) throw Error("stop before first message");
        journal.sending(run.id);
      }, () => assert.fail("unexpected run"), signal), /stop before first message/);
      await transport.interact(run, signal, (p) => {
        assert.equal(p.thread.creationSource, legacy ? "web" : "server");
        assert.deepEqual(p.thread.toolOverrides?.mcpServers, { gate: true });
        assert.equal(p.thread.modelSelection.instanceId, "devReplay");
        assert.equal(p.runs.length, 0);
        return null;
      }, () => assert.fail());
      assert.equal(decisions.length, selections + Number(pool));
    }
  } finally {
    journal.close();
  }
  await startGate();
  for (const run of recovered) {
    const row = await status(run.id, "completed");
    assert.equal(row.threadId, run.threadId);
  }
  t.diagnostic("Reconciled missing and already delivered commands from the journal");
  for (const run of bridges) {
    const row = await status(run.id, "completed");
    assert.equal(row.threadId, run.threadId);
    const signal = AbortSignal.timeout(15000);
    await transport.interact(run, signal, (p) => {
      assert.equal(p.runs.length, 1);
      assert.equal(p.runs[0]!.userMessageId, run.messageId);
      assert.equal(p.runs[0]!.providerInstanceId, "devReplay");
      return null;
    }, () => assert.fail());
  }
  if (pool) assert.equal(decisions.length, recovered.length + bridges.length);
  t.diagnostic("Direct and legacy Gate MCP launches resumed once after thread creation");
  if (!pool) {
    const run = bridges[0]!;
    const url = origin + "/v1/sessions/" + run.id;
    const auth = { Authorization: "Bearer " + settings.sessionToken(grant.id,"bridge",run.id) };
    const change = async (type: "thread.snooze" | "thread.unsnooze" | "thread.archive" | "thread.unarchive" | "thread.delete") => {
      let sent = false;
      try {
        await transport.interact(run,AbortSignal.timeout(15000),p=>{
          if (sent) return null;
          const target = { commandId: CommandId.make(randomUUID()), threadId: p.thread.id };
          if (type === "thread.snooze") return { ...target,type,snoozedUntil:new Date(Date.now()+60000).toISOString() };
          if (type === "thread.unsnooze") return { ...target,type,reason:"user" };
          return { ...target,type };
        }, () => { sent=true; });
      } catch (err) {
        if (type !== "thread.delete" || !sent || !(err instanceof Error) || err.message !== "thread_deleted")
          throw err;
      }
      assert.ok(sent);
    };
    const events = async () => (await (await fetch(url + "/events", {headers:auth})).json()).events;
    const refused = async (reason: string) => {
      const response = await fetch(url+"/messages", {method:"POST", body:JSON.stringify("keep private"),
        headers:{ ...headers, ...auth, "Idempotency-Key":reason }});
      assert.equal(response.status,202);
      const receipt = await response.json();
      const rejection = await eventually(reason,async () => (await events()).find((e:any) =>
        e.type === "message.rejected" && e.data.messageId === receipt.messageId),15000);
      assert.deepEqual(rejection.data,{messageId:receipt.messageId,reason,retryable:false});
      assert.ok(!(await events()).some((e:any) => e.type === "message.dispatched"));
    };
    await change("thread.snooze");
    await refused("thread_snoozed");
    await change("thread.unsnooze");
    await change("thread.archive");
    await refused("thread_archived");
    await change("thread.unarchive");
    await transport.interact(run,AbortSignal.timeout(15000),p=>{
      assert.equal(p.runs.length,1);
      return null;
    },()=>assert.fail());
    await change("thread.delete");
    await refused("thread_deleted");
    assert.equal((await (await fetch(url,{headers:auth})).json()).threadDeleted,true);
    t.diagnostic("Snoozed, archived and deleted T3 threads produced final receipts without a new run");
  }
  const sessionPath = join(tmp, "session");
  const valid = readFileSync(sessionPath);
  writeFileSync(sessionPath, "invalidated");
  try {
    const response = await fetch(origin + "/v1/spawn/simple", {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": "one" },
      body: "{}",
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "t3_unauthorized");
  } finally {
    writeFileSync(sessionPath, valid);
  }

  async function settled(threadId: string) {
    const response = await fetch(t3Origin + "/api/orchestration/threads/" + threadId + "/bounded", {
      headers: { Authorization: "Bearer " + valid.toString().trim(), "x-t3-orchestration-protocol": "2" },
    });
    assert.equal(response.status, 200);
    const {projection} = await response.json();
    return projection.thread.settledOverride === "settled";
  }
  for (const [id, threadId] of protectedRuns) {
    const folder = join(tmp, "state/gate-events");
    await eventually("settlement skip",async () => {
      const records=readdirSync(folder).flatMap(file =>
        readFileSync(join(folder,file),"utf8").trim().split("\n").map(line=>JSON.parse(line)));
      return records.find(r=>r.id===id && r.event==="settle.skipped" &&
        ["protected","different_run","attention_required"].includes(r.reason));
    },12000);
    assert.equal(await settled(threadId),false);
  }
  if (!pool) {
    const repair = recovered.find(run => run.profile === "review")!;
    const attention = (name: string, args = {}) => {
      const input = [
        {id:1, method:"tools/list"},
        {id:2, method:"tools/call", params:{ name, arguments:args }},
      ].map(frame => JSON.stringify({jsonrpc:"2.0", ...frame})).join("\n") + "\n";
      const [list, call] = execFileSync(process.execPath, ["gate.mjs","mcp",join(tmp,"state/gate-agent.sock")],
        { cwd:tmp,env:{...env,T3CODE_THREAD_ID:repair.threadId},encoding:"utf8",timeout:20000,input })
        .trim().split("\n").map(line=>JSON.parse(line).result);
      assert.deepEqual(list.tools.map((t:any)=>t.name).sort(),["get_attention","request_attention","resolve_attention"]);
      assert.ok(!call.isError, JSON.stringify(call));
      return JSON.parse(call.content[0].text);
    };
    assert.equal(attention("get_attention").requested,true);
    assert.equal(attention("resolve_attention").requested,false);
    assert.equal(attention("request_attention",{reason:"private repair review"}).requested,true);
    let sent = false;
    await transport.interact(repair,AbortSignal.timeout(15000),p=>{
      assert.ok(p.thread.tags?.includes("gate:attention"));
      assert.equal(p.thread.autoSettleDisabledAt ?? null,null);
      if (sent) return null;
      return {type:"thread.settle",threadId:p.thread.id,commandId:CommandId.make(randomUUID())};
    },()=>{sent=true});
    assert.equal(await settled(repair.threadId),true);
    assert.equal(attention("get_attention").reason,"private repair review");
    assert.equal(attention("resolve_attention").requested,false);
    assert.equal(await settled(repair.threadId),true);
    t.diagnostic("Spawn MCP and native tags protected the repair from Gate auto-settle while allowing manual settle");
  }
  const first = await post("simple", "one");
  assert(first.startedAt && first.threadId, JSON.stringify(first));
  await status(first.id, "completed");
  await eventually("spawn settled", async () => (await settled(first.threadId)) || undefined, 12000);
  assert.equal((await post("simple", "one")).id, first.id);
  t.diagnostic("T3 defaults, first run, completion and idempotent replay verified");
  const bindingAdmin = (input: object) => new Promise<any>((resolve, reject) => {
    const req = request({
      socketPath: join(tmp, config.adminSocket), path: "/admin/v1/bindings",
      method: "POST", headers,
    }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(data)) : reject(Error(data)));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ server: "relay", account: "demo", profile: "bridge", ...input }));
  });
  const target = { threadId: first.threadId, destination: "channel", route: randomUUID(), action: "attach" };
  const threads = await bindingAdmin({action:"threads"});
  assert(threads.some((t: any) => t.threadId === first.threadId));
  const group = await bindingAdmin(target);
  assert.equal((await bindingAdmin(target)).id, group.id);
  await assert.rejects(bindingAdmin({...target,destination:"other"}), /thread_busy/);
  await eventually("T3 adapter tools", async () => (await bindingAdmin({action:"list"}))[0].ready || undefined, 12000);
  const groups = async (account = "demo") => (await fetch(origin + "/v1/sessions/bindings?profile=bridge&server=relay&account="+account,{headers})).json();
  assert.deepEqual(await groups("another"), []);
  const [channel] = await groups();
  const groupUrl = origin + "/v1/sessions/" + group.id;
  const groupHeaders = { ...headers, Authorization: "Bearer " + channel.token, "Idempotency-Key": "relay" };
  const relayMcp = (name = "send_message", args: object = {text:"group response",replyTo:15}) => {
    const input = [
      {id:1,method:"initialize"},{id:2,method:"tools/list"},
      {id:3,method:"tools/call",params:{name,arguments:args}},
    ].map(frame => JSON.stringify({jsonrpc:"2.0", ...frame})).join("\n")+"\n";
    return execFileSync(process.execPath,["--input-type=module","-e",`
      import {serveMcp,z} from "./gate.mjs";
      await serveMcp(process.argv[1],{ name:"relay", instructions:"Example",
        tools:{send_message:{description:"Reply", input:z.object({text:z.string(),replyTo:z.number()}),
          invoke:(data,call)=>call({action:"message",data})}}});
    `,join(tmp,"state/gate-agent.sock")],
      { cwd:tmp, env:{...env,T3CODE_THREAD_ID:first.threadId}, encoding:"utf8", timeout:15000, input })
      .trim().split("\n").map(line => JSON.parse(line).result);
  };
  await stop(gate, true);
  await startGate();
  assert.equal((await groups())[0].id, group.id);
  const intro = relayMcp();
  assert.equal(intro[0].serverInfo.name, "relay");
  assert.deepEqual(intro[1].tools.map((t:any) => t.name), ["send_message", ...Object.keys(controls)]);
  assert.equal(intro[2].isError, undefined);
  const groupEvents = async () => (await (await fetch(groupUrl+"/events",{headers:groupHeaders})).json()).events;
  assert.deepEqual((await groupEvents()).filter((e:any) => e.type === "message").map((e:any) => e.data),
    [{text:"group response",replyTo:15}]);
  const adapterPayload = JSON.stringify({ metadata:{sender:{id:"34",role:"owner"},messageId:"15"}, data:{text:"hello"} });
  const deliver = (auth: string, path = "/adapter-messages") => fetch(groupUrl + path, {
    method: "POST", headers: { ...groupHeaders, Authorization: auth }, body: adapterPayload,
  });
  assert.equal((await deliver(groupHeaders.Authorization)).status, 401);
  assert.equal((await deliver(headers.Authorization)).status, 202);
  assert.equal((await deliver(headers.Authorization)).status, 200);
  assert.equal((await deliver(groupHeaders.Authorization, "/messages")).status, 409);
  const rejected = await eventually("settled binding refused",async () =>
    (await groupEvents()).find((e:any)=>e.type==="message.rejected"),12000);
  assert.equal(rejected.data.reason,"thread_settled");
  assert.equal(rejected.data.sourceMessageId,"15");
  assert.equal(await settled(first.threadId),true);
  const control = (name: keyof typeof controls, args: object = {}) => {
    const call = relayMcp(name,args)[2];
    assert.ok(!call.isError,JSON.stringify(call));
    return JSON.parse(call.content[0].text);
  };
  assert.ok(control("suspend_inbound",{reason:"private suspension"}).suspended);
  assert.ok(control("request_attention",{reason:"private concern"}).requested);
  await assert.rejects(bindingAdmin({action:"policy",id:group.id,account:"other",deliveryPolicy:{allowSettled:true}}),
    /binding_not_found/);
  const policy = await bindingAdmin({action:"policy",id:group.id,deliveryPolicy:{allowSettled:true}});
  assert.deepEqual(policy.deliveryPolicy,{allowSettled:true,allowSnoozed:false});
  await stop(gate, true);
  await startGate();
  assert.equal((await bindingAdmin({action:"list"}))[0].deliveryPolicy.allowSettled,true);
  assert.equal((await deliver(headers.Authorization)).status,200);
  assert.equal(control("get_inbound_status").reason,"private suspension");
  groupHeaders["Idempotency-Key"]="paused";
  assert.equal((await deliver(headers.Authorization)).status,202);
  assert.equal((await groupEvents()).at(-1).data.reason,"inbound_suspended");
  assert.equal(control("resume_inbound").suspended,false);
  assert.equal(control("get_attention").reason,"private concern");
  assert.equal(control("resolve_attention").requested,false);
  assert.doesNotMatch(JSON.stringify(await groupEvents()),/private suspension|private concern/);
  assert.equal(await settled(first.threadId),true);
  groupHeaders["Idempotency-Key"]="after-policy";
  assert.equal((await deliver(headers.Authorization)).status,202);
  await eventually("adapter message to existing T3 thread",async () =>
    (await groupEvents()).find((e:any)=>e.type==="message.dispatched"),12000);
  const delivered = (await groupEvents()).filter((e:any)=>e.type==="message.dispatched");
  assert.equal(delivered.length,1);
  assert.notEqual(delivered[0].data.messageId,rejected.data.messageId);
  await bindingAdmin({action:"disconnect",id:group.id});
  assert.deepEqual(await groups(),[]);
  assert.equal(relayMcp()[2].isError,true);
  await eventually("adapter MCP removed when idle", async () => {
    try { return await bindingAdmin({action:"check",threadId:first.threadId}); }
    catch (err) { if (!String(err).includes("binding_detaching")) throw err; }
  }, 25000);
  t.diagnostic("Existing T3 thread, adapter MCP, recovery, delivery and disconnect verified");
  const sessionResponse = await fetch(origin + "/v1/sessions", {
    method: "POST",
    headers: { ...headers, "Idempotency-Key": "session-test" },
    body: JSON.stringify({ profile: "bridge" }),
  });
  assert.equal(sessionResponse.status, 201);
  const session = await sessionResponse.json();
  const sessionUrl = origin + "/v1/sessions/" + session.sessionId;
  const sessionHeaders = { Authorization: "Bearer " + session.sessionToken };
  const sessionGet = async (path = "") => {
    const r = await fetch(sessionUrl + path, { headers: sessionHeaders });
    assert.equal(r.status, 200);
    return r.json();
  };
  const initial = await status(session.sessionId, "completed");
  await eventually(
    "session idle",
    async () => (await sessionGet()).agentState === "idle" || undefined,
  );
  assert.equal(await settled(initial.threadId), false);
  const agentCli = (...args: string[]) =>
    execFileSync(
      process.execPath,
      ["gate.mjs", "--socket", join(tmp, "state/gate-agent.sock"), ...args],
      {
        cwd: tmp,
        env: { ...env, T3CODE_THREAD_ID: initial.threadId },
        encoding: "utf8",
        timeout: 15000,
      },
    );
  const mcp = (thread: string, args: unknown) => {
    const input = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "message", arguments: args } },
    ].map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame })).join("\n") + "\n";
    const lines = execFileSync(process.execPath,
      ["gate.mjs", "mcp", join(tmp, "state/gate-agent.sock")],
      { cwd: tmp, env: { ...env, T3CODE_THREAD_ID: thread }, encoding: "utf8", timeout: 15000, input }
    ).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(lines.length, 3);
    assert.deepEqual(lines[1].result.tools.map((t: any) => t.name),
      ["send_message", "finish", ...(thread === "unknown" ? [] : Object.keys(controls))]);
    return lines[2];
  };
  const beforeMcp = (await sessionGet()).lastSeq;
  assert.equal(mcp("unknown", {data: "x"}).result.isError, true);
  assert.equal(mcp(initial.threadId, {thread: "other", data: 1}).error.code, -32602);
  assert.equal(mcp(initial.threadId, {}).error.code, -32602);
  assert.equal((await sessionGet()).lastSeq, beforeMcp);
  const mcpData = {nested: [null, false, 0, "hello"]};
  assert.equal(mcp(initial.threadId, {data:mcpData}).result.isError, undefined);
  const messages = await sessionGet("/events?after=" + beforeMcp);
  assert.deepEqual(messages.events.map((e: any) => e.data), [mcpData]);
  const cursor = (await sessionGet()).lastSeq;
  const poll = sessionGet("/events?after=" + cursor + "&wait=12");
  await delay(150);
  agentCli("message", "--type", "status", "public update");
  const page = await poll;
  assert.equal(page.events[0].type, "message");
  assert.deepEqual(page.events[0].data, { type: "status", text: "public update" });
  assert.equal(page.events[0].seq, cursor + 1);
  await stop(gate, true);
  await startGate();
  assert.deepEqual(await sessionGet("/events?after=" + cursor), page);
  agentCli("message", "Hello!");
  const reply = await sessionGet("/events?after=" + page.lastSeq);
  assert.deepEqual(reply.events[0].data, { type: "text", text: "Hello!" });
  const values = [{ nested: [1, false] }, ["a"], null, 0, false, "hello"];
  for (const value of values) agentCli("message", "--json", JSON.stringify(value));
  const raw = await sessionGet("/events?after=" + reply.lastSeq);
  assert.deepEqual(raw.events.map((e: any) => e.data), values);
  assert.throws(() => agentCli("message", "--json", "{"), /invalid_json/);
  const response = await fetch(sessionUrl + "/messages", {
    method: "POST",
    headers: {
      ...sessionHeaders,
      "Content-Type": "application/json",
      "Idempotency-Key": "update-1",
    },
    body: JSON.stringify([{ number: 123 }]),
  });
  assert.equal(response.status, 202);
  const receipt = await response.json();
  await eventually("new T3 turn after session restart", async () => {
    const { events } = await sessionGet("/events?after=" + page.lastSeq);
    const sent = events.find(
      (e: any) => e.type === "message.dispatched" && e.data.messageId === receipt.messageId,
    );
    return (
      (sent && events.some((e: any) => e.seq > sent.seq && e.type === "agent.idle")) || undefined
    );
  });
  assert.equal(await settled(initial.threadId), false);
  agentCli("finish", "success", "public result");
  await eventually(
    "session finished",
    async () => (await sessionGet()).state === "finished" || undefined,
  );
  assert.equal((await sessionGet()).result.summary, "public result");
  assert.equal((await sessionGet("/events")).events.at(-1).type, "session.finished");
  await eventually("session settled", async () => (await settled(initial.threadId)) || undefined, 12000);
  t.diagnostic("Spawn and multi-turn session settlement verified in T3");
  t.diagnostic("Session, CLI, long poll, recovery and subsequent RPC turn verified");
  const invitation = await new Promise<{ token: string }>((resolve, reject) => {
    const req = request({
      socketPath: join(tmp, config.adminSocket), path: "/admin/v1/invitations",
      method: "POST", headers: { "Content-Type": "application/json" },
    }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => res.statusCode === 201 ? resolve(JSON.parse(data)) : reject(Error(data)));
    });
    req.on("error", reject);
    req.end(JSON.stringify({name: "Replay", profile: "chat", limits: {maxDevices: 1, maxLaunches: 1, maxSessionDuration: 120}}));
  });
  const device = {"X-Gate-Device-Key": randomBytes(32).toString("base64url")};
  const activate = () => fetch(origin + "/v1/sessions", {
    method: "POST",
    headers: {...device, Authorization: "Invitation " + invitation.token, "Content-Type": "application/json", "Idempotency-Key": "one"},
    body: JSON.stringify({profile: "chat"}),
  });
  const invited = await (await activate()).json();
  assert.ok(invited.sessionToken);
  const invitedUrl = origin + "/v1/sessions/" + invited.sessionId;
  const auth = {...device, Authorization: "Bearer " + invited.sessionToken};
  await eventually("invited agent idle", async () =>
    (await (await fetch(invitedUrl, {headers: auth})).json()).agentState === "idle" || undefined);
  await stop(gate, true);
  await startGate();
  const repeated = await (await activate()).json();
  assert.equal(repeated.sessionId, invited.sessionId);
  assert.equal(repeated.expiresAt, invited.expiresAt);
  assert.equal(repeated.reused, true);
  assert.equal((await fetch(invitedUrl + "/cancel", {
    method: "POST", headers: {...auth, "Idempotency-Key": "end"},
  })).status, 202);
  await eventually("invited session cancelled", async () =>
    (await (await fetch(invitedUrl, {headers: auth})).json()).state === "cancelled" || undefined);
  t.diagnostic("Invitation and original session credentials survived Gate restart");
  const approval = await post("approve", "two");
  await status(approval.id, "waiting");
  await assert.rejects(transport.bindingTarget(approval.threadId, "relay", undefined, AbortSignal.timeout(15000)), /thread_busy/);
  await assert.rejects(bindingAdmin({action:"check",threadId:approval.threadId}), /thread_busy/);
  assert.deepEqual(await groups(), []);
  assert.equal(await settled(approval.threadId), false);
  assert.equal((await post("approve", "alias")).id, approval.id);
  await stop(gate, true);
  await startGate();
  assert.equal((await post("approve", "two")).threadId, approval.threadId);
  await status(approval.id, "waiting");
  t.diagnostic("pending approval, active reuse and Gate restart verified");
  await stop(t3);
  await status(approval.id, "unknown");
  assert.equal((await post("approve", "two")).threadId, approval.threadId);
  await startT3();
  const restored = await status(approval.id, "waiting", "failed", "interrupted", "completed");
  assert.equal(restored.threadId, approval.threadId);
  assert.equal((await post("approve", "alias")).id, approval.id);
  t.diagnostic("T3 restart, original launch reconciled as " + restored.status);

  await stop(gate);
  const tlsPort = await freePort();
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      "gate.key",
      "-out",
      "gate.pem",
    ],
    { cwd: tmp, stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=test-forge",
      "-keyout",
      "client.key",
      "-out",
      "client.pem",
    ],
    { cwd: tmp, stdio: "ignore" },
  );
  const forge = parse(readFileSync("examples/forge.yaml", "utf8"));
  forge.listen = {
    host: "127.0.0.1",
    port: tlsPort,
    tls: { certFile: "gate.pem", keyFile: "gate.key", clientCaFile: "client.pem" },
  };
  forge.t3 = config.t3;
  forge.grants.forge.keyFile = "grant";
  const profile = forge.profiles["forge-repair"];
  profile.workspace = cwd;
  profile.promptFile = resolve("examples", profile.promptFile);
  writeFileSync(join(tmp, "config.yaml"), JSON.stringify(forge));
  gate = spawn(process.execPath, ["gate.mjs", "serve"], {
    cwd: tmp,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  // Recovered sessions can write audit events before the HTTPS listener is ready.
  let output = "";
  gate.stdout!.on("data", (chunk) => { output += chunk; });
  await eventually("HTTPS Gate startup", async () => {
    assert.equal(gate!.exitCode, null);
    return output.includes("Gate listening 127.0.0.1 " + tlsPort) || undefined;
  }, 15000);
  const gateUrl = "https://127.0.0.1:" + tlsPort;
  const https = await import("node:https");
  await assert.rejects(
    new Promise((resolve, reject) => {
      https
        .get(gateUrl + "/health", { ca: readFileSync(join(tmp, "gate.pem")) }, resolve)
        .on("error", reject);
    }),
    /certificate required|socket hang up|handshake failure/i,
  );
  // Exercise the public API directly, without a separate Forge checkout.
  const payload = JSON.stringify({ parameters: {
    incidentId: randomUUID(), version: "1.0.0-nightly.20261201.1", upstreamSha: "a".repeat(40),
  } });
  async function repair() {
    const req = https.request(gateUrl + "/v1/spawn/forge-repair?wait=started&timeout=20", {
      method: "POST", headers: { ...headers, "Idempotency-Key": "repair" },
      ca: readFileSync(join(tmp,"gate.pem")), cert: readFileSync(join(tmp,"client.pem")),
      key: readFileSync(join(tmp,"client.key")),
    });
    const response = once(req, "response");
    req.end(payload);
    const [res] = await response;
    let data = "";
    for await (const chunk of res) data += chunk;
    assert.equal(res.statusCode, 200, data);
    return JSON.parse(data);
  }
  const firstRepair = await repair();
  assert.ok(firstRepair.startedAt);
  assert.equal((await repair()).id, firstRepair.id);
  await stop(gate);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(tmp, "state/gate.sqlite"), { readOnly: true });
  try {
    assert.deepEqual(
      recovered.map((r) => db.prepare("SELECT attempts FROM runs WHERE id=?").get(r.id)!.attempts),
      pool ? [2, 1] : [2, 1, 1, 1, 1],
    );
    const rows = db.prepare("SELECT * FROM runs WHERE profile='forge-repair'").all();
    assert.equal(rows.length, 1);
    const { readdirSync } = await import("node:fs");
    const eventsDir = join(tmp, "state/gate-events");
    const lines = readdirSync(eventsDir)
      .map((name) => readFileSync(join(eventsDir, name), "utf8"))
      .join("");
    assert(
      !lines.includes(key) &&
        !lines.includes(valid.toString().trim()) &&
        !lines.includes("Run the first test"),
    );
    const events = lines
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((e) => e.id === firstRepair.id);
    assert(events.some((e) => e.event === "spawn.accepted"));
    assert(
      events.some(
        (e) => e.event === "run.started" && e.provider === "devReplay" && e.model === "multi-turn",
      ),
    );
    assert.equal(rows[0]!.id, firstRepair.id);
    assert.equal(rows[0]!.attempts, 1);
    assert.ok(rows[0]!.startedAt && rows[0]!.t3RunId);
  } finally {
    db.close();
  }
  t.diagnostic(
    "HTTPS client certificate and idempotent Replay launch verified",
  );
  // An isolated real T3 server with Replay on the same database throughout.
  // The old binary is optional and is never installed on the live host.
  const compatible = structuredClone(config);
  Reflect.deleteProperty(compatible.profiles.review,"attentionMcp");
  writeFileSync(join(tmp,"config.yaml"), JSON.stringify({...compatible, listen:forge.listen}));
  const credentials = {
    ca:readFileSync(join(tmp,"gate.pem")),cert:readFileSync(join(tmp,"client.pem")),
    key:readFileSync(join(tmp,"client.key")),
  };
  async function launchTLS(binary: string) {
    gate = spawn(process.execPath, [binary,"serve"],{ cwd:tmp,env,stdio:["ignore","pipe","inherit"] });
    let ready=false;
    gate.stdout!.on("data",chunk=>{if(chunk.toString().includes("Gate listening"))ready=true;});
    await eventually("TLS listener",async()=>{
      assert.equal(gate!.exitCode,null);
      return ready || undefined;
    },15000);
  }
  async function stream(credential: string) {
    const ws = new WebSocket("wss://127.0.0.1:"+tlsPort+"/v1/session-ws","gate.session.v1",{
      ...credentials, headers:{ Authorization:"Bearer "+credential }
    });
    await once(ws,"open");
    let seq=0;
    return { ws, async call(op:string, fields:object={}) {
      const id=++seq;
      const reply=once(ws,"message",{signal:AbortSignal.timeout(8000)});
      ws.send(JSON.stringify({op,id,...fields}));
      const frame=JSON.parse((await reply)[0].toString());
      assert.equal(frame.id,id);
      assert.equal(frame.error,undefined);
      return frame.result;
    }};
  }
  await launchTLS("gate.mjs");
  const client=await stream(key);
  const active=await client.call("open",{profile:"chat",key:"rollback-open"});
  await eventually("Replay idle over WSS",async()=> (await client.call("snapshot")).agentState==="idle" || undefined);
  const fields={key:"rollback-message",data:{type:"status",text:"test"}};
  const action=await client.call("message",fields);
  await eventually("Replay delivery over WSS",async()=>{
    const page=await client.call("events",{after:0});
    const sent=page.events.find((e:any)=>e.type==="message.dispatched" && e.data.messageId===action.messageId);
    return sent && page.events.some((e:any)=>e.type==="agent.idle" && e.seq>sent.seq) || undefined;
  });
  const position=await client.call("snapshot");
  const paused=await client.call("pause");
  assert.equal(paused.paused,true);
  await stop(gate);
  if (process.env.GATE_PREVIOUS) {
    copyFileSync(process.env.GATE_PREVIOUS,join(tmp,"before.mjs"));
    await launchTLS("before.mjs");
    const prior = await new Promise<any>((ok,fail)=>{
      https.get(gateUrl+"/v1/sessions/"+active.sessionId,{
        ...credentials,headers:{Authorization:"Bearer "+active.sessionToken}
      },res=>{
        let payload="";
        res.on("data",b=>{payload+=b;});
        res.on("end",()=>ok(JSON.parse(payload)));
      }).on("error",fail);
    });
    assert.equal(prior.sessionId,active.sessionId);
    assert.equal(prior.lastSeq,position.lastSeq);
    assert.equal(prior.state,"open");
    await stop(gate);
    t.diagnostic("Previous Gate read the same open session and cursor over mTLS");
  }
  await launchTLS("gate.mjs");
  const resume=await stream(active.sessionToken);
  const restoredStream=await resume.call("resume",{sessionId:active.sessionId});
  assert.equal(restoredStream.lastSeq,position.lastSeq);
  assert.equal(restoredStream.expiresAt,position.expiresAt);
  assert.deepEqual(await resume.call("message",fields),{messageId:action.messageId,reused:true});
  await resume.call("cancel",{key:"rollback-cancel"});
  await eventually("cancel after upgrade",async()=> (await resume.call("snapshot")).state==="cancelled" || undefined);
  resume.ws.close();
  t.diagnostic("WSS, real Replay follow-up, restart and durable deduplication verified");
  verified = true;
});
