import { permanent } from "./errors.mjs";
import { mediaPlan, album, methods } from "./media.mjs";
import { plan, settings, textPlan } from "./messages.mjs";
import { ref, remember } from "./store.mjs";

const ends = new Map([
  ["session.finished", "Сессия завершена."],
  ["session.failed", "Ошибка сессии."],
  ["session.cancelled", "Сессия отменена."],
  ["session.expired", "Срок сессии истёк."],
  ["session.revoked", "Доступ к сессии отозван."],
]);

// Only the local adapter decides how and where to display a public payload.
export function render({ type, data }) {
  if (ends.has(type)) {
    const summary = typeof data?.summary === "string" ? data.summary : "";
    return [data?.result === "failure" ? "Задача завершилась с ошибкой." : ends.get(type), summary]
      .filter(Boolean).join("\n");
  }
  if (type !== "message" && type !== "agent.message") return;
  const text = typeof data === "string" ? data : data?.text;
  return typeof text === "string" && text.trim() ? text : JSON.stringify(data);
}

export function isTerminal(event) {
  return ends.has(event.type);
}

function target({ chat, topic }, replyTo) {
  return { chat_id: chat, ...(topic ? { message_thread_id: topic } : {}),
    ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}) };
}

export class Delivery {
  constructor(db, api, messages) {
    this.db = db;
    this.api = api;
    this.options = settings(messages?.longText);
    this.rich = messages?.rich ?? true;
    if (typeof this.rich !== "boolean") throw Error("Invalid messages.rich setting");
  }

  send(s, text, replyTo) {
    return this.api.telegram("sendMessage", { ...target(s, replyTo), text, link_preview_options: { is_disabled: true } });
  }

  async dispatch(s, part) {
    const params = target(s, part.replyTo);
    if (part.markdown !== undefined)
      return this.api.telegram("sendRichMessage", { ...params, rich_message: { markdown: part.markdown } });
    if (part.text !== undefined) return this.send(s, part.text, part.replyTo);
    if (part.album) return album(this.api, s, params, part.album);
    if (part.caption) params.caption = part.caption;
    if (part.content !== undefined) {
      const blob = new Blob([part.content], { type: "text/plain;charset=utf-8" });
      return this.api.telegram("sendDocument", params, { filename: part.filename, blob });
    }
    // Older persisted deliveries used a photo flag.
    const kind = part.kind ?? (part.photo ? "photo" : "document");
    return this.api.download(s, part, blob => this.api.telegram(
      methods[kind], params, { filename: part.filename, field: kind, blob }));
  }

  async deliver(s, event, paused) {
    const { seq, data } = event;
    const saved = this.db.prepare("SELECT * FROM deliveries WHERE session=? AND seq=?").get(s.id, seq);
    let parts;
    if (saved) parts = JSON.parse(saved.parts);
    else {
      if (event.type === "artifact") parts = mediaPlan([data]);
      else if (event.type === "artifact.album") parts = mediaPlan(data.files);
      else {
        const text = render(event);
        if (!text) return true;
        const rich = this.rich && (typeof data === "string" || typeof data?.text === "string");
        parts = textPlan(text, data, this.options, rich);
      }
      if (ref(this.db, s, data?.replyTo)) parts[0].replyTo = data.replyTo;
      this.db.prepare("INSERT OR REPLACE INTO deliveries VALUES (?,?,?,0)").run(s.id, seq, JSON.stringify(parts));
    }
    // One ordered reader per session. A single durable index acknowledges the prefix.
    let i = saved?.next ?? 0;
    while (i < parts.length) {
      if (paused()) return false;
      const part = parts[i];
      try {
        const result = await this.dispatch(s, part);
        const sent = Array.isArray(result) ? result : [result];
        sent.forEach((m, n) => remember(this.db, s, m?.message_id, part.album?.[n]?.id ?? part.id));
      } catch (e) {
        if (!permanent(e)) throw e;
        let replacement;
        if (part.album) replacement = mediaPlan(part.album, false);
        if (e.service === "Telegram" && [400,403,404,413,422].includes(e.status)) {
          if (part.markdown !== undefined) replacement = plan(part.markdown, part.summary, this.options);
          if (part.photo || (part.kind && part.kind !== "document"))
            replacement = [{ ...part, kind: "document", photo: false }];
          if (part.content !== undefined) {
            const chunks = plan(part.content, null, { ...this.options, strategy: "split" });
            if (chunks[0].text !== undefined) replacement = chunks;
          }
        }
        if (!replacement) {
          this.db.prepare("INSERT OR REPLACE INTO delivery_errors VALUES (?,?,?,?)").run(s.id, seq, i, e.message);
          if (!part.notice && !(e.service === "Telegram" && e.status === 403)) replacement = [{ notice: true,
            text: e.status === 413 ? "Файл превышает лимит Telegram 50 МБ." : "Не удалось доставить часть ответа." }];
        }
        if (replacement) {
          if (part.replyTo) replacement[0].replyTo = part.replyTo;
          parts.splice(i, 1, ...replacement);
          this.db.prepare("UPDATE deliveries SET parts=? WHERE session=?").run(JSON.stringify(parts), s.id);
          continue;
        }
      }
      this.db.prepare("UPDATE deliveries SET next=? WHERE session=?").run(++i, s.id);
    }
    return true;
  }
}
