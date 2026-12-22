import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { createRequire as createRendererRequire } from "node:module";
import { z } from "zod";
import { sendFile, workspaceFile } from "./artifacts.ts";
import { Problem } from "./config.ts";

const viewport = z.strictObject({
  path: sendFile.shape.path.regex(/\.html?$/i).refine(path => !isAbsolute(path)).describe("Self-contained UTF-8 HTML file in this workspace"),
  width: z.int().min(320).max(2048).optional().describe("Viewport width in CSS pixels (default 1080)"),
  height: z.int().min(200).max(4096).optional().describe("Viewport height in CSS pixels (default 720)"),
  fullPage: z.boolean().optional().describe("Include content below the fold (default true)"),
  waitMs: z.int().min(0).max(5000).optional().describe("Extra time for scripts after load (default 0)"),
});
export const gifEnabled = process.env.GATE_ENABLE_GIF === "1";
export const sendHtml = viewport.extend({
  format: gifEnabled ? z.enum(["png","gif"]).optional().describe("Default png. GIF captures the viewport (default 640×480, max 1 MP) at 10 fps. Include <meta name='gate-loop-ms' content='2000'> (200–6000 ms in steps of 100). CSS animations are sampled automatically, or define window.renderFrame(ms).") : z.literal("png").optional(),
  caption: sendFile.shape.caption, replyTo: sendFile.shape.replyTo,
});

// The standalone Gate can still run without the optional browser installation.
const load = createRendererRequire(import.meta.url);
function browserPath() {
  try {
    load.resolve("playwright-core");
    const path = process.env.GATE_CHROMIUM || ["/usr/bin/google-chrome","/usr/bin/chromium"].find(p=>existsSync(p))
      || (load("playwright-core") as typeof import("playwright-core")).chromium.executablePath();
    return existsSync(path) ? path : undefined;
  } catch { return undefined; }
}
const executablePath = browserPath();
export const htmlAvailable = !!executablePath;
let active = 0;

export async function renderHtml(root: string, input: z.infer<typeof sendHtml>, signal: AbortSignal) {
  if (!executablePath) throw new Problem(503,"html_unavailable");
  if (active >= 2) throw new Problem(429,"renderer_busy");
  active++;
  try {
    const gif = input.format === "gif";
    const { width = gif ? 640 : 1080, height = gif ? 480 : 720, fullPage = !gif, waitMs = 0 } = input;
    if (gif && (fullPage || width * height > 1_000_000)) throw new Problem(422,"invalid_gif_viewport");
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of workspaceFile(root,input.path)) {
      if ((bytes += chunk.length) > 8_000_000) throw new Problem(413,"html_too_large");
      chunks.push(chunk);
    }
    const { chromium } = load("playwright-core") as typeof import("playwright-core");
    const browser = await chromium.launch({ executablePath, chromiumSandbox:true, timeout:10000,
      args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"] });
    const stop = () => { void browser.close().catch(()=>{}); };
    const timer = setTimeout(stop,gif ? 25000 : 15000);
    signal.addEventListener("abort",stop,{once:true});
    try {
      signal.throwIfAborted();
      const page = await browser.newPage({viewport:{width,height},serviceWorkers:"block",
        acceptDownloads:false, reducedMotion:"reduce",locale:"ru-RU"});
      const url = "https://gate.invalid/";
      let loaded = false;
      await page.context().route("**/*",route=>{
        if (loaded || route.request().url() !== url) return route.abort();
        loaded = true;
        return route.fulfill({contentType:"text/html; charset=utf-8",body:Buffer.concat(chunks),
          headers:{"Content-Security-Policy":"sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'"}});
      });
      await page.goto(url);
      if (waitMs) await page.waitForTimeout(waitMs);
      await page.evaluate("document.fonts.ready.then(() => true)");
      if (gif) return await renderGif(page,signal);
      const size = await page.evaluate<{w:number;h:number}>(`({
        w: Math.max(document.documentElement.scrollWidth,document.body?.scrollWidth||0,innerWidth),
        h: Math.max(document.documentElement.scrollHeight,document.body?.scrollHeight||0,innerHeight)
      })`);
      if (fullPage && (size.w > 4096 || size.h > 8000 || size.w + size.h > 10000 ||
          size.w * size.h > 12_000_000)) throw new Problem(413,"html_page_too_large");
      return await page.screenshot({type:"png",animations:"disabled",
        ...(fullPage && {clip:{x:0,y:0,width:size.w,height:size.h},fullPage:true})});
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort",stop);
      await browser.close().catch(()=>{});
    }
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(503,"html_render_failed");
  } finally { active--; }
}

const ffmpeg = process.env.GATE_FFMPEG || "/usr/bin/ffmpeg";

async function renderGif(page: import("playwright-core").Page, signal: AbortSignal) {
  if (!existsSync(ffmpeg)) throw new Problem(503,"gif_unavailable");
  const duration = Number(await page.evaluate(
    `document.querySelector('meta[name="gate-loop-ms"]')?.content`));
  if (!Number.isInteger(duration) || duration < 200 || duration > 6000 || duration % 100)
    throw new Problem(422,"invalid_loop_duration");

  // Sample [0, duration) so the first frame isn't repeated at the seam.
  async function* frames() {
    for (let ms = 0; ms < duration; ms += 100) {
      await page.evaluate(`(async () => {
        for (const animation of document.getAnimations()) {
          animation.pause();
          animation.currentTime = ${ms};
        }
        if (typeof window.renderFrame === "function") await window.renderFrame(${ms});
      })()`);
      yield await page.screenshot({type:"png"});
    }
  }
  const encoded = promisify(execFile)(ffmpeg, [
    "-v","error","-f","image2pipe","-framerate","10","-c:v","png","-i","pipe:0",
    "-filter_complex_threads","1","-filter_complex",
    "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer",
    "-loop","0","-f","gif","pipe:1",
  ], { encoding:"buffer", maxBuffer:32_000_000, timeout:20000, signal });
  try {
    const [result] = await Promise.all([encoded, pipeline(frames(), encoded.child.stdin!)]);
    return result.stdout;
  } finally {
    if (encoded.child.exitCode === null) encoded.child.kill("SIGKILL");
  }
}
