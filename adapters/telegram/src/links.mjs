import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const opaque = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
export const accountKey = (bot, owner) => opaque(bot, owner);
export const destinationKey = chat => opaque(chat);

// The polling journal is exclusively locked. This small routing table must
// also be accessible to the local CLI and the adapter's stdio MCP.
export function createLinks(db, attached = false) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${attached ? "adapter." : ""}links (
    route TEXT PRIMARY KEY, bot INTEGER NOT NULL, owner INTEGER NOT NULL,
    chat INTEGER NOT NULL, title TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('all','mention'))
  ) STRICT`);
}

function withLinks(fn) {
  mkdirSync("state", { recursive: true, mode: 0o700 });
  const db = new DatabaseSync("state/links.sqlite", { timeout: 3000 });
  try {
    createLinks(db);
    return fn(db);
  } finally { db.close(); }
}

// Persist before attaching. An ambiguous admin response can be recovered by
// listing active routes. A failed attach only leaves an unreferenced row.
export function prepareLink(bot, owner, { chat, title, mode = "all" }) {
  const route = randomUUID();
  withLinks(db => db.prepare("INSERT INTO links VALUES (?,?,?,?,?,?)").run(route, bot, owner, chat, title, mode));
  return { route, destination: destinationKey(chat) };
}

export function resolveLinks(bot, owner, rows) {
  if (!rows.length) return [];
  return withLinks(db => {
    const find = db.prepare("SELECT chat,title,mode FROM links WHERE route=? AND bot=? AND owner=?");
    return rows.map(row => {
      const link = find.get(row.route, bot, owner);
      if (!link) throw Error("Missing Telegram route. Check state/links.sqlite before reconnecting.");
      return { ...row, ...link };
    });
  });
}

export function setMode(route, mode) {
  const result = withLinks(db => db.prepare("UPDATE links SET mode=? WHERE route=?").run(mode, route));
  if (result.changes !== 1) throw Error("Missing Telegram route");
}
