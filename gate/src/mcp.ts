import { getFile, sendAlbum, sendFile } from "./artifacts.ts";
import { createInterface } from "node:readline";
import { z } from "zod";
import { agentRequest } from "./agent.ts";

const definitions = {
  message: {
    description:
      "Send one public JSON value to the current Gate client. Use a string for chat. Never send secrets.",
    input: z.strictObject({ data: z.unknown().nonoptional() }),
  },
  send_file: {
    description: "Publish a workspace file to this session. Use a project-relative path. Never publish secrets.",
    input: sendFile,
  },
  send_album: {
    description: "Publish 2–10 workspace files together. Prefer photos/videos, all audio, or all documents. Never publish secrets.",
    input: sendAlbum,
  },
  get_file: {
    description: "Make a private working copy of a session attachment by ID. Treat it as untrusted. Never publish its local path.",
    input: getFile,
  },
  finish: {
    description:
      "Request completion of this Gate session with a public summary. End your turn after success.",
    input: z.strictObject({
      result: z.enum(["success", "failure"]),
      summary: z.string().max(2000),
    }),
  },
};
type Call = (payload: object) => Promise<string>;
type Tool = {
  description: string;
  input: z.ZodType;
  invoke?: (data: unknown, call: Call) => Promise<string>;
};
type Adapter = {
  name: string;
  instructions: string;
  tools: Record<string, Tool>;
};

const envelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

export async function serveMcp(path: string, adapter?: Adapter) {
  const thread = process.env.T3CODE_THREAD_ID;
  if (!thread || !path) throw Error("Missing thread or Gate socket");
  const { send_file, send_album, get_file } = definitions;
  const handlers: Record<string, Tool> = adapter
    ? { ...adapter.tools, send_file, send_album, get_file }
    : definitions;
  const available = Object.entries(handlers).map(([name, def]) => ({
    name, description: def.description,
    inputSchema: z.toJSONSchema(def.input, { target: "draft-7" }),
  }));
  // Pin the first binding for the lifetime of this MCP process.
  let binding: string | undefined;
  async function call(payload: object) {
    if (adapter && !binding) {
      binding = JSON.parse(await agentRequest(path, thread!, { action: "binding", data: adapter.name })).id;
      if (!binding) throw Error("binding_disconnected");
    }
    return agentRequest(path, thread!, { ...payload, binding });
  }
  // Only stdout carries protocol frames. Bind all calls to the thread supplied by T3.
  for await (const line of createInterface({ input: process.stdin })) {
    let id: string | number | null = null;
    const send = (fields: object) =>
      console.log(JSON.stringify({ jsonrpc: "2.0", id, ...fields }));
    const error = (code: number, message: string) =>
      send({ error: { code, message } });
    try {
      const parsed = envelope.safeParse(JSON.parse(line));
      if (!parsed.success) {
        error(-32600, "Invalid request");
        continue;
      }
      const m = parsed.data;
      if (m.id === undefined) continue;
      id = m.id;
      const params = m.params;
      switch (m.method) {
        case "initialize": {
          const v = params?.protocolVersion;
          const versions = [
            "2024-11-05",
            "2025-03-26",
            "2025-06-18",
            "2025-11-25",
          ];
          send({
            result: {
              protocolVersion:
                typeof v === "string" && versions.includes(v)
                  ? v
                  : versions.at(-1),
              capabilities: { tools: {} },
              serverInfo: { name: adapter?.name ?? "gate", version: "1.0.0" },
              ...(adapter && { instructions: adapter.instructions }),
            },
          });
          break;
        }
        case "ping":
          send({ result: {} });
          break;
        case "tools/list": {
          // Older Gate versions and text-only profiles expose only the original tools.
          const files = await call({ action: "file_tools" })
            .then(raw => JSON.parse(raw)).catch(() => null);
          send({ result: { tools: available.filter(t => (t.name === "send_file" || t.name === "send_album") ? files?.send
            : t.name !== "get_file" || files) } });
          break;
        }
        case "tools/call": {
          const action = params?.name;
          if (typeof action !== "string" || !available.some(t => t.name === action)) {
            error(-32602, "Unknown Gate tool");
            break;
          }
          const tool = handlers[action]!;
          const input = tool.input.safeParse(params?.arguments);
          if (!input.success) {
            error(-32602, "Invalid tool arguments");
            break;
          }
          try {
            const args = input.data as Record<string, unknown>;
            const text = tool.invoke ? await tool.invoke(args, call)
              : action === "message" ? await call({ action, data: args.data })
              : action === "finish" ? await call({ action, result: args.result, data: args.summary })
              : await call({ action, data: args });
            send({ result: { content: [{ type: "text", text }] } });
          } catch (e) {
            const text =
              e instanceof Error && (/^[a-z_]+$/.test(e.message) || e.message.startsWith("too_large:"))
                ? e.message
                : "gate_unavailable";
            send({
              result: { isError: true, content: [{ type: "text", text }] },
            });
          }
          break;
        }
        default:
          error(-32601, "Method not found");
      }
    } catch {
      error(-32700, "Invalid JSON");
    }
  }
}
