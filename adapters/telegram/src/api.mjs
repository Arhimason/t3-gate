import { accountKey, resolveLinks, setMode } from "./links.mjs";
import { transcriber } from "./transcription.mjs";
import { openAsBlob, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { request as https } from "node:https";
import { request as http } from "node:http";
import { ApiError } from "./errors.mjs";

// Spool one bounded stream privately. FormData can stream the resulting Blob
// with a known length without keeping a second copy in memory.
async function transfer(stream, limit, mime, use) {
  const dir = await mkdtemp(join(tmpdir(), "gate-transfer-"));
  const file = join(dir, "data");
  async function* bounded() {
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new ApiError("Telegram", 413);
      yield chunk;
    }
  }
  try {
    await writeFile(file, bounded(), { mode: 0o600 });
    return await use(await openAsBlob(file, { type: mime }), file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function client(config) {
  const { gate, routes } = config;
  const recognize = transcriber(config.transcription);
  if (config.ownerId !== undefined && (!Number.isSafeInteger(config.ownerId) || config.ownerId <= 0))
    throw Error("Invalid ownerId");
  if (!Array.isArray(routes) || (!routes.length && !config.ownerId) || !routes.every(r =>
    Number.isSafeInteger(r.chat) && r.chat && Array.isArray(r.users) && r.users.length &&
    r.users.every(id => Number.isSafeInteger(id) && id > 0)))
    throw Error("Invalid routes");
  const origin = new URL(gate.origin);
  if (origin.origin !== gate.origin || !(origin.protocol === "https:" ||
      (origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname))))
    throw Error("Invalid Gate origin");
  const tls = gate.tls ? {
    ca: readFileSync(gate.tls.ca), cert: readFileSync(gate.tls.cert),
    key: readFileSync(gate.tls.key), servername: gate.tls.servername || origin.hostname,
  } : {};
  const token = readFileSync(config.botTokenFile, "utf8").trim();
  const grant = readFileSync(gate.grantFile, "utf8").trim();
  if (!/^\d+:[\w-]+$/.test(token) || !grant || !gate.profile) throw Error("Invalid settings");

  function call(path, bearer, key, data, file, download = false) {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const options = {
      ...tls, method: key ? "POST" : "GET", signal: AbortSignal.timeout(file || download ? 120000 : 35000),
      headers: { Authorization: "Bearer " + bearer,
        ...(key && { "Idempotency-Key": key }),
        ...(file && { Expect: "100-continue", "X-File-Name": encodeURIComponent(file.filename),
          "Content-Type": file.blob.type || "application/octet-stream", "Content-Length": file.blob.size }),
        ...(body && { "Content-Type": "application/json" }) },
    };
    const request = origin.protocol === "https:" ? https : http;
    return new Promise((resolve, reject) => {
      const req = request(new URL("/v1/sessions" + path, origin), options, res => {
        if (download && res.statusCode === 200) return resolve(res);
        let raw = "";
        res.setEncoding("utf8");
        res.on("error", reject);
        res.on("data", chunk => { raw += chunk; });
        res.on("end", () => {
          if (res.statusCode >= 300) {
            const error = new ApiError("Gate", res.statusCode);
            error.limit = Number(res.headers["x-max-file-bytes"]);
            try { error.code = JSON.parse(raw).error; } catch {}
            return reject(error);
          }
          try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
        });
      });
      req.on("error", reject);
      if (file) req.once("continue", () => pipeline(file.blob.stream(), req).catch(reject));
      else req.end(body);
    });
  }
  return {
    owner: config.ownerId,
    groupSpeech: !!recognize && config.transcription.scope === "all",
    setMode,
    groups: async bot => resolveLinks(bot, config.ownerId, await call("/bindings?" + new URLSearchParams({
      account: accountKey(bot, config.ownerId), server: "telegram", profile: gate.profile,
    }), grant)),
    create: key => call("", grant, key, { profile: gate.profile }),
    session: (s, path, key, data) => call("/" + s.id + path,
      path === "/adapter-messages" ? grant : s.token, key, data),
    async receive(s, key, item) {
      const meta = await this.telegram("getFile", { file_id: item.file_id });
      if (meta.file_size > 20_000_000) throw new ApiError("Telegram", 413);
      if (!meta.file_path) throw new ApiError("Telegram", 404);
      const response = await fetch("https://api.telegram.org/file/bot" + token + "/" + meta.file_path, {
        redirect: "error", signal: AbortSignal.timeout(120000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ApiError("Telegram", response.status);
      }
      return transfer(response.body, 20_000_000, item.mime_type || "application/octet-stream",
        async (blob, file) => {
          const saved = await call("/" + s.id + "/artifacts", s.token, key, undefined, {
            filename: item.file_name || "document", blob,
          });
          const transcript = await recognize?.(file, item.meta, s.chat);
          return transcript === undefined ? saved : { ...saved, transcript };
        });
    },
    async download(s, artifact, use) {
      if (artifact.size > 50_000_000) throw new ApiError("Telegram", 413);
      const stream = await call("/" + s.id + "/artifacts/" + artifact.id, s.token, null, undefined, null, true);
      return transfer(stream, 50_000_000, artifact.mimeType, use);
    },
    async telegram(method, data = {}, file) {
      let body = JSON.stringify(data);
      if (file) {
        body = new FormData();
        for (const [key, value] of Object.entries(data))
          body.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
        for (const upload of Array.isArray(file) ? file : [file])
          body.append(upload.field ?? "document", upload.blob, upload.filename);
      }
      const res = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(method === "sendChatAction" ? 3000 : file ? 120000 : 40000),
        headers: file ? {} : { "Content-Type": "application/json" }, body,
      });
      const reply = await res.json().catch(e => {
        if (!res.ok) throw new ApiError("Telegram", res.status);
        throw e;
      });
      if (!res.ok || !reply.ok)
        throw new ApiError("Telegram", reply.error_code || res.status, reply.parameters?.retry_after);
      return reply.result;
    },
  };
}
