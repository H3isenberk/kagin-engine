// Reproducible context-retrieval benchmark built from a repository's own Git history.
//
// For each commit that modified 1-10 indexed files, the task is the commit message and the
// gold set is the modified files. The repository is checked out at the commit's parent (the
// change itself is not visible, and neither is any later history), the index is updated
// incrementally, and these strategies are compared:
//   navigation  conventional: grep the 3 rarest task terms and read every hit whole
//   lexical     the 10 best files by BM25 over text and paths, read whole
//   symbol      the 10 best files by BM25 plus symbol definitions, read whole
//   v3          the previous context pack (file ranking + import graph, excerpts)
//   hybrid      v4 ranking (passage, change history, co-change), excerpts only
//   adaptive    v4 ranking with levels: excerpts for the best files, signatures for the next
// Measured per strategy: recall of gold files, precision, estimated context tokens, latency,
// redundancy, and for packs: recall at content level (code included) vs any level (listed).
// A gold file that is only listed counts for "any" recall, not "content" recall.
// This measures retrieval coverage and volume, not whether an agent then completes the task.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../metrics.mjs";
import { buildIndex, tokenize } from "../context/index.mjs";
import { compileContext, prepare, search } from "../context/compiler.mjs";
import { loadHistory } from "../context/history.mjs";

const git = (root, args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

function fileTokens(root, path) {
  try {
    return estimateTokens(readFileSync(join(root, path), "utf8"));
  } catch {
    return 0;
  }
}

/** Tasks from history. `skip` leaves out the most recent suitable commits (for held-out splits). */
export function pickTasks(root, { count = 20, maxScan = 200, skip = 0 } = {}) {
  const log = git(root, ["log", "--no-merges", `-n${maxScan}`, "--format=%H%x1f%P%x1f%s%x1f%b%x1e"]);
  const tasks = [];
  let skipped = 0;
  for (const rec of log.split("\x1e")) {
    const [hash, parents, subject, body] = rec.trim().split("\x1f");
    if (!hash || !parents || parents.includes(" ")) continue;
    if ((subject ?? "").split(/\s+/).length < 4) continue;
    let changed;
    try {
      changed = git(root, ["diff", "--name-only", "--diff-filter=M", `${parents}`, hash]).split("\n").filter(Boolean);
    } catch {
      continue; // Parent outside a shallow history.
    }
    const code = changed.filter((p) => /\.(ts|tsx|js|mjs|gd|cpp|h|hpp|cs|py|md|tscn)$/.test(p) && !/\.test\.|\/test\/|__tests__/.test(p));
    if (code.length < 1 || code.length > 10) continue;
    if (skipped++ < skip) continue;
    const task = `${subject}\n${(body ?? "").slice(0, 600)}`.replace(/\(#\d+\)/g, "").trim();
    tasks.push({ hash, parent: parents, task, gold: code });
    if (tasks.length >= count) break;
  }
  return tasks;
}

/** Share of a pack's content lines that repeat a line already in the pack (boilerplate, duplicates). */
function redundancy(texts) {
  const seen = new Set();
  let total = 0, dup = 0;
  for (const t of texts) for (const l of t.split("\n")) {
    const k = l.trim();
    if (k.length < 12) continue;
    total++;
    if (seen.has(k)) dup++;
    else seen.add(k);
  }
  return total ? dup / total : 0;
}

export function runBenchmark(repo, { count = 20, skip = 0, budget = 8000, maxScan = 400, log = () => {}, packOpts = {}, strategies = ["navigation", "lexical", "symbol", "v3", "hybrid", "adaptive"] } = {}) {
  // Runs in a temporary detached worktree, so the user's checkout is never touched.
  const original = git(repo, ["rev-parse", "HEAD"]).trim();
  const tasks = pickTasks(repo, { count, skip, maxScan });
  const root = join(mkdtempSync(join(tmpdir(), "kie-bench-")), "wt");
  git(repo, ["worktree", "add", "-q", "--detach", root, original]);
  if (existsSync(join(repo, ".kie", "context.json"))) {
    mkdirSync(join(root, ".kie"), { recursive: true });
    copyFileSync(join(repo, ".kie", "context.json"), join(root, ".kie", "context.json"));
  }
  const rows = [];
  const cost = { index_ms: [], history_ms: [], files: 0 };
  let peakRss = 0;
  try {
    for (const t of tasks) {
      git(root, ["checkout", "-q", "--detach", t.parent]);
      let t0 = performance.now();
      const { index } = buildIndex(root);
      cost.index_ms.push(performance.now() - t0);
      cost.files = Object.keys(index.files).length;
      const prep = prepare(index);
      t0 = performance.now();
      prep.history = loadHistory(root, { cache: false }); // history up to the parent commit only
      cost.history_ms.push(performance.now() - t0);
      const gold = t.gold.filter((g) => index.files[g]);
      if (!gold.length) continue;
      const row = { commit: t.hash.slice(0, 10), task: t.task.split("\n")[0].slice(0, 90), gold: gold.length, s: {} };
      const score = (name, paths, tokens, ms, extra = {}) => {
        const set = new Set(paths);
        const hit = gold.filter((g) => set.has(g)).length;
        row.s[name] = { recall: hit / gold.length, precision: set.size ? hit / set.size : 0, tokens, items: set.size, ms: +ms.toFixed(1), ...extra };
      };
      for (const name of strategies) {
        t0 = performance.now();
        if (name === "navigation") {
          const terms = [...new Set(tokenize(t.task))].filter((x) => prep.df.get(x)).sort((a, b) => (prep.df.get(a) ?? 0) - (prep.df.get(b) ?? 0)).slice(0, 3);
          let files = [];
          if (terms.length) {
            try { files = git(root, ["grep", "-l", "-i", ...terms.flatMap((x) => ["-e", x])]).split("\n").filter((p) => p && index.files[p]); } catch { files = []; }
          }
          score(name, files, files.reduce((s, p) => s + fileTokens(root, p), 0), performance.now() - t0);
        } else if (name === "lexical" || name === "symbol") {
          const top = search(prep, t.task, { limit: 10, symbols: name === "symbol", expand: name === "symbol" }).map((r) => r.path);
          score(name, top, top.reduce((s, p) => s + fileTokens(root, p), 0), performance.now() - t0);
        } else {
          prep.windows = undefined; // cold passage cache for every strategy, so latency is comparable
          t0 = performance.now();
          const o = name === "v3" ? { engine: "v3" } : name === "hybrid" ? { engine: "v4", levels: false } : { engine: "v4" };
          const pack = compileContext(root, t.task, { budget, prep, reindex: false, memory: false, ...o, ...packOpts });
          const ms = performance.now() - t0;
          const files = pack.items.filter((i) => i.kind !== "rules" && i.kind !== "memory");
          const content = files.filter((i) => i.kind !== "index");
          const cset = new Set(content.map((i) => i.path));
          score(name, files.map((i) => i.path), pack.used_tokens_estimated, ms, {
            recall_content: gold.filter((g) => cset.has(g)).length / gold.length,
            content_items: content.length,
            redundancy: +redundancy(content.map((i) => i.content)).toFixed(3),
            confidence: pack.confidence?.score ?? null,
            // Gold files the pack missed: ranked but cut, or never a candidate.
            missed_ranked: gold.filter((g) => !files.some((i) => i.path === g) && pack.omitted.some((x) => x.path === g)).length,
          });
        }
      }
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
      rows.push(row);
      log(JSON.stringify({ task: row.task, gold: row.gold, ...Object.fromEntries(Object.entries(row.s).map(([k, v]) => [k, `${v.recall.toFixed(2)}/${v.tokens}`])) }));
    }
  } finally {
    try {
      git(repo, ["worktree", "remove", "--force", root]);
    } catch {
      rmSync(root, { recursive: true, force: true });
      git(repo, ["worktree", "prune"]);
    }
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const median = (a) => { const v = [...a].sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : 0; };
  const summary = {};
  for (const name of strategies) {
    const S = rows.map((r) => r.s[name]).filter(Boolean);
    summary[name] = {
      mean_recall: +mean(S.map((x) => x.recall)).toFixed(3),
      ...(S[0]?.recall_content !== undefined ? { mean_recall_content: +mean(S.map((x) => x.recall_content)).toFixed(3) } : {}),
      mean_precision: +mean(S.map((x) => x.precision)).toFixed(3),
      mean_tokens: Math.round(mean(S.map((x) => x.tokens))), median_tokens: median(S.map((x) => x.tokens)),
      mean_items: +mean(S.map((x) => x.items)).toFixed(1), median_ms: median(S.map((x) => x.ms)),
      ...(S[0]?.redundancy !== undefined ? { mean_redundancy: +mean(S.map((x) => x.redundancy)).toFixed(3), tasks_all_gold_found: S.filter((x) => x.recall === 1).length, tasks_no_gold_found: S.filter((x) => x.recall === 0).length } : {}),
    };
  }
  return {
    repository: repo, head: original, tasks: rows.length, skipped_recent: skip, budget,
    token_method: "estimated, 4 characters per token",
    cost: { indexed_files: cost.files, first_index_ms: Math.round(cost.index_ms[0] ?? 0), median_reindex_ms: Math.round(median(cost.index_ms.slice(1))), median_history_ms: Math.round(median(cost.history_ms)), peak_rss_mb: Math.round(peakRss / 1048576) },
    summary, rows,
  };
}
