import { isId, permanent } from "./vk.mjs";

// Never use a forwarded peer or message ID to read another conversation.
async function lookup(api, peer, source, names, quoted = false) {
  const cmid = source.conversation_message_id;
  if (!isId(cmid) || !source.from_id) return;
  let result;
  try {
    result = await api.call("messages.getByConversationMessageId", {
      peer_id: peer, conversation_message_ids: cmid, extended: 1,
    });
  } catch (e) {
    if (!permanent(e)) throw e;
    return;
  }
  const full = result?.items?.find(x => x.peer_id === peer && x.from_id === source.from_id &&
    x.conversation_message_id === cmid && !x.action && !x.deleted &&
    x.update_time === source.update_time && (quoted
      ? (x.text ?? "").startsWith(source.text ?? "")
      : !x.out && (x.text ?? "") === (source.text ?? "")));
  if (!full) return;
  for (const p of result.profiles ?? []) names.set(p.id,[p.first_name,p.last_name].filter(Boolean).join(" "));
  for (const g of result.groups ?? []) names.set(-g.id,g.name);
  // Long Poll can contain only the first attachment. Keep existing positions
  // stable across retries, even when two positions contain the same photo.
  const files = source.attachments ?? [];
  const all = full.attachments ?? [];
  const matches = files.every((a,i) => {
    const b = all[i];
    return a.type === b?.type && a[a.type]?.id === b[a.type]?.id &&
      a[a.type]?.owner_id === b[a.type]?.owner_id;
  });
  return {
    ...source,
    text: full.text ?? source.text,
    date: full.date ?? source.date,
    attachments: matches && all.length >= files.length ? all : files,
    fwd_messages: full.fwd_messages?.length >= (source.fwd_messages?.length ?? 0)
      ? full.fwd_messages : source.fwd_messages,
    reply_message: full.reply_message ?? source.reply_message,
  };
}

function safeLink(raw) {
  try {
    const url = new URL(raw);
    if (["http:","https:"].includes(url.protocol) && !url.username && !url.password) return raw;
  } catch {}
}

// Gate allows 60k characters including the event envelope and escaped separators.
function fit(data) {
  const size = () => JSON.stringify(data).replace(/[\u0085\u2028\u2029]/g,"123456").length;
  if (size() <= 57000) return;
  data.truncated = true;
  const fields = [];
  function collect(node) {
    for (const [key,value] of Object.entries(node)) {
      if (value && typeof value === "object") collect(value);
      else if (typeof value === "string" && JSON.stringify(value).length > 100)
        fields.push({node,key,value});
    }
  }
  collect(data);
  for (const {node,key,value} of fields.sort((a,b)=>b.value.length-a.value.length)) {
    const excess = size()-56900;
    if (excess <= 0) return;
    node[key] = key === "url" ? undefined : value.slice(0,Math.max(96,value.length-excess-32))+"…";
    node.truncated = true;
    if (size() > 57000 && node[key]?.length > 16) node[key] = value.slice(0,16)+"…";
  }
}

// Only the top-level envelope has authority. Everything built here is context.
export async function addContext(api, message, data, upload) {
  const peer = message.peer_id;
  const names = new Map();
  const root = await lookup(api,peer,message,names);
  if (!root) data.contextUnverified = true;
  let remaining = 80;
  const author = id => ({id,name:names.get(id) || undefined});
  function take(parent,depth) {
    if (depth <= 5 && remaining > 0) { remaining--; return true; }
    parent.truncated = true;
    return false;
  }

  async function post(p,path,depth) {
    const node = {kind:"wall_post",ownerId:p.owner_id,postId:p.id,
      author:author(p.from_id ?? p.owner_id),date:p.date,text:p.text ?? ""};
    if (p.owner_id && isId(p.id)) node.url = `https://vk.com/wall${p.owner_id}_${p.id}`;
    if (!p.text && !p.attachments?.length && !p.copy_history?.length) node.unavailable = true;
    await files(p,node,path,depth);
    for (const [i,original] of (p.copy_history ?? []).entries()) {
      if (!take(node,depth+1)) break;
      (node.reposts ??= []).push(await post(original,path+".p"+i,depth+1));
    }
    return node;
  }

  async function files(source,node,path,depth) {
    for (const [i,a] of (source.attachments ?? []).entries()) {
      if (!take(node,depth+1)) break;
      const index = path+i;
      let file;
      if (a.type === "wall" && a.wall) {
        file = await post(a.wall,index+".w",depth+1);
      } else if (a.type === "link" && a.link) {
        const {url,title,description,caption} = a.link;
        file = {kind:"link",url:safeLink(url),title,description,caption};
        if (!file.url) file.unavailable = true;
      } else {
        const result = await upload(a,index,depth === 0);
        if (!result) {
          (node.unsupported ??= []).push(a.type);
          continue;
        }
        const {transcript,...receipt} = result;
        file = receipt;
        if (transcript) node.text = [node.text,transcript].filter(Boolean).join("\n\n");
      }
      (node.attachments ??= []).push(file);
    }
  }

  async function content(source,node,path,depth) {
    if (source.is_cropped) node.truncated = true;
    if (depth) Object.assign(node,{text:source.text ?? "",author:author(source.from_id),
      date:source.date,messageId:source.conversation_message_id});
    await files(source,node,path,depth);
    const reply = source.reply_message;
    if (reply && take(node,depth+1)) {
      const sameChat = reply.peer_id == null || reply.peer_id === peer;
      if (!depth && (!sameChat || (peer === api.config.ownerId &&
          ![peer,-api.config.groupId].includes(reply.from_id)))) {
        node.replyTo = {unavailable:true};
      } else {
        const full = !depth && await lookup(api,peer,reply,names,true);
        node.replyTo = {authorId:reply.from_id};
        if (!depth && !full) node.replyTo.contextUnverified = true;
        await content(full || reply,node.replyTo,path+"r.",depth+1);
      }
    }
    for (const [i,forward] of (source.fwd_messages ?? []).entries()) {
      if (!take(node,depth+1)) break;
      const child = {};
      (node.forwarded ??= []).push(child);
      await content(forward,child,path+"f"+i+".",depth+1);
    }
  }
  await content(root ?? message,data,"",0);
  fit(data);
}
