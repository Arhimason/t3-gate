import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  ack, activate, consent, expectPrivate, hex, open, post, profile, resume, setup,
  subscribe, timeout, type Fixture, type Owner,
} from "./session-v2-fixture.ts";

function event(owner: Owner, installationId: string, fields: object = {}) {
  return {
    sessionId: owner.sessionId, key: hex(),
    message: {
      type: "activity", installationId,
      activity: { id: hex(), tool: "mesh_run_command", state: "started", elapsedMs: 0, ...fields },
    },
  };
}
function gap(owner: Owner, installationId: string) {
  return { sessionId: owner.sessionId, key: hex(), message: { type: "activity.gap", installationId } };
}
function journal(f: Fixture, owner: Owner, envelope: unknown) {
  return post(f, owner.thread, "activity", envelope);
}
function inspect(f: Fixture, run: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(f.config.database);
  try {
    run(db);
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
}

test("v2 journal commits a public event and one receipt per key, including concurrent retries and restart", timeout, async t => {
  const f = await setup(t);
  f.config.profiles[profile]!.session!.maxNotifications = 4;
  const owner = await open(f);
  const active = await activate(f, owner);
  const { installationId } = active.data;
  const start = event(owner, installationId);
  const done = event(owner, installationId, {
    id: start.message.activity.id, state: "completed", output: "готово\n1\t2", elapsedMs: 91,
  });
  const retry = { ...start, message: { installationId, activity: {
    ...start.message.activity, history: true,
  }, type: "activity" } };
  const skipped = gap(owner, installationId);
  await assert.rejects(journal(f, owner, start), /context_mismatch/);
  await assert.rejects(journal(f, owner, skipped), /context_mismatch/);
  const before = (await owner.send("snapshot")).result.lastSeq;
  const snapshot = await subscribe(f, owner);
  const waiting = owner.send("events", { after: before });
  const writes = await Promise.all(Array.from({ length: 12 }, () => journal(f, owner, start)));
  for (const result of writes) assert.deepEqual(result, { seq: before + 1 });
  const first = (await waiting).result;
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].type, "message");
  assert.deepEqual(first.events[0].data, start.message);
  assert.deepEqual(await journal(f, owner, retry), writes[0]);
  await assert.rejects(journal(f, owner, { ...done, key: start.key }), /key_conflict/);
  await assert.rejects(journal(f, owner, { ...skipped, key: start.key }), /key_conflict/);
  // Discard the reply, close Gate, and retry exactly the same result as history.
  await journal(f, owner, done);
  assert.deepEqual(await subscribe(f, owner), snapshot);
  await f.close();
  const service = await f.start();
  const again = await resume(service, owner);
  assert.deepEqual(await journal(f, owner, {
    ...done, message: { ...done.message, activity: { ...done.message.activity, history: true } },
  }), { seq: before + 2 });
  assert.deepEqual(await journal(f, owner, skipped), { seq: before + 3 });
  assert.deepEqual(await post(f, owner.thread, "message", "normal notification"), { seq: before + 4 });
  await assert.rejects(journal(f, owner, event(owner, installationId)), /notification_limit/);
  await assert.rejects(post(f, owner.thread, "message", "beyond limit"), /notification_limit/);
  assert.deepEqual(await journal(f, owner, retry), { seq: before + 1 });
  assert.deepEqual(await journal(f, owner, skipped), { seq: before + 3 });
  const page = (await again.send("events", { after: before })).result;
  assert.equal(page.lastSeq, before + 4);
  assert.deepEqual(page.events.map((e: any) => e.data), [
    start.message, done.message, skipped.message, "normal notification",
  ]);
  assert.deepEqual(await subscribe(f, owner), snapshot);
  expectPrivate([active.data.nodeId, active.data.supportGrantId, active.prepare.slotId, start.key, done.key], page);
  await again.send("finish", { key: hex() });
  await assert.rejects(journal(f, owner, retry), /session_closed/);
  await service.close();
  inspect(f, db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM activity_receipts").get()?.n, 3);
    assert.equal(db.prepare("SELECT notifications FROM sessions WHERE id=?").get(owner.sessionId)?.notifications, 4);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='message'").get()?.n, 4);
  });
});

test("v2 journal checks thread, scope, most recent installation, late delivery and v1 isolation", timeout, async t => {
  const f = await setup(t);
  const a = await open(f);
  const b = await open(f);
  const first = await activate(f, a);
  const lab = consent();
  lab.data.scope = "lab";
  await activate(f, b, lab);
  await subscribe(f, a);
  await subscribe(f, b);
  const device = event(a, first.data.installationId);
  const inspectLab = event(b, lab.data.installationId, { tool: "mesh_inspect" });
  const legacy = await f.connect(f.auth);
  const session = (await legacy.send("open", f.attempt)).result;
  const classic = f.owners.get(session.sessionId)!;
  await assert.rejects(post(f, classic, "activity", device), /contract_mismatch/);
  await assert.rejects(post(f, classic, "contextClosed", first.clear), /invalid_ack/);
  await assert.rejects(post(f, "other", "activity", device), /unknown_thread/);
  await assert.rejects(journal(f, a, inspectLab), /context_mismatch/);
  await assert.rejects(journal(f, b, device), /context_mismatch/);
  await assert.rejects(journal(f, a, { ...device, sessionId: randomUUID() }), /context_mismatch/);
  await assert.rejects(journal(f, a, event(a, lab.data.installationId)), /context_mismatch/);
  await assert.rejects(journal(f, a, gap(a, lab.data.installationId)), /context_mismatch/);
  await assert.rejects(journal(f, b, event(b, lab.data.installationId)), /context_mismatch/);
  for (const tool of ["mesh_inspect", "mesh_restore"])
    await assert.rejects(journal(f, a, event(a, first.data.installationId, { tool })), /context_mismatch/);
  const scoped = { ...inspectLab, key: device.key };
  const labReceipt = await journal(f, b, scoped);
  assert.ok(labReceipt.seq > 0);
  const cursor = (await a.send("snapshot")).result.lastSeq;
  await a.send("clearContext", first.clear);
  await ack(f, a, first);
  assert.deepEqual(await journal(f, a, device), { seq: cursor + 1 });
  const delayed = (await a.send("events", { after: cursor })).result.events[0];
  assert.equal(delayed.data.activity.history, true);
  assert.equal(delayed.data.activity.id, device.message.activity.id);
  const fresh = await activate(f, a);
  await assert.rejects(journal(f, a, event(a, fresh.data.installationId)), /context_mismatch/);
  await assert.rejects(journal(f, a, event(a, first.data.installationId)), /context_mismatch/);
  await subscribe(f, a);
  await assert.rejects(journal(f, a, gap(a, first.data.installationId)), /context_mismatch/);
  assert.deepEqual(await journal(f, a, device), { seq: cursor + 1 });
  assert.deepEqual(await journal(f, b, scoped), labReceipt);
  const next = event(a, fresh.data.installationId, { history: true, tool: "mesh_desktop" });
  assert.deepEqual(await journal(f, a, next), { seq: cursor + 2 });
  assert.deepEqual((await a.send("events", { after: cursor + 1 })).result.events[0].data, next.message);
  const unissued = await open(f);
  const grant = await activate(f, unissued);
  await unissued.send("clearContext", grant.clear);
  await assert.rejects(journal(f, unissued, gap(unissued, grant.data.installationId)), /context_mismatch/);
  f.config.profiles[profile]!.session!.notify = false;
  await assert.rejects(journal(f, a, gap(a, fresh.data.installationId)), /notify_disabled/);
});

test("v2 journal accepts all phases and bounded safe text, rejects unsanitized and oversized payloads", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const grant = await activate(f, owner);
  await subscribe(f, owner);
  const { installationId, supportGrantId, nodeId } = grant.data;
  const send = (fields: object) => journal(f, owner, event(owner, installationId, fields));
  const valid = event(owner, installationId);
  const cursor = (await owner.send("snapshot")).result.lastSeq;
  for (const invalid of [
    { id: "bad" }, { elapsedMs: -1 }, { elapsedMs: 7_200_001 }, { elapsedMs: 1.5 },
    { tool: "mesh_" }, { tool: "mesh_" + "x".repeat(60) }, { tool: "ask" }, { tool: "mesh_🙂" },
    { tool: "mesh_1", detail: "" }, { tool: "mesh_future", state: "completed", output: "" },
    { action: "A" }, { action: "ok ".repeat(11) }, { state: "ok" }, { history: false }, { raw: "bytes" },
    { detail: "x".repeat(601) }, { detail: "\r" }, { detail: "\u202e" }, { detail: "\ud800" },
    { state: "completed", output: "x".repeat(1801) }, { state: "completed", output: "x\u0000" },
    { tool: "mesh_files", state: "completed", output: "file" },
    { tool: "mesh_desktop", state: "completed", output: "image" },
    { tool: "mesh_future", detail: "raw" }, { tool: "mesh_future", action: "raw" },
    { tool: "mesh_future", state: "completed", output: "raw" }, { output: "started" },
  ]) await assert.rejects(send(invalid), { message: "invalid_activity", status: 422 });
  for (const invalid of [
    {}, { ...valid, key: "x" }, { ...valid, sessionId: hex() }, { ...valid, extra: true },
    { ...valid, message: { ...valid.message, nodeId } },
    { ...valid, message: { ...valid.message, type: "activity.gap" } },
  ]) await assert.rejects(journal(f, owner, invalid), /invalid_activity/);
  for (const privateValue of [nodeId, supportGrantId, grant.prepare.slotId])
    await assert.rejects(send({ state: "completed", output: "0" + privateValue + "xyz" }),
      { message: "invalid_message", status: 422 });
  await assert.rejects(post(f, owner.thread, "message", valid.message), /invalid_activity/);
  await assert.rejects(post(f, owner.thread, "message", gap(owner, installationId).message), /invalid_activity/);
  await assert.rejects(post(f, owner.thread, "message", { ...valid.message, type: "text", Type: "activity" }),
    /invalid_activity/);
  await assert.rejects(post(f, owner.thread, "activity", valid, { result: "success" }), /invalid_request/);
  await assert.rejects(send({ detail: "x".repeat(262_144) }), { message: "too_large", status: 413 });
  assert.equal((await owner.send("snapshot")).result.lastSeq, cursor);
  for (const state of ["started", "pending", "completed", "failed", "unknown", "blocked"])
    await send({ tool: "mesh_new_01", state });
  for (const tool of ["mesh_1", "mesh__future", "mesh_" + "x".repeat(59)]) await send({ tool });
  await send({ detail: "💡".repeat(600), action: "powershell" });
  await send({ output: "💡".repeat(1800), state: "completed", elapsedMs: 7_200_000 });
  const page = (await owner.send("events", { after: cursor })).result;
  assert.equal(page.events.length, 11);
  expectPrivate([nodeId, supportGrantId, grant.prepare.slotId], page);
});

test("v2 failed receipt insert rolls back cursor, quota and event, and can be retried", timeout, async t => {
  const f = await setup(t);
  f.config.profiles[profile]!.session!.maxNotifications = 1;
  const owner = await open(f);
  const grant = await activate(f, owner);
  await subscribe(f, owner);
  const data = event(owner, grant.data.installationId);
  const cursor = (await owner.send("snapshot")).result.lastSeq;
  await f.close();
  inspect(f, db => db.exec(`CREATE TRIGGER unavailable BEFORE INSERT ON activity_receipts
    BEGIN SELECT RAISE(ABORT,'local storage unavailable'); END;`));
  const second = await f.start();
  await assert.rejects(journal(f, owner, data), { message: "gate_unavailable", status: 503 });
  assert.equal(second.gate.sessions.snapshot(owner.sessionId).lastSeq, cursor);
  await second.close();
  inspect(f, db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM activity_receipts").get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='message'").get()?.n, 0);
    assert.equal(db.prepare("SELECT notifications FROM sessions").get()?.notifications, 0);
    db.exec("DROP TRIGGER unavailable");
  });
  const third = await f.start();
  assert.deepEqual(await journal(f, owner, data), { seq: cursor + 1 });
  assert.deepEqual(await journal(f, owner, data), { seq: cursor + 1 });
  assert.equal(third.gate.sessions.snapshot(owner.sessionId).lastSeq, cursor + 1);
});

test("v2 withdrawal preempts journal replay and late rows arrive as history", timeout, async t => {
  const f = await setup(t);
  const owner = await open(f);
  const grant = await activate(f, owner);
  const active = await subscribe(f, owner);
  const cursor = (await owner.send("snapshot")).result.lastSeq;
  const withdrawn = subscribe(f, owner, active.revision);
  const started = Promise.withResolvers<void>();
  const queue = Array.from({ length: 32 }, () => event(owner, grant.data.installationId));
  let received = 0;
  // Same as the Rust outbox: one write in flight, buffered work behind it.
  const replay = (async () => {
    for (const row of queue) {
      const receipt = await journal(f, owner, row);
      assert.equal(receipt.seq, cursor + ++received);
      if (received === 2) started.resolve();
    }
  })();
  replay.catch(started.reject);
  await started.promise;
  const before = performance.now();
  const cleared = await owner.send("clearContext", grant.clear);
  const latency = performance.now() - before;
  const atClear = received;
  const release = await withdrawn;
  await replay;
  assert.equal(cleared.result.active, false);
  assert.ok(atClear < queue.length);
  assert.equal(release.revision, cleared.result.revision);
  assert.equal(release.releasedGrantId, grant.data.supportGrantId);
  assert.equal(release.clientContext, null);
  const page = (await owner.send("events", { after: cursor })).result;
  assert.equal(page.events.length, queue.length);
  for (let n = 0; n < queue.length; n++) {
    const { seq, data } = page.events[n];
    assert.equal(seq, cursor + n + 1);
    assert.equal(data.activity.id, queue[n]!.message.activity.id);
    if (n < 2) assert.equal(data.activity.history, undefined);
    // At most the one request in flight may have committed before withdrawal.
    if (n > atClear) assert.equal(data.activity.history, true);
  }
  assert.equal(page.events.at(-1).data.activity.history, true);
  t.diagnostic("v2 clear after " + atClear + "/" + queue.length + " receipts, " + latency.toFixed(2) + " ms");
});
