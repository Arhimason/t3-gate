const ends = new Map([
  ["session.finished", "Сессия завершена."],
  ["session.failed", "Ошибка сессии."],
  ["session.cancelled", "Сессия отменена."],
  ["session.expired", "Срок сессии истёк."],
  ["session.revoked", "Доступ к сессии отозван."],
]);

const refusals = new Map([
  ["thread_settled", "Сообщение не доставлено. Тред завершён."],
  ["thread_snoozed", "Сообщение не доставлено. Тред отложен."],
  ["thread_archived", "Сообщение не доставлено. Тред в архиве."],
  ["thread_deleted", "Сообщение не доставлено. Тред удалён."],
  ["inbound_suspended", "Сообщение не доставлено. Приём сообщений приостановлен."],
]);

export function sessionStatus(state) {
  const note = state.threadDeleted ? " · тред удалён"
    : state.inboundSuspended ? " · приём сообщений приостановлен" : "";
  return "Сессия " + state.state + " · агент " + state.agentState + note;
}

export function replyTarget({ type, data }) {
  if (type !== "message.rejected") return data?.replyTo;
  if (/^[1-9]\d*$/.test(data?.sourceMessageId)) return Number(data.sourceMessageId);
}

// Upload refusals and journal events share one cooldown. Retry the same notice after a transport failure.
export class RejectionNotices {
  last = new Map();
  muted(id, { type, seq, data }, mode) {
    if (type === "message.dispatched") this.last.delete(id);
    if (type !== "message.rejected" || mode !== "all") return false;
    const last = this.last.get(id);
    if (last && last.seq !== seq && last.reason === data.reason && Date.now() < last.until) return true;
    this.last.set(id, { seq, reason: data.reason, until: Date.now() + 60_000 });
    return false;
  }

  uploadError(id, error, key, mode) {
    if (error.service !== "Gate" || !refusals.has(error.code)) return;
    const event = { type: "message.rejected", seq: key, data: { reason: error.code } };
    return this.muted(id, event, mode) ? "" : render(event);
  }
}

// Only the local adapter decides how and where to display a public payload.
export function render({ type, data }) {
  if (type === "message.rejected") return refusals.get(data?.reason) ?? "Сообщение не доставлено.";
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
