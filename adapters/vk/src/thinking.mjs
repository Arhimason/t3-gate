import { checkChat, isId, randomId, VkError } from "./vk.mjs";

// Community tokens can send messages in a chat even when setActivity returns
// "You left this chat". Keep only the confirmed conversation ID of our notice.
export class Thinking {
  active = new Map();
  deleting = new Set();

  constructor(db, api) {
    this.api = api;
    this.db = db;
    db.exec("CREATE TABLE IF NOT EXISTS thinking(id TEXT PRIMARY KEY, peer INTEGER, cmid INTEGER)");
  }

  stop(id) {
    this.active.delete(id);
    this.cleanup(id);
  }

  retry() {
    for (const { id } of this.db.prepare("SELECT id FROM thinking").all())
      if (!this.active.has(id)) this.cleanup(id);
  }

  cleanup(id) {
    if (this.deleting.has(id)) return;
    const row = this.db.prepare("SELECT peer,cmid FROM thinking WHERE id=?").get(id);
    if (!row) return;
    this.deleting.add(id);
    void this.remove(id,row).catch(() => {
      console.warn("VK thinking notice removal pending");
    }).finally(() => this.deleting.delete(id));
  }

  async remove(id,{peer,cmid}) {
    const result = await this.api.call("messages.delete",{
      peer_id:peer, cmids:cmid, delete_for_all:1,
    });
    if (!result.some(r => r.peer_id === peer && r.conversation_message_id === cmid && r.response === 1))
      throw Error("Unconfirmed deletion");
    this.db.prepare("DELETE FROM thinking WHERE id=? AND peer=? AND cmid=?").run(id,peer,cmid);
  }

  update(s,current) {
    const {id,peer,typing} = s;
    if (!typing.running) return this.stop(id);
    if (!this.active.has(id)) this.active.set(id,typing.through);
    const start = this.active.get(id);
    const live = () => this.active.get(id) === start && current();
    void typing.refresh(async () => {
      if (s.shared) {
        if (this.db.prepare("SELECT 1 FROM thinking WHERE id=?").get(id)) return;
        await checkChat(this.api,peer);
      }
      if (!live()) return;
      try {
        await this.api.call("messages.setActivity",{peer_id:peer,type:"typing"});
        return;
      } catch (e) {
        if (!s.shared || !(e instanceof VkError) || ![922,10].includes(e.code) || !live()) throw e;
      }
      // peer_ids asks VK for an individual receipt with a conversation_message_id.
      const result = await this.api.call("messages.send",{
        peer_ids:peer, random_id:randomId(id + ":thinking:" + start),
        message:"Думаю...", disable_mentions:1, silent:1,
      });
      const receipt = result.find(r => r.peer_id === peer && !r.error);
      const cmid = receipt?.conversation_message_id;
      if (!isId(cmid)) throw Error("Missing thinking receipt");
      this.db.prepare("INSERT INTO thinking VALUES (?,?,?)").run(id,peer,cmid);
      if (!live()) this.cleanup(id);
    });
  }
}
