import { miniApp } from "./mini-app.mjs";
import { accountClient, ownerPeer } from "./account.mjs";
import { accountKey } from "../../shared/links.mjs";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash } from "node:crypto";
import { gateClient, transfer } from "../../shared/gate.mjs";
import { ApiError } from "../../shared/errors.mjs";
import { transcriber } from "../../shared/transcription.mjs";

export const isId = n => Number.isSafeInteger(n) && n > 0;
export const isChat = peer => isId(peer) && peer > 2_000_000_000;
export const randomId = key => createHash("sha256").update(key).digest().readInt32BE() || 1;

export class VkError extends Error {
  constructor(method, code) {
    super(method + " VK " + code);
    this.code = code;
  }
}

export function permanent(e) {
  if (e instanceof VkError) return [7, 15, 100, 113, 121, 129, 200, 901, 902, 909, 914, 917, 925, 936].includes(e.code);
  return e instanceof ApiError && e.status >= 400 && e.status < 500 && ![408,429].includes(e.status);
}

// Never follow arbitrary links from message text or send credentials to media hosts.
export function trustedUrl(raw) {
  let url;
  try { url = new URL(raw); } catch {}
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port ||
      (!/^vkvd[0-9]+\.okcdn\.ru$/i.test(url.hostname) &&
       !/(^|\.)(vk\.com|vk\.ru|vk\.me|vk-cdn\.net|userapi\.com|vkuseraudio\.net|vkuseraudio\.com|vkuserlive\.net|vkuserphoto\.ru|vkuseraudio\.ru|vk-cdn\.ru|vkusercdn\.ru|vkvideo\.ru)$/i.test(url.hostname)))
    throw new ApiError("VK media", 400);
  return url;
}

async function checked(url, options) {
  const r = await fetch(url, { redirect: "manual", ...options });
  if (!r.ok) {
    await r.body?.cancel();
    throw new ApiError("VK", r.status < 400 ? 400 : r.status);
  }
  return r;
}

export function client(file) {
  const path = resolve(file);
  const config = JSON.parse(readFileSync(path, "utf8"));
  process.chdir(dirname(path));
  const { groupId, ownerId } = config;
  const token = readFileSync(config.botTokenFile, "utf8").trim();
  if (!isId(ownerId) || !isId(groupId) || !token || /\s/.test(token)) throw Error("Invalid VK config");
  const gate = gateClient(config.gate);
  const keyboard = miniApp(config.miniApp);
  const recognize = transcriber(config.transcription);
  async function call(method, params = {}) {
    const r = await checked("https://api.vk.com/method/" + method, {
      method: "POST", headers: { Authorization: "Bearer " + token },
      body: new URLSearchParams({ ...params, v: "5.199" }),
      signal: AbortSignal.timeout(method === "messages.setActivity" ? 3000 : 25000),
    });
    const body = await r.json();
    if (body.error) throw new VkError(method, body.error.error_code);
    if (body.response == null) throw Error("Invalid VK response");
    return body.response;
  }
  return {
    config, call, gate,
    account: accountClient(config),
    ownerPeer: peer => ownerPeer(accountKey(groupId,ownerId),peer),
    async check() {
      const info = await call("groups.getById");
      if ((info.groups ?? info)[0]?.id !== groupId) throw Error("Incorrect groupId");
      const lp = await call("groups.getLongPollSettings", { group_id: groupId });
      if (!lp.is_enabled || !lp.events?.message_new || lp.api_version !== "5.199")
        throw Error("Enable Bots Long Poll 5.199 and message_new");
    },
    async poll(server, ts) {
      const url = trustedUrl(server.server);
      url.search = new URLSearchParams({ act: "a_check", key: server.key, ts, wait: 5 });
      return (await checked(url, { signal: AbortSignal.timeout(15000) })).json();
    },
    async send(peer, key, message, attachments = [], replyTo, fullText) {
      const args = { peer_id: peer, random_id: randomId(key), message, disable_mentions: 1, dont_parse_links: 1 };
      if (attachments.length) args.attachment = attachments.join(",");
      if (replyTo) args.forward = JSON.stringify({
        peer_id: peer, conversation_message_ids: [replyTo], is_reply: true,
      });
      const buttons = keyboard?.(fullText ?? message);
      if (buttons) {
        try {
          return await call("messages.send", { ...args, keyboard: buttons });
        } catch (error) {
          // VK rejected the keyboard or app. Preserve the random_id, reply,
          // attachments and original URL. Ambiguous errors go to normal retry.
          if (!(error instanceof VkError) || ![2, 15, 38, 100, 911, 912].includes(error.code)) throw error;
        }
      }
      return call("messages.send", args);
    },
    async receive(s, key, item, remaining = 50_000_000) {
      let url = trustedUrl(item.url);
      const signal = AbortSignal.timeout(120000);
      for (let n = 0; n < 4; n++) {
        const r = await fetch(url, { redirect: "manual", signal });
        if (!r.ok) {
          await r.body?.cancel();
          if (r.status >= 300 && r.status < 400 && r.headers.has("location")) {
            url = trustedUrl(new URL(r.headers.get("location"), url));
            continue;
          }
          throw new ApiError("VK media", r.status);
        }
        return transfer(r.body, Math.min(remaining,50_000_000), item.mime, async (blob, file) => {
          const receipt = await gate.upload(s, key, item.name, blob);
          const transcript = await recognize?.(file, item, !!s.shared);
          return { ...receipt, kind: item.kind, transcript };
        }, "VK media");
      }
      throw new ApiError("VK media", 400);
    },
    async upload(peer, blob, name, kind = "doc") {
      const photo = kind === "photo";
      const { upload_url } = await call((photo ? "photos" : "docs") + ".getMessagesUploadServer",
        { peer_id: peer, ...(photo ? {} : { type: kind }) });
      const body = new FormData();
      body.append(photo ? "photo" : "file", blob, name);
      const uploaded = await (await checked(trustedUrl(upload_url), {
        method: "POST", body, signal: AbortSignal.timeout(120000),
      })).json();
      if (photo ? !uploaded.photo : !uploaded.file) throw new ApiError("VK upload", 422);
      const saved = photo ? (await call("photos.saveMessagesPhoto", {
        photo: uploaded.photo, server: uploaded.server, hash: uploaded.hash,
      }))[0] : await call("docs.save", { file: uploaded.file, title: name });
      const type = photo ? "photo" : saved.type === "audio_message" ? "audio_message" : "doc";
      const media = saved[type] ?? saved;
      if (!media.owner_id || !media.id) throw new ApiError("VK upload", 422);
      return type + media.owner_id + "_" + media.id + (media.access_key ? "_" + media.access_key : "");
    },
  };
}

export async function checkChat(api, peer, sender) {
  if (!isChat(peer)) throw new VkError("peer", 100);
  const { ownerId, groupId } = api.config;
  const personal = api.account && api.ownerPeer(peer);
  const members = await (personal ? api.account : api.call)("messages.getConversationMembers", {
    peer_id: personal ?? peer, count: 200,
  });
  const member = id => members.items.find(m => m.member_id === id);
  if (!member(ownerId)?.is_owner || !member(-groupId) || (sender && !member(sender)))
    throw new VkError("membership", 15);
  return members.profiles?.find(p => p.id === sender);
}

export function attachment(a) {
  const value = a[a.type];
  if (a.type === "photo") {
    const image = value?.orig_photo ?? value?.sizes?.slice().sort((x,y) => y.width - x.width)[0];
    if (image?.url) return { kind: "photo", url: image.url, name: "photo.jpg", mime: "image/jpeg" };
  }
  if (a.type === "audio_message" && value?.link_ogg)
    return { kind: "voice", url: value.link_ogg, duration: value.duration, name: "voice.ogg", mime: "audio/ogg" };
  if (["video","clip","video_message"].includes(a.type)) {
    const streams = Object.entries(value?.files ?? {}).filter(([k,v]) => /^mp4_\d+$/.test(k) && typeof v === "string")
      .sort(([a],[b]) => Number(b.slice(4)) - Number(a.slice(4)));
    const kind = a.type === "video_message" || value?.type === "video_message" ? "video_note" : "video";
    if (streams.length) return { kind, url: streams[0][1], duration: value.duration, name: kind + ".mp4", mime: "video/mp4" };
  }
  if (a.type === "doc" && value?.url) {
    const name = value.title?.replace(/[/\\\x00-\x1f\x7f]/g, "_").trim().slice(0,240);
    return { kind: "document", url: value.url, name: name && !/^\.+$/.test(name) ? name : "document",
      mime: "application/octet-stream" };
  }
}
