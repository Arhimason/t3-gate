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
export async function transfer(stream, limit, mime, use, service) {
  const dir = await mkdtemp(join(tmpdir(), "gate-transfer-"));
  const file = join(dir, "data");
  async function* bounded() {
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) throw new ApiError(service, 413);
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

export function gateClient(gate) {
  const origin = new URL(gate.origin);
  if (origin.origin !== gate.origin || !(origin.protocol === "https:" ||
      (origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname))))
    throw Error("Invalid Gate origin");
  const tls = gate.tls ? {
    ca: readFileSync(gate.tls.ca), cert: readFileSync(gate.tls.cert),
    key: readFileSync(gate.tls.key), servername: gate.tls.servername || origin.hostname,
  } : {};
  const grant = readFileSync(gate.grantFile, "utf8").trim();
  if (!grant || !gate.profile) throw Error("Invalid settings");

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
    nextNotification: () => call("/owner/next", grant),
    completeNotification: (id, result) => call("/owner/" + id + "/" + result, grant, id),
    bindings: (server, account) => call("/bindings?" + new URLSearchParams({
      profile: gate.profile, server, account,
    }), grant),
    create: key => call("", grant, key, { profile: gate.profile }),
    async checkMedia(s) {
      const state = await call("/" + s.id, s.token);
      if (state.threadDeleted || state.inboundSuspended)
        throw Object.assign(new ApiError("Gate", 409), {
          code: state.threadDeleted ? "thread_deleted" : "inbound_suspended",
        });
    },
    session: (s, path, key, data) => call("/" + s.id + path,
      path === "/adapter-messages" ? grant : s.token, key, data),
    upload: (s, key, filename, blob) => call("/" + s.id + "/artifacts", s.token, key, undefined, {filename, blob}),
    download: (s, artifact, use, service) => {
      if (artifact.size > 50_000_000) throw new ApiError(service, 413);
      const path = s.notification ? "/owner/" + s.notification + "/" : "/" + s.id + "/artifacts/";
      return call(path + artifact.id, s.notification ? grant : s.token, null, undefined, null, true)
        .then(stream => transfer(stream, 50_000_000, artifact.mimeType, use, service));
    },
  };
}
