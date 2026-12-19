// Story Report: one self-contained HTML file that shows a recorded run and what was found about
// it. A time slider moves a map of the world, every curve and the event lanes together; below
// are the causes, the parallel futures and the economy's flows. No network, no libraries: the
// file can be sent to anyone. All names from the trace are inserted as text, never as HTML.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { foldChain } from "../causes/causes.mjs";

const thin = (a, max) => (a.length <= max ? a : Array.from({ length: max }, (_, i) => a[Math.round((i * (a.length - 1)) / (max - 1))]));

/** Reduce a trace to what the page needs. Says what was left out. */
export function pageData({ title = "Run", trace = null, causes = null, futures = null, xray = null, max_points = 600, max_entities = 600, max_events = 5000 } = {}) {
  const notes = [];
  const d = { title, ticks: [0, 1], series: [], entities: null, events: null, causes: null, futures: null, flows: null, notes };
  if (trace) {
    d.ticks = [trace.minTick, trace.maxTick];
    d.series = [...trace.series].map(([name, pts]) => ({ name, points: thin(pts, max_points), total: pts.length })).filter((s) => s.points.length > 1);
    if (d.series.some((s) => s.total > max_points)) notes.push(`Curves are drawn from at most ${max_points} evenly spaced points.`);
    const ents = [...trace.entities];
    if (ents.length) {
      const keep = ents.slice(0, max_entities);
      if (ents.length > keep.length) notes.push(`The map shows the first ${keep.length} of ${ents.length} entities.`);
      const ticks = thin([...new Set(keep.flatMap(([, e]) => e.snapshots.map((s) => s[0])))].sort((a, b) => a - b), 240);
      const fields = [...new Set(keep.flatMap(([, e]) => Object.entries(e.snapshots[0]?.[1] ?? {}).filter(([k, v]) => (typeof v === "number" || typeof v === "boolean") && k !== "x" && k !== "y").map(([k]) => k)))];
      const items = keep.map(([id, e]) => {
        const at = new Map(e.snapshots);
        const f0 = e.snapshots[0]?.[1] ?? {};
        let last = null;
        const end = e.snapshots.at(-1)?.[0] ?? 0; // later the thing is gone (destroyed, burnt, dead)
        return { id, kind: e.kind, x: typeof f0.x === "number" ? f0.x : null, y: typeof f0.y === "number" ? f0.y : null, v: ticks.map((t) => { last = t > end ? null : at.get(t) ?? last; return fields.map((k) => (last?.[k] === undefined ? null : Number(last[k]))); }) };
      });
      d.entities = { ticks, fields, items };
    }
    const ev = [...trace.events.values()].filter((e) => e.r === "event" || e.r === "decision");
    if (ev.length) {
      const byType = new Map();
      for (const e of ev) (byType.get(e.type) ?? byType.set(e.type, []).get(e.type)).push([e.t, String(e.data?.entity ?? e.entity ?? e.actor ?? "")]);
      const lanes = [...byType].map(([type, list]) => ({ type, count: list.length, first: list[0][0], items: thin(list, Math.max(50, Math.floor(max_events / byType.size))) })).sort((a, b) => a.first - b.first);
      if (lanes.some((l) => l.items.length < l.count)) notes.push("Some event lanes show a thinned selection; the counts are complete.");
      d.events = lanes.slice(0, 24);
      if (lanes.length > 24) notes.push(`${lanes.length - 24} more event types are not shown.`);
    }
    if (trace.end?.dropped) notes.push(`The simulation dropped ${trace.end.dropped} records: totals are too low.`);
  }
  if (causes?.found) d.causes = {
    condition: causes.condition, seed: causes.seed, tick: causes.failure.tick, valid: causes.replay.valid, from: causes.replay.from_tick, until: causes.replay.watched_until, replays: causes.replays,
    levers: causes.levers.map((l) => ({ label: l.label, kind: l.kind, outcome: l.outcome, failed_at: l.failed_at })),
    details: causes.details, chain: causes.recorded ? foldChain(causes.recorded.chain) : [], other_seeds: causes.other_seeds, limits: causes.limits,
  };
  if (futures) d.futures = { ...futures, options: futures.options };
  if (xray) d.flows = { resources: xray.resources, dry: xray.first_to_run_dry.slice(0, 12) };
  return d;
}

export function renderReport(input) {
  const data = pageData(input);
  const template = readFileSync(fileURLToPath(new URL("./report.html", import.meta.url)), "utf8");
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return template.replace("/*KIE_DATA*/null", () => json);
}
