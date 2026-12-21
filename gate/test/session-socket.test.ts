import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { protocol } from "../src/session-socket.ts";
import { fixture, secret } from "./session-fixture.ts";

const timeout = { timeout: 15000 };

test("WSS only: lookup, duplicate open, durable receipt, cursor, exclusive writer, pause, restart and revoke", timeout, async t => {
  const f = await fixture(t);
  const { auth, attempt, connect, gate, invitation } = f;
  const missing = await connect(auth);
  assert.equal((await missing.send("lookup", attempt)).error, "session_not_found");
  assert.equal(gate.invitations.inspect(invitation.id).sessions.length, 0);
  const a = await connect(auth);
  const s = (await a.send("open", attempt)).result;
  assert.equal(s.reused, false);
  const { sessionId } = s;
  const bearer = "Bearer " + s.sessionToken;
  const b = await connect(bearer);
  assert.equal((await b.send("resume", { sessionId })).error, "session_busy");
  const other = await connect(bearer, secret());
  assert.equal((await other.send("resume", { sessionId })).error, "unauthorized");
  const replay = await connect(auth, secret());
  assert.equal((await replay.send("open", attempt)).error, "key_conflict");
  const info = await connect(auth);
  assert.equal((await info.send("lookup", attempt)).result.sessionId, sessionId);
  const data = { type: "test", text: "одно событие" };
  const msg = { key: randomUUID(), data };
  const read = a.send("events", { after: s.lastSeq });
  const accepted = (await a.send("message", msg)).result;
  assert.equal(accepted.reused, false);
  assert.equal((await read).result.events[0].data.messageId, accepted.messageId);
  assert.equal((await a.send("message", { ...msg, data: {} })).error, "key_conflict");
  const privateData = { tag: randomUUID() };
  assert.equal((await a.send("context", { data: privateData })).result.active, false);
  await f.sample(sessionId);
  assert.equal((await a.send("context", { data: privateData })).result.active, true);
  const thread = [...f.threads][0]!;
  const describe = () => gate.sessions.agent(thread, "describe", 1) as { clientContext?: object };
  assert.deepEqual(describe().clientContext, privateData);
  const page = (await a.send("events", { after: 0 })).result;
  assert.equal(JSON.stringify(page).includes(privateData.tag), false);
  assert.equal((await a.send("pause")).result.paused, true);
  assert.equal(describe().clientContext, undefined);
  await f.close();
  const second = await f.start();
  const client = await second.connect(auth);
  const resumed = (await client.send("open", attempt)).result;
  assert.equal(resumed.reused, true);
  assert.equal(resumed.agentState, "unknown");
  assert.equal((await client.send("context", { data: privateData })).result.active, false);
  await f.sample(sessionId);
  assert.equal((await client.send("snapshot")).result.agentState, "running");
  assert.equal(resumed.expiresAt, s.expiresAt);
  assert.equal(resumed.sessionId, sessionId);
  assert.deepEqual((await client.send("message", msg)).result,
    { messageId: accepted.messageId, reused: true });
  assert.equal((await client.send("snapshot")).result.lastSeq, page.lastSeq);
  assert.equal(f.threads.size, 1);
  assert.equal(second.gate.invitations.inspect(invitation.id).sessions.length, 1);
  const waiting = client.send("events", { after: page.lastSeq });
  second.gate.invitations.revoke(invitation.id);
  assert.equal((await waiting).error, "invitation_revoked");
});

test("WSS requires version, mTLS binding, valid cursor and original deadline", timeout, async t => {
  const f = await fixture(t, 1);
  const query = f.dial(f.auth, secret(), protocol, f.url + "?x=1");
  await assert.rejects(once(query, "open"), /400/);
  const old = f.dial(f.auth, secret(), "gate.session.v0");
  await assert.rejects(once(old, "open"), /400/);
  const wrong = await f.connect("Invitation " + f.issue("0".repeat(64)).token);
  assert.equal((await wrong.send("open", f.attempt)).error, "certificate_mismatch");
  const a = await f.connect(f.auth);
  const s = (await a.send("open", f.attempt)).result;
  assert.equal((await a.send("events", { after: 999 })).error, "invalid_cursor");
  const pending = a.send("events", { after: s.lastSeq });
  assert.equal((await a.send("events", { after: s.lastSeq })).error, "read_pending");
  assert.equal((await pending).error, "session_expired");
  await sleep(20);
  const b = await f.connect(f.auth);
  assert.equal((await b.send("open", f.attempt)).error, "session_expired");
  const after = await f.connect(f.auth);
  assert.equal((await after.send("lookup", f.attempt)).error, "launch_limit");
  assert.equal(f.threads.size, 1);
});

test("read-only recovery outlives activation, enforces quotas and never creates a new attempt", timeout, async t => {
  const f = await fixture(t, 60);
  const first = f.issue(undefined, { maxSessionDuration: 90, maxLaunches: 1 },
    new Date(Date.now() + 1000).toISOString());
  assert.equal(first.sessionDurationSeconds, 60);
  const token = "Invitation " + first.token;
  const a = await f.connect(token);
  const s = (await a.send("open", f.attempt)).result;
  assert.equal(Date.parse(s.expiresAt) - Date.parse(s.acceptedAt), 60000);
  await a.send("pause");
  const short = f.issue(undefined, { maxSessionDuration: 1, maxLaunchesPerDevice: 1 });
  const more = f.issue(undefined, { maxSessionDuration: 1, maxLaunches: 2 });
  assert.equal(short.sessionDurationSeconds, 1);
  for (const invite of [short, more]) {
    const c = await f.connect("Invitation " + invite.token);
    await c.send("open", f.attempt);
    await c.send("pause");
  }
  await sleep(1100);
  const b = await f.connect(token);
  assert.equal((await b.send("lookup", f.attempt)).result.sessionId, s.sessionId);
  const missing = await f.connect(token);
  assert.equal((await missing.send("lookup", { ...f.attempt, key: randomUUID() })).error, "invitation_expired");
  const spent = await f.connect("Invitation " + short.token);
  assert.equal((await spent.send("lookup", f.attempt)).error, "device_launch_limit");
  const available = await f.connect("Invitation " + more.token);
  assert.equal((await available.send("lookup", f.attempt)).error, "session_expired");
  assert.equal(f.gate.invitations.inspect(more.id).sessions.length, 1);
  assert.equal(f.threads.size, 3);
});

test("WSS loopback mTLS: journal pagination, bounded receipt latency and independent withdrawal", { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const start = performance.now();
  const a = await f.connect(f.auth);
  const s = (await a.send("open", f.attempt)).result;
  const opening = performance.now() - start;
  await f.sample(s.sessionId);
  const delay: number[] = [];
  for (let i = 0; i < 256; i++) {
    const before = performance.now();
    const data = { type: "step", index: i, value: "x".repeat(1000) };
    assert.equal((await a.send("message", { key: String(i), data })).result.reused, false);
    delay.push(performance.now() - before);
  }
  const last = (await a.send("snapshot")).result.lastSeq;
  let cursor = 0, pages = 0, count = 0;
  while (cursor < last) {
    const r = (await a.send("events", { after: cursor })).result;
    assert.ok(r.events.length > 0 && r.events.length <= 100);
    for (const e of r.events) {
      assert.equal(e.seq, ++cursor);
      if (e.type === "message.accepted") count++;
    }
    assert.equal(r.lastSeq, cursor);
    pages++;
  }
  assert.equal(count, 256);
  assert.ok(pages >= 3);
  // 256 FULL commits may take longer than the live T3 observation window.
  // Model a current projection for the withdrawal test, just like a real poll.
  await f.sample(s.sessionId);
  const read = a.send("events", { after: last });
  assert.equal((await a.send("context", { data: { scope: "test" } })).result.active, true);
  const before = performance.now();
  assert.equal((await a.send("context", { data: null })).result.active, false);
  const withdrawal = performance.now() - before;
  assert.ok(withdrawal < 800);
  assert.equal((await read).result.lastSeq, cursor);
  delay.sort((x, y) => x - y);
  const ms = (n: number) => Number(n.toFixed(3));
  t.diagnostic(JSON.stringify({ transport: "loopback-mtls", samples: delay.length, pages,
    openMs: ms(opening), p50Ms: ms(delay[127]!), p95Ms: ms(delay[243]!),
    maxMs: ms(delay.at(-1)!), withdrawalMs: ms(withdrawal) }));
});

test("WSS pages advance across large public messages", timeout, async t => {
  const f = await fixture(t);
  const a = await f.connect(f.auth);
  const s = (await a.send("open", f.attempt)).result;
  await f.sample(s.sessionId);
  const thread = [...f.threads][0]!;
  const after = f.gate.sessions.snapshot(s.sessionId).lastSeq;
  for (let n = 0; n < 6; n++)
    f.gate.sessions.agent(thread, "message", { n, value: "я".repeat(120000) });
  const first = (await a.send("events", { after })).result;
  assert.equal(first.events.length, 4);
  const second = (await a.send("events", { after: first.lastSeq })).result;
  assert.deepEqual([...first.events, ...second.events].map(e => e.data.n), [0,1,2,3,4,5]);
  assert.equal(second.lastSeq, after + 6);
});
