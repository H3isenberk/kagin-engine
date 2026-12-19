// Token Observatory, KIE side: every MCP tool call is logged with sizes and an
// estimated token count. Estimates use 4 characters per token and are always
// labelled "estimated"; provider-reported counts come from observatory.mjs.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const CHARS_PER_TOKEN = 4;
export const estimateTokens = (text) => Math.ceil((text?.length ?? 0) / CHARS_PER_TOKEN);

export function recordToolCall(workspace, entry) {
  try {
    const dir = join(workspace, ".kie", "metrics");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "tool-calls.jsonl"), JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n");
  } catch {
    // Metrics must never break a tool call.
  }
}
