import { execFile } from "node:child_process";
import { createReadStream, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { request as https } from "node:https";
import { request as http } from "node:http";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const limitSeconds = 1200;

function profile(options) {
  const path = options.profileFile && resolve(options.profileFile);
  const raw = path ? JSON.parse(readFileSync(path, "utf8")) : options;
  const url = new URL(raw.base_url ?? raw.baseUrl);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))))
    throw Error("Invalid transcription base URL");
  url.pathname = url.pathname.replace(/\/+$/, "") + "/audio/transcriptions";
  const model = options.model ?? raw.model ?? "gigaam-v4-rnnt";
  const language = options.language ?? raw.language ?? "ru";
  const seconds = options.timeoutSeconds ?? 90;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300 ||
      typeof model !== "string" || !/^[\w./:-]{1,160}$/.test(model) ||
      typeof language !== "string" || !/^[a-z-]{2,16}$/i.test(language))
    throw Error("Invalid transcription settings");
  const file = value => value && resolve(path ? dirname(path) : ".", value);
  const key = file(raw.api_key_file ?? raw.keyFile);
  const ca = file(raw.ca_file ?? raw.caFile);
  if (path && (!key || !ca)) throw Error("Incomplete transcription profile");
  return { url, model, language, key, ca, timeout: seconds * 1000 };
}

// Only a single, metadata-free audio stream leaves the adapter. Decode one
// second beyond the limit to reject long recordings even with bad metadata.
async function audio(input, kind, output) {
  const opts = { timeout: 30000, killSignal: "SIGKILL", maxBuffer: 65536 };
  await execute("ffmpeg", ["-nostdin", "-loglevel", "error", "-xerror",
    "-protocol_whitelist", "file", "-f", kind === "voice" ? "ogg" : "mov",
    "-i", input, "-map", "0:a:0", "-map_metadata", "-1", "-map_metadata:s:a", "-1",
    "-map_chapters", "-1", "-vn", "-ac", "1", "-ar", "16000", "-sample_fmt", "s16",
    "-af", "asetpts=N/SR/TB", "-t", String(limitSeconds + 1), "-c:a", "flac",
    "-compression_level", "2", "-fs", "42000000", output], opts);
  const { stdout } = await execute("ffprobe", ["-v", "error", "-f", "flac",
    "-show_entries", "stream=duration_ts", "-of", "csv=p=0", output], opts);
  const samples = Number(stdout.trim());
  const { size } = await stat(output);
  if (!Number.isSafeInteger(samples) || samples <= 0 || samples > limitSeconds * 16000 ||
      size >= 42000000) throw Error("duration");
  return size;
}

async function post(cfg, file, size, signal) {
  const boundary = randomUUID();
  const field = (name, value) => '--' + boundary + '\r\nContent-Disposition: form-data; name="' +
    name + '"\r\n\r\n' + value + '\r\n';
  const start = Buffer.from(field("model", cfg.model) +
    (cfg.language === "auto" ? "" : field("language", cfg.language)) +
    '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="speech.flac"\r\n' +
    'Content-Type: audio/flac\r\n\r\n');
  const end = Buffer.from("\r\n--" + boundary + "--\r\n");
  const token = cfg.key && readFileSync(cfg.key, "utf8").trim();
  if (cfg.key && !token) throw Error("missing token");
  const request = cfg.url.protocol === "https:" ? https : http;
  // A dedicated direct connection avoids system proxies and redirects.
  const req = request(cfg.url, {
    method: "POST", agent: false, signal, rejectUnauthorized: true,
    ca: cfg.ca ? readFileSync(cfg.ca) : undefined,
    headers: {
      ...(token && { Authorization: "Bearer " + token }),
      "Content-Type": "multipart/form-data; boundary=" + boundary,
      "Content-Length": start.length + size + end.length,
    },
  });
  const response = new Promise((resolve, reject) => {
    req.once("response", resolve);
    req.once("error", reject);
  });
  async function* body() {
    yield start;
    yield* createReadStream(file);
    yield end;
  }
  // An overloaded server may answer before it consumes the upload.
  const upload = pipeline(body(), req).catch(() => req.destroy());
  const res = await response;
  try {
    if (res.statusCode !== 200) return { status: res.statusCode };
    const chunks = [];
    let bytes = 0;
    for await (const chunk of res) {
      if ((bytes += chunk.length) > 256 * 1024) throw Error("large response");
      chunks.push(chunk);
    }
    const { text } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof text !== "string" || !text.trim()) throw Error("empty result");
    return { text: text.trim() };
  } finally {
    res.destroy();
    req.destroy();
    await upload;
  }
}

export function transcriber(options) {
  if (!options || options.enabled === false) return;
  if (options.enabled !== true || !["private", "all"].includes(options.scope ?? "private"))
    throw Error("Invalid transcription settings");
  const cfg = profile(options);
  return async (input, meta, shared) => {
    if (!["voice", "video_note"].includes(meta?.kind) ||
        (options.scope !== "all" && shared)) return;
    if (meta.duration > limitSeconds) return null;
    const file = input + ".flac";
    try {
      const size = await audio(input, meta.kind, file);
      const signal = AbortSignal.timeout(cfg.timeout);
      let result = await post(cfg, file, size, signal);
      if (result.status === 429) {
        await delay(1500, undefined, { signal });
        result = await post(cfg, file, size, signal);
      }
      if (result.text) return result.text;
      console.warn("Transcription HTTP", result.status);
    } catch {
      // Do not expose the endpoint, token, transcript, filename or stderr.
      console.warn("Transcription unavailable, forwarding original attachment");
    }
    return null;
  };
}
