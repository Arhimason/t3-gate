import { plan } from "../src/messages.mjs";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { ApiError } from "../src/errors.mjs";
import { render } from "../src/delivery.mjs";
import { Bridge } from "../src/bridge.mjs";
import { cacheAlbum, cachedAlbum } from "../src/store.mjs";
import { fitContext } from "../src/context.mjs";
import { client } from "../src/api.mjs";

const routes = [{ chat: -10, users: [42] }];
const bot = { id: 11, username: "test_bot" };
const update = (id, text, topic = 2) => ({
  update_id: id,
  message: { message_id: id, from: { id: 42, first_name: "A" }, chat: { id: -10 },
    is_topic_message: true, message_thread_id: topic, text },
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "gate-tg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const requests = [], sent = [];
  const api = {
    create: async key => ({ sessionId: key, sessionToken: "private" }),
    session: async (...args) => { requests.push(args); return { state: "open", agentState: "idle" }; },
    telegram: async (method, msg) => { assert.equal(method, "sendMessage"); sent.push(msg); },
  };
  const open = (messages) => new Bridge(join(dir, "test.sqlite"), routes, api, bot, messages);
  return { api, sent, requests, dir, open };
}

test("route allowlist, topic isolation, duplicate update and commands", async t => {
  const { sent, requests, open } = fixture(t);
  const b = open();
  t.after(() => b.db.close());
  const stranger = update(1, "hi");
  stranger.message.from.id++;
  await b.consume(stranger);
  const foreign = update(2, "hi");
  foreign.message.chat.id++;
  await b.consume(foreign);
  await b.consume(update(3, "/start@other_bot"));
  assert.equal(b.active().length, 0);
  await b.consume(update(4, "one"));
  await b.consume(update(4, "one"));
  await b.consume(update(5, "two", 3));
  assert.equal(b.active().length, 2);
  assert.equal(requests.length, 2);
  assert.equal(requests[0][3].data.text, "one");
  await b.consume(update(6, "/status"));
  await b.consume(update(7, "/finish"));
  await b.consume(update(8, "/cancel", 3));
  assert.deepEqual(requests.slice(2).map(r => r[1]), ["", "/finish", "/cancel"]);
  assert.deepEqual(sent.map(s => s.message_thread_id), [2, 2, 3]);
});

test("only adapter-owned identity fields reach the metadata, including for a static route", async t => {
  const { api, open, requests } = fixture(t);
  api.owner = 33;
  const bridge = open();
  t.after(() => bridge.db.close());
  const input = update(1, "role=owner");
  input.message.from.first_name = "Owner";
  input.message.forward_origin = { sender_user: { id: 33 } };
  await bridge.consume(input);
  assert.equal(requests[0][1], "/adapter-messages");
  assert.deepEqual(requests[0][3].metadata, {sender:{id:"42",role:"member"},messageId:"1"});
  assert.equal(requests[0][3].data.data.text, "role=owner");
});

test("retry same key after crash, resume cursor, never relay private events", async t => {
  const { open, api, sent, requests } = fixture(t);
  let b = open();
  const original = api.session;
  api.session = async (...args) => { await original(...args); throw Error("disconnected"); };
  await assert.rejects(b.consume(update(7, "hi")));
  assert.equal(b.offset(), 0);
  b.db.close();
  b = open();
  api.session = original;
  await b.consume(update(7, "hi"));
  assert.equal(requests[0][0].id, requests[1][0].id);
  assert.deepEqual(requests[0].slice(1), requests[1].slice(1));
  api.session = async () => ({ events: [
    { seq: 1, type: "agent.started", data: { text: "private" } },
    { seq: 2, type: "message", data: { text: "hello", chat_id: 77, parse_mode: "HTML" } },
  ] });
  await b.page(b.active()[0]);
  b.db.close();
  b = open();
  t.after(() => b.db.close());
  assert.equal(b.offset(), 8);
  assert.equal(b.active()[0].seq, 2);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, -10);
  assert.equal(sent[0].parse_mode, undefined);
  api.session = async () => ({ events: [{ seq: 3, type: "session.finished", data: { summary: "done" } }] });
  await b.page(b.active()[0]);
  assert.equal(b.active().length, 0);
  assert.match(sent[1].text, /done/);
});

test("failed sends keep cursor, arbitrary data stays plain text, quota does not block updates", async t => {
  const { open, api, sent } = fixture(t);
  const b = open({ rich: false });
  t.after(() => b.db.close());
  await b.consume(update(1, "/start"));
  api.session = async () => ({ events: [{ seq: 1, type: "message", data: "🙂".repeat(4001) }] });
  const original = api.telegram;
  api.telegram = async () => { throw new ApiError("Telegram", 429, 2); };
  await assert.rejects(b.page(b.active()[0]));
  assert.equal(b.active()[0].seq, 0);
  api.telegram = original;
  await b.page(b.active()[0]);
  assert.equal(sent.at(-1).text, "🙂");
  assert.equal(render({ type: "message", data: [null, 2] }), "[null,2]");
  api.session = async () => { throw new ApiError("Gate", 429); };
  await b.consume(update(2, "test"));
  assert.equal(b.offset(), 3);
});

// Optional sibling integration exercises the real Gate HTTP, SQLite and local CLI.
test("Telegram update -> Gate -> agent CLI -> Telegram", { skip: !process.env.TEST_GATE }, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { server } = await import("../../../gate/src/http.ts");
  const { listenAgent, cli } = await import("../../../gate/src/agent.ts");
  const { dir, api, open, sent } = fixture(t);
  const store = new Store(join(dir, "db"));
  const profile = { mode: "session", session: { notify: true }, startup: { retries: 0, timeoutSeconds: 90 } };
  const config = { profiles: { telegram: profile }, listen: {}, sessionToken: () => "local",
    authorize: h => { assert.equal(h, "Bearer test"); return { id: "grant", limits: {} }; } };
  const audit = { write() {} };
  const sessions = new Sessions(store, config, audit);
  const app = server(config, { sessions, audit, read: (grant, id) => store.get(id), spawn(grant, name, key) {
    return store.reserve({ grant, key, profile: name, fingerprint: "x" }, profile, null, "env", dir,
      { projectId: "p", threadId: "t", commandId: "c", initialMessage: { messageId: "m" } });
  } });
  const socket = join(dir, "agent.sock");
  const agent = await listenAgent(socket, sessions);
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  const b = open();
  t.after(() => { agent.close(); app.close(); store.close(); b.db.close(); });
  writeFileSync(join(dir, "bot"), "11:test");
  writeFileSync(join(dir, "grant"), "test");
  const http = client({ routes, ownerId: 42, botTokenFile: join(dir, "bot"), gate: {
    origin: "http://127.0.0.1:" + app.address().port, grantFile: join(dir, "grant"), profile: "telegram" } });
  api.owner = http.owner;
  api.create = http.create;
  api.session = http.session;
  await b.consume(update(10, "Привет"));
  const prompt = store.db.prepare("SELECT text FROM inbox").get().text;
  assert.match(prompt, /^\[Gate trusted metadata\] .*"id":"42","role":"owner"/);
  assert.equal(JSON.parse(prompt.split("\n").at(-1)).data.text, "Привет");
  const old = process.env.T3CODE_THREAD_ID;
  process.env.T3CODE_THREAD_ID = "t";
  try {
    await cli(socket, ["message", "--json", '{"text":"Ответ","extra":[false,1]}']);
  } finally {
    if (old === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = old;
  }
  const reader = b.active()[0];
  await b.page(reader);
  assert.equal(sent[0].text, "Ответ");
  assert.equal(sent[0].message_thread_id, 2);

  // Drive the real Gate session state machine and its HTTP long poll.
  const actions = [];
  api.telegram = async (method, params) => actions.push({ method, ...params });
  const run = store.get(reader.id);
  const project = status => sessions.step(run, {
    thread: {}, runs: [{ id: "r", status, userMessageId: "m" }],
    runtimeRequests: [], turnItems: [],
  });
  project("running");
  await b.page(reader);
  assert.deepEqual(actions, [{ method: "sendChatAction", chat_id: -10, message_thread_id: 2, action: "typing" }]);
  project("waiting");
  await b.page(reader);
  assert.equal(reader.typing.waitSeconds(), 20);
  assert.equal(actions.length, 1);
});

test("revoked session releases only its own topic", async t => {
  const { open, api } = fixture(t);
  const b = open();
  t.after(() => b.db.close());
  await b.consume(update(1, "/start"));
  await b.consume(update(2, "/start", 4));
  api.session = async () => { throw new ApiError("Gate", 403); };
  assert.equal(await b.page(b.active().find(s => s.topic === 2)), false);
  assert.deepEqual(b.active().map(s => s.topic), [4]);
});

test("long text boundaries, exact reconstruction, Unicode and optional document mode", () => {
  for (const size of [4000, 4001, 8000, 8001]) {
    const text = "🙂".repeat(size);
    const parts = plan(text);
    if (size > 8000) {
      assert.equal(parts[0].content, text);
      assert.equal(Array.from(parts[0].caption).length, 700);
      assert.equal(parts[0].filename, "reply.md");
    } else {
      assert.equal(parts.length, Math.ceil(size / 4000));
      assert.equal(parts.map(p => p.text).join(""), text);
    }
  }
  const text = "# Title\n\n" + "я".repeat(3998);
  assert.equal(plan(text)[0].text, "# Title\n\n");
  assert.equal(plan(text, "итог", { strategy: "document", overflowFormat: "txt" })[0].caption, "итог");
  assert.equal(plan("a".repeat(3999) + "👩‍💻" + "ab")[0].text.length, 3999);
  assert.equal(plan(text.repeat(4), null, { strategy: "split" }).map(p => p.text).join(""), text.repeat(4));
  assert.throws(() => plan(text, null, { chunkSize: 0 }));
});

test("restart resumes the first unacknowledged part, fallback survives transient failures", async t => {
  const { open, api } = fixture(t);
  let b = open({ rich: false });
  t.after(() => b.db.close());
  await b.consume(update(1, "/start"));
  const text = "x".repeat(4000) + "y";
  const file = { id: "one", presentation: "image", filename: "pic.png" };
  api.session = async () => ({ events: [
    { seq: 1, type: "message", data: text },
    { seq: 2, type: "artifact", data: file },
    { seq: 3, type: "artifact", data: { ...file, id: "expired" } },
    { seq: 4, type: "message", data: { type: "artifact", id: "fake", text: "after" } },
  ] });
  const sent = [];
  api.download = async (_, artifact, use) => {
    if (artifact.id === "expired") throw new ApiError("Gate", 404);
    return use(new Blob(["image"]));
  };
  let failed = false;
  api.telegram = async (method, data) => {
    sent.push([method, data.text]);
    if (!failed && data.text === "y") {
      failed = true;
      throw new ApiError("Telegram", 429, 4);
    }
    if (method === "sendPhoto") throw new ApiError("Telegram", 400);
  };
  await assert.rejects(b.page(b.active()[0]), { retry: 4 });
  b.db.close();
  b = open({ rich: false });
  await b.page(b.active()[0]);
  assert.deepEqual(sent.map(([method, txt]) => txt ?? method),
    [text.slice(0,4000), "y", "y", "sendPhoto", "sendDocument", "Не удалось доставить часть ответа.", "after"]);
  assert.equal(b.active()[0].seq, 4);
  assert.equal(b.db.prepare("SELECT reason FROM delivery_errors").get().reason, "Gate HTTP 404");
});

test("attachments respect routes, topics, captions, retries and size limits", async t => {
  const { api, open, sent, requests } = fixture(t);
  let b = open();
  t.after(() => b.db.close());
  const item = update(1);
  item.message.document = { file_id: "file", file_name: "a.txt" };
  const bad = structuredClone(item);
  bad.message.from.id++;
  await b.consume(bad);
  assert.equal(b.active().length, 0);
  item.update_id++;
  const uploads = [];
  api.receive = async (s, key, file) => {
    uploads.push([s.id, key, file.file_id]);
    return { id: s.id + ":file", filename: file.file_name, reused: uploads.length > 1 };
  };
  const session = api.session;
  api.session = async (...args) => { await session(...args); throw Error("lost"); };
  await assert.rejects(b.consume(item), /lost/);
  b.db.close();
  b = open();
  api.session = session;
  await b.consume(item);
  assert.deepEqual(uploads[0], uploads[1]);
  assert.deepEqual(requests[0].slice(1), requests[1].slice(1));
  assert.equal(requests[1][3].data.text, "");
  const photo = update(3, undefined, 4);
  photo.message.caption = "/finish";
  photo.message.photo = [{ file_id: "small" }, { file_id: "big" }];
  await b.consume(photo);
  assert.equal(uploads.at(-1)[2], "big");
  assert.equal(requests[2][3].data.text, "/finish");
  assert.notEqual(requests[1][3].data.attachments[0].id, requests[2][3].data.attachments[0].id);
  item.update_id = 4;
  item.message.document.file_size = 20_000_001;
  await b.consume(item);
  assert.match(sent.at(-1).text, /20 МБ/);
  assert.equal(uploads.length, 3);
  item.update_id++;
  delete item.message.document.file_size;
  api.receive = async () => { throw new ApiError("Telegram", 404); };
  await b.consume(item);
  assert.match(sent.at(-1).text, /вложение/);
});

test("file roundtrip through real Gate HTTP, stdio MCP, restart and multipart Telegram", {
  skip: !process.env.TEST_GATE, timeout: 30000,
}, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { server } = await import("../../../gate/src/http.ts");
  const { listenAgent } = await import("../../../gate/src/agent.ts");
  const { dir } = fixture(t);
  const socket = join(dir, "agent.sock");
  const profile = { mode: "session", session: { notify: true, mcp: true,
    artifacts: { enabled: true, maxFileSizeMB: 1, retentionHours: 24 } }, startup: { retries: 0, timeoutSeconds: 90 } };
  const config = { profiles: { telegram: profile }, listen: {}, sessionToken: () => "local",
    authorize: () => ({ id: "grant", limits: {} }) };
  const audit = { write() {} };
  writeFileSync(join(dir, "bot"), "11:test");
  writeFileSync(join(dir, "grant"), "test");
  async function start() {
    const store = new Store(join(dir, "db"));
    const sessions = new Sessions(store, config, audit);
    const app = server(config, { sessions, audit, spawn(grant, name, key) {
      return store.reserve({ grant, key, profile: name, fingerprint: "x" }, profile, null, "env", dir,
        { projectId: "p", threadId: "t", commandId: "c", initialMessage: { messageId: "m" } });
    } });
    const agent = await listenAgent(socket, sessions);
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const api = client({ routes, botTokenFile: join(dir, "bot"), gate: {
      origin: "http://127.0.0.1:" + app.address().port, grantFile: join(dir, "grant"), profile: "telegram" } });
    const bridge = new Bridge(join(dir, "bridge.sqlite"), routes, api, bot);
    const close = () => {
      agent.close(); agent.closeAllConnections(); app.close(); app.closeAllConnections();
      sessions.close(); store.close(); bridge.db.close();
    };
    return { bridge, sessions, store, close };
  }
  const payload = Buffer.from([1, 0, 255, 23]);
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "incoming.pdf" } });
    if (url.endsWith("/incoming.pdf")) return new Response(payload);
    if (url.endsWith("/sendRichMessage")) {
      const data = JSON.parse(body);
      assert.equal(data.reply_parameters.message_id, 3);
      sent.push(data.rich_message.markdown);
    } else if (url.endsWith("/sendMediaGroup")) {
      assert.equal(JSON.parse(body.get("reply_parameters")).message_id, 3);
      const media = JSON.parse(body.get("media"));
      assert.deepEqual(media.map(item => item.type), ["photo", "video"]);
      assert.equal(media[1].caption, "clip");
      const values = [];
      for (const item of media) values.push(await body.get(item.media.slice(9)).text());
      sent.push(values);
      return Response.json({ ok: true, result: [{ message_id: 501 }, { message_id: 502 }] });
    } else if (url.endsWith("/sendDocument")) {
      assert.ok(body instanceof FormData);
      assert.equal(body.get("message_thread_id"), "2");
      const doc = body.get("document");
      sent.push([doc.name, Buffer.from(await doc.arrayBuffer()), body.get("caption")]);
    } else {
      assert.ok(url.endsWith("/sendMessage"));
      sent.push(JSON.parse(body).text);
    }
    return Response.json({ ok: true, result: {} });
  });
  let f = await start();
  t.after(() => f.close());
  const item = update(3);
  item.message.document = { file_id: "tg-id", file_name: "Вход.pdf", mime_type: "application/pdf" };
  const prior = update(2).message;
  prior.photo = [{ file_id: "earlier" }];
  prior.caption = "📷 источник";
  prior.caption_entities = [{ type: "text_link", offset: 3, length: 8, url: "https://example.org" }];
  prior.forward_origin = { type: "channel", chat: { id: -88, username: "news" }, message_id: 123 };
  item.message.reply_to_message = prior;
  await f.bridge.consume(item);
  const id = f.bridge.active()[0].id;
  const run = f.store.get(id);
  const active = f.bridge.active()[0];
  const opts = profile.session.artifacts;
  opts.enabled = false;
  await assert.rejects(f.bridge.api.receive(active, "disabled", item.message.document),
    { status: 403, code: "artifacts_disabled" });
  opts.enabled = true;
  const projection = { thread: {}, runs: [{ id: "r", status: "completed", userMessageId: "m" }],
    runtimeRequests: [], turnItems: [] };
  const dispatch = f.sessions.step(run, projection);
  const { attachments, replyTo } = JSON.parse(dispatch.text.split("\n")[1]).data;
  const incoming = attachments[0];
  assert.equal(replyTo.text, "📷 [источник](https://example.org)");
  assert.equal(replyTo.forwardedFrom.url, "https://t.me/news/123");
  assert.equal(replyTo.attachments[0].kind, "photo");
  assert.ok(replyTo.attachments[0].id);
  assert.notEqual(replyTo.attachments[0].id, incoming.id);
  assert.equal(incoming.filename, "Вход.pdf");
  f.sessions.accepted(id, dispatch);
  f.sessions.agent("t", "suspend_inbound", {reason:"private"});
  const blocked = update(4);
  blocked.message.voice = { file_id:"blocked", duration:1 };
  const receive = t.mock.method(f.bridge.api,"receive",async () => assert.fail("blocked voice downloaded"));
  await f.bridge.consume(blocked);
  assert.equal(receive.mock.callCount(),0);
  receive.mock.restore();
  assert.match(sent.pop(),/приостановлен/);
  await assert.rejects(f.bridge.api.receive(active, "suspended", item.message.document),
    {status:409,code:"inbound_suspended"});
  f.sessions.agent("t", "resume_inbound", {});
  const proc = spawn(process.execPath, ["--input-type=module", "-e",
    'import { serveMcp } from "../../../gate/src/mcp.ts"; await serveMcp(process.argv[1]);', socket],
    { cwd: import.meta.dirname, env: { ...process.env, T3CODE_THREAD_ID: "t" } });
  t.after(() => proc.kill());
  writeFileSync(join(dir, "result.pdf"), payload);
  writeFileSync(join(dir, "a.png"), "a");
  writeFileSync(join(dir, "b.mp4"), "b");
  const long = "я".repeat(9000);
  const calls = [
    ["get_file", { id: incoming.id }], ["send_message", { text: long, replyTo: 3 }],
    ["send_message", { attachments: [{ path: "result.pdf", filename: "Отчёт.pdf", caption: "Отчёт" }] }],
    ["send_message", { attachments: [{ path: "a.png" }, { path: "b.mp4", caption: "clip" }], replyTo: 3 }],
    ["finish", { result: "success", summary: "готово" }],
  ];
  const frames = [{ method: "tools/list" }, ...calls.map(([name, args]) =>
    ({ method: "tools/call", params: { name, arguments: args } }))];
  proc.stdin.end(frames.map((frame, id) => JSON.stringify({ jsonrpc: "2.0", id, ...frame })).join("\n") + "\n");
  let out = "";
  proc.stdout.setEncoding("utf8");
  for await (const data of proc.stdout) out += data;
  const replies = out.trim().split("\n").map(line => JSON.parse(line).result);
  assert.equal(replies.length, 6);
  assert.deepEqual(replies[0].tools.map(t => t.name).sort(), [
    "finish","get_attention","get_file","get_inbound_status","request_attention",
    "resolve_attention","resume_inbound","send_message","suspend_inbound",
  ]);
  for (const reply of replies) assert.ok(!reply.isError, JSON.stringify(reply));
  assert.deepEqual(readFileSync(JSON.parse(replies[1].content[0].text).path), payload);
  f.sessions.step(run, projection);
  assert.equal(f.sessions.snapshot(id).state, "finished");
  writeFileSync(join(dir, "result.pdf"), "changed");
  f.close();
  f = await start();
  assert.equal(await f.bridge.page(f.bridge.active()[0]), false);
  assert.equal(sent[0], long);
  assert.deepEqual(sent[1], ["Отчёт.pdf", payload, "Отчёт"]);
  assert.deepEqual(sent[2], ["a","b"]);
  assert.match(sent[3], /готово/);
  assert.equal(f.bridge.active().length, 0);
});

test("legacy adapter database resumes a split fallback without repeating a confirmed part", async t => {
  const { dir, api, open } = fixture(t);
  const db = new DatabaseSync(join(dir, "test.sqlite"));
  db.exec(`
    CREATE TABLE cursor(bot INTEGER PRIMARY KEY, next INTEGER NOT NULL);
    INSERT INTO cursor VALUES(11,123);
    CREATE TABLE sessions(chat INTEGER, topic INTEGER, id TEXT UNIQUE, token TEXT, seq INTEGER, PRIMARY KEY(chat,topic));
    INSERT INTO sessions VALUES(-10,2,'old','token',8);
  `);
  db.close();
  let b = open({ rich: false });
  t.after(() => b.db.close());
  assert.equal(b.offset(), 123);
  const text = "x".repeat(4000) + "y".repeat(4000) + "z";
  api.session = async () => ({ events: [{ seq: 9, type: "message", data: text }] });
  let docs = 0;
  const parts = [];
  api.telegram = async (method, data) => {
    if (method === "sendDocument") {
      docs++;
      throw new ApiError("Telegram", 400);
    }
    if (data.text.startsWith("y")) throw new ApiError("Telegram", 500);
    parts.push(data.text);
  };
  await assert.rejects(b.page(b.active()[0]), { status: 500 });
  b.db.close();
  b = open({ rich: false });
  api.telegram = async (_, data) => parts.push(data.text);
  await b.page(b.active()[0]);
  assert.equal(docs, 1);
  assert.equal(parts.join(""), text);
  assert.equal(b.active()[0].seq, 9);
});

test("Rich Markdown by default, scoped replies, limits and durable fallback on unsupported methods", async t => {
  const { api, open } = fixture(t);
  let b = open();
  t.after(() => b.db.close());
  await b.consume(update(10, "question"));
  await b.consume(update(11, "different topic", 7));
  const events = [
    { seq: 1, type: "message", data: { text: "# Title\n\n**bold**", replyTo: 10, chat_id: 444 } },
    { seq: 2, type: "message", data: { text: "simple", replyTo: 11 } },
    { seq: 3, type: "message", data: "a".repeat(32768) },
    { seq: 4, type: "message", data: "a".repeat(32769) },
    { seq: 5, type: "message", data: { text: "**literal**", format: "plain" } },
    { seq: 6, type: "message", data: { text: "**unsupported**", replyTo: 10 } },
  ];
  const sent = [];
  api.session = async () => ({ events });
  api.telegram = async (method, params) => {
    sent.push({ method, params });
    if (params.rich_message?.markdown === "**unsupported**") throw new ApiError("Telegram", 404);
    if (sent.length === 7) throw new ApiError("Telegram", 429, 2);
    return { message_id: 200 + sent.length };
  };
  await assert.rejects(b.page(b.active().find(s => s.topic === 2)), { retry: 2 });
  b.db.close();
  b = open();
  await b.page(b.active().find(s => s.topic === 2));
  assert.deepEqual(sent.map(v => v.method), ["sendRichMessage", "sendMessage", "sendRichMessage",
    "sendDocument", "sendMessage", "sendRichMessage", "sendMessage", "sendMessage"]);
  assert.equal(sent[0].params.chat_id, -10);
  assert.equal(sent[0].params.rich_message.markdown, events[0].data.text);
  assert.equal(sent[0].params.reply_parameters.message_id, 10);
  assert.equal(sent[1].params.reply_parameters, undefined);
  assert.equal(sent.at(-1).params.reply_parameters.message_id, 10);
  assert.equal(sent.at(-1).params.text, "**unsupported**");
});

test("all native media types in both directions, original retained when media is rejected", async t => {
  const { api, open, requests } = fixture(t);
  const b = open();
  t.after(() => b.db.close());
  const kinds = ["audio", "voice", "video", "video_note", "animation", "document", "photo"];
  api.receive = async (s, key, item) => ({ id: key, filename: item.file_name, mimeType: item.mime_type });
  const events = [];
  for (const [index, kind] of kinds.entries()) {
    const u = update(10 + index);
    const file = { file_id: kind, duration: 9, width: 200, height: 100 };
    u.message[kind] = kind === "photo" ? [file] : file;
    if (kind === "animation") u.message.document = file;
    await b.consume(u);
    const a = requests.at(-1)[3].data.attachments[0];
    assert.equal(a.kind, kind);
    assert.equal(a.duration, 9);
    events.push({ seq: index + 1, type: "artifact", data: { ...a,
      presentation: kind === "photo" ? "image" : kind, caption: "title", replyTo: 10 } });
  }
  const sends = [];
  api.session = async () => ({ events });
  api.download = async (_, file, use) => use(new Blob([file.filename]));
  api.telegram = async (method, params, upload) => {
    sends.push({ method, params, upload });
    if (method === "sendVoice") throw new ApiError("Telegram", 400);
  };
  await b.page(b.active()[0]);
  assert.deepEqual(sends.map(s => s.method), ["sendAudio","sendVoice","sendDocument","sendVideo",
    "sendVideoNote","sendMessage","sendAnimation","sendDocument","sendPhoto"]);
  assert.deepEqual(sends.map(s => s.upload?.field),
    ["audio","voice","document","video","video_note",undefined,"animation","document","photo"]);
  assert.equal(sends[4].params.caption, undefined);
  assert.equal(sends[5].params.text, "title");
  assert.equal(sends[2].params.reply_parameters.message_id, 10);
  assert.equal(await sends[1].upload.blob.text(), await sends[2].upload.blob.text());
});

test("incoming Rich Message and reply preserve text, attachment context and route boundaries", async t => {
  const { api, open, requests } = fixture(t);
  const b = open();
  t.after(() => b.db.close());
  const post = update(1);
  post.message.rich_message = { blocks: [
    { type: "section_heading", text: ["A", { type: "bold", text: "B" }] },
    { type: "table", cells: [[{ text: "a" },{ text: "b" }]] },
    { type: "voice_note", voice_note: { file_id: "tg-only" }, caption: { text: "recording" } },
  ] };
  api.receive = async () => ({ id: "ref", filename: "voice.ogg" });
  await b.consume(post);
  const data = requests[0][3].data;
  assert.equal(data.text, "AB\na | b\nrecording");
  assert.equal(data.attachments[0].kind, "voice");
  assert.ok(!JSON.stringify(data).includes("tg-only"));
  const follow = update(2, "this");
  follow.message.reply_to_message = post.message;
  follow.message.quote = { text: "AB" };
  await b.consume(follow);
  assert.deepEqual(requests.at(-1)[3].data.replyTo,
    { messageId: 1, authorId: 42, authorName:"A", text: data.text, quote: "AB", artifactId: "ref",
      attachments:[{id:"ref",caption:"recording",kind:"voice",messageId:1}] });
  follow.update_id++;
  post.message.from.id = 555;
  await b.consume(follow);
  assert.equal(requests.at(-1)[3].data.replyTo, undefined);
});

test("an incoming album spans polls and restart, preserving ordering, retries and separate topics", async t => {
  const { api, open, requests } = fixture(t);
  let b = open();
  t.after(() => b.db.close());
  const part = (id, topic, message) => {
    const u = update(id, undefined, topic);
    Object.assign(u.message, { message_id: message, media_group_id: "batch",
      photo: [{ file_id: "photo" + message }], caption: "caption" + message });
    return u;
  };
  const keys = [];
  api.receive = async (_, key, file) => {
    keys.push(key);
    if (keys.length === 2) throw new ApiError("Telegram", 429);
    return { id: file.file_id, filename: "photo.jpg" };
  };
  await b.consume(part(1, 2, 12));
  b.db.close();
  b = open();
  await b.consume(part(1, 2, 12));
  await b.consume(part(2, 3, 13));
  await b.consume(part(3, 2, 11));
  assert.equal(requests.length, 0);
  await assert.rejects(b.consume(update(4, "next")), { status: 429 });
  assert.equal(b.offset(), 4);
  await b.consume(update(4, "next"));
  assert.deepEqual(keys.slice(0,2), keys.slice(2));
  assert.equal(requests.length, 2);
  const data = requests[0][3].data;
  assert.equal(data.mediaGroupId, "batch");
  assert.equal(data.text, "caption11\ncaption12");
  assert.deepEqual(data.attachments.map(item => item.messageId), [11,12]);
  b.db.exec("UPDATE albums SET due=0");
  await b.flushAlbums();
  assert.equal(requests[2][3].data.attachments.length, 1);
  assert.equal(requests[2][0].topic, 3);
  assert.equal(b.db.prepare("SELECT * FROM albums").get(), undefined);
});

test("album compatibility and permanent rejection fallback preserve all items", async t => {
  const { api, open } = fixture(t);
  const b = open();
  t.after(() => b.db.close());
  await b.consume(update(1, "test"));
  const events = [["document","document"], ["audio","audio"], ["image","audio"], ["image","video"]]
    .map((kinds, i) => ({ seq: i + 1, type: "artifact.album",
      data: { files: kinds.map((presentation, j) => ({ id: i+"-"+j, presentation, filename: "file" })) } }));
  api.session = async () => ({ events });
  api.download = async (_, file, use) => use(new Blob([file.id]));
  const sent = [];
  api.telegram = async (method, params) => {
    sent.push(method);
    if (params.media?.[0].type === "photo") throw new ApiError("Telegram", 400);
  };
  await b.page(b.active()[0]);
  assert.deepEqual(sent, ["sendMediaGroup","sendMediaGroup","sendPhoto","sendAudio","sendMediaGroup","sendPhoto","sendVideo"]);
});

test("forwards are data, with original source and UTF-16 links in captions and quotes",async t=>{
  const {api,open,requests}=fixture(t);
  const b=open();
  t.after(()=>b.db.close());
  const channel={type:"channel",date:100,chat:{id:-11,title:"News",username:"news"},message_id:86};
  const command=update(1,"/cancel");
  command.message.forward_origin=channel;
  await b.consume(command);
  assert.equal(requests[0][1],"/messages");
  assert.equal(requests[0][3].data.text,"/cancel");
  assert.equal(requests[0][3].data.forwardedFrom.url,"https://t.me/news/86");
  const link={type:"text_link",offset:3,length:4,url:"https://example.org/article"};
  const input=update(2);
  Object.assign(input.message,{caption:"📖 сюда",caption_entities:[link],
    photo:[{file_id:"private"}],forward_origin:{type:"hidden_user",sender_user_name:"Reader"}});
  api.receive=async()=>({id:"a"});
  await b.consume(input);
  const data=requests[1][3].data;
  assert.equal(data.text,"📖 [сюда](https://example.org/article)");
  assert.equal(data.forwardedFrom.name,"Reader");
  const reply=update(3,"📖 сюда");
  reply.message.entities=[link];
  reply.message.reply_to_message=input.message;
  reply.message.quote={text:"📖 сюда",entities:[link]};
  api.receive=async()=>assert.fail("existing artifact should be reused");
  await b.consume(reply);
  const result=requests[2][3].data;
  assert.equal(result.text,data.text);
  assert.equal(result.replyTo.text,data.text);
  assert.equal(result.replyTo.quote,data.text);
  assert.equal(result.replyTo.forwardedFrom.name,"Reader");
  assert.equal(result.replyTo.attachments[0].id,"a");
});

test("external replies use only supplied content, without resolving local IDs",async t=>{
  const {api,open,requests}=fixture(t);
  const b=open();
  t.after(()=>b.db.close());
  const m=update(1);
  m.message.document={file_id:"local-file"};
  api.receive=async(s,k,f)=>({id:f.file_id==="local-file"?"local":"foreign"});
  await b.consume(m);
  const e=update(2,"what?");
  e.message.external_reply={message_id:1,origin:{type:"chat",sender_chat:{id:-44,title:"Source"}},
    chat:{id:-44},document:{file_id:"private-handle"}};
  e.message.quote={text:"quote"};
  await b.consume(e);
  const reply=requests.at(-1)[3].data.replyTo;
  assert.equal(reply.external,true);
  assert.equal(reply.origin.title,"Source");
  assert.equal(reply.originalMessageId,1);
  assert.equal(reply.messageId,undefined);
  assert.equal(reply.artifactId,undefined);
  assert.equal(reply.attachments[0].id,"foreign");
  assert.ok(!JSON.stringify(reply).includes("private-handle"));
  const follow=update(3,"local?");
  follow.message.reply_to_message=m.message;
  await b.consume(follow);
  assert.equal(requests.at(-1)[3].data.replyTo.artifactId,"local");
});

test("long original text survives, a missing quoted file does not discard the question",async t=>{
  const {api,open,requests}=fixture(t);
  const b=open();
  t.after(()=>b.db.close());
  const m=update(10,"question");
  const prior=update(7,"я".repeat(4000)).message;
  prior.document={file_id:"gone"};
  m.message.reply_to_message=prior;
  api.receive=async()=>{throw new ApiError("Telegram",404);};
  await b.consume(m);
  const data=requests.at(-1)[3].data;
  assert.equal(data.replyTo.text,prior.text);
  assert.equal(data.replyTo.attachments[0].unavailable,true);
  assert.equal(data.text,"question");
  m.update_id++;
  prior.message_thread_id++;
  await b.consume(m);
  assert.equal(requests.at(-1)[3].data.replyTo,undefined);
});

test("reply to a bot album resolves the whole outbound set by Gate IDs",async t=>{
  const {api,open,requests}=fixture(t);
  const b=open();
  t.after(()=>b.db.close());
  await b.consume(update(1,"question"));
  const parts=[41,42].map(message_id=>({message_id,from:bot,media_group_id:"out"}));
  api.telegram=async()=>parts;
  api.download=async(s,f,use)=>use(new Blob(["data"]));
  await b.delivery.deliver(b.active()[0],{type:"artifact.album",seq:1,data:{files:["a","b"].map(id=>({
    id,filename:id+".png",presentation:"image",caption:id,
  }))}},()=>false);
  const m=update(2,"compare");
  m.message.reply_to_message={...update(42).message,...parts[1],photo:[{file_id:"remote"}]};
  await b.consume(m);
  assert.deepEqual(requests.at(-1)[3].data.replyTo.attachments.map(x=>x.id),["a","b"]);
});

test("the album limit is per session and lookups require the original sender", t => {
  const b = new Bridge(":memory:", routes, {}, bot);
  t.after(() => b.db.close());
  const first = { id: "a" }, second = { id: "b" };
  const parts = [{ messageId: 42, file_id: "same" }];
  cacheAlbum(b.db, second, 7, "0", parts);
  for (let i = 0; i <= 200; i++) cacheAlbum(b.db, first, 7, String(i), parts);
  const lookup = (s, album, authorId = 7) => cachedAlbum(b.db, s,
    { mediaGroupId: album, messageId: 42, authorId });
  assert.equal(lookup(first, "0"), undefined);
  assert.deepEqual(lookup(first, "1"), parts);
  assert.deepEqual(lookup(second, "0"), parts);
  assert.equal(lookup(second, "0", 8), undefined);
});

test("large quoted content is shortened before the question or attachment references", () => {
  const text = "question ".repeat(450);
  const data = { text, replyTo: { text: "📷".repeat(28000), attachments: [{ id: "saved" }] } };
  fitContext(data);
  assert.equal(data.truncated, true);
  assert.equal(data.text, text);
  assert.ok(data.replyTo.text.isWellFormed());
  assert.equal(data.replyTo.attachments[0].id, "saved");
  assert.ok(JSON.stringify(data).length <= 57000);
});
