// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), no dependencies.
// Implements initialize, ping, tools/list and tools/call.
import { createInterface } from "node:readline";
import { readFileSync, statSync } from "node:fs";
import { estimateTokens, recordToolCall } from "./metrics.mjs";

/** A tool result that also shows pictures to the agent: withImages(result, ["/abs/a.jpg"]). */
const IMAGES = Symbol("kie images");
export const withImages = (result, files) => Object.defineProperty(result, IMAGES, { value: files, enumerable: false });
const MAX_IMAGE = 3 * 1024 * 1024;
function imageBlocks(result) {
  const out = [];
  for (const f of result?.[IMAGES] ?? []) {
    try {
      if (statSync(f).size <= MAX_IMAGE) out.push({ type: "image", data: readFileSync(f).toString("base64"), mimeType: /\.jpe?g$/i.test(f) ? "image/jpeg" : "image/png" });
    } catch {
      /* the text names the file; a missing picture is not a failed call */
    }
  }
  return out;
}

const SUPPORTED = ["2025-06-18", "2025-03-26", "2024-11-05"];

export async function serveMcp({ name, version, instructions, tools, workspace, input = process.stdin, output = process.stdout }) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (msg) => output.write(JSON.stringify(msg) + "\n");
  const rl = createInterface({ input, crlfDelay: Infinity });

  const handle = async (msg) => {
    const { id, method, params } = msg;
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      return {
        protocolVersion: SUPPORTED.includes(requested) ? requested : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name, version },
        instructions,
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") {
      return { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    }
    if (method === "tools/call") {
      const tool = byName.get(params?.name);
      if (!tool) throw Object.assign(new Error(`Unknown tool ${params?.name}`), { code: -32602 });
      const started = Date.now();
      const argText = JSON.stringify(params.arguments ?? {});
      try {
        const result = await tool.handler(params.arguments ?? {});
        const text = typeof result === "string" ? result : JSON.stringify(result);
        const images = imageBlocks(result);
        recordToolCall(workspace, { tool: tool.name, ok: true, ms: Date.now() - started, args_chars: argText.length, result_chars: text.length, result_tokens_estimated: estimateTokens(text), ...(images.length ? { images: images.length } : {}) });
        return { content: [{ type: "text", text }, ...images], isError: false };
      } catch (e) {
        recordToolCall(workspace, { tool: tool.name, ok: false, ms: Date.now() - started, args_chars: argText.length, error: String(e.message).slice(0, 200) });
        return { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
      }
    }
    if (id === undefined) return undefined; // Notifications need no answer.
    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  };

  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    // Handle requests concurrently so a slow approval does not block other tools.
    (async () => {
      try {
        const result = await handle(msg);
        if (msg.id !== undefined && result !== undefined) send({ jsonrpc: "2.0", id: msg.id, result });
      } catch (e) {
        if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
      }
    })();
  }
}
