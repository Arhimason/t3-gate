import { isTerminal } from "./delivery.mjs";

// One instance per event reader. Use the existing Gate long poll as the
// refresh clock so a stalled reader cannot keep broadcasting stale activity.
export class Typing {
  sending = false;
  next = 0;

  constructor({ lastSeq, state, agentState }) {
    // A restart can replay pages of old turns, or resume midway through one.
    this.through = lastSeq ?? 0;
    this.running = (state === "open" || state === "closing") && agentState === "running";
  }

  observe(events) {
    for (const event of events) {
      if (event.seq <= this.through) continue;
      this.through = event.seq;
      if (event.type === "agent.started") this.running = true;
      if (["agent.idle", "agent.waiting", "agent.unknown", "session.cancelling"].includes(event.type)
          || isTerminal(event)) this.running = false;
    }
  }

  waitSeconds() {
    if (!this.running) return 20;
    // On restart or after a slow delivery, check for a stop event first.
    return Math.max(this.sending ? 1 : 0, Math.min(20, Math.ceil((this.next - Date.now()) / 1000)));
  }

  async refresh(api, { chat, topic }) {
    if (!this.running || this.sending || Date.now() < this.next) return;
    this.next = Date.now() + 4000;
    this.sending = true;
    try {
      await api.telegram("sendChatAction", {
        chat_id: chat, ...(topic ? { message_thread_id: topic } : {}), action: "typing",
      });
    } catch (error) {
      // Best effort only. Never retry an event because its indicator failed.
      if (error.retry) this.next = Math.max(this.next, Date.now() + error.retry * 1000);
    } finally {
      this.sending = false;
    }
  }
}
