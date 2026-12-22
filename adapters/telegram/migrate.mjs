// Offline upgrade for the original combined Gate/Telegram installation.
// Run with the same Node executable and absolute paths as the stdio registration.
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { accountKey, createLinks, destinationKey } from "../shared/links.mjs";

export function migrate(db, links, createBindingTable, oldSignature, signature) {
  db.prepare("ATTACH DATABASE ? AS adapter").run(links);
  db.exec("PRAGMA main.journal_mode=DELETE; PRAGMA adapter.journal_mode=DELETE; PRAGMA foreign_keys=ON; PRAGMA main.secure_delete=ON;");
  db.exec("BEGIN EXCLUSIVE");
  try {
    const legacy = db.prepare("SELECT 1 FROM main.sqlite_master WHERE name='telegram_bindings'").get();
    if (!legacy) {
      if (!db.prepare("SELECT 1 FROM main.sqlite_master WHERE name='thread_bindings'").get())
        throw Error("Expected a Gate database");
      const missing = db.prepare(`SELECT 1 FROM main.thread_bindings b
        LEFT JOIN adapter.links l USING(route) WHERE b.server='telegram' AND l.route IS NULL`).get();
      if (missing) throw Error("Missing migrated links. Restore the matching adapter database.");
      db.exec("ROLLBACK");
      return 0;
    }
    createBindingTable(db);
    createLinks(db, true);
    const rows = db.prepare("SELECT * FROM main.telegram_bindings").all();
    const add = db.prepare(`INSERT INTO main.thread_bindings
      (id,threadId,server,account,destination,route,since,signature,ready,previous,restored)
      VALUES (?,?,'telegram',?,?,?,?,?,?,?,?)`);
    const link = db.prepare("INSERT INTO adapter.links(route,bot,owner,chat,title,mode) VALUES (?,?,?,?,?,?)");
    for (const b of rows) {
      if (b.signature !== oldSignature) throw Error("Unexpected MCP definition. Check original command and paths.");
      const route = randomUUID();
      link.run(route, b.bot, b.owner, b.chat, b.title, b.mode);
      add.run(b.id, b.threadId, accountKey(b.bot, b.owner), destinationKey(b.chat), route,
        b.since, signature, b.ready, b.previous, b.restored);
    }
    db.exec("DROP TABLE main.telegram_bindings");
    if (db.prepare("PRAGMA main.foreign_key_check").get()) throw Error("Invalid binding references");
    db.exec("COMMIT");
    return rows.length;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [bundle, database, socket, links, mcp] = process.argv.slice(2);
  if (!mcp || !existsSync(database) || !existsSync(mcp))
    throw Error("Usage: migrate.mjs <gate.mjs> <gate.sqlite> <agent.sock> <links.sqlite> <mcp.mjs>");
  const { createBindingTable } = await import(pathToFileURL(resolve(bundle)));
  const signature = args => createHash("sha256")
    .update(JSON.stringify(["settings", [process.execPath, ...args].join(" ")])).digest("hex");
  const db = new DatabaseSync(database);
  try {
    const count = migrate(db, links, createBindingTable,
      signature([bundle, "telegram-mcp", socket]), signature([mcp, bundle, socket, links]));
    console.log("Migrated bindings:", count);
  } finally { db.close(); }
}
