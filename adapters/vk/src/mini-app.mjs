// Only the operator can choose a destination app and the publisher origin.
// Keep the original URL in the text for clients without Mini App support.
export function miniApp(options) {
  if (options === undefined) return;
  const { base, appId } = options;
  const url = new URL(base);
  if (!Number.isSafeInteger(appId) || appId <= 0 ||
      url.protocol !== "https:" || url.username || url.password || url.search ||
      url.hash || !base.endsWith("/") || url.href !== base)
    throw Error("Invalid VK miniApp configuration");

  return text => {
    const tokens = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith(base)) continue;
      const match = /^([a-zA-Z0-9_-]{43})\/$/.exec(line.slice(base.length));
      if (match) tokens.add(match[1]);
      if (tokens.size === 6) break;
    }
    if (!tokens.size) return;
    return JSON.stringify({
      inline: true,
      buttons: [...tokens].map((hash, index) => [{
        action: {
          type: "open_app", app_id: appId, owner_id: 0, hash,
          label: tokens.size === 1 ? "Открыть в ВК" : "Открыть в ВК · " + (index + 1),
        },
      }]),
    });
  };
}
