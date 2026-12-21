import { z } from "zod";
import { hash, Problem } from "./config.ts";
import { supportId } from "./support.ts";

const text = (max: number) => z.string().refine(value =>
  Array.from(value).length <= max && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\n\t]/g, "")));
const outputTools = new Set([
  "mesh_terminal", "mesh_run_command", "mesh_get_result", "mesh_inspect", "mesh_restore",
]);
const detailTools = new Set([
  ...outputTools, "mesh_files", "mesh_desktop", "mesh_list_groups", "mesh_list_devices", "mesh_device_details",
]);
const activity = z.strictObject({
  id: supportId,
  tool: z.string().regex(/^mesh_[a-z0-9_]{1,59}$/),
  state: z.enum(["started", "pending", "completed", "failed", "blocked", "unknown"]),
  action: z.string().regex(/^[a-z_]{1,32}$/).optional(),
  detail: text(600).optional(),
  output: text(1800).optional(),
  elapsedMs: z.int().min(0).max(7_200_000),
  history: z.literal(true).optional(),
}).refine(a => (a.output === undefined || (a.state !== "started" && outputTools.has(a.tool))) &&
  ((a.detail === undefined && a.action === undefined) || detailTools.has(a.tool)));
const event = z.strictObject({
  sessionId: z.uuid(),
  key: supportId,
  message: z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal("activity.gap"), installationId: supportId }),
    z.strictObject({ type: z.literal("activity"), installationId: supportId, activity }),
  ]),
});

export function parseActivity(id: string, data: unknown) {
  const parsed = event.safeParse(data);
  if (!parsed.success) throw new Problem(422, "invalid_activity");
  const { sessionId, key, message } = parsed.data;
  if (sessionId !== id) throw new Problem(409, "context_mismatch");
  const scope = message.type === "activity.gap" ? null :
    ["mesh_inspect", "mesh_restore"].includes(message.activity.tool) ? "lab" : "device";
  // Zod emits fields in schema order. Replay can change history, never the
  // first committed event, its presentation flag, quota or public cursor.
  const fingerprint = hash(JSON.stringify(message, (k, v) => k === "history" ? undefined : v));
  return { key, message, scope, fingerprint };
}
