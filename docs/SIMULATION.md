# Adaptive Simulation Kernel

An **experimental** model of simulating a large population at several levels of detail. It runs in Node,
is not connected to Godot, and is not used by the other tools. This page records why its first version was
wrong, what changed, and how far the current one can be trusted.

## Causes of the error, and the fix

Causes of the v1 error, each isolated by experiment (`kie adaptive bench --compare`):

1. **Rounding (floored accumulators).** Household level accumulated expected births and fired at
   >= 1. A household expecting 2.4 births in the run got 2; half a birth lost per household on
   average: births -28%, population -12%. Not aggregation, not time step.
2. **Aggregation across regimes.** One food pool per district. The dynamics are piecewise linear
   (eat min(food, people), sell above a reserve, starve at zero); pooling is exact inside one
   regime and wrong across them: surplus households fed deficit ones, so deaths were -100% and
   population +9%.
3. **Dropped heterogeneity (noise).** Removing per-person production noise costs ~2% of deaths at
   near-break-even households. Small, and still present at aggregate level.
4. Temporal resolution, conservation and disaggregation were **not** causes: conservation was
   already exact; the aggregate steps every tick inside a batch.

Fix (`tools/kie/src/adaptive/kernel.mjs`; version 1 is kept as `kernel_v1_reference.mjs` for comparison):
cohorts by long-run food balance per person (statistical population representation), unbiased
stochastic rounding of births/deaths, event-driven migration of a household to another cohort when
a birth or death changes its class, moment-matched household production, wealth kept per household.

Measured (paired by seed, 95% interval; `docs/bench/adaptive-*.json`):

| World | Mode | Population | Food | Wealth | Births | Deaths | Work/tick |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 16 districts x 400 households (42k people), 16 seeds | noise floor (entity, other stream) | -0.11 ±0.29% | -0.16 ±0.30% | -0.01 ±0.30% | -0.09 ±0.53% | +1.12 ±1.36% | 32,640 |
| | v1 aggregate | +9.25% | +10.10% | -4.88% | +7.04% | -100% | 16 |
| | **v2 aggregate** | **+0.11 ±0.20%** | **+0.30 ±0.23%** | **-0.12 ±0.21%** | -0.30 ±0.37% | **-4.15 ±1.24%** | 284 |
| | v1 household | -12.84% | -13.00% | -9.92% | -28.30% | -2.57% | 6,050 |
| | **v2 household** | -0.21 ±0.25% | -0.26 ±0.25% | -0.24 ±0.24% | -0.39 ±0.58% | +0.48 ±2.01% | 6,195 |
| | v1 adaptive | -11.92% | -12.12% | -8.85% | -26.89% | -7.13% | 12,315 |
| | **v2 adaptive** | -0.06 ±0.32% | 0.00 ±0.30% | -0.06 ±0.24% | -0.17 ±0.62% | -0.38 ±1.39% | 13,357 |
| 32 x 40 (8.5k people), 30 seeds | v2 aggregate | +0.71 ±0.62% | +1.06 ±0.63% | +0.49 ±0.56% | +1.00 ±1.25% | -4.08 ±2.59% | 212 |

Reading: stocks are inside or near the noise floor; the 1–3% target is met for stocks on this
model. **Not met:** aggregate deaths are still ~4% low. Cause established: a drought empties the
reserves of some households in a cohort and not others; finer cohorts reduce it (7 edges: -11%,
32 edges: -4%, 60 edges: -3%), the dropped noise accounts for the last ~2%. Cost of accuracy: v2
aggregate does 284 work units per tick where v1 did 16 (still 115x less than full detail).
The cohort boundaries are specific to this model's rules; the method (pool only within one linear
regime) is the transferable part. Conservation residuals are reported separately and are zero for
population and < 1e-9 relative for food and wealth in every run.

Scale (one seed, 200 ticks, 250 households per district, Node 22; `docs/bench/adaptive-scale.json`):

| People | Entity ms/tick | Adaptive ms/tick | Aggregate ms/tick | Heap (entity) |
| --- | --- | --- | --- | --- |
| 1,000 | 0.09 | 0.09 | 0.016 | 2 MB |
| 10,000 | 0.24 | 0.23 | 0.08 | 4 MB |
| 50,000 | 1.37 | 0.45 | 0.13 | 17 MB |
| 100,000 | 2.72 | 0.69 | 0.32 | 32 MB |
| 1,000,000 | 40.1 | 5.5 | 4.6 | 200 MB |

These numbers are for this fixture on this container; they do not predict the performance of a real game.
