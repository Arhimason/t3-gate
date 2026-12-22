import { setTimeout as delay } from "node:timers/promises";
// Personal access is opt-in. The community token is used for all agent replies.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";

const execute = promisify(execFile);
const refresh = fileURLToPath(new URL("./refresh.py", import.meta.url));

export function accountClient({ bridgeDir, ownerId }) {
  if (!bridgeDir) return;
  const cwd = resolve(bridgeDir);
  const read = () => {
    const session = JSON.parse(readFileSync(resolve(cwd, "data/vk-session.json"), "utf8"));
    if (!session.access_token || Number(session.user_id) !== ownerId)
      throw Error("VK account does not match ownerId");
    return session;
  };
  let refreshing;
  return async function account(method, params = {}) {
    let session = read();
    if (session.expires_at && session.expires_at * 1000 < Date.now() + 30000) {
      refreshing ??= execute(resolve(cwd, ".venv/bin/python"), ["-B", refresh, String(ownerId)], {
        cwd,
        timeout: 60000,
      })
        .catch(() => {
          throw Error("VK session renewal failed");
        })
        .finally(() => {
          refreshing = undefined;
        });
      await refreshing;
      session = read();
    }
    const response = await fetch("https://api.vk.com/method/" + method, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: { Authorization: "Bearer " + session.access_token },
      body: new URLSearchParams({ ...params, v: "5.199" }),
    });
    if (!response.ok) throw Error("VK account HTTP " + response.status);
    const result = await response.json();
    if (result.error) throw Error(method + " VK " + result.error.error_code);
    if (result.response == null) throw Error("Unexpected VK account response");
    return result.response;
  };
}

export function peerStore() {
  const db = new DatabaseSync("state/peers.sqlite", { timeout: 3000 });
  db.exec(`CREATE TABLE IF NOT EXISTS pairs (
    account TEXT, botPeer INTEGER, ownerPeer INTEGER, PRIMARY KEY(account,botPeer), UNIQUE(account,ownerPeer)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pending (
    account TEXT, thread TEXT, marker TEXT, ownerPeer INTEGER, ts TEXT, PRIMARY KEY(account,thread)
  ) STRICT;`);
  return db;
}

export function ownerPeer(account, peer) {
  const db = peerStore();
  try {
    return db.prepare("SELECT ownerPeer FROM pairs WHERE account=? AND botPeer=?").get(account, peer)?.ownerPeer;
  } finally {
    db.close();
  }
}

// Only resolve an attachment already received and authorized through Bots Long Poll.
// The peer IDs differ, but conversation_message_id is shared between participants.
export async function completeVideo(api, m, a) {
  const v = a[a.type];
  if (
    !api.account ||
    !(a.type === "video_message" || (a.type === "video" && v?.type === "video_message")) ||
    !v?.id ||
    !v.owner_id ||
    !m.conversation_message_id
  )
    return;
  const peer_id =
    m.peer_id === api.config.ownerId && m.from_id === api.config.ownerId
      ? -api.config.groupId
      : api.ownerPeer(m.peer_id);
  if (!peer_id) return;
  for (const wait of [0, 1000, 3000, 5000]) {
    if (wait) await delay(wait);
    const { items } = await api.account("messages.getByConversationMessageId", {
      peer_id,
      conversation_message_ids: m.conversation_message_id,
    });
    const matching = items.find(
      (item) =>
        item.peer_id === peer_id &&
        item.from_id === m.from_id &&
        item.conversation_message_id === m.conversation_message_id,
    );
    const found = matching?.attachments?.find((item) => {
      const video = item[item.type];
      return (
        (item.type === "video_message" || (item.type === "video" && video?.type === "video_message")) &&
        video?.id === v.id &&
        video.owner_id === v.owner_id
      );
    });
    if (!found) return;
    const video = found[found.type];
    if (Object.keys(video.files ?? {}).some((k) => /^mp4_\d+$/.test(k))) return found;
    if (!video.processing) return;
  }
}
