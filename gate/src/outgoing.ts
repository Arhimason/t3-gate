import { basename } from "node:path";
import { z } from "zod";
import { fileInfo, sendFile, workspaceFile } from "./artifacts.ts";
import { gifEnabled, renderHtml, sendHtml } from "./html.ts";
import { Problem } from "./config.ts";

const file = sendFile.omit({ replyTo: true });
const rendered = sendHtml.omit({ replyTo: true, format: true }).extend({
  render: (gifEnabled ? z.enum(["png", "gif"]) : z.literal("png"))
    .describe("Render self-contained workspace HTML locally before sending. Inline assets only."),
});
const attachment = z.union([file, rendered]);
function allowed(html: boolean) {
  return html ? fields.attachments : z.array(file).min(1).max(10).optional();
}
const fields = {
  text: z.string().min(1).refine(s => !!s.trim()).optional(),
  format: z.enum(["plain", "markdown"]).optional(),
  summary: z.string().max(1000).optional(),
  attachments: z.array(attachment).min(1).max(10).optional()
    .describe("Workspace-relative files in order. One file or up to ten, including repeats."),
};
function valid(m: { text?: string; attachments?: unknown[]; format?: string; summary?: string }) {
  return !!m.text || (!!m.attachments && m.format === undefined && m.summary === undefined);
}
export const message = z.strictObject({ ...fields, replyTo: sendFile.shape.replyTo }).refine(valid);
export type Message = z.infer<typeof message>;

const priority = z.enum(["normal", "urgent"]).optional()
  .describe("Default normal. Use urgent only when delay would matter.");
export function ownerInput(html: boolean) {
  return z.strictObject({ ...fields, priority,
    attachments: allowed(html),
  }).refine(valid);
}

// Only the generic Gate client also accepts a standalone application JSON value.
export const rawMessage = z.strictObject({ data: z.unknown().nonoptional() });
export function publicInput(generic: boolean, files: boolean, html: boolean) {
  return z.strictObject({
    ...fields, replyTo: sendFile.shape.replyTo,
    attachments: allowed(html),
    ...(generic && { data: z.unknown().optional().describe("Custom public JSON event, use alone.") }),
  }).omit(files ? {} : { attachments: true }).refine(m =>
    "data" in m ? Object.keys(m).length === 1 : valid(m));
}

export function prepareFiles(root: string, items: NonNullable<Message["attachments"]>, signal: AbortSignal) {
  return items.map(item => {
    const name = basename(item.path);
    if ([".", "..", ""].includes(name)) throw new Problem(422, "invalid_file_path");
    if ("render" in item) {
      const { render, ...options } = item;
      // Render lazily so only one browser and one image are held at a time.
      async function* image() {
        yield await renderHtml(root, { ...options, format: render }, signal);
      }
      return { source: image(), info: fileInfo(name.replace(/\.html?$/i, "." + render)),
        caption: item.caption, presentation: render === "gif" ? "animation" : "image" };
    }
    return { source: workspaceFile(root, item.path), info: fileInfo(item.filename ?? name),
      caption: item.caption, presentation: item.presentation ?? "auto" };
  });
}

export function publishedFiles(inputs: ReturnType<typeof prepareFiles>,
  files: { id: string; filename: string; mimeType: string; size: number }[]) {
  return files.map(({ id, filename, mimeType, size }, i) => {
    const { caption, presentation } = inputs[i]!;
    return { id, filename, mimeType, size, caption, presentation };
  });
}
