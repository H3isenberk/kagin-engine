// Small, dependency-free statistics for the Research Lab. Deterministic (seeded bootstrap).

export const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
export function sd(a) {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
}

// Regularized incomplete beta via continued fraction (Numerical Recipes betacf).
function betacf(a, b, x) {
  const MAXIT = 200;
  const EPS = 3e-14;
  const FPMIN = 1e-300;
  let qab = a + b;
  let qap = a + 1;
  let qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}
function lgamma(x) {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}
function ibeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}
/** Two-sided p-value of Student's t with df degrees of freedom. */
export function tPValue(t, df) {
  if (!Number.isFinite(t)) return 0;
  return ibeta(df / 2, 0.5, df / (df + t * t));
}

/** Paired comparison (same seeds in control and treatment). */
export function paired(control, treatment, { seed = 1, resamples = 2000 } = {}) {
  const n = Math.min(control.length, treatment.length);
  const d = Array.from({ length: n }, (_, i) => treatment[i] - control[i]);
  const md = mean(d);
  const sdd = sd(d);
  const t = sdd === 0 ? (md === 0 ? 0 : Infinity * Math.sign(md)) : md / (sdd / Math.sqrt(n));
  const p = n > 1 ? (sdd === 0 ? (md === 0 ? 1 : 0) : tPValue(t, n - 1)) : null;
  // Seeded bootstrap 95% CI of the mean difference.
  let s = seed >>> 0 || 1;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const boots = [];
  for (let r = 0; r < resamples; r++) {
    let acc = 0;
    for (let i = 0; i < n; i++) acc += d[Math.floor(rnd() * n)];
    boots.push(acc / n);
  }
  boots.sort((a, b) => a - b);
  const ci = n > 1 ? [boots[Math.floor(0.025 * resamples)], boots[Math.ceil(0.975 * resamples) - 1]] : [md, md];
  const pooled = Math.sqrt((sd(control) ** 2 + sd(treatment) ** 2) / 2);
  return {
    n,
    control_mean: +mean(control).toFixed(6),
    treatment_mean: +mean(treatment).toFixed(6),
    mean_diff: +md.toFixed(6),
    relative_diff: mean(control) !== 0 ? +(md / Math.abs(mean(control))).toFixed(4) : null,
    ci95: ci.map((x) => +x.toFixed(6)),
    t: Number.isFinite(t) ? +t.toFixed(4) : t > 0 ? "inf" : "-inf",
    p_value: p === null ? null : +p.toFixed(6),
    cohens_d: pooled ? +(md / pooled).toFixed(3) : null,
    diffs: d.map((x) => +x.toFixed(6)),
  };
}
