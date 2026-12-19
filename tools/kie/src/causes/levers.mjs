// Levers: the single-parameter changes KIE may try on a project's simulation, derived from its
// Digital Twin adapter (.kie/twin.json). Optional fields per parameter:
//   "default"     the value the runner uses when the parameter is not given
//   "structural"  true: defines the world itself (map size...); never changed as a lever
//   "kind"        "world" (weather, luck: not a player's choice), "help" ("add:stocks.food": a one-off
//                 gift that shows what was missing) or "policy" (default)

/** The value a parameter has in a run: given explicitly, else the adapter's default, else null. */
export const currentValue = (spec, params, name) => params[name] ?? spec.default ?? null;

const round = (v, spec) => (spec.type === "integer" ? Math.round(v) : +v.toPrecision(6));

/** Every lever of the adapter: numbers pushed to both bounds, booleans flipped, other enum values. */
export function autoLevers(adapter, params = {}, { only = null } = {}) {
  const out = [];
  for (const [name, spec] of Object.entries(adapter.params)) {
    if (spec.structural || (only && !only.includes(name))) continue;
    const cur = currentValue(spec, params, name);
    const kind = spec.kind ?? "policy";
    const add = (value) => out.push({ param: name, from: cur, to: value, kind, change: { [name]: value } });
    if (spec.type === "boolean") {
      if (cur === null) { add(true); add(false); } else add(!cur);
    } else if (spec.type === "enum") {
      for (const v of spec.values ?? []) if (v !== cur) add(v);
    } else {
      for (const bound of [spec.min, spec.max]) if (bound !== undefined && bound !== cur) add(bound);
    }
  }
  return out;
}

/** Evenly spaced levels of one parameter for a sweep. */
export function sweepLevels(spec, n = 5) {
  if (spec.type === "boolean") return [false, true];
  if (spec.type === "enum") return [...(spec.values ?? [])];
  if (spec.min === undefined || spec.max === undefined) return [];
  return [...new Set(Array.from({ length: n }, (_, i) => round(spec.min + ((spec.max - spec.min) * i) / (n - 1), spec)))];
}

/** Halfway between two values of a numeric parameter (respects integers). */
export const midpoint = (a, b, spec) => round((a + b) / 2, spec);

export const leverLabel = (l) => l.param.startsWith("add:") ? `+${l.to} ${l.param.slice(4)}` : `${l.param} ${l.from === null ? "" : `${l.from} `}-> ${l.to}`;
