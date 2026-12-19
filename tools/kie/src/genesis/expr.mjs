// Genesis expressions: a deliberately small, side-effect-free expression language.
// Numbers, booleans, identifiers (state, params, tick), + - * / %, comparisons,
// && || !, ternary a ? b : c, parentheses and a fixed set of pure functions.
// Compiled once into closures; nothing is ever passed to eval or Function.

const FUNCS = {
  min: [2, 8, (...a) => Math.min(...a)],
  max: [2, 8, (...a) => Math.max(...a)],
  abs: [1, 1, Math.abs],
  floor: [1, 1, Math.floor],
  ceil: [1, 1, Math.ceil],
  round: [1, 1, Math.round],
  sqrt: [1, 1, (x) => Math.sqrt(Math.max(0, x))],
  clamp: [3, 3, (x, lo, hi) => Math.min(hi, Math.max(lo, x))],
  // rand() draws from the run's seeded generator: deterministic for a given seed.
  rand: [0, 0, null],
};

function tokenize(src) {
  const out = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?)|([A-Za-z_][\w]*)|(&&|\|\||==|!=|<=|>=|[-+*/%<>!?:(),]))/y;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new Error(`unexpected character at ${i}: "${src.slice(i, i + 10)}"`);
    i = re.lastIndex;
    if (m[1] !== undefined) out.push({ t: "num", v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: "id", v: m[2] });
    else out.push({ t: "op", v: m[3] });
  }
  return out;
}

const BIN = {
  "||": [1, (a, b) => a || b], "&&": [2, (a, b) => a && b],
  "==": [3, (a, b) => a === b], "!=": [3, (a, b) => a !== b],
  "<": [4, (a, b) => a < b], "<=": [4, (a, b) => a <= b], ">": [4, (a, b) => a > b], ">=": [4, (a, b) => a >= b],
  "+": [5, (a, b) => a + b], "-": [5, (a, b) => a - b],
  "*": [6, (a, b) => a * b], "/": [6, (a, b) => (b === 0 ? 0 : a / b)], "%": [6, (a, b) => (b === 0 ? 0 : a % b)],
};

/**
 * Parse an expression. Returns { fn(env, rng), names:Set } where names are the identifiers it reads.
 * Division or modulo by zero yields 0 (documented; avoids NaN poisoning a simulation).
 */
export function compileExpr(src) {
  if (typeof src === "number") return { fn: () => src, names: new Set(), src: String(src) };
  if (typeof src === "boolean") return { fn: () => src, names: new Set(), src: String(src) };
  if (typeof src !== "string" || src.length > 2000) throw new Error("expression must be a string of at most 2000 characters");
  const toks = tokenize(src);
  let p = 0;
  const names = new Set();
  const peek = () => toks[p];
  const eat = (v) => {
    const t = toks[p];
    if (!t || t.v !== v) throw new Error(`expected "${v}" in "${src}"`);
    p++;
  };
  function primary() {
    const t = toks[p++];
    if (!t) throw new Error(`unexpected end of "${src}"`);
    if (t.t === "num") return () => t.v;
    if (t.t === "op" && t.v === "(") { const e = ternary(); eat(")"); return e; }
    if (t.t === "op" && t.v === "-") { const e = unary(); return (s, r) => -e(s, r); }
    if (t.t === "op" && t.v === "!") { const e = unary(); return (s, r) => !e(s, r); }
    if (t.t === "id") {
      if (t.v === "true") return () => true;
      if (t.v === "false") return () => false;
      if (peek()?.v === "(") {
        const f = FUNCS[t.v];
        if (!f) throw new Error(`unknown function ${t.v}() in "${src}"`);
        p++;
        const args = [];
        if (peek()?.v !== ")") { args.push(ternary()); while (peek()?.v === ",") { p++; args.push(ternary()); } }
        eat(")");
        if (args.length < f[0] || args.length > f[1]) throw new Error(`${t.v}() takes ${f[0]}${f[1] !== f[0] ? `..${f[1]}` : ""} arguments`);
        if (t.v === "rand") { names.add("$rand"); return (s, r) => r(); }
        const impl = f[2];
        return (s, r) => impl(...args.map((a) => a(s, r)));
      }
      names.add(t.v);
      const k = t.v;
      return (s) => {
        // Own properties only: names such as "constructor" must not reach the prototype.
        if (!Object.hasOwn(s, k)) throw new Error(`unknown name "${k}"`);
        return s[k];
      };
    }
    throw new Error(`unexpected "${t.v}" in "${src}"`);
  }
  const unary = primary;
  function binary(minPrec) {
    let left = unary();
    for (;;) {
      const t = peek();
      const b = t && t.t === "op" && BIN[t.v];
      if (!b || b[0] < minPrec) return left;
      p++;
      const right = binary(b[0] + 1);
      const l = left, f = b[1];
      left = (s, r) => f(l(s, r), right(s, r));
    }
  }
  function ternary() {
    const c = binary(1);
    if (peek()?.v !== "?") return c;
    p++;
    const a = ternary();
    eat(":");
    const b = ternary();
    return (s, r) => (c(s, r) ? a(s, r) : b(s, r));
  }
  const fn = ternary();
  if (p !== toks.length) throw new Error(`unexpected "${toks[p].v}" in "${src}"`);
  return { fn, names, src };
}
