const defaults = {
  strategy: "auto", chunkSize: 4000, maxChunks: 2, overflowFormat: "md", previewLength: 700,
};

export function settings(input = {}) {
  const opts = { ...defaults, ...input };
  const valid = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
  if (!["auto", "split", "document"].includes(opts.strategy) ||
      !["md", "txt"].includes(opts.overflowFormat) || !valid(opts.chunkSize, 4096) ||
      !valid(opts.maxChunks, 1000) || !valid(opts.previewLength, 1024))
    throw Error("Invalid messages.longText settings");
  return opts;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Limit the search so that a natural break cannot force an extra message.
function split(chars, limit) {
  const parts = [];
  let start = 0;
  while (start + limit < chars.length) {
    const available = chars.length - start;
    const min = available - (Math.ceil(available / limit) - 1) * limit;
    const window = chars.slice(start, start + limit + 1).join("");
    let paragraph, line, word, boundary;
    let offset = 0;
    for (const { segment, index } of segmenter.segment(window)) {
      offset += Array.from(segment).length;
      if (offset > limit) break;
      if (offset < min) continue;
      boundary = offset;
      if (/\s/u.test(segment)) word = offset;
      if (segment.endsWith("\n")) {
        line = offset;
        if (window[index - 1] === "\n") paragraph = offset;
      }
    }
    const end = start + (paragraph ?? line ?? word ?? boundary ?? limit);
    parts.push({ text: chars.slice(start, end).join("") });
    start = end;
  }
  parts.push({ text: chars.slice(start).join("") });
  return parts;
}

export function plan(text, summary, options) {
  const opts = settings(options);
  const chars = Array.from(text);
  if (chars.length <= opts.chunkSize) return [{ text }];
  const overflow = opts.strategy === "document" ||
    (opts.strategy === "auto" && chars.length > opts.chunkSize * opts.maxChunks);
  if (!overflow) {
    const parts = split(chars, opts.chunkSize);
    // Telegram rejects whitespace-only messages. A document preserves all bytes.
    if (parts.every(p => p.text.trim())) return parts;
  }
  const preview = typeof summary === "string" && summary.trim() ? Array.from(summary) : chars;
  return [{ content: text, filename: "reply." + opts.overflowFormat,
    caption: preview.slice(0, opts.previewLength).join("").trim() }];
}

// Telegram parses GitHub-style Markdown itself. Explicit format overrides detection.
const markdown = /(?:^|\n) {0,3}(?:#{1,6}\s|[-+*>]\s|\d+[.)]\s|\|.*\||~~~|\$\$)|\*\*|__|~~|\x60|\[[^\]\n]+\]\(|(?:^|\s)(?:\*[^*\n]+\*|_[^_\n]+_|\$[^$\n]+\$)/u;
export function textPlan(text, data, options, rich) {
  const size = Array.from(text).length;
  if (rich && data?.format !== "plain" && size <= 32768 &&
      (size > options.chunkSize || data?.format === "markdown" || markdown.test(text))) {
    return [{ markdown: text, summary: typeof data?.summary === "string" ? data.summary : undefined }];
  }
  return plan(text, data?.summary, options);
}
