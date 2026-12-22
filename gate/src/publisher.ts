import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { workspaceFile, sendFile } from "./artifacts.ts";
import { Problem, type Config } from "./config.ts";

const expiresInDays = z.int().min(1).max(30);
const publicationFields = {
  title: z.string().trim().min(1).max(160).optional(),
  view: z.enum(["fullscreen", "viewer"]).optional(),
  expiresInDays: expiresInDays.optional(),
};
export const publication = z
  .strictObject(publicationFields)
  .describe(
    "Publish by secret link instead of attaching the original. Use a workspace file or dedicated static site folder with index.html. Optional render adds a preview. Default 7 days, anyone with the URL can view.",
  );
const id = z.uuid();
const audience = z
  .enum(["chat", "owner"])
  .optional()
  .describe(
    "Default chat. Owner addresses private notify_owner publications only.",
  );
export const manageInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("list"),
    audience,
    offset: z.int().nonnegative().optional(),
  }),
  z.strictObject({
    action: z.literal("update"),
    audience,
    id,
    revision: z.int().positive(),
    path: sendFile.shape.path,
    ...publicationFields,
  }),
  z.strictObject({ action: z.literal("extend"), audience, id, expiresInDays }),
  z.strictObject({ action: z.literal("revoke"), audience, id }),
]);
// MCP requires an object at the schema root. The discriminated union above
// remains authoritative for the exact fields permitted for each operation.
export const manageTool = z
  .strictObject({
    action: z.enum(["list", "update", "extend", "revoke"]),
    audience,
    ...publicationFields,
    offset: z
      .int()
      .nonnegative()
      .optional()
      .describe("List only. Continue at next."),
    id: id.optional().describe("Required except for list."),
    revision: z
      .int()
      .positive()
      .optional()
      .describe("Required on update. Use current revision from list."),
    path: sendFile.shape.path
      .optional()
      .describe(
        "Required on update. Workspace-relative file or site directory.",
      ),
  })
  .refine((input) => manageInput.safeParse(input).success);
type Options = NonNullable<Config["publisher"]>;
type Input = z.output<typeof publication> & { path: string };
type Result = { id: string; revision: number; expires: number; url?: string };
type Page = { items: Result[]; next: number | null };

async function bundle(root: string, input: Input, signal: AbortSignal) {
  const { path, expiresInDays, title, view } = input;
  const base = await realpath(root);
  const target = resolve(base, path);
  const rel = relative(base, target);
  if (
    isAbsolute(path) ||
    !rel ||
    rel.startsWith(".." + sep) ||
    rel === ".." ||
    isAbsolute(rel) ||
    rel.split(sep).some((p) => p.startsWith(".")) ||
    (await realpath(target)) !== target
  )
    throw new Problem(422, "invalid_file_path");
  const files: { name: string; size: number }[] = [];
  const chunks: Buffer[] = [];
  let total = 0,
    count = 0;
  async function walk(file: string, name: string, depth: number) {
    signal.throwIfAborted();
    if (++count > 1200 || depth > 24 || name.length > 512)
      throw new Problem(413, "site_too_large");
    const stat = await lstat(file);
    if (stat.isDirectory()) {
      if (!depth && !(await lstat(join(file, "index.html"))).isFile())
        throw new Problem(422, "missing_index");
      for (const child of (await readdir(file)).sort()) {
        if (child.startsWith(".") || child === "node_modules") continue;
        await walk(
          join(file, child),
          depth ? name + "/" + child : child,
          depth + 1,
        );
      }
      return;
    }
    if (!stat.isFile() || name.includes("\\") || files.length >= 1000)
      throw new Problem(422, "invalid_site");
    let size = 0;
    for await (const chunk of workspaceFile(base, relative(base, file))) {
      signal.throwIfAborted();
      size += chunk.length;
      total += chunk.length;
      if (total > 50_000_000) throw new Problem(413, "publication_too_large");
      chunks.push(chunk);
    }
    files.push({ name, size });
  }
  await walk(target, basename(target), 0);
  const header = Buffer.from(
    JSON.stringify({ files, title, view, days: expiresInDays }) + "\n",
  );
  if (header.length > 262144) throw new Problem(413, "manifest_too_large");
  return [header, ...chunks];
}

let preparing = 0;
export class Publisher {
  readonly options: Options;
  readonly scope: string;
  readonly signal: AbortSignal;
  constructor(options: Options, scope: string, signal: AbortSignal) {
    this.options = options;
    this.scope = scope;
    this.signal = signal;
  }

  private async call<T = Result>(
    method: string,
    path: string,
    chunks: Buffer[] = [],
    token?: string,
  ): Promise<T> {
    const { origin, keyFile, caFile } = this.options;
    const signal = AbortSignal.any([this.signal, AbortSignal.timeout(70000)]);
    const headers = {
      Authorization: "Bearer " + readFileSync(keyFile, "utf8").trim(),
      "X-Scope": this.scope,
      "Content-Length": chunks.reduce((s, b) => s + b.length, 0),
      ...(token && { "X-Link-Token": token }),
    };
    const request = origin.startsWith("https:") ? https : http;
    for (let attempt = 0; ; attempt++) {
      try {
        return await new Promise<T>((resolve, reject) => {
          const req = request(
            origin + "/v1/artifacts" + path,
            {
              method,
              headers,
              signal,
              ...(caFile && { ca: readFileSync(caFile) }),
            },
            (res) => {
              let data = "";
              res.setEncoding("utf8");
              res.on("error", reject);
              res.on("data", (chunk) => {
                data += chunk;
                if (data.length > 100_000) res.destroy(Error());
              });
              res.on("end", () => {
                try {
                  const result = JSON.parse(data);
                  if (res.statusCode === 200) resolve(result);
                  else
                    reject(
                      new Problem(
                        res.statusCode ?? 503,
                        /^[a-z_]{1,64}$/.test(result.error)
                          ? result.error
                          : "publication_failed",
                      ),
                    );
                } catch {
                  reject(Error());
                }
              });
            },
          );
          req.on("error", reject);
          for (const buf of chunks) req.write(buf);
          req.end();
        });
      } catch (err) {
        if (err instanceof Problem) throw err;
        if (attempt || signal.aborted)
          throw new Problem(503, "publisher_unavailable");
      }
    }
  }

  private async upload(
    root: string,
    input: Input,
    id: string,
    revision: number,
    token?: string,
  ) {
    if (preparing >= 2) throw new Problem(429, "publisher_busy");
    preparing++;
    try {
      const chunks = await bundle(root, input, this.signal).catch((err) => {
        throw err instanceof Problem
          ? err
          : new Problem(422, "invalid_file_path");
      });
      const result = await this.call(
        "PUT",
        "/" + id + "?revision=" + revision,
        chunks,
        token,
      );
      if (
        result.id !== id ||
        (token && !result.url?.endsWith("/" + token + "/"))
      )
        throw new Problem(502, "invalid_publisher_response");
      return result;
    } finally {
      preparing--;
    }
  }

  create(root: string, input: Input) {
    return this.upload(
      root,
      input,
      randomUUID(),
      0,
      randomBytes(32).toString("base64url"),
    );
  }
  revoke(id: string) {
    return this.call<{ removed: boolean }>("DELETE", "/" + id);
  }
  manage(root: string, input: z.output<typeof manageInput>) {
    switch (input.action) {
      case "list":
        return this.call<Page>("GET", "?offset=" + (input.offset ?? 0));
      case "update":
        return this.upload(root, input, input.id, input.revision);
      case "extend":
        return this.call(
          "PATCH",
          "/" + input.id + "?days=" + input.expiresInDays,
        );
      case "revoke":
        return this.revoke(input.id);
    }
  }
}
