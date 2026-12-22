import { incoming } from "./media.mjs";
import { ref, remember, cachedAlbum } from "./store.mjs";
import { permanent } from "./errors.mjs";

// Telegram entity offsets and JS string indices both use UTF-16 code units.
export function linked(text, entities) {
  let result = "", end = 0;
  for (const e of (entities ?? []).filter(e => e.type === "text_link").sort((a,b) => a.offset-b.offset)) {
    const { offset, length, url } = e;
    if (offset < end || length < 1 || offset + length > text.length || !url) continue;
    const label = text.slice(offset, offset+length);
    result += text.slice(end,offset) + "[" + label.replace(/[\\\[\]]/g,"\\$&") + "](" +
      url.replace(/\(/g,"%28").replace(/\)/g,"%29") + ")";
    end = offset + length;
  }
  return result + text.slice(end);
}

export function origin(source) {
  if (!source) return;
  const { type, date, sender_user: user, sender_user_name, author_signature } = source;
  const result = { type, date };
  if (type === "hidden_user") return { ...result, name: sender_user_name };
  if (type === "user" && user) return { ...result, id:user.id, username:user.username,
    name:[user.first_name,user.last_name].filter(Boolean).join(" ") };
  const chat = source.chat ?? source.sender_chat;
  if (chat) Object.assign(result, { id:chat.id, title:chat.title, username:chat.username, signature:author_signature });
  if (type === "channel") {
    result.messageId = source.message_id;
    if (chat?.username && source.message_id) result.url = "https://t.me/" + chat.username + "/" + source.message_id;
  }
  return result;
}

export function excerpt(m) {
  const { text, files } = incoming(m);
  return { text: linked(text, m.text != null ? m.entities : m.caption_entities), files, forwardedFrom:origin(m.forward_origin) };
}

export function replyContext(m, prior) {
  const quote = m.quote && linked(m.quote.text,m.quote.entities);
  if (prior) {
    return { messageId:prior.message_id, authorId:prior.from.id, date:prior.date,
      authorName:[prior.from.first_name, prior.from.last_name].filter(Boolean).join(" ") || undefined,
      mediaGroupId:prior.media_group_id, ...excerpt(prior), quote };
  }
  const ext = m.external_reply;
  if (!ext) return;
  // An external ID is not a valid local reply target or artifact lookup key.
  return { external:true, origin:origin(ext.origin), originalMessageId:ext.message_id,
    sourceChat:ext.chat && {id:ext.chat.id,title:ext.chat.title,username:ext.chat.username},
    quote, files:incoming(ext).files };
}

function planReply(db, session, reply) {
  const { files = [], ...data } = reply;
  const album = cachedAlbum(db, session, reply);
  const items = album ?? files.map(file => ({ ...file, messageId: reply.messageId }));
  if (reply.mediaGroupId) data.albumScope = items.length > 1 ? "observed" : "single";
  // External IDs can collide with local messages. Rich messages may have
  // multiple files under one ID, for which a single reference is ambiguous.
  const reusable = !reply.external && (!!album || files.length === 1);
  if (!reply.external && files.length <= 1)
    data.artifactId = ref(db, session, reply.messageId)?.artifact;
  return { data, items, reusable };
}

export async function resolveReply(db, session, reply, updateId, check, receive) {
  const saved = db.prepare("SELECT result FROM reply_receipts WHERE session=? AND updateId=?")
    .get(session.id, updateId);
  // Freeze the file order before the first upload. Its indices are part of
  // Gate's idempotency keys, even if the album expires during a retry.
  const plan = saved ? JSON.parse(saved.result) : planReply(db, session, reply);
  const { data, items, reusable } = plan;
  const save = () => db.prepare("INSERT OR REPLACE INTO reply_receipts VALUES (?,?,?)")
    .run(session.id, updateId, JSON.stringify(plan));
  if (!saved) save();
  for (let i = data.attachments?.length ?? 0; i < items.length; i++) {
    const item = items[i];
    const { messageId, caption, forwardedFrom } = item;
    const part = { messageId, caption, forwardedFrom, ...item.meta };
    const id = reusable && ref(db, session, messageId)?.artifact;
    if (id) part.id = id;
    else if (!item.file_id || item.file_size > 20_000_000) part.unavailable = true;
    else {
      await check();
      try {
        const { id, filename, mimeType, size, transcript } = await receive(item, i);
        Object.assign(part, { id, filename, mimeType, size, transcript });
      } catch (e) {
        const fileError = e.status === 413 ||
          ["artifacts_disabled", "invalid_filename", "invalid_mime_type"].includes(e.code);
        if (!permanent(e) || (e.service === "Gate" && !fileError)) throw e;
        part.unavailable = true;
      }
    }
    (data.attachments ??= []).push(part);
    if (reusable && part.id && !id) remember(db, session, messageId, part.id);
    save();
  }
  return JSON.parse(JSON.stringify(data));
}

// Leave room for Gate's routing envelope. Preserve file IDs and the question.
export function fitContext(data) {
  const size = () => JSON.stringify(data).replace(/[\u0085\u2028\u2029]/g,"123456").length;
  if (size() <= 57000) return;
  data.truncated = true;
  const fields = [];
  function collect(obj) {
    for (const [key,value] of Object.entries(obj)) {
      if (value && typeof value === "object") collect(value);
      if (typeof value === "string" && ["text","quote","transcript","caption","filename","title","performer"].includes(key))
        fields.push({obj,key,value});
    }
  }
  collect(data);
  for (const {obj,key,value} of fields.sort((a,b) =>
    Number(a.obj === data) - Number(b.obj === data) || b.value.length - a.value.length)) {
    const excess = size()-57000;
    if (excess <= 0) break;
    if (value.length > 100) obj[key] = value.slice(0, Math.max(80, value.length-excess-10)).toWellFormed() + "…";
  }
}
