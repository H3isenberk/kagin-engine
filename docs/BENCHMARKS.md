# KIE Benchmarks

Every number says what it is (measured / estimated), where, and how. The numbers below come from a
Linux cloud container (4 vCPU, 15 GB RAM, no GPU, headless) and will differ on other machines.

## 1. Context retrieval (measured, Linux container)

Method: `kie bench retrieval --count 10 --budget 8000` on a clone of T3 Code (7,285 indexed files
after `.kie/context.json` ignores). For each of the 10 most recent suitable commits, the task is the
commit message, the gold set is the files it changed, and the repository is checked out at the
parent commit. Tokens are **estimated** at 4 characters per token.

| Strategy | Mean recall of changed files | Mean context tokens (est.) | Median tokens (est.) |
| --- | --- | --- | --- |
| grep the 3 rarest task words, read every hit | 0.533 | ~4,100,000 | n/a |
| read the 10 best-ranked files whole | 0.434 | ~73,768 | 77,004 |
| **KIE context pack (8k budget)** | **0.434** | **~7,980** | **7,995** |

Reading: KIE gave the same recall as reading the top 10 files whole with about **89% fewer
estimated tokens**. Grep found slightly more of the right files but at about 500× the volume.

Limits: retrieval only. This does **not** measure whether an agent finishes tasks better or uses
fewer real tokens end to end; that needs a real-agent A/B run, which has not been done.

## 2. Resources (measured, Linux container, headless)

| What | Value | How |
| --- | --- | --- |
| KIE editor, `strategy_sim` open, idle | 691 MB RSS, ~3% CPU | `ps`/`top` 20 s after open |
| T3 Code server stack (launcher, runtime, helpers) | 550 MB RSS total | sum of RSS of all KIE-started T3 processes |
| Editor first open to bridge ready (includes import) | 2.5 s | timestamps around discovery file creation |
| Editor reopen, quit after 10 frames | 3.4 s | wall clock |
| KIE editor incremental rebuild (module change) | 13–14 s | `scons`, 4 jobs, SCU |
| KIE editor full build | ~16 min | first build, 4 jobs, SCU |
| Simulation Grid: 8 runs × 360 ticks × 24 provinces | ~0.6 s wall (2 parallel jobs) | `kie sim run economy-baseline` |
| Economy tick, 24 provinces (GDScript) | ~11 µs/tick | `tick_us` metric, mean of 8 runs |
| Context index, warm re-index of 7,285 files | ~2 s | `kie index` |
| Full test suite | ~13 s | `tools/test.sh`, 22 tests |

Earlier design estimates (not measured): agent CLI 0.2–0.5 GB each; Agent Studio webview
0.15–0.3 GB. The T3 stack measured higher (0.55 GB) than its estimate
(0.2–0.4 GB).

## 3. v3.0 / v4.0 measurements (measured, Linux container)

### Context v3 retrieval, held-out

Method as in section 1, 8k-token budget. "Held-out" = 30 tasks on Godot demo projects (cloned
locally for the benchmark only, not stored in the repo; only task titles are in `docs/bench/`),
never used while tuning. Raw results: `docs/bench/context-*.json`.

| Corpus | v2 recall | v3 recall | v3 + call graph | top-10 files | grep |
| --- | --- | --- | --- | --- | --- |
| T3 Code, 27 tasks | 0.572 | 0.572 (default) | 0.535 | n/a | n/a |
| Godot demos, 30 held-out tasks | 0.892 | **0.908** (2 better, 0 worse) | 0.908 | 0.833 | 0.664 |

Call-graph expansion cost one T3 task and helped none, so it is opt-in. The confidence estimate is
weakly predictive on the demos (recall 0.86 when confidence < 0.6, n 9; 0.93 when >= 0.6, n 21) and
not predictive on T3 Code (0.58 vs 0.57).

### Engine, tools and simulation

| What | Value | How |
| --- | --- | --- |
| Editor start to bridge ready | 2.5–3.0 s | discovery-file timestamps |
| Editor idle RSS | 692 MB | `ps` |
| MCP latency, `godot_scene_tree` (median / p90) | 6.9 / 7.2 ms | repeated calls over MCP |
| MCP latency, `kie_search` | 0.9 / 1.2 ms | repeated calls over MCP |
| MCP latency, `kie_context` | 23 / 30 ms | repeated calls over MCP |
| Index, 7,285 files, cold / warm | 10.0 s / 1.95 s; 8.2 MB on disk | `kie index` |
| Cortex `prepare`, warm | ~3 s; brief ~3.9k tokens vs 7.9k pack (est.) | `kie prepare` |
| Debugger, 78 KB log with 300 repeats | 146-token pack (est.) | `kie debug` |
| Realm tick, 24 provinces, without / with Chronos | 27.7 / 28.3 µs | `tick_us`, 3,600 ticks |
| Chronos storage, 3,600 ticks every 30 | 126 KB, ~840 B per snapshot (zstd) | `kie chronos inspect` |
| Realm tick at 16 / 128 / 1,024 provinces | 19 / 117 / 1,132 µs | v3 scaling run |
| World-trace recording overhead | ~3x tick time | v3 |
| Incremental editor rebuild after script changes | 12 s | `tools/build-editor.sh`, 4 jobs |
| Full test suite | ~77 s, 70 tests | `tools/test.sh` |

### Blender pipeline (measured, Linux container, Blender 4.5.18 as bpy module)

4 cores, 15 GB, no GPU. Median of 3 runs, wall time including starting a fresh Blender process.
A real Blender application starts differently; these numbers do not predict it.

| Operation | 36 tris (crate) | 612 tris (container) | 10,200 tris (building) |
| --- | --- | --- | --- |
| Blender process start + no-op | ~960 ms | | |
| Geometry analysis | 986 ms | 1,012 ms | 1,130 ms |
| glTF export (atomic) | 979 ms | 976 ms | 1,080 ms |
| Asset build: analysis + convex collision + 2 LODs + validation | 1,710 ms | 1,503 ms | 1,894 ms |
| Incremental build, unchanged (3 assets) | 5 ms total | | |

Process start dominates small assets; the Asset Compiler therefore does all work for one asset in
one Blender run. Method: `node tools/kie/src/blender/bench.mjs <empty-folder>`.

### Genesis, Multiverse, Cartographer (measured, Linux container, Node 22)

| What | Value |
| --- | --- |
| Genesis food economy, 13 mechanics | ~10 µs per tick (1,000-tick run ~9.6 ms) |
| Multiverse, 300 scenarios x 240 ticks | 0.89 s on 1 thread (337/s); 0.45 s on 4 workers (661/s); identical results |
| Cartographer, food economy, 5,000 states | 0.7–0.8 s; truncated by the state budget at depth 6 |

### Adaptive Simulation Kernel, first version (superseded: see [SIMULATION.md](SIMULATION.md) for version 2 and the causes)

Error = difference of the mean final total from full entity detail; "sd" = in units of the entity
run's own seed-to-seed spread. Work = people or groups updated per tick.

| Districts | Mode | ms/tick | Work/tick | Population error | Food error |
| --- | --- | --- | --- | --- | --- |
| 32 | entity (reference) | 0.106 | 6,467 | 0 | 0 |
| 32 | adaptive | 0.049 | 1,273 | -4.3% (3.5 sd) | -4.2% (8.4 sd) |
| 32 | household | 0.036 | 1,213 | -12.2% (9.9 sd) | -12.4% |
| 32 | aggregate | 0.009 | 32 | +9.8% (7.9 sd) | +10.7% |
| 128 | entity (reference) | 0.642 | 26,081 | 0 | 0 |
| 128 | adaptive | 0.065 | 1,368 | +5.1% (6.3 sd) | +5.8% |
| 128 | aggregate | 0.039 | 128 | +8.6% (10.6 sd) | +9.5% |

Every mode conserved food, wealth and population exactly against its ledger, with unique ids.
The aggregate level over-estimates population because pooling food across a district acts like
perfect sharing (fewer local famines). The household level under-estimates it; the cause is not
yet established. The errors are well outside seed noise, so the reduced levels are approximations,
not substitutes.

### Forge (measured, median of 3)

| Experiment, largest size | Result |
| --- | --- |
| Pathfinding 256x256 | Dijkstra 7.5 ms, A* 8.1 ms (A* saves <1% of expansions with the goal in the far corner), BFS 3.7 ms but ignores terrain cost |
| Spatial, 32,000 points, 200 queries | uniform grid 0.47 ms vs brute force 7.6 ms vs sorted sweep 16 ms; same answers |
| Entity update, 400,000 x 20 steps | typed-array SoA 35 ms vs object AoS 221 ms (6.3x) |
| Allocation, 100,000 consumers | proportional 3 ms, greedy-by-priority 61 ms, max-min (amounts) 57 ms; all feasible |

### Zero-Copy Runtime Lab (C++ -O2, measured)

| What | Value |
| --- | --- |
| 1,000,000 entities x 20 steps, AoS vs SoA | 62–68 ms vs 22–29 ms, identical results |
| 100,000 instances to a 12-float buffer: per-call virtual / batched fill / bulk copy | 0.56 / 0.24 / 0.33 ms |
| Triple-buffer hand-off, 10,000 slots x 2,000 frames | 0 torn frames in every run; ThreadSanitizer clean |

A first version of the hand-off code tore 351 frames; the benchmark's own check caught it and the
corrected three-index design replaced it.

### Hardware Genome (this container)

Xeon 2.3 GHz, 4 logical CPUs: 217 M int ops/s single thread, thread scaling 1.94x at 2 and 3.91x at
4 threads, 3.3 GB/s memory copy. This is that container's profile.

### Not measured

- macOS and Windows: do not read the Linux numbers as numbers for those systems.
- Real provider token use with and without KIE (needs signed-in agents).
- GUI editor frame times and the webview.
