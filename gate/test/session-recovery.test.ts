import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { protocolV2 } from "../src/session-socket.ts";
import {
  ack, activate, checkDatabaseFiles, consent, hex, open, post, profile, resume, setup,
  subscribe, subscription, timeout, type Fixture,
} from "./session-v2-fixture.ts";

// Only called with Gate stopped. Simulate SQLite failures inside the same
// statements and transactions used by the real socket handlers.
function changeStorage(f: Fixture, sql: string) {
  const db = new DatabaseSync(f.config.database);
  try {
    db.exec(sql);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
}

test("v2 prepare atomically retires both the old session owner and the old slot owner", timeout, async t => {
  const f = await setup(t);
  const a = await open(f);
  const b = await open(f);
  const first = await activate(f, a);
  const second = await activate(f, b);
  const previous = await Promise.all([subscribe(f, a), subscribe(f, b)]);
  const next = consent(first.prepare.slotId, first.data.nodeId);
  await f.close();
  changeStorage(f, `CREATE TRIGGER storage_failure BEFORE INSERT ON support_grants
    BEGIN SELECT RAISE(ABORT,'unavailable'); END;`);
  const fault = await f.start();
  const retrying = await resume(fault, b);
  const controller = new AbortController();
  const waiting = assert.rejects(fault.gate.sessions.subscribe(a.thread,
    { ...subscription, after: first.revision }, controller.signal), { name: "AbortError" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  const failed = await retrying.send("prepareContext", next.prepare);
  assert.equal(failed.status, 503);
  assert.equal(failed.error, "internal_error");
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  assert.deepEqual(await Promise.all([subscribe(f, a), subscribe(f, b)]), previous);
  controller.abort();
  await waiting;
  await fault.close();
  changeStorage(f, "DROP TRIGGER storage_failure");

  const server = await f.start();
  const current = await resume(server, b);
  const aClosed = subscribe(f, a, first.revision);
  const bClosed = subscribe(f, b, second.revision);
  // The new Gate hasn't observed T3 yet. Previous owners must still be
  // withdrawn now, before the next local agent is allowed to start.
  assert.deepEqual((await current.send("prepareContext", next.prepare)).result,
    { prepared: false, revision: second.revision + 1 });
  const [retiredA, retiredB] = await Promise.all([aClosed, bClosed]);
  for (const [snapshot, grant] of [[retiredA, first], [retiredB, second]] as const) {
    assert.equal(snapshot.state, "revoked");
    assert.equal(snapshot.clientContext, null);
    assert.equal(snapshot.releasedGrantId, grant.data.supportGrantId);
    assert.equal(snapshot.revision, grant.revision + 1);
  }
  checkDatabaseFiles(f, [first.data.nodeId, second.data.nodeId, next.prepare.slotId]);
  await f.sample(b.sessionId);
  assert.equal((await current.send("prepareContext", next.prepare)).result.prepared, false);
  await ack(f, a, first);
  assert.equal((await current.send("prepareContext", next.prepare)).result.prepared, false);
  assert.equal((await current.send("context", { data: next.data })).error, "context_not_prepared");
  await server.close();

  const restarted = await f.start();
  const again = await resume(restarted, b);
  await f.sample(b.sessionId);
  assert.equal((await again.send("prepareContext", next.prepare)).result.prepared, false);
  await ack(f, b, second);
  const active = await activate(f, again, next);
  const issued = await subscribe(f, b);
  assert.deepEqual(issued.clientContext, next.data);
  assert.equal(active.revision, second.revision + 3);
  await ack(f, a, first);
  await ack(f, b, second);
  assert.equal((await again.send("context", { data: second.data })).error, "grant_conflict");
  assert.deepEqual(await subscribe(f, b), issued);
});

test("v2 a failed issue marker returns 503 and never delivers the private context", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const first = await activate(f, owner);
  const next = consent(first.prepare.slotId, first.data.nodeId);
  await f.close();
  changeStorage(f, `CREATE TRIGGER storage_failure BEFORE UPDATE OF issued ON support_grants
    BEGIN SELECT RAISE(ABORT,'unavailable'); END;`);
  const gate = await f.start();
  const again = await resume(gate, owner);
  await assert.rejects(subscribe(f, owner), { message: "gate_unavailable", status: 503 });
  await f.sample(owner.sessionId);
  assert.equal((await again.send("prepareContext", next.prepare)).result.prepared, true);
  const snapshot = await subscribe(f, owner);
  assert.equal(snapshot.state, "revoked");
  assert.equal(snapshot.releasedGrantId, undefined);
  assert.equal(snapshot.clientContext, null);
  await assert.rejects(ack(f, owner, first), /grant_conflict/);
  checkDatabaseFiles(f, [first.data.nodeId]);
});

test("v2 recovery expires an issued grant before any subscription and never moves its deadline", timeout, async t => {
  const f = await setup(t, 10_800);
  const owner = await open(f);
  await f.sample(owner.sessionId);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const grant = consent();
  grant.data.untilMs = now + 7_200_000;
  assert.equal((await owner.send("prepareContext", grant.prepare)).result.prepared, true);
  assert.equal((await owner.send("context", { data: { ...grant.data, untilMs: grant.data.untilMs + 1 } })).error,
    "invalid_deadline");
  const first = await activate(f, owner, grant);
  const active = await subscribe(f, owner);
  assert.deepEqual(active.clientContext, grant.data);
  await f.close();
  now = grant.data.untilMs - 1;
  const before = await f.start();
  const live = await resume(before, owner);
  assert.deepEqual((await live.send("context", { data: grant.data })).result, { active: true, revision: first.revision });
  assert.deepEqual(await subscribe(f, owner), active);
  await before.close();
  now = grant.data.untilMs;
  const after = await f.start();
  checkDatabaseFiles(f, [grant.data.nodeId]);
  const expired = await subscribe(f, owner);
  assert.equal(expired.state, "expired");
  assert.equal(expired.revision, first.revision + 1);
  assert.equal(expired.clientContext, null);
  assert.equal(expired.releasedGrantId, grant.data.supportGrantId);
  await after.close();
  now -= 1000;
  const last = await f.start();
  assert.deepEqual(await subscribe(f, owner), expired);
  const resumed = await resume(last, owner);
  await f.sample(owner.sessionId);
  assert.equal((await resumed.send("prepareContext", grant.prepare)).error, "grant_conflict");
  assert.equal((await resumed.send("context", { data: grant.data })).error, "grant_conflict");
  await ack(f, owner, grant);
  assert.equal((await subscribe(f, owner)).state, "expired");
});

test("v2 requires an invitation and recovery cannot change the contract of an existing thread", timeout, async t => {
  const f = await setup(t);
  const grant = { id: "static", profiles: [profile], limits: {} };
  await assert.rejects(f.gate.spawn(grant, profile, hex(), {}, "session", 2), /invitation_required/);
  assert.throws(() => f.gate.lookupSession(grant, profile, hex(), {}, 2), /invitation_required/);
  assert.equal(f.threads.size, 0);
  const fresh = await open(f);
  const active = await activate(f, fresh);
  await subscribe(f, fresh);
  const legacy = await f.connect(f.auth);
  const old = (await legacy.send("open", f.attempt)).result;
  const classicThread = f.owners.get(old.sessionId)!;
  await f.close();
  const classic = f.config.profiles.demo!.session!;
  const modern = f.config.profiles[profile]!.session!;
  [classic.mcp, modern.mcp] = [modern.mcp, classic.mcp];
  const switched = await f.start();
  checkDatabaseFiles(f, [active.data.nodeId]);
  for (const [bearer, sessionId, version] of [
    [fresh.bearer, fresh.sessionId, undefined],
    ["Bearer " + old.sessionToken, old.sessionId, protocolV2],
  ] as const) {
    const client = await switched.connect(bearer, undefined, version);
    assert.equal((await client.send("resume", { sessionId })).error, "contract_mismatch");
  }
  const changed = await switched.connect(fresh.auth);
  assert.equal((await changed.send("open", fresh.attempt)).error, "contract_mismatch");
  await assert.rejects(post(f, classicThread, "subscribe", subscription), /contract_mismatch/);
  await assert.rejects(post(f, fresh.thread, "describe", 1), /contract_mismatch/);
  const closed = await subscribe(f, fresh);
  assert.equal(closed.state, "closed");
  assert.equal(closed.clientContext, null);
  assert.equal(closed.releasedGrantId, active.data.supportGrantId);
  await switched.close();
  [classic.mcp, modern.mcp] = [modern.mcp, classic.mcp];
  const restored = await f.start();
  assert.deepEqual(await subscribe(f, fresh), closed);
  await ack(f, fresh, active);
  assert.equal((await subscribe(f, fresh)).state, "closed");
  assert.equal(restored.gate.invitations.inspect(fresh.invitation.id).sessions.length, 1);
  assert.equal(f.threads.size, 2);
});
