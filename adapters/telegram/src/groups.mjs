// Bot API checks are shared by the local provisioning CLI and the polling adapter.
export async function verifyGroup(api, bot, owner, chat) {
  const params = { chat_id: chat };
  const info = await api.telegram("getChat", params);
  if (info.id !== chat || info.type !== "supergroup" || info.is_forum ||
      info.username || info.active_usernames?.length || info.linked_chat_id)
    throw Error("Expected a private, unlinked Telegram supergroup without topics");
  const member = id => api.telegram("getChatMember", { ...params, user_id: id });
  const creator = await member(owner);
  if (creator.status !== "creator") throw Error("ownerId must be the group creator");
  const admin = await member(bot.id);
  if (admin.status !== "administrator" || !admin.can_pin_messages)
    throw Error("The bot needs administrator status with permission to pin messages");
  return info;
}

export const help = "Участники группы могут писать агенту. /ask вопрос — обратиться к агенту. " +
  "/info — режим, /status — состояние. Владелец может вызвать /mode all, /mode mention и /disconnect.";
export const welcome = "К группе подключён существующий тред T3. Участники могут давать агенту задачи с правами этого треда. " +
  "История T3 сюда не копируется. Приглашайте только доверенных людей.\n" + help;

export function trigger(m, bot) {
  if ((m.reply_to_message?.from?.id ?? m.reply?.authorId) === bot.id) return true;
  const name = "@" + bot.username.toLowerCase();
  return (m.raw ?? m.body).toLowerCase().split(/[^@a-z0-9_]+/).includes(name);
}
