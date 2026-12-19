// One command from "my game goes wrong" to a page that explains it:
// causes -> parallel futures from the last moment that mattered -> economy flows -> Story Report.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findCauses, renderCauses } from "../causes/causes.mjs";
import { renderFutures, runFutures } from "../futures/futures.mjs";
import { loadTrace } from "../world/trace.mjs";
import { xray } from "../xray/xray.mjs";
import { renderReport } from "./report.mjs";

/** Choices worth comparing: the levers that helped most first, then one-off help, luck never. */
export function suggestOptions(causes, max = 3) {
  const out = {};
  for (const kind of ["policy", "help"]) for (const l of causes.levers) if (l.kind === kind && l.outcome !== "inert" && l.outcome !== "broken" && Object.keys(out).length < max) out[l.label] = l.change;
  return out;
}

export function writeReport(ws, name, input) {
  const dir = join(ws, ".kie", "reports");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "report"}.html`);
  writeFileSync(file, renderReport(input));
  return file;
}

export async function tellStory(ws, { repeats = 16, options = null, title = null, ...opts } = {}) {
  const causes = await findCauses(ws, opts);
  const trace = causes.trace ? loadTrace(causes.trace) : null;
  let futures = null;
  if (causes.found && causes.replay.valid) {
    const choices = options ?? suggestOptions(causes);
    if (Object.keys(choices).length) {
      // The last moment at which a choice still prevents it; if none does, the early moment the causes were tested from.
      const times = causes.details.filter((d) => d.outcome === "avoided" && causes.levers.find((l) => l.label === d.label)?.kind !== "world").map((d) => d.last_chance.still_works_at).filter((t) => t !== null);
      const at = times.length ? Math.min(...times) : causes.replay.from_tick;
      futures = await runFutures(ws, { timeline: causes.timeline, at, ticks: causes.replay.watched_until - at, repeats, options: choices, failure: futuresCondition(causes.condition), jobs: opts.jobs, godot: opts.godot, log: opts.log });
    }
  }
  const flows = trace ? xray(trace) : null;
  const file = writeReport(ws, `${causes.condition}-seed${causes.seed}`, { title: title ?? (causes.found ? `Why did "${causes.condition}" happen?` : `No "${causes.condition}" in ${causes.ticks} ticks`), trace, causes, futures, xray: flows });
  return { causes, futures, file };
}

// The breakpoint language is Godot's; futures read a small subset of it on the final metrics.
function futuresCondition(c) {
  return c.replace(/&&/g, " and ").replace(/\|\|/g, " or ");
}

export const renderStory = (r) => [renderCauses(r.causes), r.futures ? renderFutures(r.futures) : null, `REPORT: ${r.file}`].filter(Boolean).join("\n\n");
