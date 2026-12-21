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
    CREATE TABLE IF NOT EXISTS albums(
      batch TEXT PRIMARY KEY, chat INTEGER, topic INTEGER, firstUpdate INTEGER, due INTEGER, items TEXT);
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
