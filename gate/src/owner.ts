import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Artifacts } from "./artifacts.ts";
import type { Audit } from "./audit.ts";
import { Problem, type Config } from "./config.ts";
import { htmlAvailable } from "./html.ts";
import { ownerInput, prepareFiles, publishedFiles } from "./outgoing.ts";

type Source = { profile: string; environmentId: string; threadId: string; title?: string };
type Result = "sent" | "failed";

// One consumer per destination grant. Its local delivery journal persists the
// completed prefix. Nothing here goes through the source session's public log.
export class OwnerQueue {
  private readonly db: DatabaseSync;
  private readonly config: Config;
  private readonly audit: Audit;
  private readonly artifacts: Artifacts;
  constructor(db: DatabaseSync, config: Config, audit: Audit, artifacts: Artifacts) {
    this.db = db;
    this.config = config;
    this.audit = audit;
    this.artifacts = artifacts;
  }

  async enqueue(data: unknown, source: Source, root: string, signal: AbortSignal, authorize: () => void) {
    const settings = this.config.ownerNotifications;
    if (!settings) throw new Problem(403, "owner_notifications_disabled");
    const input = ownerInput(htmlAvailable).safeParse(data);
    if (!input.success) throw new Problem(422, "invalid_notification");
    const { priority = "normal", attachments = [], ...body } = input.data;
    const route = settings[priority];
    const id = randomUUID();
    const inputs = prepareFiles(root, attachments, signal);
    return this.artifacts.stageMany(inputs, settings.maxFileSizeMB * 1_000_000, files => {
      signal.throwIfAborted();
      authorize();
      const payload = JSON.stringify({ source, ...body, files: publishedFiles(inputs, files) });
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("INSERT INTO owner_notifications VALUES (?,?,?,?,?,?)")
          .run(id, route.grant, route.destination, priority, Date.now(), payload);
        const insert = this.db.prepare("INSERT INTO owner_files VALUES (?,?)");
        for (const file of files) insert.run(file.id, id);
        this.db.exec("COMMIT");
      } catch (e) {
        this.db.exec("ROLLBACK");
        throw e;
      }
      this.audit.write("owner.queued", { id, priority, profile: source.profile });
      return { reused: false, value: { id, queued: true } };
    });
  }

  private check(grant: string) {
    const routes = this.config.ownerNotifications;
    if (!routes || (grant !== routes.normal.grant && grant !== routes.urgent.grant))
      throw new Problem(403, "owner_delivery_forbidden");
  }

  next(grant: string) {
    this.check(grant);
    const row = this.db.prepare(`SELECT * FROM owner_notifications WHERE grantId=?
      ORDER BY priority DESC, created, rowid LIMIT 1`).get(grant);
    if (!row) return null;
    return { id: row.id, priority: row.priority, destination: row.destination, created: row.created,
      ...JSON.parse(String(row.payload)) };
  }

  file(grant: string, id: string, file: string) {
    this.check(grant);
    const row = this.db.prepare("SELECT payload FROM owner_notifications WHERE id=? AND grantId=?").get(id, grant);
    const info = row && JSON.parse(String(row.payload)).files.find((f: { id: string }) => f.id === file);
    if (!info) throw new Problem(404, "artifact_not_found");
    return { ...info, path: this.artifacts.ownerPath(id, file) };
  }

  complete(grant: string, id: string, result: Result) {
    this.check(grant);
    // Idempotent even when the HTTP response was lost.
    const deleted = this.db.prepare("DELETE FROM owner_notifications WHERE id=? AND grantId=?").run(id, grant);
    if (deleted.changes) this.audit.write("owner." + result, { id });
    return { ok: true };
  }
}
