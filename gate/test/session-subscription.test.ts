import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { listenAgent } from "../src/agent.ts";
import { ack, activate, consent, hex, open, post, resume, setup, subscribe, subscription, timeout } from "./session-v2-fixture.ts";

async function until(predicate: () => boolean) {
  const deadline = performance.now() + 4000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "expected subscription state");
    await delay(5);
  }
}

test("v2 HTTP disconnect cancels all pending waits without issuing a snapshot or leaking listeners", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const other = await open(f);
  const sessions = f.gate.sessions;
  const probe = t.mock.method(sessions, "subscribe");
  const count = () => probe.mock.calls.filter(c => getEventListeners(c.arguments[2], "abort").length).length;
  for (let n = 0; n < 3; n++) {
    const readers = Array.from({ length: 8 }, () => new AbortController());
    const rejected = readers.map(c => assert.rejects(subscribe(f, owner, 0, c.signal), { name: "AbortError" }));
    await until(() => count() === 8);
    await assert.rejects(subscribe(f, owner, 0), { message: "subscription_limit", status: 429 });
    // A different thread can still register a wait.
    const another = new AbortController();
    const ninth = assert.rejects(subscribe(f, other, 0, another.signal), { name: "AbortError" });
    await until(() => count() === 9);
    for (const c of readers) c.abort();
    await Promise.all(rejected);
    await until(() => count() === 1);
    another.abort();
    await ninth;
    await until(() => count() === 0);
    assert.ok(probe.mock.calls.every(call => call.arguments[2].aborted));
  }
  await assert.rejects(sessions.subscribe(owner.thread, subscription, AbortSignal.abort()), { name: "AbortError" });
  const first = await activate(f, owner);
  const next = consent(first.prepare.slotId, first.data.nodeId);
  assert.equal((await owner.send("prepareContext", next.prepare)).result.prepared, true);
  await assert.rejects(ack(f, owner, first), /grant_conflict/);
  assert.equal(count(), 0);
});

test("v2 a second listener cannot replace the socket serving an outstanding subscription", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const probe = t.mock.method(f.gate.sessions, "subscribe");
  const waiting = subscribe(f, owner, 0);
  await until(() => probe.mock.calls.length === 1);
  await assert.rejects(listenAgent(f.socketPath, f.gate.sessions), /already in use/);
  const active = await activate(f, owner);
  assert.deepEqual((await waiting).clientContext, active.data);
  assert.deepEqual((await subscribe(f, owner)).clientContext, active.data);
  assert.equal(probe.mock.calls.length, 2);
});

test("v2 waiters observe committed revisions only, independently of public events and seen", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const sessions = f.gate.sessions;
  const signals = Array.from({ length: 8 }, () => new AbortController().signal);
  const readers = () => signals.filter(s => getEventListeners(s, "abort").length).length;
  const wait = (after: number) => Promise.all(signals.map(signal =>
    sessions.subscribe(owner.thread, { ...subscription, after }, signal)));
  const first = wait(0);
  assert.equal(readers(), 8);
  const grant = await activate(f, owner);
  for (const snapshot of await first) {
    // Direct calls return null-prototype SQLite rows before JSON serialization.
    assert.deepEqual({ ...snapshot.clientContext }, grant.data);
    assert.equal(snapshot.revision, 1);
  }
  assert.equal(readers(), 0);
  const second = wait(1);
  assert.equal(readers(), 8);
  await post(f, owner.thread, "message", "public");
  await owner.send("seen", { ...grant.clear, operationId: hex() });
  await owner.send("context", { data: grant.data });
  await owner.send("prepareContext", grant.prepare);
  assert.equal(readers(), 8);
  const cursor = (await owner.send("snapshot")).result.lastSeq;
  const longRead = owner.send("events", { after: cursor });
  await owner.send("clearContext", grant.clear);
  for (const snapshot of await second) {
    assert.equal(snapshot.state, "revoked");
    assert.equal(snapshot.clientContext, null);
    assert.equal(snapshot.revision, 2);
  }
  assert.equal(readers(), 0);
  const third = wait(2);
  await ack(f, owner, grant);
  for (const snapshot of await third) {
    assert.equal(snapshot.state, "revoked");
    assert.equal(snapshot.releasedGrantId, undefined);
    assert.equal(snapshot.revision, 3);
  }
  assert.equal(readers(), 0);
  assert.equal((await longRead).result.lastSeq, cursor);
  const last = assert.rejects(wait(3), /gate_unavailable/);
  assert.equal(readers(), 8);
  await f.close();
  await last;
  assert.equal(readers(), 0);
});

test("v2 an active response lost before HTTP delivery still blocks replacement after restart", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const old = await activate(f, owner);
  const next = consent(old.prepare.slotId, old.data.nodeId);
  const sessions = f.gate.sessions;
  const original = sessions.subscribe.bind(sessions);
  const committed = Promise.withResolvers<void>();
  const withheld = Promise.withResolvers<void>();
  const probe = t.mock.method(sessions, "subscribe", async (...args: Parameters<typeof original>) => {
    const snapshot = await original(...args);
    committed.resolve();
    await withheld.promise;
    return snapshot;
  });
  const controller = new AbortController();
  const lost = assert.rejects(subscribe(f, owner, undefined, controller.signal), { name: "AbortError" });
  await committed.promise;
  controller.abort();
  await lost;
  await until(() => probe.mock.calls[0]!.arguments[2].aborted);
  withheld.resolve();
  await f.close();
  const restarted = await f.start();
  const live = await resume(restarted, owner);
  await f.sample(owner.sessionId);
  assert.equal((await live.send("prepareContext", next.prepare)).result.prepared, false);
  assert.equal((await subscribe(f, live)).releasedGrantId, old.data.supportGrantId);
  await ack(f, live, old);
  assert.equal((await live.send("prepareContext", next.prepare)).result.prepared, true);
});

test("v2 long poll repeats an unchanged snapshot at 25 seconds across a WSS disconnect", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  await activate(f, owner);
  const snapshot = await subscribe(f, owner);
  const before = performance.now();
  const waiting = subscribe(f, owner, snapshot.revision);
  owner.ws.terminate();
  const repeated = await waiting;
  const elapsed = performance.now() - before;
  assert.ok(elapsed >= 24_900 && elapsed < 32_000);
  assert.deepEqual(repeated, snapshot);
  t.diagnostic("unchanged subscription response after " + Math.round(elapsed) + " ms");
});
