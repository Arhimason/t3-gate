import { deliverNotification } from "./owner.mjs";
import { help, trigger, verifyGroup, welcome } from "./groups.mjs";
import { excerpt, fitContext, replyContext, resolveReply } from "./context.mjs";
import { Typing } from "../../shared/typing.mjs";
import { RejectionNotices, sessionStatus } from "../../shared/events.mjs";
import { Delivery, isTerminal } from "./delivery.mjs";
import { ApiError, permanent } from "./errors.mjs";
import { openStore, cacheAlbum, remember } from "./store.mjs";
import { setTimeout as delay } from "node:timers/promises";

function route(m) {
  return { chat: m.chat.id, topic: m.is_topic_message ? m.message_thread_id : 0 };
}

export class Bridge {
  notices = new RejectionNotices();
  retryGroups = new Map();
  constructor(file, routes, api, bot, messages) {
    this.groups = new Map();
    this.routes = routes;
    this.api = api;
    this.bot = bot;
    this.db = openStore(file, bot);
    try {
      this.delivery = new Delivery(this.db, api, messages, bot);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  async syncGroups(updates = []) {
    if (!this.api.owner) return;
    const list = await this.api.groups(this.bot.id);
    for (const id of this.retryGroups.keys())
      if (!list.some(g => g.id === id)) this.retryGroups.delete(id);
    const existing = this.db.prepare("SELECT * FROM shared").all();
    for (const row of existing) {
      if (!list.some(g => g.id === row.id && g.chat === row.chat)) this.forget(row.id);
    }
    for (const g of list) {
      // A missing chat should not produce a failing getChat on every poll.
      // A new update from that chat is a reason to recheck access immediately.
      if (this.retryGroups.get(g.id) > Date.now() &&
          !updates.some(u => u.message?.chat?.id === g.chat)) continue;
      if (this.routes.some(r => r.chat === g.chat)) {
        console.warn("Shared group conflicts with a static route");
        continue;
      }
      const prior = this.groups.get(g.chat);
      try {
        if (prior && prior.checked >= Date.now() - 60000) g.checked = prior.checked;
        else {
          await verifyGroup(this.api, this.bot, this.api.owner, g.chat);
          g.checked = Date.now();
        }
        const s = { ...g, topic: 0 };
        const row = this.db.prepare("SELECT * FROM shared WHERE id=?").get(g.id);
        if (!row) {
          const conflict = this.db.prepare("SELECT 1 FROM sessions WHERE chat=?").get(g.chat);
          if (conflict) throw Error("Static session still exists");
          this.db.exec("BEGIN");
          try {
            this.db.prepare("INSERT INTO shared(id,chat) VALUES (?,?)").run(g.id, g.chat);
            this.db.prepare("INSERT INTO sessions VALUES (?,0,?,?,0)").run(g.chat, g.id, g.token);
            this.db.exec("COMMIT");
          } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
          }
        } else if (prior?.token !== g.token) {
          this.db.prepare("UPDATE sessions SET token=? WHERE id=?").run(g.token, g.id);
        }
        if (!row?.pinned) {
          const notice = this.api.groupSpeech
            ? "\nГолосовые сообщения и кружки до 20 минут для агента проходят через сервис распознавания речи. Агенту доступен оригинал."
            : "";
          const message = row?.welcome ?? (await this.delivery.send(s, welcome + notice)).message_id;
          this.db.prepare("UPDATE shared SET welcome=? WHERE id=?").run(message, g.id);
          await this.api.telegram("pinChatMessage", { chat_id: g.chat, message_id: message, disable_notification: true });
          this.db.prepare("UPDATE shared SET pinned=1 WHERE id=?").run(g.id);
        }
        this.retryGroups.delete(g.id);
        this.groups.set(g.chat, g);
      } catch (err) {
        this.groups.delete(g.chat);
        if (err instanceof ApiError && !permanent(err)) throw err;
        if (permanent(err)) this.retryGroups.set(g.id, Date.now() + 60_000);
        console.warn("Group paused", g.chat, err instanceof ApiError ? err.code ?? err.message : "Check group, owner and bot permissions");
      }
    }
  }

  async groupInput(group, session, target, m, action, key) {
    if (!session || group.id !== session.id) return false;
    if (["mode", "disconnect"].includes(action)) {
      if (m.from.id !== this.api.owner) {
        await this.delivery.send(target, "Команда доступна только владельцу группы.");
      } else if (action === "disconnect") {
        await this.api.session(session, "/cancel", key);
        this.forget(session.id);
        await this.delivery.send(target, "Группа отключена. Тред продолжает работать в T3.");
      } else {
        const mode = m.body.trim().split(/\s+/).slice(1).join(" ");
        if (mode === "mention" || mode === "all") {
          this.api.setMode(group.route, mode);
          group.mode = mode;
          await this.delivery.send(target, "Режим " + mode);
        } else await this.delivery.send(target, "/mode all или /mode mention");
      }
      return false;
    }
    if (action === "info") {
      await this.delivery.send(target, "Доступ для всех участников группы. Режим " + group.mode + ". " + help);
      return false;
    }
    if (action === "ask") {
      m.body = m.body.replace(/^\/ask(?:@\w+)?\s*/, "");
      if (m.body || m.files.length || m.reply) return true;
    }
    if (action) {
      await this.delivery.send(target, help);
      return false;
    }
    return group.mode === "all" || trigger(m, this.bot);
  }

  offset() {
    return this.db.prepare("SELECT next FROM cursor").get().next;
  }

  active() {
    return this.db.prepare("SELECT s.*,g.id AS shared FROM sessions s LEFT JOIN shared g USING(id)").all()
      .filter(s => s.shared ? this.groups.get(s.chat)?.id === s.id : this.routes.some(r => r.chat === s.chat));
  }

  forget(id) {
    this.retryGroups.delete(id);
    this.notices.last.delete(id);
    const row = this.db.prepare("SELECT chat FROM shared WHERE id=?").get(id);
    if (row) {
      this.groups.delete(row.chat);
      this.db.prepare("DELETE FROM albums WHERE chat=?").run(row.chat);
      this.db.prepare("DELETE FROM shared WHERE id=?").run(id);
    }
    this.db.prepare("DELETE FROM album_cache WHERE session=?").run(id);
    this.db.prepare("DELETE FROM reply_receipts WHERE session=?").run(id);
    this.db.prepare("DELETE FROM speech_receipts WHERE session=?").run(id);
    this.db.prepare("DELETE FROM message_refs WHERE session=?").run(id);
    this.db.prepare("DELETE FROM deliveries WHERE session=?").run(id);
    this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
  }

  allowed(m) {
    if (!m?.from || m.from.is_bot || m.sender_chat || !Number.isSafeInteger(m.from.id) || m.from.id <= 0) return false;
    const group = this.groups.get(m.chat.id);
    if (group) return m.chat.type === "supergroup" && !m.chat.username && !m.is_topic_message &&
      m.date * 1000 >= group.since && (!m.binding || m.binding === group.id);
    return !m.binding && this.routes.some(r => r.chat === m.chat.id && r.users.includes(m.from.id))
      && !this.db.prepare("SELECT 1 FROM shared WHERE chat=?").get(m.chat.id);
  }

  // Only the bot's own replies and authorized participants can contribute quoted text.
  reply(m) {
    const prior = m.reply_to_message;
    if (!prior) return replyContext(m);
    if (prior.chat?.id !== m.chat.id || route(prior).topic !== route(m).topic ||
        !(prior.from?.id === this.bot.id || this.allowed(prior))) return;
    return replyContext(m,prior);
  }

  clearReceipts(updateId) {
    this.db.prepare("DELETE FROM speech_receipts WHERE updateId=?").run(updateId);
    this.db.prepare("DELETE FROM reply_receipts WHERE updateId=?").run(updateId);
  }

  async consume(update) {
    if (update.update_id < this.offset()) return;
    const m = update.message;
    if (this.allowed(m)) {
      const { text, files, forwardedFrom } = excerpt(m);
      const raw = m.text ?? m.caption ?? text;
      const dest = route(m);
      if (files.length && m.media_group_id) {
        const batch = JSON.stringify([dest.chat, dest.topic, m.from.id, m.media_group_id]);
        const prior = this.db.prepare("SELECT * FROM albums WHERE batch=?").get(batch);
        const items = prior ? JSON.parse(prior.items) : [];
        if (!items.some(item => item.message_id === m.message_id))
          items.push({ message_id: m.message_id, date: m.date, binding: this.groups.get(dest.chat)?.id,
            chat: { id: dest.chat, type: m.chat.type }, from: { id: m.from.id, first_name: m.from.first_name, last_name: m.from.last_name },
            files, caption: text, raw, forwardedFrom, reply: this.reply(m), media_group_id: m.media_group_id });
        // The cursor and the buffer must survive a crash together.
        this.db.exec("BEGIN");
        try {
          this.db.prepare("INSERT OR REPLACE INTO albums VALUES (?,?,?,?,?,?)")
            .run(batch, dest.chat, dest.topic, prior?.firstUpdate ?? update.update_id, Date.now() + 1000, JSON.stringify(items));
          this.db.prepare("UPDATE cursor SET next=?").run(update.update_id + 1);
          this.db.exec("COMMIT");
          return;
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      } else if (text || files.length) {
        await this.flushAlbums(dest);
        await this.accept(dest, { ...m, files, raw, forwardedFrom, body: text, reply: this.reply(m) }, update.update_id);
      }
    }
    this.db.prepare("UPDATE cursor SET next=?").run(update.update_id + 1);
    this.clearReceipts(update.update_id);
  }

  async flushAlbums(dest, until = Date.now()) {
    this.db.prepare("DELETE FROM album_cache WHERE expires<=?").run(Date.now());
    const rows = dest ? this.db.prepare("SELECT * FROM albums WHERE chat=? AND topic=? ORDER BY firstUpdate")
      .all(dest.chat, dest.topic) : this.db.prepare("SELECT * FROM albums WHERE due<=? ORDER BY firstUpdate").all(until);
    for (const row of rows) {
      const items = JSON.parse(row.items).sort((a,b) => a.message_id - b.message_id);
      const m = items[0];
      if (this.allowed(m)) {
        // Freeze the set before uploading. Retry this exact set before polling again.
        this.db.prepare("UPDATE albums SET due=0 WHERE batch=?").run(row.batch);
        const files = items.flatMap(item => item.files.map(file =>
          ({ ...file, caption: item.caption, forwardedFrom:item.forwardedFrom, messageId: item.message_id })));
        const body = items.map(item => item.caption).filter(Boolean).join("\n");
        const raw = items.map(item => item.raw ?? item.caption).filter(Boolean).join("\n");
        const reply = items.find(item => item.reply)?.reply;
        const forwarded = items.some(item => item.forwardedFrom);
        await this.accept({ chat: row.chat, topic: row.topic }, { ...m, body, raw, reply, files, forwarded }, row.firstUpdate);
      }
      this.db.prepare("DELETE FROM albums WHERE batch=?").run(row.batch);
      this.clearReceipts(row.firstUpdate);
    }
  }

  async accept(target, m, updateId) {
    try {
      await this.input(target, m, updateId);
    } catch (e) {
      if (!permanent(e)) throw e;
      let text;
      if (e.service === "Gate") {
        const group = this.groups.get(target.chat);
        const refusal = this.notices.uploadError(group?.id, e, "tg:" + updateId, group?.mode);
        if (refusal === "") return;
        text = refusal ?? (e.code === "artifacts_disabled" ? "Приём файлов отключён в этом профиле Gate."
          : e.code === "file_too_large" && e.limit ? "Gate принимает файлы до " + e.limit / 1_000_000 + " МБ."
          : "Gate отклонил запрос (" + e.status + "). Проверьте /status.");
      } else if (m.files.length) {
        text = e.status === 413 ? "Telegram позволяет скачать файл до 20 МБ."
          : "Не удалось получить вложение из Telegram.";
      }
      if (text) await this.delivery.send(target, text).catch(err => { if (!permanent(err)) throw err; });
      else console.warn(e.message);
    }
  }

  async receive(session, updateId, index, key, item) {
    if (!["voice", "video_note"].includes(item.meta?.kind))
      return this.api.receive(session, key, item);
    // Gate compares the complete message on retries. Preserve the original
    // speech result (including a failed attempt) until the cursor advances.
    const args = [session.id, updateId, index];
    const saved = this.db.prepare("SELECT result FROM speech_receipts WHERE session=? AND updateId=? AND position=?")
      .get(...args);
    if (saved) return JSON.parse(saved.result);
    const result = await this.api.receive(session, key, item);
    this.db.prepare("INSERT INTO speech_receipts VALUES (?,?,?,?)").run(...args, JSON.stringify(result));
    return result;
  }

  async input(target, m, updateId) {
    const ask = this.groups.has(target.chat) && /^\/ask(?:@|\s|$)/.test(m.raw ?? m.body);
    const commandText = m.forwardedFrom || m.forwarded ? "" : m.text ?? (ask ? m.raw ?? m.body : "");
    const cmd = commandText.match(/^\/(\w+)(?:@(\w+))?(?:\s|$)/);
    if (cmd?.[2] && cmd[2].toLowerCase() !== this.bot.username.toLowerCase()) return;
    const action = cmd?.[1];
    const key = "tg:" + this.bot.id + ":" + updateId;
    const { chat, topic } = target;
    let session = this.db.prepare("SELECT * FROM sessions WHERE chat=? AND topic=?").get(chat, topic);
    const group = this.groups.get(chat);
    if (group) {
      if (group.id !== session?.id) return;
      const member = await this.api.telegram("getChatMember", { chat_id: chat, user_id: m.from.id });
      if (!["creator", "administrator", "member"].includes(member.status) &&
          !(member.status === "restricted" && member.is_member)) return;
      // Remember observed parts before the mention filter, without downloading anything.
      cacheAlbum(this.db,session,m.from.id,m.media_group_id,m.files);
      if (action !== "status" && !await this.groupInput(group, session, target, m, action, key)) return;
    } else if (action === "help" || (action && !["start","new","finish","cancel","status"].includes(action)))
      return this.delivery.send(target, "/start или /new — открыть сессию. /status — состояние. /finish — завершить. /cancel — отменить.");
    if (m.files.some(item => item.file_size > 20_000_000)) throw new ApiError("Telegram", 413);
    if (!session && ["status","finish","cancel"].includes(action))
      return this.delivery.send(target, "Нет активной сессии. Отправьте /start или текст.");
    if (!session) {
      const created = await this.api.create(key + ":open");
      session = { ...target, id: created.sessionId, token: created.sessionToken, seq: 0 };
      this.db.prepare("INSERT INTO sessions VALUES (?,?,?,?,0)").run(chat, topic, session.id, session.token);
    } else if (action === "new") {
      return this.delivery.send(target, "Сначала завершите текущую сессию через /finish или /cancel.");
    }
    if (action === "start" || action === "new")
      return this.delivery.send(target, "Сессия подключена. Отправьте сообщение агенту.");
    if (action === "status") {
      const state = await this.api.session(session, "");
      return this.delivery.send(target, sessionStatus(state));
    }
    if (action === "finish" || action === "cancel") {
      await this.api.session(session, "/" + action, key);
      return this.delivery.send(target, action === "finish" ? "Запрошено завершение." : "Запрошена отмена.");
    }
    const data = { text: m.body, author: { id: m.from.id, name: m.from.first_name },
      messageId: m.message_id };
    if (group) data.author.name = [m.from.first_name, m.from.last_name].filter(Boolean).join(" ");
    if (m.media_group_id) {
      data.mediaGroupId = m.media_group_id;
      if (!group) cacheAlbum(this.db,session,m.from.id,m.media_group_id,m.files);
    } else if (m.forwardedFrom) data.forwardedFrom = m.forwardedFrom;
    let checked = false;
    const check = async () => {
      if (!checked) await this.api.checkMedia?.(session);
      checked = true;
    };
    if (m.reply) {
      data.replyTo = await resolveReply(this.db,session,m.reply,updateId,check,
        (item,i) => this.receive(session,updateId,-1-i,key+":reply:"+i,item));
    }
    if (m.files.length) {
      await check();
      data.attachments = [];
      const speech = [];
      for (const [index, item] of m.files.entries()) {
        const fileKey = key + ":file" + (index ? ":" + index : "");
        const { id, filename, mimeType, size, transcript } = await this.receive(session, updateId, index, fileKey, item);
        const messageId = item.messageId ?? m.message_id;
        const attachment = { id, filename, mimeType, size, messageId, ...item.meta,
          ...(item.forwardedFrom && {forwardedFrom:item.forwardedFrom}),
          ...(item.caption ? { caption: item.caption } : {}) };
        if (transcript !== undefined) attachment.transcribed = false;
        if (transcript) speech.push({ attachment, transcript });
        data.attachments.push(attachment);
        remember(this.db, session, messageId, id);
      }
      // Speech is untrusted message content. Never reparse it as a bot command.
      for (const { attachment, transcript } of speech) {
        const text = [data.text, transcript].filter(Boolean).join("\n\n");
        // Leave room for Gate's event envelope and routing instructions.
        if (JSON.stringify({ ...data, text }).length > 59000) continue;
        attachment.transcribed = true;
        data.text = text;
      }
    } else remember(this.db, session, m.message_id);
    fitContext(data);
    const event = { type: "user.message", data };
    if (this.api.owner) {
      const sender = { id: String(m.from.id), role: m.from.id === this.api.owner ? "owner" : "member" };
      return this.api.session(session, "/adapter-messages", key, {
        metadata: { sender, messageId: String(m.message_id) }, data: event,
      });
    }
    return this.api.session(session, "/messages", key, event);
  }

  async page(s) {
    const paused = () => s.shared && this.groups.get(s.chat)?.id !== s.id;
    if (paused()) return false;
    let events;
    try {
      s.typing ??= new Typing(await this.api.session(s, ""));
      if (paused()) return false;
      const wait = s.typing.waitSeconds();
      ({ events } = await this.api.session(s, "/events?after=" + s.seq + "&wait=" + wait));
    } catch (e) {
      s.typing = undefined;
      if (!(e instanceof ApiError) || e.service !== "Gate" || ![401,403,404].includes(e.status)) throw e;
      if (s.shared) {
        this.groups.delete(s.chat);
        return false;
      }
      await this.delivery.send(s, "Доступ к сессии потерян. Проверьте настройки Gate.")
        .catch(err => { if (!permanent(err)) throw err; });
      this.forget(s.id);
      return false;
    }
    if (paused()) return false;
    if (s.shared && events.some(isTerminal)) {
      this.forget(s.id);
      return false;
    }
    s.typing.observe(events);
    void s.typing.refresh(() => this.api.telegram("sendChatAction", {
      chat_id: s.chat, ...(s.topic ? { message_thread_id: s.topic } : {}), action: "typing",
    }));
    for (const event of events) {
      if (paused()) return false;
      if (event.seq <= s.seq) continue;
      const muted = this.notices.muted(s.id, event, this.groups.get(s.chat)?.mode);
      if (!muted && s.shared && ["message","message.rejected","artifact","artifact.album"].includes(event.type)) {
        await verifyGroup(this.api, this.bot, this.api.owner, s.chat);
        if (paused()) return false;
      }
      if (!muted && !await this.delivery.deliver(s, event, paused)) return false;
      if (isTerminal(event)) {
        this.forget(s.id);
        return false;
      }
      this.db.prepare("UPDATE sessions SET seq=? WHERE id=?").run(event.seq, s.id);
      this.db.prepare("DELETE FROM deliveries WHERE session=?").run(s.id);
      s.seq = event.seq;
    }
    return true;
  }

  async run() {
    const readers = new Set();
    const retry = async (fn) => {
      let seconds = 1;
      for (;;) {
        try {
          if (!await fn()) return;
          seconds = 1;
        } catch (e) {
          console.warn(e instanceof ApiError ? e.message : "Connection or processing error");
          await delay(Math.max(seconds, e.retry || 0) * 1000);
          seconds = Math.min(seconds * 2, 60);
        }
      }
    };
    // Owner delivery is independent of group access, polling and inbound suspension.
    if (this.api.destinations) void retry(async () => {
      if (!await deliverNotification(this.api, this.delivery)) await delay(3000);
      return true;
    });
    const resume = () => {
      for (const s of this.active()) {
        if (readers.has(s.id)) continue;
        readers.add(s.id);
        void retry(() => this.page(s)).finally(() => readers.delete(s.id));
      }
    };
    resume();
    await retry(async () => {
      try {
        await this.syncGroups();
        await this.flushAlbums(undefined, 0);
      } finally {
        resume();
      }
      const waiting = this.db.prepare("SELECT 1 FROM albums LIMIT 1").get();
      const updates = await this.api.telegram("getUpdates", {
        offset: this.offset(), timeout: waiting ? 1 : this.api.owner ? 3 : 25, allowed_updates: ["message"],
      });
      if (updates.length) await this.syncGroups(updates);
      for (const update of updates) {
        try {
          await this.consume(update);
        } finally {
          resume();
        }
      }
      // Read queued updates once before flushing, even after a long restart.
      try {
        await this.flushAlbums();
      } finally {
        resume();
      }
      return true;
    });
  }
}
