import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { attach, share } from "../src/cli.mjs";
import { completeVideo, ownerPeer } from "../src/account.mjs";
import { markerPeer } from "../src/share.mjs";
import { accountKey, resolveLinks } from "../../shared/links.mjs";
import { attachment, checkChat, trustedUrl } from "../src/vk.mjs";

const config = { groupId: 12, ownerId: 42 };
const owner = 2000000017,
  bot = 2000000004;
const event = (text) => ({
  group_id: 12,
  type: "message_new",
  object: { message: { from_id: 42, peer_id: bot, text } },
});

function fixture(t) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "vk-share-"));
  process.chdir(dir);
  mkdirSync("state");
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const log = [],
    rows = [];
  let invited = false,
    promoted = false,
    message;
  const admin = async (action, data) => {
    log.push(action);
    if (action === "list") return rows;
    if (action === "check") return { title: "Thread" };
    if (action === "attach") {
      const [row] = resolveLinks(12, 42, [data]);
      rows.push(row);
      return row;
    }
    assert.fail(action);
  };
  const api = {
    config,
    ownerPeer: (peer) => ownerPeer(accountKey(12, 42), peer),
    async account(method, params) {
      log.push(method);
      if (method === "users.get") return [{ id: 42 }];
      if (method === "messages.createChat") {
        assert.equal(params.title, "Thread");
        return { chat_id: 17 };
      }
      if (method === "bot.addBotToChat") {
        assert.deepEqual(params, { peer_id: owner, bot_id: -12 });
        invited = true;
        return 1;
      }
      if (method === "messages.setMemberRole") {
        assert.equal(invited, true);
        assert.deepEqual(params, { peer_id: owner, member_id: -12, role: "admin" });
        promoted = true;
        return 1;
      }
      if (method === "messages.send") {
        assert.equal(params.peer_id, owner);
        if (message) assert.deepEqual(params, message);
        message = params;
        return 1;
      }
      if (method === "messages.getConversationsById") {
        assert.equal(params.peer_ids, owner);
        return {
          items: [
            {
              peer: { id: owner, type: "chat" },
              chat_settings: { owner_id: 42, title: "Thread" },
              can_write: { allowed: true },
            },
          ],
        };
      }
      if (method === "messages.getConversationMembers") {
        assert.equal(params.peer_id, owner);
        const items = [{ member_id: 42, is_owner: true }];
        if (invited) items.push({ member_id: -12, is_admin: promoted });
        return { items, count: items.length };
      }
      assert.fail(method);
    },
    async call(method) {
      assert.equal(method, "groups.getLongPollServer");
      return { ts: "10" };
    },
    async poll(_, ts) {
      assert.equal(ts, "10");
      return { ts: "11", updates: [event(message.message)] };
    },
  };
  return { api, admin, log };
}

test("share checks T3 first, resolves different peer IDs and resumes after lost response", async (t) => {
  const { api, admin, log } = fixture(t);
  const call = api.account;
  let lost = true;
  api.account = async (...args) => {
    const result = await call(...args);
    if (args[0] === "messages.send" && lost) {
      lost = false;
      throw Error("network");
    }
    return result;
  };
  await assert.rejects(share(api, admin, "t"), /network/);
  assert.deepEqual(log.slice(0, 4), ["list", "check", "users.get", "messages.createChat"]);
  const binding = await share(api, admin, "t", undefined, undefined, undefined, { allowSnoozed: true });
  assert.deepEqual(binding.deliveryPolicy, { allowSnoozed: true });
  assert.equal(binding.chat, bot);
  assert.equal(binding.mode, "all");
  assert.equal(api.ownerPeer(bot), owner);
  await checkChat(api, bot, 42);
  assert.deepEqual(await share(api, admin, "t"), binding);
  assert.ok(log.indexOf("messages.setMemberRole") < log.indexOf("messages.send"));
  for (const action of ["messages.createChat", "bot.addBotToChat", "messages.setMemberRole", "attach"])
    assert.equal(log.filter((x) => x === action).length, 1);
});

test("share resumes after a lost promotion receipt without promoting twice", async (t) => {
  const { api, admin, log } = fixture(t);
  const call = api.account;
  api.account = async (...args) => {
    const result = await call(...args);
    if (args[0] === "messages.setMemberRole") throw Error("lost");
    return result;
  };
  await assert.rejects(share(api, admin, "t"), /lost/);
  assert.ok(!log.includes("messages.send") && !log.includes("attach"));
  assert.equal((await share(api, admin, "t", "mention")).mode, "mention");
  assert.equal((await share(api, admin, "t")).mode, "mention");
  for (const action of ["messages.createChat", "bot.addBotToChat", "messages.setMemberRole"])
    assert.equal(log.filter((x) => x === action).length, 1);
});

test("share verifies admin status and refuses to promote after another member joins", async (t) => {
  const { api, admin, log } = fixture(t);
  const call = api.account;
  let joined = false;
  api.account = async (...args) => {
    if (args[0] === "messages.setMemberRole") {
      assert.equal(joined, false);
      return 1;
    }
    const result = await call(...args);
    if (joined && args[0] === "messages.getConversationMembers") result.items.push({ member_id: 99 });
    return result;
  };
  await assert.rejects(share(api, admin, "t"), /did not confirm/);
  joined = true;
  await assert.rejects(share(api, admin, "t"), /Unexpected VK conversation members/);
  assert.ok(!log.includes("messages.send") && !log.includes("attach"));
});

test("attach leaves permissions in an existing chat unchanged", async (t) => {
  const { api, admin } = fixture(t);
  api.account = async () => assert.fail("unexpected owner API call");
  api.call = async (method) => {
    if (method === "messages.getConversationMembers")
      return { items: [{ member_id: 42, is_owner: true }, { member_id: -12 }] };
    assert.equal(method, "messages.getConversationsById");
    return { items: [{ peer: { id: bot, type: "chat" }, chat_settings: { title: "Old" }, can_write: { allowed: true } }] };
  };
  const binding = await attach(api, admin, "t", bot, "all", { allowSettled: false });
  assert.equal(binding.chat, bot);
  assert.deepEqual(binding.deliveryPolicy, { allowSettled: false });
});

test("busy thread, ambiguous creation and spoofed markers never attach another chat", async (t) => {
  const { api, admin, log } = fixture(t);
  await assert.rejects(
    share(
      api,
      async (action) => {
        if (action === "list") return [];
        throw Error("busy");
      },
      "t",
    ),
    /busy/,
  );
  assert.deepEqual(log, []);
  const original = api.account;
  api.account = async (...args) => {
    const result = await original(...args);
    if (args[0] === "messages.createChat") throw Error("lost");
    return result;
  };
  await assert.rejects(share(api, admin, "t"), /lost/);
  await assert.rejects(share(api, admin, "t"), /Unconfirmed/);
  assert.equal(log.filter((x) => x === "messages.createChat").length, 1);
  const fake = event("test · key");
  fake.object.message.from_id = 55;
  assert.equal(
    markerPeer([fake, event("wrong"), { ...event("test · key"), group_id: 14 }], config, "key"),
    undefined,
  );
});

test("VK video lookup is scoped to the exact sender, peer, cmid and video", async () => {
  const v = { id: 9, owner_id: 42, type: "video_message" };
  const a = { type: "video", video: v };
  const m = { peer_id: 42, from_id: 42, conversation_message_id: 6 };
  const video_message = { ...v, files: { mp4_480: "https://vkvd269.okcdn.ru/file" } };
  const result = { ...m, peer_id: -12, attachments: [{ type: "video_message", video_message }] };
  const api = {
    config,
    ownerPeer: (peer) => (peer === bot ? owner : undefined),
    account: async (method, params) => {
      assert.equal(method, "messages.getByConversationMessageId");
      assert.equal(params.conversation_message_ids, 6);
      assert.equal(params.peer_id, result.peer_id);
      return { items: [result] };
    },
  };
  const resolved = attachment(await completeVideo(api, m, a));
  assert.equal(resolved.kind, "video_note");
  assert.equal(trustedUrl(resolved.url).protocol, "https:");
  assert.throws(() => trustedUrl("https://unrelated.okcdn.ru/file"));
  result.from_id = 88;
  assert.equal(await completeVideo(api, m, a), undefined);
  result.from_id = 42;
  result.conversation_message_id = 7;
  assert.equal(await completeVideo(api, m, a), undefined);
  result.conversation_message_id = 6;
  result.peer_id = owner;
  assert.ok(await completeVideo(api, { ...m, peer_id: bot }, a));
  video_message.id = 14;
  assert.equal(await completeVideo(api, { ...m, peer_id: bot }, a), undefined);
  assert.equal(await completeVideo(api, { ...m, peer_id: 555 }, a), undefined);
});
