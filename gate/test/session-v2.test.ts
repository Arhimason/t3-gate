import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { protocol, protocolV2 } from "../src/session-socket.ts";
import { secret } from "./session-fixture.ts";
import {
  ack, activate, checkDatabaseFiles, consent, expectPrivate, hex, issue, open,
  post, profile, resume, setup, subscribe, subscription, timeout, type Fixture,
} from "./session-v2-fixture.ts";

async function http(f: Fixture, auth: string, suffix = "", body?: unknown) {
  const req = httpsRequest({
    hostname: "127.0.0.1", port: f.port, path: "/v1/sessions" + suffix,
    method: body ? "POST" : "GET", cert: f.cert, key: f.key, ca: f.cert, agent: false,
    headers: { Authorization: auth, "X-Gate-Device-Key": f.device,
      "Content-Type": "application/json", "Idempotency-Key": hex() },
  });
  const response = once(req, "response");
  req.end(body && JSON.stringify(body));
  const [res] = await response;
  let text = "";
  for await (const chunk of res) text += chunk;
  return JSON.parse(text);
}

test("v2 negotiation rejects the wrong protocol before admission and on recovery", timeout, async t => {
  const f = await setup(t);
  assert.equal(statSync(f.socketPath).mode & 0o777, 0o600);
  const packet = issue(f);
  for (const versions of [[protocol, protocolV2], [protocolV2, protocol]]) {
    const bad = f.dial(packet.auth, f.device, versions);
    await assert.rejects(once(bad, "open"), /400/);
  }
  for (const op of ["open", "lookup"]) {
    const v1 = await f.connect(packet.auth);
    assert.equal((await v1.send(op, packet.attempt)).error, "contract_mismatch");
    const v2 = await f.connect(f.auth, f.device, protocolV2);
    assert.equal((await v2.send(op, f.attempt)).error, "contract_mismatch");
  }
  assert.equal((await http(f, packet.auth, "", { profile })).error, "contract_mismatch");
  assert.equal(f.threads.size, 0);
  assert.equal(f.gate.invitations.inspect(packet.invitation.id).sessions.length, 0);
  assert.equal(f.gate.invitations.inspect(f.invitation.id).sessions.length, 0);
  const owner = await open(f, packet);
  const wrong = await f.connect(owner.bearer);
  assert.equal((await wrong.send("resume", { sessionId: owner.sessionId })).error, "contract_mismatch");
  const foreign = await f.connect(owner.bearer, secret(), protocolV2);
  assert.equal((await foreign.send("resume", { sessionId: owner.sessionId })).error, "unauthorized");
  const busy = await f.connect(owner.bearer, f.device, protocolV2);
  assert.equal((await busy.send("resume", { sessionId: owner.sessionId })).error, "session_busy");
  const wrongDevice = await f.connect(packet.auth, secret(), protocolV2);
  assert.equal((await wrongDevice.send("lookup", packet.attempt)).error, "key_conflict");
  const lookup = await f.connect(packet.auth, f.device, protocolV2);
  assert.equal((await lookup.send("lookup", packet.attempt)).result.sessionId, owner.sessionId);
  assert.equal((await http(f, owner.bearer, "/" + owner.sessionId)).error, "contract_mismatch");
  assert.equal((await http(f, owner.bearer, "/" + owner.sessionId + "/events",
    { context: null })).error, "contract_mismatch");
  for (const version of [1, 2])
    await assert.rejects(post(f, owner.thread, "describe", version), /contract_mismatch/);
  for (const data of [{ server: "demo", contract: 2 }, { ...subscription, contract: 1 },
    { ...subscription, extra: "unsolicited" }, { ...subscription, after: -1 }])
    await assert.rejects(post(f, owner.thread, "subscribe", data), /contract_mismatch/);
  await assert.rejects(post(f, "unknown", "subscribe", subscription), /unknown_thread/);
  await assert.rejects(subscribe(f, owner, 1), /invalid_cursor/);
  const classic = await f.connect(f.auth);
  const legacy = (await classic.send("open", f.attempt)).result;
  const thread = f.owners.get(legacy.sessionId)!;
  await assert.rejects(post(f, thread, "subscribe", subscription), /contract_mismatch/);
  assert.equal((await post(f, thread, "describe", 1)).contract, 1);
  const cross = await f.connect("Bearer " + legacy.sessionToken, f.device, protocolV2);
  assert.equal((await cross.send("resume", { sessionId: legacy.sessionId })).error, "contract_mismatch");
  await owner.send("pause");
  const reopened = await f.connect(packet.auth, f.device, protocolV2);
  assert.equal((await reopened.send("open", packet.attempt)).result.reused, true);
  assert.equal(f.threads.size, 2);
  assert.equal(f.gate.invitations.inspect(packet.invitation.id).sessions.length, 1);
});

test("v2 validates preparation, publishes one immutable private revision, and separates seen", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const { prepare, data, clear } = consent();
  const first = await subscribe(f, owner);
  assert.deepEqual(first, {
    ...subscription, profile, sessionId: owner.sessionId, state: "empty", revision: 0, clientContext: null,
    capabilities: { message: true, expiresAt: owner.snapshot.expiresAt },
  });
  const bind = (value: unknown) => owner.send("context", { data: value });
  assert.equal((await bind(data)).error, "context_not_prepared");
  assert.deepEqual((await owner.send("prepareContext", prepare)).result, { prepared: false, revision: 0 });
  assert.equal((await bind(data)).error, "context_not_prepared");
  await f.sample(owner.sessionId);
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await owner.send("prepareContext", prepare)).result, { prepared: true, revision: 0 });
  for (const malformed of [null, [], { ...data, unknown: true }, { ...data, scope: "simulation" },
    { ...data, installationId: "A".repeat(32) }, { ...data, nodeId: "node//" + data.nodeId },
    { ...data, nodeId: "\n".repeat(64) }, { ...data, untilMs: 3.5 }, { ...data, seen: hex() }])
    assert.equal((await bind(malformed)).error, "invalid_context");
  for (const untilMs of [Date.now(), Date.parse(owner.snapshot.expiresAt) + 1, Date.now() + 7_300_000])
    assert.equal((await bind({ ...data, untilMs })).error, "invalid_deadline");
  const observed = subscribe(f, owner, first.revision);
  const publicReceipt = await owner.send("message", { key: hex(), data: {
    type: "support.ready", installationId: data.installationId, data: { scope: data.scope },
  } });
  assert.ok(publicReceipt.result.messageId);
  assert.deepEqual((await bind(data)).result, { active: true, revision: 1 });
  const active = await observed;
  assert.deepEqual(active, { ...first, revision: 1, state: "active", clientContext: data });
  assert.deepEqual(await subscribe(f, owner, 0), active);
  assert.deepEqual((await bind(data)).result, { active: true, revision: 1 });
  for (const diff of [{ nodeId: "X".repeat(64) }, { installationId: hex() },
    { scope: "lab" }, { untilMs: data.untilMs - 1 }, { untilMs: data.untilMs + 1 }])
    assert.equal((await bind({ ...data, ...diff })).error, "grant_conflict");
  const before = (await owner.send("snapshot")).result;
  assert.deepEqual((await owner.send("seen", { ...clear, operationId: hex() })).result, { seen: true });
  assert.deepEqual((await owner.send("snapshot")).result, before);
  assert.deepEqual(await subscribe(f, owner), active);
  const privateValues = [prepare.slotId, data.supportGrantId, data.nodeId];
  expectPrivate(privateValues, [publicReceipt, before, await owner.send("events", { after: 0 }),
    f.gate.invitations.inspect(owner.invitation.id)]);
  for (const value of privateValues) {
    assert.equal((await owner.send("message", { key: hex(), data: { type: "bad", text: value } })).error, "invalid_message");
    await assert.rejects(post(f, owner.thread, "message", { text: value }), /invalid_message/);
    await assert.rejects(post(f, owner.thread, "finish", value, { result: "success" }), /invalid_message/);
  }
  await assert.rejects(ack(f, owner, { prepare, data, clear }), /grant_conflict/);
  const after = subscribe(f, owner, active.revision);
  const withdrawal = await owner.send("clearContext", clear);
  assert.deepEqual(withdrawal.result, { active: false, revision: 2 });
  const revoked = { ...first, revision: 2, state: "revoked", releasedGrantId: data.supportGrantId };
  assert.deepEqual(await after, revoked);
  assert.deepEqual((await owner.send("clearContext", clear)).result, withdrawal.result);
  assert.deepEqual(await subscribe(f, owner), revoked);
  assert.equal((await bind(data)).error, "grant_conflict");
  assert.equal((await owner.send("prepareContext", prepare)).error, "grant_conflict");
  checkDatabaseFiles(f, [data.nodeId, prepare.slotId]);
  for (const value of privateValues) {
    await assert.rejects(post(f, owner.thread, "message", { text: "a" + value + "b" }), /invalid_message/);
    if (value.length === 32)
      assert.equal((await owner.send("message", { key: value, data: "hello" })).error, "invalid_message");
  }
  assert.deepEqual(await ack(f, owner, { prepare, data, clear }), { closed: true });
  assert.deepEqual(await ack(f, owner, { prepare, data, clear }), { closed: true });
  assert.deepEqual(await subscribe(f, owner), { ...first, state: "revoked", revision: 3 });
  const auditDir = join(dirname(f.config.database), "gate-events");
  for (const name of readdirSync(auditDir))
    expectPrivate(privateValues, readFileSync(join(auditDir, name), "utf8"));
  await f.close();
  checkDatabaseFiles(f, [data.nodeId, prepare.slotId]);
  const db = new DatabaseSync(f.config.database, { readOnly: true });
  try {
    for (const table of ["events", "inbox", "runs"])
      expectPrivate(privateValues, db.prepare("SELECT * FROM " + table).all());
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("v2 disconnect and restart preserve access and the previous owner's release barrier", timeout, async t => {
  const f = await setup(t);
  const a = await open(f);
  const b = await open(f);
  const old = await activate(f, a);
  const next = consent(old.prepare.slotId, old.data.nodeId);
  const snapshot = await subscribe(f, a);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 9000);
  assert.equal((await a.send("snapshot")).result.agentState, "unknown");
  assert.deepEqual((await a.send("context", { data: old.data })).result,
    { active: true, revision: old.revision });
  a.ws.terminate();
  await once(a.ws, "close");
  assert.deepEqual(await subscribe(f, a), snapshot);
  await f.close();

  const second = await f.start();
  const again = await resume(second, a);
  assert.equal(again.snapshot.agentState, "unknown");
  assert.deepEqual((await again.send("prepareContext", old.prepare)).result,
    { prepared: true, revision: old.revision });
  assert.deepEqual((await again.send("context", { data: old.data })).result,
    { active: true, revision: old.revision });
  assert.deepEqual(await subscribe(f, a), snapshot);
  const replacement = await resume(second, b);
  await f.sample(b.sessionId);
  const withdrawn = subscribe(f, a, old.revision);
  assert.deepEqual((await replacement.send("prepareContext", next.prepare)).result,
    { prepared: false, revision: 0 });
  const release = await withdrawn;
  assert.equal(release.state, "revoked");
  assert.equal(release.clientContext, null);
  assert.equal(release.releasedGrantId, old.data.supportGrantId);
  assert.equal((await again.send("context", { data: old.data })).error, "grant_conflict");
  assert.equal((await again.send("prepareContext", old.prepare)).error, "grant_conflict");
  assert.equal((await replacement.send("context", { data: next.data })).error, "context_not_prepared");
  await assert.rejects(ack(f, b, old), /grant_conflict/);
  await assert.rejects(post(f, b.thread, "contextClosed", { sessionId: a.sessionId, ...old.clear }), /invalid_ack/);
  assert.equal((await replacement.send("prepareContext", next.prepare)).result.prepared, false);
  await second.close();

  const third = await f.start();
  const resumed = await resume(third, b);
  await f.sample(b.sessionId);
  assert.deepEqual(await subscribe(f, a), release);
  assert.equal((await resumed.send("prepareContext", next.prepare)).result.prepared, false);
  assert.deepEqual(await ack(f, a, old), { closed: true });
  assert.equal((await resumed.send("context", { data: next.data })).error, "context_not_prepared");
  const active = await activate(f, resumed, next);
  assert.equal(active.revision, 1);
  const beforeLate = await subscribe(f, b);
  assert.deepEqual(beforeLate.clientContext, next.data);
  const obsolete = await resume(third, a);
  assert.equal((await obsolete.send("clearContext", old.clear)).result.active, false);
  assert.deepEqual(await ack(f, a, old), { closed: true });
  assert.equal((await obsolete.send("prepareContext", old.prepare)).error, "grant_conflict");
  assert.equal((await obsolete.send("context", { data: old.data })).error, "grant_conflict");
  assert.deepEqual(await subscribe(f, b), beforeLate);
  assert.equal(f.threads.size, 2);
  for (const owner of [a, b])
    assert.equal(third.gate.invitations.inspect(owner.invitation.id).sessions.length, 1);
});

test("v2 repeated local consent, unissued contexts, delayed frames and expired barriers", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const never = consent();
  assert.equal((await owner.send("clearContext", never.clear)).result.revision, 0);
  assert.equal((await owner.send("prepareContext", never.prepare)).error, "grant_conflict");
  const first = await activate(f, owner);
  const second = consent(first.prepare.slotId, first.data.nodeId);
  assert.equal((await owner.send("prepareContext", second.prepare)).result.prepared, true);
  assert.equal((await owner.send("context", { data: first.data })).error, "grant_conflict");
  const secondActive = await activate(f, owner, second);
  assert.deepEqual((await subscribe(f, owner)).clientContext, second.data);
  const third = consent(second.prepare.slotId, second.data.nodeId);
  const fourth = consent(hex(), second.data.nodeId);
  assert.equal((await owner.send("prepareContext", third.prepare)).result.prepared, false);
  assert.equal((await owner.send("prepareContext", fourth.prepare)).result.prepared, false);
  assert.equal((await owner.send("prepareContext", third.prepare)).error, "grant_conflict");
  assert.equal((await owner.send("clearContext", third.clear)).result.active, false);
  const barrier = await subscribe(f, owner);
  assert.equal(barrier.releasedGrantId, second.data.supportGrantId);
  assert.equal(barrier.revision, secondActive.revision + 1);
  assert.equal((await owner.send("context", { data: fourth.data })).error, "context_not_prepared");
  assert.equal((await owner.send("prepareContext", { ...fourth.prepare, slotId: hex() })).error, "grant_conflict");
  const other = await open(f);
  const changedSlot = consent(hex(), second.data.nodeId);
  await f.sample(other.sessionId);
  assert.equal((await other.send("prepareContext", changedSlot.prepare)).result.prepared, true);
  assert.equal((await other.send("context", { data: changedSlot.data })).error, "node_busy");
  assert.equal((await other.send("prepareContext", fourth.prepare)).error, "grant_conflict");
  assert.equal((await other.send("clearContext", fourth.clear)).error, "grant_conflict");
  await owner.send("pause");
  await other.send("pause");
  // With no ack, passing the original deadline is the only safe alternative.
  t.mock.method(Date, "now", () => second.data.untilMs);
  const live = await resume(f, owner);
  fourth.data.untilMs = Date.now() + 600_000;
  const accepted = await activate(f, live, fourth);
  assert.equal(accepted.revision, barrier.revision + 1);
  const snapshot = await subscribe(f, owner);
  assert.equal(snapshot.releasedGrantId, undefined);
  assert.deepEqual(snapshot.clientContext, fourth.data);
  await ack(f, owner, second);
  assert.equal((await live.send("clearContext", first.clear)).result.revision, accepted.revision);
  assert.deepEqual(await subscribe(f, owner), snapshot);
});

test("v2 idle subscriber observes its grant and session deadlines without another T3 sample", timeout, async t => {
  const f = await setup(t, 5);
  const owner = await open(f);
  await f.sample(owner.sessionId);
  const grant = consent();
  grant.data.untilMs = Date.now() + 1400;
  const active = await activate(f, owner, grant);
  assert.deepEqual((await subscribe(f, owner)).clientContext, grant.data);
  const expired = await subscribe(f, owner, active.revision);
  assert.ok(Date.now() >= grant.data.untilMs);
  assert.equal(expired.state, "expired");
  assert.equal(expired.clientContext, null);
  assert.equal(expired.releasedGrantId, grant.data.supportGrantId);
  assert.equal(expired.revision, active.revision + 1);
  assert.equal((await owner.send("context", { data: grant.data })).error, "grant_conflict");
  const closed = await subscribe(f, owner, expired.revision);
  assert.ok(Date.now() >= Date.parse(owner.snapshot.expiresAt));
  assert.equal(closed.state, "closed");
  assert.equal(closed.revision, expired.revision + 1);
  assert.equal(closed.releasedGrantId, grant.data.supportGrantId);
  assert.deepEqual(await ack(f, owner, grant), { closed: true });
  assert.equal((await subscribe(f, owner)).releasedGrantId, undefined);
});

test("v2 session shutdown wakes subscribers, retains the release instruction and accepts late acks", timeout, async t => {
  const f = await setup(t);
  const owners = [];
  for (const action of ["finish", "cancel", "agent", "revoke"]) {
    const owner = await open(f);
    const active = await activate(f, owner);
    await subscribe(f, owner);
    const pending = subscribe(f, owner, active.revision);
    if (action === "revoke")
      f.gate.invitations.revoke(owner.invitation.id);
    else if (action === "agent")
      await post(f, owner.thread, "finish", "complete", { result: "success" });
    else
      assert.ok((await owner.send(action, { key: hex() })).result.messageId);
    const closed = await pending;
    assert.equal(closed.state, "closed");
    assert.equal(closed.releasedGrantId, active.data.supportGrantId);
    assert.equal(closed.clientContext, null);
    assert.equal(closed.revision, active.revision + 1);
    await assert.rejects(post(f, owner.thread, "activity", {}), /session_closed/);
    owners.push({ owner, active, closed });
  }
  await f.close();
  await f.start();
  for (const { owner, active, closed } of owners) {
    assert.deepEqual(await subscribe(f, owner), closed);
    assert.deepEqual(await ack(f, owner, active), { closed: true });
    assert.deepEqual(await ack(f, owner, active), { closed: true });
    assert.equal((await subscribe(f, owner)).releasedGrantId, undefined);
  }
});
