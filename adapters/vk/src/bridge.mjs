import { addContext } from "./context.mjs";
import { Thinking } from "./thinking.mjs";
import { completeVideo } from "./account.mjs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { accountKey, resolveLinks, setMode } from "../../shared/links.mjs";
import { render, isTerminal, RejectionNotices, replyTarget, sessionStatus } from "../../shared/events.mjs";
import { plan } from "../../shared/messages.mjs";
import { Typing } from "../../shared/typing.mjs";
import { ApiError } from "../../shared/errors.mjs";
import { attachment, checkChat, isChat, isId, permanent, VkError } from "./vk.mjs";

const help = "Отправьте сообщение, фото, документ или голосовое. /status — состояние, /finish — завершить, /cancel — отменить, /new — новая сессия.";
const groupHelp = "Беседа подключена к треду T3. Участники могут давать агенту задачи с правами этого треда. История автоматически не пересылается. /ask — обратиться, /status — состояние. Владелец может вызвать /mode all, /mode mention и /disconnect.";
export const diagnostic = e => e instanceof ApiError || e instanceof VkError ? e.message : "Network or processing error";

export class Bridge {
  readers = new Set();
  notices = new RejectionNotices();
  constructor(file, api) {
    this.api = api;
    this.gate = api.gate;
    const { groupId, ownerId } = api.config;
    this.groupHelp = groupHelp + (api.config.transcription?.enabled && api.config.transcription.scope === "all"
      ? " Голосовые и видеокружки до 20 минут передаются на сервер распознавания речи. Агенту доступен оригинал." : "");
    this.owner = ownerId;
    this.group = groupId;
    this.account = accountKey(groupId,ownerId);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA foreign_keys=ON;
        PRAGMA secure_delete=ON;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS cursor(id INTEGER PRIMARY KEY, account TEXT, ts TEXT);
        CREATE TABLE IF NOT EXISTS sessions(peer INTEGER PRIMARY KEY, id TEXT UNIQUE, token TEXT,
          shared INTEGER, route TEXT, since INTEGER, mode TEXT, seq INTEGER DEFAULT 0,
          part INTEGER DEFAULT 0, welcomed INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS seen(peer INTEGER PRIMARY KEY, cmid INTEGER);
        CREATE TABLE IF NOT EXISTS receipts(key TEXT PRIMARY KEY, data TEXT);
        CREATE TABLE IF NOT EXISTS refs(id TEXT REFERENCES sessions(id) ON DELETE CASCADE, cmid INTEGER,
          PRIMARY KEY(id,cmid));
        CREATE TABLE IF NOT EXISTS failures(id TEXT, seq INTEGER, reason TEXT);
        COMMIT;`);
      this.thinking = new Thinking(this.db,api);
      this.db.prepare("INSERT OR IGNORE INTO cursor VALUES(1,?,NULL)").run(this.account);
      if (this.db.prepare("SELECT account FROM cursor").get().account !== this.account)
        throw Error("Use a separate state directory for this community and owner");
    } catch (e) { this.db.close(); throw e; }
  }

  get(peer) { return this.db.prepare("SELECT * FROM sessions WHERE peer=?").get(peer); }
  forget(id) {
    this.thinking.stop(id);
    this.notices.last.delete(id);
    this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
  }
  cursor() { return this.db.prepare("SELECT ts FROM cursor").get().ts; }
  advance(ts) {
    if (!/^\d+$/.test(String(ts))) throw Error("Missing Long Poll cursor");
    this.db.prepare("UPDATE cursor SET ts=?").run(String(ts));
  }

  async sync() {
    const rows = resolveLinks(this.group,this.owner,await this.gate.bindings("vk",this.account));
    for (const s of this.db.prepare("SELECT * FROM sessions WHERE shared=1").all())
      if (!rows.some(r => r.id === s.id && r.chat === s.peer)) this.forget(s.id);
    for (const r of rows) {
      if (!isChat(r.chat)) throw Error("Invalid VK route");
      this.db.prepare(`INSERT INTO sessions(peer,id,token,shared,route,since,mode)
        VALUES(?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, token=excluded.token`)
        .run(r.chat,r.id,r.token,r.route,r.since,r.mode);
    }
  }

  async input(m) {
    const { peer_id: peer, from_id: from, conversation_message_id: cmid } = m;
    if (!isId(from) || !isId(cmid) || m.out || m.action) return;
    let s = this.get(peer);
    if (isChat(peer)) {
      if (!s?.shared || !isId(m.date) || m.date * 1000 < s.since) return;
    } else if (peer !== this.owner || from !== peer) return;
    if (this.db.prepare("SELECT cmid FROM seen WHERE peer=?").get(peer)?.cmid >= cmid) return;
    const key = "vk:" + this.group + ":" + peer + ":" + cmid;
    const say = text => this.api.send(peer,key + ":notice",text);
    const request = (path, data) => this.gate.session(s,path,key,data);
    const processMessage = async () => {
      const author = { id: from };
      let text = m.text || "";
      const hasContext = m.attachments?.length || m.fwd_messages?.length || m.reply_message;
      const mention = new RegExp("\\[(?:club|public)" + this.group + "\\|[^\\]]+\\]", "i");
      const addressed = mention.test(text) || m.reply_message?.from_id === -this.group;
      if (s?.shared) {
        const profile = await checkChat(this.api,peer,from);
        if (profile) author.name = [profile.first_name,profile.last_name].filter(Boolean).join(" ");
        text = text.replace(mention,"").replace(/^\s*[,.:]?\s*/,"");
      }
      const command = (!m.attachments?.length || /^\/ask(?:\s|$)/.test(text)) && text.trim().match(/^\/(\w+)(?:\s+([\s\S]*))?$/);
      const action = command?.[1];
      if (action === "status") {
        if (!s) return say("Нет активной сессии.");
        const state = await this.gate.session(s,"");
        return say(sessionStatus(state) + (s.shared ? " · " + s.mode : ""));
      }
      if (s?.shared) {
        if (action === "disconnect" || action === "mode") {
          if (from !== this.owner) return say("Только владелец может менять настройки.");
          if (action === "disconnect") {
            await request("/cancel");
            this.forget(s.id);
            return say("Беседа отключена. Тред сохранён.");
          }
          const mode = command[2];
          if (!["mention","all"].includes(mode)) return say("/mode all или /mode mention");
          setMode(s.route,mode);
          this.db.prepare("UPDATE sessions SET mode=? WHERE id=?").run(mode,s.id);
          return say("Режим " + mode);
        }
        if (action === "ask") text = command[2] ?? "";
        else if (action) return say(this.groupHelp);
        else if (s.mode !== "all" && !addressed) return;
      } else {
        if (action === "finish" || action === "cancel") {
          if (!s) return say("Нет активной сессии.");
          await request("/" + action);
          return say(action === "finish" ? "Запрошено завершение." : "Запрошена отмена.");
        }
        if (action && !["start","new"].includes(action)) return say(help);
        if (action === "new" && s) return say("Завершите текущую сессию через /finish или /cancel.");
      }
      if (!text.trim() && !hasContext) return;
      if (!s) {
        const result = await this.gate.create(key + ":open");
        this.db.prepare("INSERT INTO sessions(peer,id,token,shared) VALUES(?,?,?,0)")
          .run(peer,result.sessionId,result.sessionToken);
        s = this.get(peer);
      }
      if (action === "start" || action === "new") return say("Сессия открыта. " + help);
      const data = { text, author, messageId: cmid };
      if (hasContext) {
        await this.gate.checkMedia?.(s);
        let bytes = 100_000_000;
        await addContext(this.api,m,data,async (a,index,direct) => {
          const fileKey = key + ":file:" + index;
          const saved = this.db.prepare("SELECT data FROM receipts WHERE key=?").get(fileKey);
          let file = saved && JSON.parse(saved.data);
          if (!file) {
            let item = attachment(a);
            if (!item && direct) {
              try {
                const video = await completeVideo(this.api,m,a);
                if (video) item = attachment(video);
              } catch { console.warn("VK video lookup unavailable"); }
            }
            if (!item) return;
            if (bytes <= 0) return {kind:item.kind,unavailable:true,reason:"size_limit"};
            try {
              file = await this.api.receive(s,fileKey,item,bytes);
            } catch (e) {
              if (!permanent(e) || (e.service === "Gate" && e.status !== 413)) throw e;
              file = {kind:item.kind,unavailable:true,reason:e.status === 413 ? "size_limit" : "download_failed"};
            }
            this.db.prepare("INSERT INTO receipts VALUES(?,?)").run(fileKey,JSON.stringify(file));
          }
          bytes -= file.size ?? 0;
          return file;
        });
      }
      if (data.unsupported && !data.attachments && !data.forwarded && !data.replyTo && !data.text.trim()) return say("Отправьте вложение документом.");
      this.db.prepare("INSERT OR IGNORE INTO refs VALUES(?,?)").run(s.id,cmid);
      await request("/adapter-messages",{
        metadata: { sender: { id: String(from), role: from === this.owner ? "owner" : "member" }, messageId: String(cmid) },
        data: { type: "user.message", data },
      });
    };
    try { await processMessage(); }
    catch (e) {
      if (!permanent(e)) throw e;
      console.warn("Input rejected",diagnostic(e));
      const notice = this.notices.uploadError(s?.id,e,key,s?.mode) ?? "Запрос не принят. Проверьте /status и формат вложений.";
      if (notice && !(e instanceof VkError && e.code === 15))
        await say(notice).catch(() => {});
    }
    this.db.prepare("INSERT OR REPLACE INTO seen VALUES(?,?)").run(peer,cmid);
    this.db.prepare("DELETE FROM receipts WHERE key GLOB ?").run(key + ":file:*");
  }

  async tick(server) {
    if (!server) {
      server = await this.api.call("groups.getLongPollServer",{ group_id: this.group });
      if (!this.cursor()) this.advance(server.ts);
    }
    const result = await this.api.poll(server,this.cursor());
    if (result.failed === 2) return;
    if (result.failed === 1 || result.failed === 3) {
      console.warn("Long Poll history expired",result.failed);
      if (result.ts != null) this.advance(result.ts);
      else if (result.failed === 3) this.db.exec("UPDATE cursor SET ts=NULL");
      return result.failed === 1 ? server : undefined;
    }
    if (!Array.isArray(result.updates)) throw Error("Invalid Long Poll response");
    if (result.updates.length) await this.sync();
    for (const e of result.updates) {
      if (e.type === "message_new" && e.group_id === this.group && e.object?.message)
        await this.input(e.object.message);
    }
    this.advance(result.ts);
    return server;
  }

  async deliver(s, event) {
    const { type, data, seq } = event;
    const files = type === "artifact.album" ? data.files : type === "artifact" ? [data] : null;
    const text = render(event);
    if (!files && !text) return;
    const parts = files ? files.map(file => ({ file })) : plan(text,data?.summary,{
      chunkSize: text.length === Array.from(text).length ? 3500 : 2000,
    });
    const replyTo = replyTarget(event);
    const reply = isId(replyTo) && this.db.prepare("SELECT 1 FROM refs WHERE id=? AND cmid=?").get(s.id,replyTo);
    for (let i = s.part; i < parts.length; i++) {
      if (this.get(s.peer)?.id !== s.id) return;
      if (s.shared) await checkChat(this.api,s.peer);
      const { file, content, caption } = parts[i];
      const key = s.id + ":" + seq + ":" + i;
      const send = (body, tokens) => {
        if (this.get(s.peer)?.id !== s.id) return;
        return this.api.send(s.peer,key,body,tokens,i === 0 && reply ? replyTo : undefined, ...(content ? [content] : []));
      };
      if (file) {
        const token = await this.gate.download(s,file,async blob => {
          const kind = file.presentation === "voice" ? "audio_message" :
            file.presentation === "image" || (file.presentation !== "document" && /^image\/(jpeg|png)$/.test(file.mimeType))
              ? "photo" : "doc";
          try { return await this.api.upload(s.peer,blob,file.filename,kind); }
          catch (e) {
            if (kind === "doc" || !permanent(e)) throw e;
            return this.api.upload(s.peer,blob,file.filename);
          }
        },"VK");
        await send(file.caption ?? "",[token]);
      } else if (content) {
        const token = await this.api.upload(s.peer,new Blob([content],{type:"text/plain"}),"reply.txt");
        await send(caption,[token]);
      } else await send(parts[i].text);
      this.db.prepare("UPDATE sessions SET part=? WHERE id=?").run(++s.part,s.id);
    }
  }

  async page(s) {
    const current = () => this.get(s.peer)?.id === s.id;
    if (s.shared && !s.welcomed) {
      await checkChat(this.api,s.peer);
      if (!current()) return false;
      await this.api.send(s.peer,s.id + ":welcome",this.groupHelp + " Режим " + s.mode + ".");
      this.db.prepare("UPDATE sessions SET welcomed=1 WHERE id=?").run(s.id);
      s.welcomed = 1;
    }
    if (!s.typing) {
      s.typing = new Typing(await this.gate.session(s,""));
      if (!current()) return false;
      if (!s.typing.running) this.thinking.stop(s.id);
    }
    const { events } = await this.gate.session(s,"/events?after=" + s.seq + "&wait=" + s.typing.waitSeconds());
    if (!current()) return false;
    if (s.shared && events.some(isTerminal)) { this.forget(s.id); return false; }
    s.typing.observe(events);
    this.thinking.update(s,current);
    for (const event of events) {
      if (!current()) return false;
      if (event.seq <= s.seq) continue;
      try {
        if (!this.notices.muted(s.id,event,s.shared && this.get(s.peer)?.mode)) await this.deliver(s,event);
      }
      catch (e) {
        if (!permanent(e) || (s.shared && e instanceof VkError && e.code === 15)) throw e;
        this.db.prepare("INSERT INTO failures VALUES(?,?,?)").run(s.id,event.seq,diagnostic(e));
        console.warn("Delivery rejected",diagnostic(e));
        await this.api.send(s.peer,s.id + ":error:" + event.seq,"Не удалось доставить ответ или файл.").catch(() => {});
      }
      if (isTerminal(event)) { this.forget(s.id); return false; }
      s.seq = event.seq;
      s.part = 0;
      this.db.prepare("UPDATE sessions SET seq=?, part=0 WHERE id=?").run(s.seq,s.id);
    }
    return true;
  }

  resume() {
    for (const s of this.db.prepare("SELECT * FROM sessions").all()) {
      if (this.readers.has(s.id)) continue;
      this.readers.add(s.id);
      void retry(async () => {
        if (this.get(s.peer)?.id !== s.id) return false;
        try { return await this.page(s); }
        catch (e) {
          this.thinking.stop(s.id);
          s.typing = undefined;
          if (e.service === "Gate" && [401,403,404].includes(e.status)) {
            this.forget(s.id);
            return false;
          }
          throw e;
        }
      }).finally(() => this.readers.delete(s.id));
    }
  }
  async run() {
    let server;
    await retry(async () => {
      await this.sync();
      this.resume();
      try { server = await this.tick(server); }
      finally { this.resume(); this.thinking.retry(); }
      return true;
    });
  }
}

async function retry(fn) {
  let seconds = 1;
  for (;;) {
    try {
      if (!await fn()) return;
      seconds = 1;
    } catch (e) {
      console.warn(diagnostic(e));
      await delay(seconds * 1000);
      seconds = Math.min(seconds * 2,60);
    }
  }
}
