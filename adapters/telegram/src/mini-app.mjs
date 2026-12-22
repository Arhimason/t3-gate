// Only standalone links from the configured publisher. Never let message text
// select the destination bot or turn a URL from another host into a button.
export function miniApp(base, bot, api) {
  if (base === undefined) return;
  const url = new URL(base);
  if (url.protocol !== "https:" || url.username || url.password || url.search ||
      url.hash || !base.endsWith("/") || url.href !== base || !bot?.id)
    throw Error("Invalid messages.miniAppBase");
  let current = bot, refreshAt = bot.has_main_web_app ? Date.now() + 60_000 : 0;
  return async text => {
    const tokens = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith(base)) continue;
      const match = /^([A-Za-z0-9_-]{43})\/$/.exec(line.slice(base.length));
      if (match) tokens.add(match[1]);
      if (tokens.size === 10) break;
    }
    if (!tokens.size) return;
    if (Date.now() >= refreshAt) {
      refreshAt = Date.now() + 60_000;
      try {
        current = await api.telegram("getMe");
      } catch {
        current = null;
      }
    }
    if (!current?.has_main_web_app || current.id !== bot.id || !/^[a-zA-Z0-9_]{5,32}$/.test(current.username ?? "")) return;
    return { inline_keyboard: [...tokens].map((token, i) => [{
      text: tokens.size === 1 ? "Открыть в Telegram" : "Открыть в Telegram · " + (i + 1),
      url: "https://t.me/" + current.username + "?startapp=" + token,
    }]) };
  };
}
