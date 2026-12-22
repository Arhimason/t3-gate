import { mkdirSync } from "node:fs";
import { client } from "./src/vk.mjs";
import { Bridge, diagnostic } from "./src/bridge.mjs";

process.umask(0o077);
try {
  const api = client(process.argv[2] || "config.json");
  await api.check();
  mkdirSync("state",{recursive:true,mode:0o700});
  const bridge = new Bridge("state/vk.sqlite",api);
  console.log("VK Bots Long Poll started");
  await bridge.run();
} catch (error) {
  console.error("VK startup failed. Check t3-vk doctor and database lock.",diagnostic(error));
  process.exitCode = 1;
}
