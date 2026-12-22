import { createInterface } from "node:readline/promises";
import { mkdirSync, readFileSync } from "node:fs";
import { personalChat, provision } from "./share.mjs";
import { peerStore } from "./account.mjs";
import { request } from "node:http";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { accountKey, prepareLink, resolveLinks, setMode } from "../../shared/links.mjs";
import { policyFlags, policyOptions, policyText, policyUsage, showPolicy } from "../../shared/policy.mjs";
import { client, checkChat, isChat } from "./vk.mjs";

const clean = (value) => String(value).replace(/[\p{Cc}\p{Cf}]/gu, " ");
const usage = `t3-vk [--config config.json] COMMAND
  doctor | chats | threads [search] | list
  share [THREAD_ID] [--title NAME] [--mode mention|all] ${policyUsage}
  attach THREAD_ID --peer PEER_ID [--mode mention|all] ${policyUsage}
  policy THREAD_ID ${policyUsage}
  mode THREAD_ID --mode mention|all
  disconnect THREAD_ID`;

export function adminClient({ groupId, ownerId, gate }) {
  const token = readFileSync(gate.grantFile, "utf8").trim();
  const scope = { profile: gate.profile, server: "vk", account: accountKey(groupId, ownerId) };
  return async (action, fields = {}) => {
    if (!gate.adminSocket) throw Error("Set gate.adminSocket in config.json");
    const req = request({
      socketPath: gate.adminSocket,
      path: "/admin/v1/bindings",
      method: "POST",
      signal: AbortSignal.timeout(30000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    });
    const response = once(req, "response");
    req.end(JSON.stringify({ ...scope, action, ...fields }));
    const [res] = await response;
    let body = "";
    for await (const chunk of res) body += chunk;
    const data = JSON.parse(body);
    if (res.statusCode !== 200) throw Error("Gate " + data.error);
    if (action === "list") return resolveLinks(groupId, ownerId, data);
    if (action === "attach") return resolveLinks(groupId, ownerId, [data])[0];
    return data;
  };
}

export async function attach(api, admin, threadId, peer, mode, deliveryPolicy) {
  if (!isChat(peer)) throw Error("Use the community peer_id from t3-vk chats");
  const existing = (await admin("list")).find((b) => b.chat === peer || b.threadId === threadId);
  if (existing) {
    if (existing.threadId !== threadId || existing.chat !== peer) throw Error("Already connected");
    return existing;
  }
  await admin("check", { threadId });
  await checkChat(api, peer);
  const personal = api.account && api.ownerPeer(peer);
  let title;
  if (personal) {
    const info = await personalChat(api, personal);
    if (!info.invited) throw Error("Bot is no longer in the conversation");
    title = info.title;
  } else {
    const { items } = await api.call("messages.getConversationsById", { peer_ids: peer });
    const info = items.find((i) => i.peer?.id === peer && i.peer.type === "chat");
    if (!info?.chat_settings?.title || !info.can_write?.allowed)
      throw Error("Check bot access to the conversation");
    title = info.chat_settings.title;
  }
  const { groupId, ownerId } = api.config;
  const link = prepareLink(groupId, ownerId, { chat: peer, title, mode });
  return admin("attach", { threadId, ...link, deliveryPolicy });
}

export async function share(api, admin, threadId, mode = "all", title, create = provision, deliveryPolicy) {
  const prior = (await admin("list")).find((b) => b.threadId === threadId);
  if (prior) return prior;
  const target = await admin("check", { threadId });
  const name = Array.from(title?.trim() || target.title || "T3 Gate")
    .slice(0, 80)
    .join("");
  const peer = await create(api, threadId, name);
  const result = await attach(api, admin, threadId, peer, mode, deliveryPolicy);
  const db = peerStore();
  try {
    db.prepare("DELETE FROM pending WHERE account=? AND thread=?").run(
      accountKey(api.config.groupId, api.config.ownerId),
      threadId,
    );
  } finally {
    db.close();
  }
  return result;
}

async function choose(rows) {
  if (!process.stdin.isTTY) throw Error("Pass a thread ID for non-interactive share");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let matches = rows.slice(0, 15);
    for (;;) {
      matches.forEach((t, i) => console.log(i + 1, clean(t.project), clean(t.title), clean(t.runtimeMode)));
      const q = (await rl.question("Номер, ID или поиск (Enter для выхода) > ")).trim();
      if (!q) return;
      if (rows.some((t) => t.threadId === q)) return q;
      if (/^\d+$/.test(q) && matches[Number(q) - 1]) return matches[Number(q) - 1].threadId;
      matches = rows
        .filter((t) => [t.project, t.title, t.threadId].join(" ").toLowerCase().includes(q.toLowerCase()))
        .slice(0, 20);
    }
  } finally {
    rl.close();
  }
}

function show(b) {
  console.log(clean(b.threadId), b.chat, clean(b.title), b.mode, b.ready ? "MCP ready" : "MCP pending", policyText(b));
}

export async function main(args) {
  const {
    values,
    positionals: [cmd, arg, ...rest],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...policyFlags,
      title: { type: "string" },
      config: { type: "string" },
      peer: { type: "string" },
      mode: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (!cmd || values.help) return console.log(usage);
  if (
    (values.title !== undefined && cmd !== "share") ||
    !["share", "chats", "threads", "list", "doctor", "attach", "disconnect", "mode", "policy"].includes(cmd) ||
    rest.length ||
    (["attach", "disconnect", "mode", "policy"].includes(cmd) && !arg) ||
    (values.mode && !["all", "mention"].includes(values.mode)) ||
    (cmd === "mode" && !values.mode) ||
    (cmd === "attach") !== !!values.peer
  )
    throw Error(usage);
  const deliveryPolicy = policyOptions(cmd, values);
  const api = client(values.config ?? process.env.T3_VK_CONFIG ?? "config.json");
  mkdirSync("state", { recursive: true, mode: 0o700 });
  const admin = adminClient(api.config);
  if (cmd === "threads") {
    for (const t of await admin("threads")) {
      const line = [t.threadId, t.project, t.title, t.runtimeMode].map(clean).join(" · ");
      if (line.toLowerCase().includes((arg ?? "").toLowerCase())) console.log(line);
    }
    return;
  }
  if (cmd === "list") return (await admin("list")).forEach(show);
  if (cmd === "disconnect" || cmd === "mode" || cmd === "policy") {
    const b = (await admin("list")).find((b) => b.threadId === arg);
    if (!b) throw Error("Thread not connected");
    if (cmd === "policy") return showPolicy(admin, b, deliveryPolicy);
    if (cmd === "mode") setMode(b.route, values.mode);
    else await admin("disconnect", { id: b.id });
    return console.log(cmd === "mode" ? values.mode : "Disconnected");
  }
  await api.check();
  if (cmd === "doctor") {
    if (api.account) {
      const [owner] = await api.account("users.get");
      if (owner?.id !== api.config.ownerId) throw Error("Wrong VK owner");
      console.log("VK owner session OK");
    }
    const all = await admin("list");
    const rows = await api.gate.bindings("vk", accountKey(api.config.groupId, api.config.ownerId));
    if (rows.length !== all.length) throw Error("Binding mismatch");
    for (const b of all) await checkChat(api, b.chat);
    await api.call("groups.getLongPollServer", { group_id: api.config.groupId });
    console.log("Community, Long Poll, Gate OK. Connected chats:", all.length);
    return;
  }
  if (cmd === "share") {
    const threadId = arg ?? (await choose(await admin("threads")));
    if (threadId) show(await share(api, admin, threadId, values.mode, values.title, provision, deliveryPolicy));
    return;
  }
  if (cmd === "chats") {
    const shown = new Set();
    let offset = 0;
    for (;;) {
      const page = await api.call("messages.getConversations", { offset, count: 100 });
      for (const { conversation: c } of page.items)
        if (c.peer.type === "chat") {
          shown.add(c.peer.id);
          console.log(c.peer.id, clean(c.chat_settings?.title));
        }
      offset += page.items.length;
      if (!page.items.length || offset >= page.count) break;
    }
    if (api.account) {
      const db = peerStore();
      try {
        const account = accountKey(api.config.groupId, api.config.ownerId);
        for (const pair of db.prepare("SELECT * FROM pairs WHERE account=?").all(account)) {
          if (shown.has(pair.botPeer)) continue;
          const info = await personalChat(api, pair.ownerPeer).catch(() => null);
          if (info?.invited) console.log(pair.botPeer, clean(info.title));
        }
      } finally {
        db.close();
      }
    }
    return;
  }
  show(await attach(api, admin, arg, Number(values.peer), values.mode ?? "mention", deliveryPolicy));
}
