// Owner deliveries have their own progress keys, separate from public sessions.
export async function deliverNotification(api, delivery) {
  // Retry only the delivery receipt if the last response from Gate was lost.
  const db = delivery.db;
  const done = db.prepare(`SELECT session FROM deliveries
    WHERE session LIKE 'owner:%' AND next >= json_array_length(parts) LIMIT 1`).get();
  if (done) {
    await finish(api, db, done.session);
    return true;
  }
  const item = await api.nextNotification();
  if (!item) return false;
  const { id, priority, source, destination, created, text, ...body } = item;
  if (!Object.hasOwn(api.destinations, destination)) {
    console.warn("Unknown notification destination", destination);
    await api.completeNotification(id, "failed");
    return true;
  }
  const { chat, silent } = api.destinations[destination];
  const session = { id: "owner:" + id, notification: id, chat, silent };
  const title = (source.title || source.profile).replace(/[\r\n]/g, " ").slice(0, 180);
  const link = "t3-thread://v2/" + encodeURIComponent(source.environmentId) + "/" + encodeURIComponent(source.threadId);
  const when = new Date(created).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
  const header = (priority === "urgent" ? "🔴 Срочно · " : "🔵 ") + title + " · " + source.profile + " · " + when;
  // Keep the source visible even when Telegram falls back to a long-text document.
  const message = [header, text, link].filter(Boolean).join("\n\n");
  const data = { ...body, text: message, summary: [header, body.summary ?? text].filter(Boolean).join("\n") };
  await delivery.deliver(session, { seq: 1, data }, () => false);
  await finish(api, db, session.id);
  return true;
}

async function finish(api, db, sessionId) {
  const failed = db.prepare("SELECT 1 FROM delivery_errors WHERE session=?").get(sessionId);
  // Persist the finished plan until Gate has accepted the outcome. A lost
  // response cannot cause the completed parts to be sent a second time.
  await api.completeNotification(sessionId.slice("owner:".length), failed ? "failed" : "sent");
  db.prepare("DELETE FROM deliveries WHERE session=?").run(sessionId);
}
