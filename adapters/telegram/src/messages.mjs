import { plan } from "../../shared/messages.mjs";
export { settings, plan } from "../../shared/messages.mjs";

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
