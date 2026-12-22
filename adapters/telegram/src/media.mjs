// Telegram may duplicate an animation in the legacy document field.
const formats = {
  animation: ["animation.mp4", "video/mp4"],
  voice: ["voice.ogg", "audio/ogg"],
  video_note: ["note.mp4", "video/mp4"],
  audio: ["audio.mp3", "audio/mpeg"],
  video: ["video.mp4", "video/mp4"],
  photo: ["photo.jpg", "image/jpeg"],
  document: ["document", "application/octet-stream"],
};

function mediaItem(m) {
  for (const [kind, [name, mime]] of Object.entries(formats)) {
    const value = m[kind] ?? (kind === "voice" && m.voice_note);
    const file = Array.isArray(value) ? value.at(-1) : value;
    if (!file?.file_id) continue;
    const { duration, width = file.length, height = file.length, performer, title } = file;
    const type = file.mime_type?.split(";")[0].trim().toLowerCase() || mime;
    return {
      file_id: file.file_id, file_size: file.file_size,
      file_name: file.file_name || name, mime_type: type,
      meta: { kind, duration, width, height, performer, title },
    };
  }
}

function inline(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(inline).join("");
  if (!value) return "";
  const text = value.expression ?? value.alternative_text ?? inline(value.text);
  return value.url && value.url !== text ? text + " (" + value.url + ")" : text;
}

// Only send visible content and Gate attachment references to the agent.
function blocks(list, files) {
  return (list ?? []).map(block => {
    const item = mediaItem(block);
    const caption = inline(block.caption);
    if (item) files.push({ ...item, caption });
    const nested = block.blocks ?? block.items;
    const table = block.cells?.map(row => row.map(cell =>
      cell.blocks ? blocks(cell.blocks, files) : inline(cell.text)).join(" | ")).join("\n");
    return [inline(block.summary), inline(block.text), block.expression, table,
      nested && blocks(nested, files), caption, inline(block.caption?.credit), inline(block.credit)].filter(Boolean).join("\n");
  }).filter(Boolean).join("\n");
}

export function incoming(m) {
  if (m.rich_message) {
    const files = [];
    return { text: blocks(m.rich_message.blocks, files), files };
  }
  const file = mediaItem(m);
  return { text: m.text ?? m.caption ?? "", files: file ? [file] : [] };
}

const automatic = new Map([
  ["image/png", "photo"], ["image/jpeg", "photo"], ["image/gif", "animation"],
  ["audio/mpeg", "audio"], ["audio/mp4", "audio"], ["video/mp4", "video"],
]);

export const methods = {
  photo: "sendPhoto", document: "sendDocument", video: "sendVideo", animation: "sendAnimation",
  voice: "sendVoice", audio: "sendAudio", video_note: "sendVideoNote",
};

function part(file) {
  const kind = file.presentation === "auto" ? automatic.get(file.mimeType) ?? "document"
    : file.presentation === "image" ? "photo" : file.presentation ?? "document";
  const { id, filename, mimeType, caption, size, presentation } = file;
  return { id, filename, mimeType, caption, size, presentation, kind };
}

export function mediaPlan(items, group = true) {
  const files = items.map(part);
  if (group && files.length > 1) {
    const family = kind => ["photo", "video"].includes(kind) ? "visual" :
      ["audio", "document"].includes(kind) ? kind : null;
    const parts = [];
    // Group adjacent compatible files without reordering a mixed message.
    for (let i = 0; i < files.length;) {
      const type = family(files[i].kind);
      let end = i + 1;
      while (type && end < files.length && end - i < 10 && family(files[end].kind) === type) end++;
      if (end > i + 1) parts.push({ album: files.slice(i, end) });
      else parts.push(...mediaPlan([items[i]], false));
      i = end;
    }
    return parts;
  }
  // Video notes have no caption field.
  return files.flatMap(f => f.kind === "video_note" && f.caption
    ? [{ ...f, caption: undefined }, { text: f.caption }] : [f]);
}

export async function album(api, session, params, items) {
  const uploads = [];
  const media = items.map((file, i) => ({
    type: file.kind, media: "attach://file" + i, caption: file.caption,
  }));
  // Keep all temporary blobs alive until fetch has consumed the multipart body.
  const next = i => i === items.length
    ? api.telegram("sendMediaGroup", { ...params, media }, uploads)
    : api.download(session, items[i], blob => {
      uploads.push({ blob, filename: items[i].filename, field: "file" + i });
      return next(i + 1);
    });
  return next(0);
}
