import { DatabaseSync } from "node:sqlite";

export function openStore(file, bot) {
  const db = new DatabaseSync(file);
  try {
    initialize(db, bot);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function initialize(db, bot) {
  db.exec(`
    PRAGMA locking_mode=EXCLUSIVE;
    BEGIN EXCLUSIVE;
    CREATE TABLE IF NOT EXISTS cursor(bot INTEGER PRIMARY KEY, next INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(
      chat INTEGER, topic INTEGER, id TEXT UNIQUE, token TEXT, seq INTEGER,
      PRIMARY KEY(chat,topic));
    CREATE TABLE IF NOT EXISTS shared(
      id TEXT PRIMARY KEY, chat INTEGER UNIQUE, welcome INTEGER, pinned INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS deliveries(
      session TEXT PRIMARY KEY, seq INTEGER, parts TEXT, next INTEGER);
    CREATE TABLE IF NOT EXISTS delivery_errors(
      session TEXT, seq INTEGER, part INTEGER, reason TEXT, PRIMARY KEY(session,seq,part));
    CREATE TABLE IF NOT EXISTS message_refs(
      session TEXT, message INTEGER, artifact TEXT, PRIMARY KEY(session,message));
    CREATE TABLE IF NOT EXISTS speech_receipts(
      session TEXT, updateId INTEGER, position INTEGER, result TEXT,
      PRIMARY KEY(session,updateId,position));
    CREATE TABLE IF NOT EXISTS album_cache(
      session TEXT, sender INTEGER, album TEXT, expires INTEGER, items TEXT,
      PRIMARY KEY(session,sender,album));
    CREATE INDEX IF NOT EXISTS album_expiry ON album_cache(expires);
    CREATE TABLE IF NOT EXISTS reply_receipts(
      session TEXT, updateId INTEGER, result TEXT, PRIMARY KEY(session,updateId));
    CREATE TABLE IF NOT EXISTS albums(
      batch TEXT PRIMARY KEY, chat INTEGER, topic INTEGER, firstUpdate INTEGER, due INTEGER, items TEXT);
    DELETE FROM album_cache WHERE expires <= unixepoch() * 1000;
    DELETE FROM reply_receipts WHERE updateId < (SELECT next FROM cursor)
      AND updateId NOT IN (SELECT firstUpdate FROM albums);
    DELETE FROM speech_receipts WHERE updateId < (SELECT next FROM cursor)
      AND updateId NOT IN (SELECT firstUpdate FROM albums);
    COMMIT;
  `);
  const owner = db.prepare("SELECT bot FROM cursor").get();
  if (owner && owner.bot !== bot.id) throw Error("Use a separate database for each bot");
  db.prepare("INSERT OR IGNORE INTO cursor VALUES (?,0)").run(bot.id);
}

export function ref(db, s, id) {
  if (Number.isSafeInteger(id) && id > 0)
    return db.prepare("SELECT artifact FROM message_refs WHERE session=? AND message=?").get(s.id, id);
}

export function remember(db, s, id, artifact) {
  if (Number.isSafeInteger(id) && id > 0)
    db.prepare("INSERT OR REPLACE INTO message_refs VALUES (?,?,?)").run(s.id, id, artifact ?? null);
}

// A session belongs to one chat/topic. Never cross a rebind, sender or album.
// Store Telegram handles, not downloaded bytes. A late part extends the same set.
export function cacheAlbum(db, session, sender, album, files) {
  if (!album || !sender || !files.length) return;
  const now = Date.now();
  const key = [session.id, sender, album];
  const prior = db.prepare("SELECT items FROM album_cache WHERE session=? AND sender=? AND album=? AND expires>?")
    .get(...key, now);
  const parts = new Map();
  for (const item of [...(prior ? JSON.parse(prior.items) : []), ...files])
    parts.set(item.messageId, item);
  const items = [...parts.values()].sort((a,b) => a.messageId - b.messageId).slice(0,10);
  db.prepare("INSERT OR REPLACE INTO album_cache VALUES (?,?,?,?,?)")
    .run(...key, now + 7 * 86400000, JSON.stringify(items));
  db.prepare(`DELETE FROM album_cache WHERE rowid IN (
    SELECT rowid FROM album_cache WHERE session=? ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 200)`)
    .run(session.id);
}

export function cachedAlbum(db, session, reply) {
  if (!reply.mediaGroupId) return;
  const row = db.prepare("SELECT items FROM album_cache WHERE session=? AND sender=? AND album=? AND expires>?")
    .get(session.id, reply.authorId, reply.mediaGroupId, Date.now());
  if (!row) return;
  const items = JSON.parse(row.items);
  if (items.some(item => item.messageId === reply.messageId)) return items;
}
