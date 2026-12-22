import { accountKey, prepareLink, resolveLinks } from "../../shared/links.mjs";
import { policyFlags, policyOptions, policyText, policyUsage, showPolicy } from "../../shared/policy.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { request } from "node:http";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { client } from "./api.mjs";
import { ApiError } from "./errors.mjs";
import { verifyGroup } from "./groups.mjs";

const usage = `t3-tg [--config config.json] COMMAND
  account
  threads [query]
  share [thread-id] [--title name] [--mode all|mention] ${policyUsage}
  attach thread-id --chat=-100… [--mode all|mention] ${policyUsage}
  policy thread-id ${policyUsage}
  list | info thread-id | disconnect thread-id | doctor [thread-id]`;

function adminClient(config, bot) {
  const token = readFileSync(config.gate.grantFile, "utf8").trim();
  const socketPath = config.gate.adminSocket;
  if (!socketPath || !config.ownerId) throw Error("Set gate.adminSocket and ownerId in config.json");
  return async (action, params = {}) => {
    const req = request({ socketPath, method: "POST", path: "/admin/v1/bindings",
      signal: AbortSignal.timeout(30000), headers: {
        Authorization: "Bearer " + token, "Content-Type": "application/json",
      } });
    const response = once(req, "response");
    const account = accountKey(bot, config.ownerId);
    const fields = action === "attach"
      ? { threadId: params.threadId, deliveryPolicy: params.deliveryPolicy,
        ...prepareLink(bot, config.ownerId, params) } : params;
    req.end(JSON.stringify({ action, profile: config.gate.profile, server: "telegram", account, ...fields }));
    const [res] = await response;
    let raw = "";
    for await (const chunk of res) raw += chunk;
    const data = JSON.parse(raw);
    if (data.error === "thread_busy" || data.error === "binding_detaching")
      throw Error("Тред занят. Повторите команду share или attach, когда он освободится.");
    if (res.statusCode !== 200) throw Error("Gate " + data.error);
    if (action === "list") return resolveLinks(bot, config.ownerId, data);
    if (action === "attach") return resolveLinks(bot, config.ownerId, [data])[0];
    return data;
  };
}

const script = fileURLToPath(new URL("./provision.py", import.meta.url));
async function provision(owner, bot, threadId, title, done) {
  const child = spawn(process.env.T3_TG_PYTHON || "python3", [script, "--owner", String(owner),
    "--bot", String(bot.id), "--thread=" + threadId, ...(done ? ["--done=" + done] :
      ["--username", bot.username, "--title=" + title])], { stdio: ["inherit", "pipe", "inherit"] });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => {
    output += chunk;
    process.stderr.write(chunk);
  });
  const [code] = await once(child, "close");
  if (code !== 0) throw Error("Check Telethon, account.json, ownerId and Telegram access. Retry share to resume.");
  if (!done) {
    const id = Number(output.match(/T3_TG_CHAT=(-\d+)/)?.[1]);
    if (!Number.isSafeInteger(id)) throw Error("Missing group ID");
    return id;
  }
}

const clean = text => String(text).replace(/[\p{Cc}\p{Cf}]/gu, " ");
function showThreads(rows) {
  for (const [i, t] of rows.entries())
    console.log(i + 1, clean(t.project), "·", clean(t.title), "·", t.runtimeMode, t.busy ? "[занят]" : "", clean(t.threadId));
}

async function choose(rows) {
  if (!process.stdin.isTTY) throw Error("Pass thread-id for non-interactive use");
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    let matches = rows.slice(0, 15);
    for (;;) {
      showThreads(matches);
      const input = (await reader.question("Номер, ID или поиск по названию (Enter — выход) > ")).trim();
      if (!input) return;
      const exact = rows.find(t => t.threadId === input);
      if (exact) return exact.threadId;
      if (/^\d+$/.test(input) && matches[Number(input)-1]) return matches[Number(input)-1].threadId;
      matches = search(rows, input).slice(0, 20);
    }
  } finally { reader.close(); }
}
const search = (rows, q) => rows.filter(t =>
  [t.title, t.project, t.threadId].some(s => s.toLowerCase().includes(q.toLowerCase())));

function show(binding) {
  console.log(clean(binding.threadId), "·", clean(binding.title), "·", binding.chat,
    "· group-members ·", binding.mode, "·", binding.ready ? "MCP подключён" : "ожидает MCP", policyText(binding));
}

async function checkBot(api, id) {
  const bot = await api.telegram("getMe");
  if (bot.id !== id || !bot.can_join_groups || (await api.telegram("getWebhookInfo")).url)
    throw Error("Check bot ID, group permissions and webhook");
  return bot;
}

export async function share({ admin, api, config, botId, create = provision }, threadId, options) {
  const prior = (await admin("list")).find(g => g.threadId === threadId);
  if (prior) {
    if (options.chat && prior.chat !== options.chat) throw Error("Thread already connected");
    return prior;
  }
  const target = await admin("check", { threadId });
  const bot = await checkBot(api, botId);
  console.error(clean(target.project), "·", clean(target.title), "·", target.runtimeMode);
  const title = Array.from(options.title?.trim() || target.title).slice(0, 100).join("");
  const chat = options.chat ?? await create(config.ownerId, bot, threadId, title);
  if (config.routes.some(r => r.chat === chat)) throw Error("Remove the static route for this group first");
  const info = await verifyGroup(api, bot, config.ownerId, chat);
  const group = await admin("attach", { threadId, chat, title: info.title, mode: options.mode,
    deliveryPolicy: options.deliveryPolicy });
  if (!options.chat) await create(config.ownerId, bot, threadId, title, chat)
    .catch(() => console.warn("Connected. Check the pending marker in t3-tg-state."));
  return group;
}

export async function main(argv) {
  const { values, positionals: [command, arg, ...rest] } = parseArgs({
    args: argv.flatMap((v, i) => {
      if (v === "--chat" && /^-\d+$/.test(argv[i+1])) return ["--chat=" + argv[i+1]];
      if (argv[i-1] === "--chat" && /^-\d+$/.test(v)) return [];
      return [v];
    }),
    allowPositionals: true,
    options: { ...policyFlags, config: {type:"string"}, title: {type:"string"}, chat: {type:"string"},
      mode: {type:"string",default:"all"}, help: {type:"boolean",short:"h"} },
  });
  if (!command || values.help) return console.log(usage);
  if (!["account","doctor","list","threads","share","attach","info","policy","disconnect"].includes(command) ||
      !["all","mention"].includes(values.mode) || rest.length ||
      (!!values.chat !== (command === "attach")) || (values.title && command !== "share") ||
      (["attach","info","policy","disconnect"].includes(command) && !arg)) throw Error(usage);
  const deliveryPolicy = policyOptions(command, values);
  const chat = values.chat ? Number(values.chat) : undefined;
  if (values.chat && (!Number.isSafeInteger(chat) || !/^-\d+$/.test(values.chat) || !chat)) throw Error("Invalid group ID");
  const path = resolve(values.config ?? process.env.T3_TG_CONFIG ?? "config.json");
  process.chdir(dirname(path));
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (command === "account") {
    if (!Number.isSafeInteger(config.ownerId) || config.ownerId <= 0) throw Error("Set ownerId in config.json");
    const child = spawn(process.env.T3_TG_PYTHON || "python3",
      [script, "--check", "--owner", String(config.ownerId)], { stdio: "inherit" });
    const [code] = await once(child, "close");
    if (code !== 0) throw Error("Check account.json, the existing Telegram login and ownerId");
    return;
  }
  const api = client(config);
  const id = Number(readFileSync(config.botTokenFile,"utf8").split(":")[0]);
  const admin = adminClient(config, id);
  if (command === "threads") return showThreads(search(await admin("threads"), arg ?? ""));
  if (["list","info","policy","disconnect"].includes(command)) {
    const list = await admin("list");
    if (command === "list") return list.forEach(show);
    const group = list.find(g => g.threadId === arg);
    if (!group) throw Error("Thread is not connected");
    if (command === "policy") return showPolicy(admin, group, deliveryPolicy);
    if (command === "info") return show(group);
    await admin("disconnect", { id: group.id });
    return console.log("Группа отключена. Тред сохранён.");
  }
  if (command === "doctor") {
    const bot = await checkBot(api, id);
    const groups = await api.groups(bot.id);
    const threads = await admin("threads");
    let failed = 0;
    for (const group of groups) {
      try { await verifyGroup(api, bot, config.ownerId, group.chat); }
      catch (error) {
        failed++;
        const reason = error instanceof ApiError && error.code === "chat_not_found"
          ? "Telegram не находит группу (chat_not_found)" : error.message;
        console.error("Группа", group.chat, "·", reason);
      }
    }
    if (arg) await admin("check", { threadId: arg });
    if (failed) throw Error("Доступны " + (groups.length - failed) + " из " + groups.length + " групп.");
    return console.log("@" + bot.username, "· тредов", threads.length, "· групп", groups.length);
  }
  const threadId = arg ?? await choose(await admin("threads"));
  if (!threadId) return;
  mkdirSync("state", {recursive:true, mode:0o700});
  // A separate SQLite lock is released by the OS even if the login process dies.
  const lock = new DatabaseSync("state/provision.sqlite");
  try {
    lock.exec("BEGIN EXCLUSIVE");
    show(await share({ admin, api, config, botId: id }, threadId, { chat, title: values.title, mode: values.mode, deliveryPolicy }));
  } finally { lock.close(); }
}
