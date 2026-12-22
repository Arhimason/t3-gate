import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { copyFile, open, realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { Problem } from "./config.ts";

const filename = z.string().trim().min(1).max(255)
  .refine(name => !/[\/\\\x00-\x1f\x7f]/.test(name) && name !== "." && name !== "..");
const file = z.strictObject({
  path: z.string().min(1).max(4096),
  filename: filename.optional(),
  presentation: z.enum(["auto", "image", "document", "audio", "voice", "video", "video_note", "animation"]).optional(),
  caption: z.string().max(1024).optional(),
});
const replyTo = z.int().positive().optional().describe("Message ID in this conversation to reply to");
export const sendFile = file.extend({ replyTo });
export const sendAlbum = z.strictObject({ files: z.array(file).min(2).max(10), replyTo });
export const getFile = z.strictObject({ id: z.string().uuid() });
const types: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".zip": "application/zip", ".txt": "text/plain", ".md": "text/markdown",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".ogg": "audio/ogg", ".oga": "audio/ogg",
  ".opus": "audio/ogg", ".wav": "audio/wav", ".flac": "audio/flac", ".aac": "audio/aac",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".json": "application/json", ".csv": "text/csv",
};
export function fileInfo(name: unknown, mime?: string) {
  const parsed = filename.safeParse(name);
  if (!parsed.success) throw new Problem(422, "invalid_filename");
  const mimeType = mime || types[extname(parsed.data).toLowerCase()] || "application/octet-stream";
  if (!/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(mimeType) || mimeType.length > 128)
    throw new Problem(422, "invalid_mime_type");
  return { filename: parsed.data, mimeType: mimeType.toLowerCase() };
}

type Info = ReturnType<typeof fileInfo>;
type FileRecord = Info & { id: string; size: number; digest: string };
type Stored = FileRecord & { retention: number; state: string; updated: string };
const expired = (r: Stored) => !["open", "closing", "cancelling"].includes(r.state)
  && Date.parse(r.updated) + r.retention <= Date.now();
const select = "SELECT a.*, s.state, s.updated FROM artifacts a JOIN sessions s ON s.id=a.session";

export async function* workspaceFile(root: string, path: string) {
  let handle;
  try {
    const base = await realpath(root);
    const resolved = await realpath(resolve(base, path));
    const rel = relative(base, resolved);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw Error();
    handle = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) throw Error();
    yield* handle.createReadStream();
  } catch {
    throw new Problem(422, "invalid_file_path");
  } finally {
    await handle?.close();
  }
}

// The exclusive SQLite owner also owns the files. Only committed rows are readable.
export class Artifacts {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private readonly pending = new Set<string>();
  private readonly timer: NodeJS.Timeout;

  constructor(db: DatabaseSync) {
    this.db = db;
    const file = db.location();
    this.dir = file ? join(dirname(file), "artifacts", basename(file)) : "";
    this.sweep();
    this.timer = setInterval(() => this.sweep(), 15 * 60_000).unref();
  }

  close() { clearInterval(this.timer); }

  sweep() {
    if (!this.dir || !this.db.isOpen || !existsSync(this.dir)) return;
    try {
      const keep = new Set(this.pending);
      for (const row of this.db.prepare("SELECT id FROM owner_files").iterate()) keep.add(String(row.id));
      const remove = this.db.prepare("DELETE FROM artifacts WHERE id=?");
      for (const row of this.db.prepare(select).all() as Stored[]) {
        if (expired(row)) remove.run(row.id);
        else keep.add(row.id);
      }
      for (const name of readdirSync(this.dir)) {
        const id = name.split(".")[0]!;
        if (/^[a-f0-9-]{36}$/.test(id) && !keep.has(id)) unlinkSync(join(this.dir, name));
      }
    } catch {
      console.warn("Artifact cleanup incomplete");
    }
  }

  // The final name is unobservable until commit. An interrupted write is swept on restart.
  stage<T>(source: AsyncIterable<Buffer>, info: Info, limit: number,
    commit: (file: FileRecord) => { reused: boolean; value: T }) {
    return this.stageMany([{ source, info }], limit, files => commit(files[0]!));
  }

  async stageMany<T>(inputs: { source: AsyncIterable<Buffer>; info: Info }[], limit: number,
    commit: (files: FileRecord[]) => { reused: boolean; value: T }) {
    if (!this.dir) throw new Problem(503, "artifact_storage_unavailable");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const staged: string[] = [];
    const files: FileRecord[] = [];
    let keep = false;
    try {
      for (const { source, info } of inputs) {
        const id = randomUUID();
        const hash = createHash("sha256");
        let size = 0;
        async function* chunks() {
          for await (const chunk of source) {
            size += chunk.length;
            if (size > limit) throw new Problem(413, "file_too_large");
            hash.update(chunk);
            yield chunk;
          }
        }
        this.pending.add(id);
        staged.push(id);
        await writeFile(join(this.dir, id), chunks(), { flag: "wx", mode: 0o600, flush: true });
        files.push({ id, ...info, size, digest: hash.digest("hex") });
      }
      const result = commit(files);
      keep = !result.reused;
      return result.value;
    } finally {
      for (const id of staged) {
        this.pending.delete(id);
        if (!keep) await unlink(join(this.dir, id)).catch(() => {});
      }
    }
  }

  insert(session: string, file: FileRecord, hours: number, key: string | null) {
    if (key !== null) {
      const prior = this.db.prepare("SELECT * FROM artifacts WHERE session=? AND requestKey=?")
        .get(session, key) as FileRecord | undefined;
      if (prior) {
        if (prior.digest !== file.digest || prior.filename !== file.filename || prior.mimeType !== file.mimeType)
          throw new Problem(409, "key_conflict");
        return { id: prior.id, reused: true };
      }
    }
    this.db.prepare(`INSERT INTO artifacts
      (id,session,direction,requestKey,filename,mimeType,size,digest,created,retention)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(file.id, session, key === null ? "out" : "in",
        key, file.filename, file.mimeType, file.size, file.digest, Date.now(), hours * 3600_000);
    return { id: file.id, reused: false };
  }

  ownerPath(notification: string, id: string) {
    if (!this.db.prepare("SELECT 1 FROM owner_files WHERE notification=? AND id=?").get(notification, id)
        || !existsSync(join(this.dir, id))) throw new Problem(404, "artifact_not_found");
    return join(this.dir, id);
  }

  find(session: string, id: string) {
    const row = this.db.prepare(select + " WHERE a.session=? AND a.id=?").get(session, id) as Stored | undefined;
    if (!row || expired(row) || !existsSync(join(this.dir, row.id)))
      throw new Problem(404, "artifact_not_found");
    return { path: join(this.dir, row.id), filename: row.filename, mimeType: row.mimeType, size: row.size };
  }

  async workingCopy(session: string, id: string) {
    const file = this.find(session, id);
    const ext = extname(file.filename);
    const path = file.path + "." + randomUUID() + (/^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : "");
    await copyFile(file.path, path, constants.COPYFILE_EXCL);
    return { ...file, path };
  }
}
