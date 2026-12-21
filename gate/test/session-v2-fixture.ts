import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { request } from "node:http";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { protocolV2 } from "../src/session-socket.ts";
import { fixture } from "./session-fixture.ts";

export const profile = "inset-v2";
export const timeout = { timeout: 40_000 };
export const hex = () => randomBytes(16).toString("hex");
export const subscription = { server: "inset", contract: 2 };
export const setup = (t: TestContext, duration = 3600) => fixture(t, duration, true);
export type Fixture = Awaited<ReturnType<typeof setup>>;
export type Service = Awaited<ReturnType<Fixture["start"]>>;

export function issue(f: Fixture, limits = { maxLaunches: 1 }) {
  const invitation = f.gate.invitations.issue(f.config, {
    name: "test", profile, clientCertSha256: f.pin, limits,
  });
  return { invitation, auth: "Invitation " + invitation.token, attempt: { profile, key: hex() } };
}

export async function open(f: Fixture, packet = issue(f)) {
  const client = await f.connect(packet.auth, undefined, protocolV2);
  const reply = await client.send("open", packet.attempt);
  assert.equal(reply.error, undefined);
  assert.equal(client.ws.protocol, protocolV2);
  assert.deepEqual(reply.result.capabilities,
    ["cursor", "receipts", "lookup", "pause", "context", "contextV2"]);
  const sessionId: string = reply.result.sessionId;
  const thread = f.owners.get(sessionId)!;
  assert.ok(thread);
  return { ...packet, ...client, sessionId, thread, snapshot: reply.result,
    bearer: "Bearer " + reply.result.sessionToken };
}
export type Owner = Awaited<ReturnType<typeof open>>;

export async function resume(service: Service, owner: Owner) {
  const client = await service.connect(owner.bearer, undefined, protocolV2);
  const response = await client.send("resume", { sessionId: owner.sessionId });
  assert.equal(response.result?.sessionId, owner.sessionId);
  assert.equal(response.result.expiresAt, owner.snapshot.expiresAt);
  return { ...owner, ...client, snapshot: response.result };
}

export function consent(slotId = hex(), nodeId = randomBytes(48).toString("base64").replaceAll("+", "@").replaceAll("/", "$")) {
  const supportGrantId = hex();
  return {
    prepare: { slotId, supportGrantId },
    data: { installationId: hex(), supportGrantId, nodeId, scope: "device", untilMs: Date.now() + 600_000 },
    clear: { supportGrantId },
  };
}

export async function activate(f: Fixture, owner: Owner, grant = consent()) {
  await f.sample(owner.sessionId);
  const prepared = await owner.send("prepareContext", grant.prepare);
  assert.equal(prepared.result?.prepared, true);
  const result = await owner.send("context", { data: grant.data });
  assert.equal(result.result?.active, true);
  return { ...grant, revision: result.result.revision as number };
}

export function post(f: Fixture, thread: string, action: string, data: unknown, extra = {}, signal?: AbortSignal) {
  const req = request({ socketPath: f.socketPath, method: "POST", path: "/", signal, agent: false });
  const response = once(req, "response");
  req.end(JSON.stringify({ thread, action, data, ...extra }));
  return response.then(async ([res]) => {
    let body = "";
    for await (const chunk of res) body += chunk;
    if (res.statusCode !== 200) throw Object.assign(Error(body), { status: res.statusCode });
    return JSON.parse(body);
  });
}
export function subscribe(f: Fixture, owner: Owner, after?: number, signal?: AbortSignal) {
  return post(f, owner.thread, "subscribe", { ...subscription, after }, {}, signal);
}
export function ack(f: Fixture, owner: Owner, grant: ReturnType<typeof consent>) {
  return post(f, owner.thread, "contextClosed", { sessionId: owner.sessionId, ...grant.clear });
}
export function expectPrivate(values: string[], body: unknown) {
  const raw = JSON.stringify(body);
  for (const value of [...values, "supportGrantId", "slotId", "nodeId", "clientContext"])
    assert.equal(raw.includes(value), false, "private binding in a public response");
}
export function checkDatabaseFiles(f: Fixture, privateValues: string[]) {
  const dir = dirname(f.config.database);
  const files = readdirSync(dir).filter(name => name.startsWith(basename(f.config.database)));
  assert.ok(files.length);
  for (const file of files) {
    const path = join(dir, file);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const bytes = readFileSync(path);
    for (const value of privateValues)
      assert.equal(bytes.includes(value), false, "withdrawn binding in SQLite file " + file);
  }
}
