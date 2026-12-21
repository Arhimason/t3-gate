import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Run, Observation } from "./store.ts";

export class Audit {
  private readonly folder: string;
  private day = "";
  constructor(database: string) {
    this.folder = join(dirname(database), "gate-events");
  }

  write(event: string, fields: Record<string, string | number | null | undefined> = {}) {
    const time = new Date().toISOString();
    const day = time.slice(0, 10);
    const line = JSON.stringify({ time, event, ...fields });
    console.info(line);
    try {
      if (day !== this.day) {
        mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        const cutoff = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
        for (const name of readdirSync(this.folder)) {
          if (/^\d{4}-\d\d-\d\d\.jsonl$/.test(name) && name.slice(0, 10) < cutoff)
            unlinkSync(join(this.folder, name));
        }
        this.day = day;
      }
      appendFileSync(join(this.folder, day + ".jsonl"), line + "\n", { mode: 0o600 });
    } catch {
      console.error("Gate audit file unavailable");
    }
  }

  run(event: string, row: Run, obs?: Observation) {
    this.write(event, {
      id: row.id,
      profile: row.profile,
      grant: row.grantId,
      revision: row.revision,
      threadId: row.threadId,
      commandId: row.commandId,
      t3RunId: row.t3RunId,
      status: row.status,
      issue: row.issue,
      attempts: row.attempts,
      elapsedMs: Date.now() - Date.parse(row.acceptedAt),
      provider: obs?.provider,
      model: obs?.model,
    });
  }
}
