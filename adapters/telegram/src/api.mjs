import { accountKey, resolveLinks, setMode } from "../../shared/links.mjs";
import { transcriber } from "../../shared/transcription.mjs";
import { readFileSync } from "node:fs";
import { gateClient, transfer } from "../../shared/gate.mjs";
import { ApiError } from "./errors.mjs";

export function client(config) {
  const { gate, routes } = config;
  const recognize = transcriber(config.transcription);
  if (config.ownerId !== undefined && (!Number.isSafeInteger(config.ownerId) || config.ownerId <= 0))
    throw Error("Invalid ownerId");
  if (!Array.isArray(routes) || (!routes.length && !config.ownerId) || !routes.every(r =>
    Number.isSafeInteger(r.chat) && r.chat && Array.isArray(r.users) && r.users.length &&
    r.users.every(id => Number.isSafeInteger(id) && id > 0)))
    throw Error("Invalid routes");
  const token = readFileSync(config.botTokenFile, "utf8").trim();
  if (!/^\d+:[\w-]+$/.test(token)) throw Error("Invalid settings");
  const http = gateClient(gate);
  const destinations = config.notificationDestinations;
  if (destinations !== undefined && (!destinations || typeof destinations !== "object" ||
      Array.isArray(destinations) || Object.values(destinations).some(d =>
        !Number.isSafeInteger(d?.chat) || !d.chat || typeof d.silent !== "boolean")))
    throw Error("Invalid notificationDestinations");
  return {
    owner: config.ownerId,
    destinations,
    nextNotification: http.nextNotification,
    completeNotification: http.completeNotification,
    groupSpeech: !!recognize && config.transcription.scope === "all",
    setMode,
    groups: async bot => resolveLinks(bot, config.ownerId,
      await http.bindings("telegram", accountKey(bot, config.ownerId))),
    create: http.create,
    session: http.session,
    checkMedia: http.checkMedia,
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
          const saved = await http.upload(s, key, item.file_name || "document", blob);
          const transcript = await recognize?.(file, item.meta, s.chat < 0);
          return transcript === undefined ? saved : { ...saved, transcript };
        }, "Telegram");
    },
    download: (s, artifact, use) => http.download(s, artifact, use, "Telegram"),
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
      if (!res.ok || !reply.ok) {
        const error = new ApiError("Telegram", reply.error_code || res.status, reply.parameters?.retry_after);
        if (reply.description === "Bad Request: chat not found") error.code = "chat_not_found";
        throw error;
      }
      return reply.result;
    },
  };
}
