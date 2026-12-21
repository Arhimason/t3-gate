import assert from "node:assert/strict";
import { test } from "node:test";
import { Bridge } from "../src/bridge.mjs";
import { ApiError } from "../src/errors.mjs";

function fixture(t) {
  let now = 10000;
  t.mock.method(Date, "now", () => now);
  const sent = [], polls = [];
  const api = {
    snapshot: { state: "open", agentState: "idle", lastSeq: 0 },
    async session(s, path) {
      if (!path) return api.snapshot;
      polls.push(path);
      if (api.error) throw api.error;
      return { events: api.events };
    },
    async telegram(method, params) {
      sent.push({ method, ...params });
      if (method === "sendChatAction") return api.action?.();
    },
  };
  const b = new Bridge(":memory:", [{ chat: -10, users: [42] }], api, { id: 11 });
  t.after(() => b.db.close());
  b.db.prepare("INSERT INTO sessions VALUES (-10,2,'s','test',0)").run();
  const session = b.active()[0];
  const page = (...events) => {
    api.events = events;
    return b.page(session);
  };
  return { api, b, session, sent, polls, page, advance: ms => { now += ms; } };
}

test("typing uses the session topic, refreshes during a quiet turn and stops on state changes", async t => {
  const { page, sent, polls, advance } = fixture(t);
  const typing = { method: "sendChatAction", chat_id: -10, message_thread_id: 2, action: "typing" };
  let seq = 0;
  const event = type => ({ type, seq: ++seq });
  await page(event("agent.started"), event("agent.idle"));
  assert.deepEqual(sent, []);
  await page(event("agent.started"));
  assert.deepEqual(sent, [typing]);
  advance(1000);
  await page(event("message.accepted"));
  assert.equal(sent.length, 1);
  assert.match(polls.at(-1), /wait=3$/);
  advance(3000);
  await page();
  assert.deepEqual(sent, [typing, typing]);
  for (const stop of ["agent.waiting", "agent.unknown", "agent.idle", "session.cancelling"]) {
    advance(4000);
    await page(event(stop));
    const n = sent.length;
    advance(20000);
    await page();
    assert.match(polls.at(-1), /wait=20$/);
    assert.equal(sent.length, n);
    if (stop !== "session.cancelling") {
      await page(event("agent.started"));
      assert.equal(sent.length, n + 1);
    }
  }
});

test("recovery skips historical activity, restores an active turn, and rechecks after lost polling", async t => {
  const { api, b, session, sent, polls, page, advance } = fixture(t);
  api.snapshot.lastSeq = 2;
  await page({ type: "agent.started", seq: 1 });
  await page({ type: "agent.idle", seq: 2 });
  assert.deepEqual(sent, []);
  api.snapshot = { state: "open", agentState: "running", lastSeq: 2 };
  const resumed = b.active()[0];
  api.events = [];
  await b.page(resumed);
  assert.equal(session.seq, 2);
  assert.equal(polls.at(-1), "/events?after=2&wait=0");
  assert.equal(sent.length, 1);
  api.error = Error("offline");
  await assert.rejects(b.page(resumed), /offline/);
  api.error = null;
  api.snapshot = { state: "open", agentState: "idle", lastSeq: 4 };
  api.events = [{ type: "agent.started", seq: 3 }];
  advance(10000);
  await b.page(resumed);
  assert.equal(sent.length, 1);
});

test("Telegram throttling and slow chat actions never hold up replies or overlap", async t => {
  const { api, session, sent, page, advance } = fixture(t);
  api.action = () => { throw new ApiError("Telegram", 429, 10); };
  await page({ seq: 1, type: "agent.started" }, { seq: 2, type: "message", data: "one" });
  assert.equal(session.seq, 2);
  assert.deepEqual(sent.map(m => m.method), ["sendChatAction", "sendMessage"]);
  advance(9000);
  await page();
  assert.equal(sent.length, 2);
  const pending = Promise.withResolvers();
  api.action = () => pending.promise;
  advance(1000);
  await page({ seq: 3, type: "message", data: "two" });
  advance(5000);
  await page();
  assert.deepEqual(sent.map(m => m.method), ["sendChatAction", "sendMessage", "sendChatAction", "sendMessage"]);
  pending.resolve();
  assert.equal(await page({ seq: 4, type: "session.finished" }), false);
  assert.equal(sent.at(-1).method, "sendMessage");
  assert.equal(sent.length, 5);
});
