import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ApiError } from "./src/errors.mjs";
import { Bridge } from "./src/bridge.mjs";
import { client } from "./src/api.mjs";

process.umask(0o077);
async function main() {
  const path = resolve(process.argv[2] || "config.json");
  process.chdir(dirname(path));
  const config = JSON.parse(readFileSync(path, "utf8"));
  const api = client(config);
  const bot = await api.telegram("getMe");
  if ((await api.telegram("getWebhookInfo")).url) {
    console.error("Bot already has a webhook. Use a dedicated polling bot.");
    process.exitCode = 1;
    return;
  }
  mkdirSync("state", { recursive: true, mode: 0o700 });
  const bridge = new Bridge("state/telegram.sqlite", config.routes, api, bot, config.messages);
  console.log("Polling @" + bot.username);
  await bridge.run();
}
main().catch(e => {
  console.error(e instanceof ApiError ? e.message : "Startup failed. Check configuration, files, network and SQLite lock.");
  process.exitCode = 1;
});
