import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { accountKey } from "../../shared/links.mjs";
import { isChat, isId, randomId } from "./vk.mjs";
import { peerStore } from "./account.mjs";

export function markerPeer(events, config, marker) {
  for (const event of events) {
    const m = event.object?.message;
    if (
      event.group_id === config.groupId &&
      event.type === "message_new" &&
      m?.from_id === config.ownerId &&
      isChat(m.peer_id) &&
      m.text?.endsWith(" · " + marker)
    )
      return m.peer_id;
  }
}

export async function personalChat(api, peer, creating = false) {
  const { ownerId } = api.config;
  const { items } = await api.account("messages.getConversationsById", { peer_ids: peer });
  const chat = items.find((i) => i.peer.id === peer && i.peer.type === "chat");
  if (!chat || chat.chat_settings?.owner_id !== ownerId || !chat.can_write?.allowed)
    throw Error("Expected a conversation owned by ownerId");
  const bot = await chatBot(api, peer, creating);
  return { title: chat.chat_settings.title, invited: !!bot, admin: !!bot?.is_admin };
}

async function chatBot(api, peer, creating) {
  const { ownerId, groupId } = api.config;
  const { items: members, count } = await api.account("messages.getConversationMembers", { peer_id: peer, count: 200 });
  if (
    !members.some((m) => m.member_id === ownerId && m.is_owner) ||
    (creating && (count > members.length || members.some((m) => ![ownerId, -groupId].includes(m.member_id))))
  )
    throw Error("Unexpected VK conversation members");
  return members.find((m) => m.member_id === -groupId);
}

async function setupNewChat(api, peer) {
  const member_id = -api.config.groupId;
  const info = await personalChat(api, peer, true);
  if (info.admin) return;
  if (!info.invited) {
    await api.account("bot.addBotToChat", { peer_id: peer, bot_id: member_id });
    const bot = await chatBot(api, peer, true);
    if (!bot) throw Error("Bot not found in the new chat. Retry share.");
    if (bot.is_admin) return;
  }
  await api.account("messages.setMemberRole", { peer_id: peer, member_id, role: "admin" });
  if (!(await chatBot(api, peer, true))?.is_admin)
    throw Error("VK did not confirm bot admin rights. Retry share to resume this conversation.");
}

// The bot may have no access to getConversations even when it receives Long Poll.
// Bind the two views by a one-time marker sent by the owner, never by chat title.
export async function confirmPair(api, db, account, pending, server) {
  let ts = pending.ts;
  for (let attempt = 0; attempt < 4; attempt++) {
    const batch = await api.poll(server, ts);
    if (batch.failed) throw Error("Long Poll history expired. Check the pending conversation before retrying.");
    const peer = markerPeer(batch.updates, api.config, pending.marker);
    if (peer) {
      const info = await personalChat(api, pending.ownerPeer, true);
      if (!info.invited) throw Error("Bot not found in the new chat");
      db.prepare("INSERT INTO pairs VALUES(?,?,?)").run(account, peer, pending.ownerPeer);
      return peer;
    }
    ts = batch.ts;
  }
  throw Error("No VK pairing event yet. Retry share to resume this conversation.");
}

export async function provision(api, thread, title) {
  if (!api.account) throw Error("Set bridgeDir to the local vk-tg-bridge directory");
  const { ownerId, groupId } = api.config;
  const [owner] = await api.account("users.get");
  if (owner?.id !== ownerId) throw Error("Wrong VK owner");
  const account = accountKey(groupId, ownerId);
  mkdirSync("state", { recursive: true, mode: 0o700 });
  const db = peerStore();
  try {
    let pending = db.prepare("SELECT * FROM pending WHERE account=? AND thread=?").get(account, thread);
    if (!pending) {
      const marker = randomUUID();
      // Reserve before the non-idempotent call. A lost create receipt must
      // never silently create another conversation on the next invocation.
      db.prepare("INSERT INTO pending(account,thread,marker) VALUES(?,?,?)").run(account, thread, marker);
      const created = await api.account("messages.createChat", { title });
      const id = created.chat_id ?? created;
      if (!isId(id)) throw Error("Missing VK chat ID");
      const ownerPeer = 2_000_000_000 + id;
      db.prepare("UPDATE pending SET ownerPeer=? WHERE account=? AND thread=?").run(ownerPeer, account, thread);
      pending = { marker, ownerPeer };
    }
    if (!pending.ownerPeer) throw Error("Unconfirmed VK chat creation. Check VK before using attach.");
    const peer = pending.ownerPeer;
    const pair = db.prepare("SELECT botPeer FROM pairs WHERE account=? AND ownerPeer=?").get(account, peer);
    if (pair) return pair.botPeer;
    // A saved Long Poll cursor means setup finished. Never re-grant rights
    // when resuming delivery of the pairing message.
    if (!pending.ts) await setupNewChat(api, peer);
    else if (!(await personalChat(api, peer, true)).invited) throw Error("Bot not found in the new chat");
    const server = await api.call("groups.getLongPollServer", { group_id: groupId });
    if (!pending.ts) {
      pending.ts = String(server.ts);
      db.prepare("UPDATE pending SET ts=? WHERE account=? AND thread=?").run(pending.ts, account, thread);
    }
    await api.account("messages.send", {
      peer_id: peer,
      random_id: randomId(pending.marker),
      message: "[club" + groupId + "|Бот], подключение T3 Gate · " + pending.marker,
    });
    return await confirmPair(api, db, account, pending, server);
  } finally {
    db.close();
  }
}
