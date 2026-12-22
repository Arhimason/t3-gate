import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrate } from "../migrate.mjs";
import { accountKey, destinationKey } from "../../shared/links.mjs";

test("upgrade is atomic and the adapter MCP can use a migrated session", {
  skip: !process.env.TEST_GATE, timeout: 15000,
}, async t => {
  const { Store } = await import("../../../gate/src/store.ts");
  const { Sessions } = await import("../../../gate/src/sessions.ts");
  const { createBindingTable } = await import("../../../gate/src/bindings.ts");
  const { listenAgent } = await import("../../../gate/src/agent.ts");
  const dir = mkdtempSync(join(tmpdir(), "gate-upgrade-"));
  const links = join(dir, "links.sqlite");
  const socket = join(dir, "agent.sock");
  const store = new Store(join(dir, "gate.sqlite"));
  const db = store.db;
  const profile = { mode: "session", session: { notify: true } };
  const config = { profiles: { test: profile }, sessionToken: () => "token" };
  const sessions = new Sessions(store, config, { write() {} });
  t.after(() => { sessions.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const binding = sessions.bindings.create({ id: "grant", limits: {} }, profile, {
    action: "attach", threadId: "thread", profile: "test", server: "telegram",
    account: "old", destination: "old", route: "old",
  }, { root: dir, projectId: "p", env: "env", signature: "original", previous: false });
  sessions.enqueue(binding.id, "pending", "messages", { text: "queued" });
  const pending = db.prepare("SELECT * FROM inbox").get();
  db.exec(`CREATE TABLE telegram_bindings AS SELECT id,threadId,11 AS bot,42 AS owner,
    -123 AS chat,'Private' AS title,'mention' AS mode,since,signature,1 AS ready,previous,restored
    FROM thread_bindings; DROP TABLE thread_bindings;`);
  const upgrade = sig => {
    try { return migrate(db, links, createBindingTable, sig, "new"); }
    finally { db.exec("DETACH DATABASE adapter"); }
  };
  assert.throws(() => upgrade("mismatch"), /Unexpected MCP/);
  assert.equal(upgrade("original"), 1);
  assert.equal(upgrade("original"), 0);
  const moved = sessions.bindings.byThread("thread");
  assert.equal(moved.id, binding.id);
  assert.equal(moved.signature, "new");
  assert.equal(moved.account, accountKey(11, 42));
  assert.equal(moved.destination, destinationKey(-123));
  assert.equal(moved.previous, 0);
  assert.equal(moved.ready, 1);
  assert.deepEqual(db.prepare("SELECT * FROM inbox").get(), pending);

  const agent = await listenAgent(socket, sessions);
  t.after(() => agent.close());
  const child = spawn(process.execPath, [
    join(import.meta.dirname, "../mcp.mjs"), join(import.meta.dirname, "../../../gate/src/main.ts"), socket, links,
  ], { env: { ...process.env, T3CODE_THREAD_ID: "thread" }, stdio: ["pipe","pipe","inherit"] });
  const closed = once(child, "close");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", s => output += s);
  child.stdin.end([
    { id: 1, method: "tools/list" },
    { id: 2, method: "tools/call", params: { name: "get_chat_info", arguments: {} } },
    { id: 3, method: "tools/call", params: { name: "send_message", arguments: { text: "reply" } } },
  ].map(m => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n");
  assert.equal((await closed)[0], 0);
  const [list, info, reply] = output.trim().split("\n").map(line => JSON.parse(line).result);
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), [
    "get_attention","get_chat_info","get_inbound_status","request_attention",
    "resolve_attention","resume_inbound","send_message","suspend_inbound",
  ]);
  assert.deepEqual(JSON.parse(info.content[0].text), {
    title: "Private", mode: "mention", access: "group-members", files: false,
  });
  assert.ok(!reply.isError);
  const page = await sessions.page(moved.id, 0, 0, new AbortController().signal);
  assert.deepEqual(page.events.at(-1).data, { text: "reply" });
});
