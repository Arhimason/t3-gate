import { serveMcp } from "./mcp.ts";
import { cli, listenAgent, socketPath } from "./agent.ts";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { once } from "node:events";
import { loadConfig } from "./config.ts";
import { Gate, problem } from "./gate.ts";
import { server, listenAdmin } from "./http.ts";
import { T3 } from "./t3.ts";

process.umask(0o077);
async function main() {
  const [, , cmd = "serve", file = "config.yaml"] = process.argv;
  if (cmd === "mcp" && process.argv[3]) return serveMcp(file);
  if (cmd === "--socket") return cli(file, process.argv.slice(4));
  if (cmd === "keygen" && process.argv[3]) {
    writeFileSync(file, randomBytes(32).toString("base64url") + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    return;
  }
  if (cmd !== "serve" && cmd !== "check" && cmd !== "doctor") {
    throw Error(
      "Usage: gate.mjs serve|check|doctor [config.yaml] or keygen <new-file>",
    );
  }
  const config = loadConfig(file);
  if (cmd === "check") {
    console.log("Configuration OK");
    return;
  }
  const t3 = new T3(config.t3);
  if (cmd === "doctor") {
    const signal = AbortSignal.timeout(30000);
    try {
      const env = await t3.health(config.t3.environmentId, signal);
      console.log("T3 RPC OK", env);
      for (const [id, p] of Object.entries(config.profiles)) {
        const { cmd } = await t3.prepare(
          p,
          { title: id, prompt: "configuration check" },
          env,
          signal,
        );
        console.log(
          id,
          cmd.projectId,
          cmd.modelSelection.instanceId,
          cmd.modelSelection.model,
          cmd.runtimeMode,
        );
      }
    } catch (err) {
      throw Error(problem(err).message);
    }
    return;
  }
  const gate = new Gate(config, t3, true);
  const app = server(config, gate);
  let agent, admin;
  try {
    if (config.adminSocket === socketPath(config.database))
      throw Error("Admin and agent sockets must be separate");
    if (Object.values(config.profiles).some((p) => p.mode === "session" || p.attentionMcp))
      agent = await listenAgent(socketPath(config.database), gate.sessions);
    if (config.adminSocket)
      admin = await listenAdmin(config.adminSocket, config, gate);
    // Recovered sessions can invoke MCP as soon as their first turn starts.
    gate.recover();
    const stop = new AbortController();
    process.once("SIGTERM", () => stop.abort());
    process.once("SIGINT", () => stop.abort());
    app.listen(config.listen.port, config.listen.host);
    await once(app, "listening");
    const addr = app.address();
    if (addr && typeof addr !== "string")
      console.log("Gate listening", addr.address, addr.port);
    if (!stop.signal.aborted) await once(stop.signal, "abort");
  } finally {
    admin?.close();
    admin?.closeAllConnections();
    agent?.close();
    agent?.closeAllConnections();
    app.closeSessions();
    app.close();
    app.closeAllConnections();
    await gate.close();
  }
}
// The standalone bundle also supplies the adapter MCP SDK.
export { serveMcp };
export { z } from "zod";
export { createBindingTable } from "./bindings.ts";

if (import.meta.main) main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Gate startup failed");
  process.exitCode = 1;
});
