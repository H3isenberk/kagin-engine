// Kagin Context Compiler: builds the smallest sufficient context pack for a task
// under a token budget, with a reason for every item. Fully local and deterministic.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { estimateTokens } from "../metrics.mjs";
import { buildGraph, buildIndex, loadIndex, tokenize } from "./index.mjs";
import { memoryForTask } from "../knowledge/knowledge.mjs";
import { coChanged, loadHistory } from "./history.mjs";
import { execFileSync } from "node:child_process";
import { posix } from "node:path";

const K1 = 1.2;
const B = 0.75;

/** Prepare search statistics once per index. */
export function prepare(index) {
  const paths = Object.keys(index.files);
  const df = new Map();
  let totalLen = 0;
  for (const p of paths) {
    const f = index.files[p];
    totalLen += f.len;
    for (const t of Object.keys(f.tf)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const symIndex = new Map(); // lowercased symbol name (and last :: part) -> [{path, name, kind, line}]
  for (const p of paths) {
    for (const [name, kind, line] of index.files[p].sym) {
      for (const key of new Set([name.toLowerCase(), name.split("::").pop().toLowerCase()])) {
        if (!symIndex.has(key)) symIndex.set(key, []);
        symIndex.get(key).push({ path: p, name, kind, line });
      }
    }
  }
  return { index, paths, df, N: paths.length, avgLen: totalLen / Math.max(1, paths.length), symIndex, graph: buildGraph(index) };
}

const idf = (prep, t) => {
  const n = prep.df.get(t) ?? 0;
  return Math.log(1 + (prep.N - n + 0.5) / (n + 0.5));
};

/** Ranked file search. Returns [{ path, score, terms:[], symbols:[], pathHit }]. */
export function search(prep, query, { limit = 20, expand = true, symbols = true } = {}) {
  const qTerms = [...new Set(tokenize(query))];
  // Explicit paths or file names in the query are strong signals.
  const mentioned = new Set();
  for (const m of query.matchAll(/[\w./-]+\.(?:gd|tscn|tres|cpp|h|hpp|cs|py|ts|tsx|js|mjs|md|json|gdshader)\b/g)) {
    const needle = m[0].replace(/^res:\/\//, "").replace(/^\.\//, "");
    for (const p of prep.paths) if (p === needle || p.endsWith("/" + needle)) mentioned.add(p);
  }
  // Only words that look like code (camelCase, snake_case, Class::member, `quoted`) count as identifiers.
  const looksLikeCode = (w) => /[a-z][A-Z]|_|::|^[A-Z][a-z]+[A-Z]/.test(w);
  const rawIdents = [
    ...new Set([
      ...[...query.matchAll(/[A-Za-z_][A-Za-z0-9_:]{2,}/g)].map((m) => m[0]).filter(looksLikeCode),
      ...[...query.matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\(.*$/, "")),
    ].map((w) => w.toLowerCase())),
  ];

  const scores = new Map();
  const bump = (p, s, field, value) => {
    let e = scores.get(p);
    if (!e) scores.set(p, (e = { path: p, score: 0, terms: new Set(), symbols: new Set(), pathHit: false }));
    e.score += s;
    if (field === "term") e.terms.add(value);
    if (field === "symbol") e.symbols.add(value);
    if (field === "path") e.pathHit = true;
  };

  for (const p of prep.paths) {
    const f = prep.index.files[p];
    const norm = K1 * (1 - B + (B * f.len) / prep.avgLen);
    const lowerPath = p.toLowerCase();
    for (const t of qTerms) {
      const tf = f.tf[t];
      if (tf) bump(p, (idf(prep, t) * tf * (K1 + 1)) / (tf + norm), "term", t);
      if (lowerPath.includes(t)) bump(p, idf(prep, t) * 1.5, "path", t);
    }
  }
  // Symbol definitions matching query identifiers: the file that defines a name beats files that mention it.
  for (const id of symbols ? rawIdents : []) {
    const key = id.split("::").pop();
    const defs = prep.symIndex.get(key);
    if (!defs || defs.length > 25) continue; // Too common to be a signal.
    for (const d of defs) bump(d.path, (idf(prep, key) + 1) * 3, "symbol", d.name);
  }
  // Query expansion (v3): plain words in the task often name code that spells them as part of an
  // identifier ("starvation" -> apply_starvation, StarvationSystem). Rare matches only.
  if (expand && symbols) {
    const words = qTerms.filter((t) => t.length >= 5 && (prep.df.get(t) ?? 0) <= prep.N * 0.2);
    if (words.length) {
      if (!prep.symKeys) prep.symKeys = [...prep.symIndex.keys()];
      for (const w of words) {
        const keys = prep.symKeys.filter((k) => k !== w && k.includes(w));
        if (!keys.length || keys.length > 12) continue;
        for (const k of keys) {
          const defs = prep.symIndex.get(k);
          if (defs.length > 6) continue;
          for (const d of defs) bump(d.path, idf(prep, w) * 0.8, "symbol", d.name);
        }
      }
    }
  }
  for (const p of mentioned) bump(p, 50, "path", p);
  // Conventional-commit style scopes ("fix(server): ...") and "in <dir>" hints name a folder.
  const scopes = [...query.matchAll(/^\w+\(([\w./-]+)\)!?:/gm)].map((m) => m[1].toLowerCase());
  const wantsTests = /\btests?\b|\bspec\b/i.test(query);
  for (const e of scores.values()) {
    const lp = e.path.toLowerCase();
    if (scopes.some((sc) => lp.split("/").some((seg) => seg === sc || seg === sc.split("/").pop()))) e.score *= 1.6;
    if (!wantsTests && /(\.test\.|\.spec\.|(^|\/)(tests?|__tests__)\/)/.test(lp)) e.score *= 0.45;
    if (/\.md$/.test(lp) && !/\bdocs?\b|documentation|readme/i.test(query)) e.score *= 0.6;
    // Data files (results, lockfiles, fixtures) rarely are the code to change unless the task names them.
    if (/\.(json|ya?ml|toml|txt|cfg|ini)$/.test(lp) && !mentioned.has(e.path)) e.score *= 0.5;
  }

  return [...scores.values()]
    .map((e) => ({ path: e.path, score: e.score, terms: [...e.terms], symbols: [...e.symbols], pathHit: e.pathHit, mentioned: mentioned.has(e.path) }))
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, limit);
}

const PASS_WINDOW = 30, PASS_STEP = 15;

/** Best 30-line window of a file for the query terms (BM25 over the window). Cached per prepared index. */
function bestPassage(prep, root, path, qTerms) {
  prep.windows ??= new Map();
  const f = prep.index.files[path];
  const key = `${path}@${f.h}`;
  let wins = prep.windows.get(key);
  if (!wins) {
    let text;
    try { text = readFileSync(join(root, path), "utf8"); } catch { return { score: 0, start: 1 }; }
    const lines = text.split("\n");
    wins = [];
    for (let a = 0; a < lines.length; a += PASS_STEP) {
      const tf = new Map();
      let len = 0;
      for (const tok of tokenize(lines.slice(a, a + PASS_WINDOW).join("\n"))) { tf.set(tok, (tf.get(tok) ?? 0) + 1); len++; }
      wins.push({ start: a + 1, tf, len });
    }
    if (prep.windows.size > 4000) prep.windows.clear();
    prep.windows.set(key, wins);
  }
  let best = { score: 0, start: 1 };
  for (const w of wins) {
    let sc = 0;
    for (const t of qTerms) { const n = w.tf.get(t); if (n) sc += (idf(prep, t) * n * (K1 + 1)) / (n + K1 * (1 - B + (B * w.len) / 120)); }
    if (sc > best.score) best = { score: sc, start: w.start };
  }
  return best;
}

/**
 * Rank candidate files for a task. Returns { ranked (lexical/symbol search), sorted (final order) }.
 *
 * engine "v3": file-level search plus import-graph neighbours (the previous compiler).
 * engine "v4" (default) adds, on top of the v3 search score:
 *   passage   the best 30-line window, so one relevant function in a long file is not diluted;
 *   change    how often the file changed in recent history (files under active work);
 *   cochange  files that were committed together with the best candidates before.
 * score = (lexical + 0.5 passage) * (1 + 0.5 change) + 0.3 cochange + small import-graph terms,
 * each signal scaled to 0..1 within the query. Weights were chosen on a tuning split and
 * measured on held-out tasks (docs/CONTEXT.md). Every candidate keeps its signals as provenance.
 */
export function rank(prep, root, task, opts = {}) {
  const engine = opts.engine ?? "v4";
  const seedsN = opts.seeds ?? 8;
  const ranked = search(prep, task, { limit: engine === "v3" ? 40 : 200, expand: opts.expand !== false, symbols: opts.symbols !== false });
  const candidates = new Map();
  for (const r of ranked) {
    const why = [];
    if (r.mentioned) why.push("named in the task");
    if (r.symbols.length) why.push(`defines ${r.symbols.slice(0, 4).join(", ")}`);
    if (r.terms.length) why.push(`matches ${r.terms.slice(0, 6).join(", ")}`);
    if (r.pathHit && !r.mentioned) why.push("path matches");
    candidates.set(r.path, { path: r.path, score: r.score, reason: why.join("; "), symbols: r.symbols, terms: r.terms, signals: { lexical: +r.score.toFixed(2) } });
  }
  const topScore = ranked[0]?.score ?? 1;
  let wImp = 0.35, wImpBy = 0.25, mix = 0.5;
  if (engine !== "v3") {
    const qTerms = [...new Set(tokenize(task))].filter((t) => prep.df.get(t));
    const history = opts.history === false ? null : opts.history ?? (prep.history !== undefined ? prep.history : (prep.history = loadHistory(root, { cache: opts.historyCache !== false })));
    const head = ranked.slice(0, 120).map((r) => ({ r, p: bestPassage(prep, root, r.path, qTerms) }));
    const maxPass = Math.max(1e-9, ...head.map((x) => x.p.score));
    let maxChg = 1e-9;
    if (history) for (const r of ranked) maxChg = Math.max(maxChg, history.changes.get(r.path) ?? 0);
    const pass = new Map(head.map((x) => [x.r.path, x.p]));
    for (const c of candidates.values()) {
      const p = pass.get(c.path);
      const chg = history ? Math.log1p(history.changes.get(c.path) ?? 0) / Math.log1p(maxChg) : 0;
      c.signals.passage = p ? +(p.score / maxPass).toFixed(2) : 0;
      c.signals.change = +chg.toFixed(2);
      c.window = p?.score ? p.start : null;
      c.score = (c.score / topScore + 0.5 * (p ? p.score / maxPass : 0)) * (1 + 0.5 * chg);
      if (chg > 0.6) c.reason += "; changed often recently";
    }
    const seeds = [...candidates.values()].sort((a, b) => b.score - a.score).slice(0, seedsN);
    const best = seeds[0]?.score || 1;
    if (history) for (const sd of seeds) {
      for (const { path, strength } of coChanged(history, sd.path, 12)) {
        if (!prep.index.files[path] || strength < 0.15) continue;
        const add = 0.3 * (sd.score / best) * strength;
        let c = candidates.get(path);
        if (!c) candidates.set(path, (c = { path, score: 0, reason: "", symbols: [], terms: [], signals: {} }));
        if (add > (c.coAdd ?? 0)) { c.score += add - (c.coAdd ?? 0); c.coAdd = add; c.signals.cochange = +strength.toFixed(2); }
        if (!c.reason.includes("changes together")) c.reason += `${c.reason ? "; " : ""}changes together with ${sd.path} (history)`;
      }
    }
    wImp = 0.15; wImpBy = 0.1; mix = 1;
  }
  // Graph expansion: neighbours of the top seeds, with decayed scores and a stated reason.
  const top = [...candidates.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, seedsN);
  const topNow = top[0]?.score ?? 1;
  for (const r of top) {
    for (const [rel, set, label] of [["imports", prep.graph.deps.get(r.path), "imported by"], ["importers", prep.graph.rdeps.get(r.path), "imports"]]) {
      if (!set || set.size > 30) continue;
      for (const n of set) {
        const sc = r.score * (rel === "imports" ? wImp : wImpBy);
        const c = candidates.get(n);
        if (c) {
          c.score += sc * 0.5 * mix;
          if (!c.reason.includes(r.path)) c.reason += `; ${label} ${r.path}`;
        } else {
          candidates.set(n, { path: n, score: sc, reason: `${label} ${r.path}`, symbols: [], terms: [], signals: { graph: 1 } });
        }
      }
    }
  }
  // Uses graph: files whose definitions a seed uses, and files that use a seed's definitions.
  // Off by default: on the held-out benchmarks it was neutral or cost a task; see docs/CONTEXT.md.
  if (opts.callGraph === true && prep.graph.uses) {
    for (const r of top.slice(0, 6)) {
      for (const [m, w, label] of [[prep.graph.uses.get(r.path), 0.3, "defines"], [prep.graph.usedBy.get(r.path), 0.18, "uses"]]) {
        if (!m || m.size > 40) continue;
        for (const [n, names] of m) {
          const sc = r.score * w * Math.min(1, 0.5 + names.length * 0.25);
          const why = label === "defines" ? `defines ${names.slice(0, 3).join(", ")} used by ${r.path}` : `uses ${names.slice(0, 3).join(", ")} from ${r.path}`;
          const c = candidates.get(n);
          if (c) {
            c.score += sc * 0.5;
            if (!c.reason.includes(r.path)) c.reason += `; ${why}`;
          } else candidates.set(n, { path: n, score: sc, reason: why, symbols: label === "defines" ? names : [], terms: [], signals: { graph: 1 } });
        }
      }
    }
  }
  let sorted = [...candidates.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  sorted = engine === "v3" ? sorted.filter((c) => c.score >= topNow * 0.08) : sorted.slice(0, 80);
  return { ranked, sorted };
}

function symbolSpans(file) {
  // A symbol's span runs to the next symbol of the same or shallower kind; good enough for excerpts.
  const syms = file.sym.map(([name, kind, line]) => ({ name, kind, line }));
  return syms.map((s, i) => ({ ...s, end: (syms[i + 1]?.line ?? file.n + 1) - 1 }));
}

/** Level 1 entry: the file's most relevant declarations, as written in the source (one line each). */
function signatureEntry(root, c, f, qTerms, max = 5) {
  let lines = null;
  try { lines = readFileSync(join(root, c.path), "utf8").split("\n"); } catch { /* listed without signatures */ }
  const syms = f.sym.filter(([, kind]) => kind !== "variable" && kind !== "heading" || f.sym.length < 8);
  const scored = syms.map(([name, kind, line], i) => ({ name, kind, line, i, hit: tokenize(name).filter((t) => qTerms.has(t)).length + (c.symbols?.includes(name) ? 3 : 0) }));
  const pick = [...scored.filter((x) => x.hit).sort((a, b) => b.hit - a.hit || a.i - b.i).slice(0, max)];
  for (const x of scored) { if (pick.length >= Math.min(max, 3)) break; if (!pick.includes(x)) pick.push(x); }
  pick.sort((a, b) => a.line - b.line);
  const sig = pick.map((x) => `  ${x.line}: ${(lines?.[x.line - 1] ?? `${x.kind} ${x.name}`).trim().slice(0, 110)}`);
  return `${c.path} (${f.n} lines, ${f.sym.length} symbols)${sig.length ? "\n" + sig.join("\n") : ""}`;
}

function loadRules(root) {
  for (const p of [join(root, ".kie", "constitution.json")]) {
    if (existsSync(p)) {
      try {
        return { path: ".kie/constitution.json", data: JSON.parse(readFileSync(p, "utf8")) };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sessionPath(root, session) {
  return join(root, ".kie", "context", "sessions", `${session.replace(/[^\w.-]/g, "_")}.json`);
}

/**
 * Compile a context pack.
 * opts: budget (tokens, default 8000), session (dedupe across calls), seeds (default 8), reindex (default true)
 * Returns { task, budget, used_tokens_estimated, items:[...], omitted:[...], rules, stats }.
 */
export function compileContext(root, task, opts = {}) {
  const budget = opts.budget ?? 8000;
  const started = Date.now();
  let index, indexStats = null;
  if (opts.prep) index = opts.prep.index; // caller already built and prepared the index
  else if (opts.reindex === false && (index = loadIndex(root))) indexStats = null;
  else ({ index, stats: indexStats } = buildIndex(root));
  const prep = opts.prep ?? prepare(index);
  const engine = opts.engine ?? "v4";
  const { ranked, sorted } = rank(prep, root, task, { ...opts, engine });

  // Session dedupe: items whose content hash was already sent in this session become references.
  let sent = {};
  const sPath = opts.session ? sessionPath(root, opts.session) : null;
  if (sPath && existsSync(sPath)) {
    try {
      sent = JSON.parse(readFileSync(sPath, "utf8"));
    } catch {
      sent = {};
    }
  }

  const items = [];
  const omitted = [];
  let used = 0;
  const rules = loadRules(root);
  if (rules) {
    const text = JSON.stringify(rules.data.rules ?? rules.data);
    const t = estimateTokens(text);
    used += t;
    items.push({ kind: "rules", level: 0, path: rules.path, tokens_estimated: t, reason: "project engineering constitution: always included", content: text });
  }
  // Project memory: decisions, failed approaches and conventions relevant to this task, within
  // a small share of the budget. Stale entries are warnings, never facts; code wins.
  if (opts.memory !== false) {
    const memCap = Math.max(200, Math.floor(budget * 0.08));
    let memUsed = 0;
    const lines = [];
    for (const m of memoryForTask(root, task, ranked.slice(0, 10).map((r) => r.path))) {
      const stale = m.status.startsWith("STALE");
      const line = stale
        ? `- [${m.layer}/${m.kind}] ${m.title} (${m.id}): ${m.status}. Do not rely on it.`
        : `- [${m.layer}/${m.kind}] ${m.title} (${m.id}, ${m.status}${m.files?.length ? `, about ${m.files.join(", ")}` : ""}): ${m.body}`;
      const t = estimateTokens(line);
      if (memUsed + t > memCap) break;
      memUsed += t;
      lines.push(line);
    }
    if (lines.length) {
      const content = "Project memory (source code is authoritative if they disagree):\n" + lines.join("\n");
      used += estimateTokens(content);
      items.push({ kind: "memory", level: 0, path: ".kie/knowledge", tokens_estimated: estimateTokens(content), reason: "project memory relevant to the task (decisions, failed approaches, conventions)", content });
    }
  }
  const perItemCap = Math.max(500, Math.floor(budget * 0.18)); // Breadth beats depth: many focused items.
  const wholeCap = Math.max(400, Math.floor(budget * 0.12));
  // v4: code for the best candidates within `contentShare` of the budget, then a signature index
  // (level 1) for the next ones, which the agent can expand on request.
  const tiered = engine !== "v3" && opts.levels !== false;
  const contentBudget = tiered ? used + Math.floor((budget - used) * (opts.contentShare ?? 0.7)) : budget;
  const later = [];
  let contentItems = 0;
  for (const c of sorted) {
    const f = index.files[c.path];
    if (!f) continue;
    if (tiered && (used >= contentBudget - 150 || contentItems >= 16)) { later.push(c); continue; }
    const key = `${c.path}@${f.h}`;
    if (sent[key]) {
      const ref = `(unchanged since sent earlier in this session: ${c.path} ${f.h.slice(0, 10)})`;
      items.push({ kind: "reference", path: c.path, hash: f.h, tokens_estimated: estimateTokens(ref), reason: c.reason, content: ref });
      used += estimateTokens(ref);
      continue;
    }
    let text;
    try {
      text = readFileSync(join(root, c.path), "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    const whole = estimateTokens(text);
    let item;
    if (whole <= wholeCap && used + whole <= contentBudget) {
      item = { kind: "file", path: c.path, lines: [1, lines.length], tokens_estimated: whole, reason: c.reason, content: text };
    } else {
      // Large file: an outline plus the spans of matched symbols.
      const spans = symbolSpans(f);
      const wanted = new Set(c.symbols.map((s) => s.toLowerCase()));
      const hits = spans.filter((s) => wanted.has(s.name.toLowerCase()) || wanted.has(s.name.split("::").pop().toLowerCase()));
      // No symbol hit: the best passage found while ranking (v4), else the spans where the matched terms occur most.
      if (!hits.length && c.window) hits.push({ name: "best match", kind: "passage", line: c.window, end: Math.min(lines.length, c.window + PASS_WINDOW - 1) });
      if (!hits.length && c.terms.length) {
        const termRe = new RegExp(c.terms.slice(0, 8).map((t) => t.replace(/[^\w]/g, "")).join("|"), "i");
        const scored = spans.map((s) => ({ s, n: lines.slice(s.line - 1, s.end).filter((l) => termRe.test(l)).length })).filter((x) => x.n > 0);
        scored.sort((a, b) => b.n - a.n);
        hits.push(...scored.slice(0, 3).map((x) => x.s));
      }
      const outline = spans.slice(0, 40).map((s) => `${s.line}: ${s.kind} ${s.name}`).join("\n");
      let content = `OUTLINE (${lines.length} lines, ${spans.length} symbols)\n${outline}`;
      const ranges = [];
      const termRe = c.terms.length ? new RegExp(c.terms.slice(0, 8).map((t) => t.replace(/[^\w]/g, "")).join("|"), "i") : null;
      for (const s of hits.slice(0, 3)) {
        let start = s.line;
        let end = Math.min(s.end, s.line + 60);
        let excerpt = lines.slice(start - 1, end).join("\n");
        // Too long for the remaining room: keep the densest 24-line window of matched terms (v3).
        if (estimateTokens(content + excerpt) > perItemCap && termRe && end - start > 24) {
          let best = start, bestN = -1;
          for (let a = start; a <= end - 24; a += 4) {
            const n = lines.slice(a - 1, a + 23).filter((l) => termRe.test(l)).length;
            if (n > bestN) [best, bestN] = [a, n];
          }
          [start, end] = [best, best + 23];
          excerpt = lines.slice(start - 1, end).join("\n");
        }
        if (estimateTokens(content + excerpt) > perItemCap) break;
        content += `\n\nLINES ${start}-${end} (${s.kind} ${s.name}${start !== s.line ? ", part" : ""})\n${excerpt}`;
        ranges.push([start, end]);
      }
      if (!ranges.length && !c.symbols.length && items.length >= 4) {
        omitted.push({ path: c.path, reason: "large file with no matching symbol span", score: +c.score.toFixed(2) });
        continue;
      }
      const t = estimateTokens(content);
      if (used + t > contentBudget) {
        if (tiered) later.push(c);
        else omitted.push({ path: c.path, reason: "over budget", score: +c.score.toFixed(2) });
        continue;
      }
      item = { kind: "excerpt", path: c.path, ranges, tokens_estimated: t, reason: c.reason, content };
    }
    if (used + item.tokens_estimated > contentBudget) {
      if (tiered) later.push(c);
      else omitted.push({ path: c.path, reason: "over budget", score: +c.score.toFixed(2) });
      continue;
    }
    item.score = +c.score.toFixed(2);
    item.hash = f.h;
    item.level = item.kind === "file" ? 3 : 2;
    if (c.signals) item.signals = c.signals;
    used += item.tokens_estimated;
    items.push(item);
    contentItems++;
    if (sPath) sent[key] = Date.now();
    if (!tiered && items.length >= 24) break;
  }
  if (tiered) {
    const qTerms = new Set(tokenize(task));
    let listed = 0;
    for (const c of later) {
      const f = index.files[c.path];
      if (listed >= (opts.indexItems ?? 40) || c.score < (sorted[0]?.score ?? 0) * (opts.indexFloor ?? 0.1)) { omitted.push({ path: c.path, reason: "below the index cut", score: +c.score.toFixed(2) }); continue; }
      const content = signatureEntry(root, c, f, qTerms);
      const t = estimateTokens(content);
      if (used + t > budget) { omitted.push({ path: c.path, reason: "over budget", score: +c.score.toFixed(2) }); continue; }
      items.push({ kind: "index", level: 1, path: c.path, tokens_estimated: t, reason: c.reason, content, score: +c.score.toFixed(2), hash: f.h, signals: c.signals, expand: { tool: "kie_context_expand", path: c.path } });
      used += t;
      listed++;
    }
  }
  if (sPath) {
    mkdirSync(join(root, ".kie", "context", "sessions"), { recursive: true });
    writeFileSync(sPath, JSON.stringify(sent));
  }
  const assessment = assessPack(prep, task, ranked, items);
  const pack = {
    task,
    budget,
    confidence: assessment.confidence,
    missing_context: assessment.missing,
    used_tokens_estimated: used,
    token_estimate_method: "4 characters per token (estimate, not a provider count)",
    items,
    omitted: omitted.slice(0, 10),
    engine,
    levels: "0 rules and memory; 1 signatures (kind index: expand with kie_context_expand); 2 excerpts; 3 whole files",
    stats: { candidates: sorted.length, index: indexStats, ms: Date.now() - started },
  };
  pack.id = createHash("sha1").update(task + items.map((i) => i.path + i.hash).join()).digest("hex").slice(0, 12);
  return pack;
}

/**
 * How well the pack covers the task (v3). An estimate from observable signals, not a
 * guarantee: share of the task's distinctive terms present in included items, whether
 * named identifiers and files were found, and how clearly the best file stands out.
 */
export function assessPack(prep, task, ranked, items) {
  const included = new Set(items.filter((i) => i.kind !== "rules" && i.kind !== "memory").map((i) => i.path));
  const terms = [...new Set(tokenize(task))].filter((t) => t.length >= 4);
  const missing = [];
  const absent = terms.filter((t) => !prep.df.get(t));
  const known = terms.filter((t) => prep.df.get(t) && prep.df.get(t) <= prep.N * 0.3);
  const covered = known.filter((t) => [...included].some((p) => prep.index.files[p]?.tf[t]));
  const idents = [...new Set([...task.matchAll(/`([^`]+)`/g)].map((m) => m[1].replace(/\(.*$/, "")).concat([...task.matchAll(/\b[A-Za-z_]*(?:[a-z][A-Z]|_)[A-Za-z0-9_]*\b/g)].map((m) => m[0]).filter((w) => w.length >= 4)))];
  for (const id of idents) {
    const defs = prep.symIndex.get(id.split("::").pop().toLowerCase());
    if (!defs) missing.push({ kind: "undefined-identifier", name: id, note: "named in the task but no definition was found in the index" });
    else if (!defs.some((d) => included.has(d.path))) missing.push({ kind: "definition-not-included", name: id, files: defs.slice(0, 3).map((d) => d.path), note: "defined in a file the pack did not include (budget or rank)" });
  }
  for (const m of task.matchAll(/[\w./-]+\.(?:gd|tscn|tres|cpp|h|hpp|cs|py|ts|tsx|js|mjs|gdshader)\b/g)) {
    const needle = m[0].replace(/^res:\/\//, "");
    if (!prep.paths.some((p) => p === needle || p.endsWith("/" + needle))) missing.push({ kind: "file-not-found", name: m[0], note: "named in the task but not in the index" });
  }
  if (absent.length) missing.push({ kind: "terms-not-in-project", names: absent.slice(0, 8), note: "these words appear nowhere in indexed files; the code may use other names" });
  const coverage = known.length ? covered.length / known.length : 0;
  const margin = ranked.length > 1 ? ranked[0].score / (ranked[0].score + ranked[1].score) : ranked.length ? 1 : 0;
  const unresolved = missing.filter((m) => m.kind !== "terms-not-in-project").length;
  const score = Math.max(0, Math.min(1, 0.65 * coverage + 0.35 * margin - 0.15 * unresolved));
  return {
    confidence: { score: +score.toFixed(2), level: score >= 0.6 ? "high" : score >= 0.35 ? "medium" : "low", term_coverage: +coverage.toFixed(2), method: "estimate from term coverage, rank margin and unresolved names" },
    missing,
  };
}

/** Render a pack as compact text for a model. */
export function renderPack(pack, { withContent = true } = {}) {
  const head = [`KIE context pack ${pack.id}: ${pack.items.length} items, ~${pack.used_tokens_estimated}/${pack.budget} tokens (estimated).`];
  for (const it of pack.items) {
    head.push(`- ${it.kind} ${it.path}${it.ranges?.length ? " " + it.ranges.map((r) => r.join("-")).join(",") : ""} (~${it.tokens_estimated} t): ${it.reason}`);
  }
  if (pack.items.some((i) => i.kind === "index")) head.push("Index items show declarations only. For their code call kie_context_expand { path, symbol? } (CLI: kie context-expand <path> [--symbol name]).");
  if (pack.omitted.length) head.push(`Omitted for budget: ${pack.omitted.map((o) => o.path).join(", ")}`);
  if (pack.confidence) head.push(`Coverage confidence (estimate): ${pack.confidence.level} (${pack.confidence.score}).`);
  for (const m of pack.missing_context ?? []) head.push(`Missing: ${m.kind} ${m.name ?? m.names.join(", ")}${m.files ? ` (in ${m.files.join(", ")})` : ""}: ${m.note}`);
  if (!withContent) return head.join("\n");
  const body = pack.items.map((it) => `\n===== ${it.path} [${it.kind}] =====\n${it.content}`);
  return head.join("\n") + "\n" + body.join("\n");
}

/**
 * Progressive expansion of one file, for an agent that saw it as a signature entry or excerpt.
 *   level 2  the span of `symbol`, or `lines` [from, to], or an outline when neither is given
 *   level 3  the whole file if it fits the budget (else outline + largest matching spans),
 *            plus a signature line per direct import and the tests that import it
 *   level 4  level 3 plus history: recent commits touching the file, files that change with it,
 *            and project memory about it (stale entries are marked; code wins)
 * Returns { path, level, tokens_estimated, content, truncated }. Reads only indexed files.
 */
export function expandContext(root, { path, symbol = null, lines = null, level = 2, budget = 4000 } = {}, opts = {}) {
  const index = opts.prep?.index ?? loadIndex(root) ?? buildIndex(root).index;
  const prep = opts.prep ?? prepare(index);
  const rel = String(path ?? "").replace(/^res:\/\//, "").replace(/^\.\//, "");
  const f = index.files[rel];
  if (!f) {
    const near = prep.paths.filter((p) => p.endsWith("/" + posix.basename(rel))).slice(0, 5);
    throw new Error(`${rel || "(no path)"} is not an indexed file.${near.length ? ` Did you mean: ${near.join(", ")}?` : ""}`);
  }
  level = Math.max(2, Math.min(4, Math.trunc(level) || 2));
  const text = readFileSync(join(root, rel), "utf8");
  const src = text.split("\n");
  const spans = symbolSpans(f);
  const outline = () => `OUTLINE of ${rel} (${src.length} lines, ${spans.length} symbols)\n` + spans.slice(0, 80).map((s) => `${s.line}: ${(src[s.line - 1] ?? "").trim().slice(0, 110)}`).join("\n");
  const cut = (a, b) => `LINES ${a}-${b}\n${src.slice(a - 1, b).join("\n")}`;
  const parts = [];
  let truncated = false;
  const room = () => budget - estimateTokens(parts.join("\n\n"));
  const add = (t) => { if (estimateTokens(t) <= room()) { parts.push(t); return true; } truncated = true; return false; };

  const want = symbol ? String(symbol).toLowerCase() : null;
  const hits = want ? spans.filter((s) => s.name.toLowerCase() === want || s.name.split("::").pop().toLowerCase() === want) : [];
  if (want && !hits.length) parts.push(`No symbol named ${symbol} in ${rel}.`);
  if (level === 2 || estimateTokens(text) > budget * 0.8) {
    if (lines) { const a = Math.max(1, lines[0] | 0), b = Math.min(src.length, Math.max(a, lines[1] | 0)); add(cut(a, b)) || add(cut(a, Math.min(b, a + 80))); }
    for (const s of hits.slice(0, 4)) add(cut(s.line, s.end)) || add(cut(s.line, Math.min(s.end, s.line + 80)));
    if (!lines && !hits.length || level > 2) add(outline());
    if (level > 2) { truncated = true; for (const s of [...spans].sort((x, y) => (y.end - y.line) - (x.end - x.line)).slice(0, 3)) if (!hits.includes(s)) add(cut(s.line, Math.min(s.end, s.line + 60))); }
  } else add(`FILE ${rel} (${src.length} lines)\n${text}`);

  if (level >= 3) {
    const sig = (p) => { const g = index.files[p]; const first = g.sym.find(([, k]) => k !== "variable"); return `  ${p}${first ? `: ${first[1]} ${first[0]}` : ""}`; };
    const deps = [...(prep.graph.deps.get(rel) ?? [])].slice(0, 20), users = [...(prep.graph.rdeps.get(rel) ?? [])];
    const tests = users.filter((p) => /(\.test\.|\.spec\.|(^|\/)(tests?|__tests__)\/)/.test(p)).slice(0, 8);
    if (deps.length) add(`IMPORTS (${deps.length})\n${deps.map(sig).join("\n")}`);
    if (users.length) add(`IMPORTED BY (${users.length})\n${users.filter((p) => !tests.includes(p)).slice(0, 12).map((p) => `  ${p}`).join("\n")}`);
    if (tests.length) add(`TESTS\n${tests.map((p) => `  ${p}`).join("\n")}`);
  }
  if (level >= 4) {
    try {
      const log = execFileSync("git", ["-C", root, "log", "-n6", "--format=%h %ad %s", "--date=short", "--", rel], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (log) add(`RECENT COMMITS (recorded history)\n${log.split("\n").map((l) => `  ${l.slice(0, 120)}`).join("\n")}`);
    } catch { /* not a Git repository */ }
    const history = prep.history !== undefined ? prep.history : (prep.history = loadHistory(root));
    const co = coChanged(history, rel, 6).filter((c) => index.files[c.path]);
    if (co.length) add(`CHANGES TOGETHER WITH (observed in history, not a proven dependency)\n${co.map((c) => `  ${c.path} (${c.strength.toFixed(2)})`).join("\n")}`);
    const mem = memoryForTask(root, rel, [rel]).filter((m) => m.files?.includes(rel) || m.via === "same files").slice(0, 5);
    if (mem.length) add(`PROJECT MEMORY (code is authoritative)\n${mem.map((m) => `  [${m.layer}/${m.kind}] ${m.title} (${m.id}, ${m.status})`).join("\n")}`);
  }
  const content = parts.join("\n\n");
  return { path: rel, level, hash: f.h, tokens_estimated: estimateTokens(content), truncated, content };
}

/**
 * Level 0: the project's modules (folders two levels deep), what they hold and how they depend
 * on each other, from the index and the import graph. Cheap orientation before any code is read.
 */
export function architectureMap(prep, { budget = 1200, depth = 2 } = {}) {
  const mod = (p) => { const parts = p.split("/"); return parts.length <= depth ? parts.slice(0, -1).join("/") || "." : parts.slice(0, depth).join("/"); };
  const mods = new Map();
  for (const p of prep.paths) {
    const m = mod(p), f = prep.index.files[p];
    let e = mods.get(m);
    if (!e) mods.set(m, (e = { name: m, files: 0, lines: 0, langs: new Map(), out: new Map(), in: 0, hubs: [] }));
    e.files++; e.lines += f.n; e.langs.set(f.l, (e.langs.get(f.l) ?? 0) + 1);
    const users = prep.graph.rdeps.get(p)?.size ?? 0;
    if (users) e.hubs.push([users, p]);
    for (const d of prep.graph.deps.get(p) ?? []) { const dm = mod(d); if (dm !== m) e.out.set(dm, (e.out.get(dm) ?? 0) + 1); }
  }
  for (const e of mods.values()) for (const [d, n] of e.out) if (mods.has(d)) mods.get(d).in += n;
  const list = [...mods.values()].sort((a, b) => b.lines - a.lines);
  const lines = [`ARCHITECTURE MAP: ${prep.paths.length} indexed files, ${list.length} modules (from the index and import graph; folders ${depth} levels deep)`];
  let shown = 0;
  for (const e of list) {
    const langs = [...e.langs].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([l, n]) => `${l} ${n}`).join(", ");
    const deps = [...e.out].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([d, n]) => `${d} (${n})`).join(", ");
    const hubs = e.hubs.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1])).slice(0, 2).map(([n, p]) => `${posix.basename(p)} (${n} importers)`).join(", ");
    const row = `- ${e.name}: ${e.files} files, ${e.lines} lines; ${langs}${deps ? `; depends on ${deps}` : ""}${e.in ? `; used by ${e.in} imports` : ""}${hubs ? `; hubs: ${hubs}` : ""}`;
    if (estimateTokens(lines.join("\n") + row) > budget) break;
    lines.push(row); shown++;
  }
  if (shown < list.length) lines.push(`(${list.length - shown} smaller modules not shown)`);
  const content = lines.join("\n");
  return { level: 0, modules: list.length, shown, tokens_estimated: estimateTokens(content), content };
}
