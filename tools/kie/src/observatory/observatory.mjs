// Token Observatory: what agents actually consumed, from the providers' own local
// session logs, next to KIE's estimates. Provider numbers are labelled "reported";
// KIE numbers are labelled "estimated". Nothing here calls a model.
//
// Sources (read only, never modified):
//   Claude Code: ~/.claude/projects/<cwd with / and . as ->/<session>.jsonl, message.usage per API response
//   Codex:       ~/.codex/sessions/**/rollout-*.jsonl, token_count events, session_meta.cwd
//   KIE:         <workspace>/.kie/metrics/{tool-calls,skill-loads}.jsonl, .kie/history.jsonl
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const readLines = (p) => {
  try {
    return readFileSync(p, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const parse = (l) => {
  try {
    return JSON.parse(l);
  } catch {
    return null;
  }
};

function claudeDirFor(workspace, home) {
  const slug = resolve(workspace).replace(/[^A-Za-z0-9]/g, "-");
  return join(home, ".claude", "projects", slug);
}

/** Claude Code sessions for this workspace (and its worktrees, matched by cwd prefix). */
export function claudeUsage(workspace, { home = process.env.KIE_PROVIDER_HOME ?? homedir() } = {}) {
  const base = join(home, ".claude", "projects");
  if (!existsSync(base)) return { available: false, sessions: [] };
  const want = resolve(workspace);
  const dirs = readdirSync(base).filter((d) => d === claudeDirFor(workspace, home).split("/").pop() || d.startsWith(claudeDirFor(workspace, home).split("/").pop() + "-"));
  const sessions = [];
  for (const d of dirs) {
    for (const f of readdirSync(join(base, d)).filter((x) => x.endsWith(".jsonl"))) {
      const seen = new Set();
      const s = { provider: "claude", session: f.replace(/\.jsonl$/, ""), cwd: null, requests: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, tool_calls: 0, file_reads: 0, repeated_file_reads: 0, first: null, last: null };
      const reads = new Map();
      for (const line of readLines(join(base, d, f))) {
        const e = parse(line);
        if (!e) continue;
        s.cwd ??= e.cwd ?? null;
        if (e.timestamp) {
          s.first ??= e.timestamp;
          s.last = e.timestamp;
        }
        if (e.type !== "assistant" || !e.message) continue;
        const key = `${e.message.id ?? ""}:${e.requestId ?? ""}`;
        const u = e.message.usage;
        if (u && !seen.has(key)) {
          seen.add(key);
          s.requests++;
          s.input += u.input_tokens ?? 0;
          s.output += u.output_tokens ?? 0;
          s.cache_read += u.cache_read_input_tokens ?? 0;
          s.cache_write += u.cache_creation_input_tokens ?? 0;
        }
        for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
          if (c.type !== "tool_use") continue;
          s.tool_calls++;
          if (c.name === "Read" && c.input?.file_path) {
            s.file_reads++;
            const n = (reads.get(c.input.file_path) ?? 0) + 1;
            reads.set(c.input.file_path, n);
            if (n > 1) s.repeated_file_reads++;
          }
        }
      }
      if (s.cwd && !resolve(s.cwd).startsWith(want)) continue;
      if (s.requests) sessions.push(s);
    }
  }
  return { available: true, source: "reported by Claude Code session logs", sessions };
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

/** Codex sessions whose cwd is inside the workspace. */
export function codexUsage(workspace, { home = process.env.KIE_PROVIDER_HOME ?? homedir(), maxFiles = 400 } = {}) {
  const base = join(home, ".codex", "sessions");
  if (!existsSync(base)) return { available: false, sessions: [] };
  const want = resolve(workspace);
  const files = walk(base)
    .map((p) => ({ p, m: statSync(p).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .slice(0, maxFiles);
  const sessions = [];
  for (const { p } of files) {
    let cwd = null;
    let total = null;
    let first = null;
    let last = null;
    let toolCalls = 0;
    for (const line of readLines(p)) {
      const e = parse(line);
      if (!e) continue;
      if (e.timestamp) {
        first ??= e.timestamp;
        last = e.timestamp;
      }
      const pl = e.payload ?? {};
      if (e.type === "session_meta") cwd = pl.cwd ?? cwd;
      if (pl.type === "token_count" && pl.info?.total_token_usage) total = pl.info.total_token_usage;
      if (pl.type === "function_call" || pl.type === "custom_tool_call") toolCalls++;
    }
    if (!cwd || !resolve(cwd).startsWith(want) || !total) continue;
    sessions.push({
      provider: "codex",
      session: p.split("/").pop().replace(/\.jsonl$/, ""),
      cwd,
      input: total.input_tokens ?? 0,
      cache_read: total.cached_input_tokens ?? 0,
      output: (total.output_tokens ?? 0) + (total.reasoning_output_tokens ?? 0),
      tool_calls: toolCalls,
      first,
      last,
    });
  }
  return { available: true, source: "reported by Codex session logs", sessions };
}

export function kieUsage(workspace) {
  const tools = readLines(join(workspace, ".kie", "metrics", "tool-calls.jsonl")).map(parse).filter(Boolean);
  const skills = readLines(join(workspace, ".kie", "metrics", "skill-loads.jsonl")).map(parse).filter(Boolean);
  const byTool = {};
  for (const t of tools) {
    const b = (byTool[t.tool] ??= { calls: 0, errors: 0, result_tokens_estimated: 0, ms: 0 });
    b.calls++;
    if (!t.ok) b.errors++;
    b.result_tokens_estimated += t.result_tokens_estimated ?? 0;
    b.ms += t.ms ?? 0;
  }
  const bySkill = {};
  for (const s of skills) {
    const b = (bySkill[s.skill] ??= { loads: 0, tokens_estimated: 0 });
    b.loads++;
    b.tokens_estimated += s.tokens_estimated ?? 0;
  }
  return {
    source: "measured by KIE; token figures estimated at 4 characters per token",
    tool_calls: tools.length,
    tool_errors: tools.filter((t) => !t.ok).length,
    by_tool: byTool,
    skill_loads: skills.length,
    by_skill: bySkill,
  };
}

export function report(workspace, opts = {}) {
  const claude = claudeUsage(workspace, opts);
  const codex = codexUsage(workspace, opts);
  const sum = (arr, k) => arr.reduce((s, x) => s + (x[k] ?? 0), 0);
  const all = [...claude.sessions, ...codex.sessions];
  return {
    workspace: resolve(workspace),
    providers: {
      claude: { available: claude.available, sessions: claude.sessions.length, input: sum(claude.sessions, "input"), output: sum(claude.sessions, "output"), cache_read: sum(claude.sessions, "cache_read"), cache_write: sum(claude.sessions, "cache_write"), requests: sum(claude.sessions, "requests"), tool_calls: sum(claude.sessions, "tool_calls"), file_reads: sum(claude.sessions, "file_reads"), repeated_file_reads: sum(claude.sessions, "repeated_file_reads") },
      codex: { available: codex.available, sessions: codex.sessions.length, input: sum(codex.sessions, "input"), output: sum(codex.sessions, "output"), cache_read: sum(codex.sessions, "cache_read"), tool_calls: sum(codex.sessions, "tool_calls") },
    },
    cache_hit_ratio: (() => {
      const inp = sum(all, "input") + sum(all, "cache_read");
      return inp ? +(sum(all, "cache_read") / inp).toFixed(3) : null;
    })(),
    kie: kieUsage(workspace),
    sessions: all.sort((a, b) => String(b.last).localeCompare(String(a.last))).slice(0, 20),
    labels: { providers: "reported by provider session logs on this machine", kie: "measured by KIE, token counts estimated" },
  };
}
