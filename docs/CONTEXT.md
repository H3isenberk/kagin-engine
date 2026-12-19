# Context compiler

`kie context "<task>"` picks the code an agent needs for a task, within a token budget. This page records how
version 4 ranks files and how it was measured. Earlier measurements: [BENCHMARKS.md](BENCHMARKS.md).

## What version 4 does

Added to the v3 file ranking (`tools/kie/src/context/compiler.mjs`, `history.mjs`):

- **Passage score**: best 30-line window per candidate, so one relevant function in a long file counts.
- **Change history**: how often a file changed recently; **co-change**: files committed together
  with the best candidates (`git log`, cached per HEAD; no history, no signal, no failure).
- **Levels of detail**: level 2/3 code for the best files within 70% of the budget, then level 1
  signature entries (path + real declaration lines, ~15–80 tokens each) for the next candidates.
- Provenance: every item carries its signals (`lexical`, `passage`, `change`, `cochange`).
- Data files (json/yaml/txt) rank lower unless the task names them. `engine: "v3"` still selectable.

Weights were chosen on a tuning split (30 most recent tasks each of T3 Code and godot_voxel) and
then frozen. Held-out results, 8,000-token budget (`docs/bench/context-v4-heldout-*.json`):

| Held-out set | Conventional grep+read | Top-10 lexical | Top-10 symbol | v3 pack | v4 hybrid (code only) | v4 adaptive: listed / code |
| --- | --- | --- | --- | --- | --- | --- |
| T3 Code, 30 older tasks (TS, 9.6k files) | 0.592 @ 3.99M tok | 0.639 @ 74k | 0.606 @ 76k | 0.606 | **0.739** | 0.769 / 0.722 |
| godot_voxel, 30 older tasks (C++, 1.1k files) | 0.540 @ 612k tok | 0.249 @ 21k | 0.249 @ 27k | 0.275 | **0.393** | 0.497 / 0.294 |
| godot-cpp, 40 tasks, never used for tuning (C++, 158 files) | 0.790 @ 171k tok | 0.711 @ 43k | 0.707 @ 43k | 0.762 | **0.854** | 0.927 / 0.834 |

Recall = share of the files the real commit changed. "Listed" counts a file shown only as a
signature entry; "code" counts only files whose code is in the pack. Do not quote the listed
number as if the code were included.

Reading: v4 is better than v3 on every held-out set at the same ~8k tokens (+0.09 to +0.13
recall with code). The 75–90% target is reached on godot-cpp and (listed) T3 Code, **not** on
godot_voxel, where older commits have terse messages and 12 of 30 tasks find nothing. Precision
is low everywhere (0.06–0.10 for code packs, 0.02–0.05 with the index tier): most of a pack is
still not what the commit changed. Cost: pack latency rose from 7–75 ms to 140–400 ms cold
(passage scoring reads up to 120 files; cached afterwards in a long-running MCP server); index
of 9.6k files 10.6 s cold, 2.6 s warm, peak RSS ~0.9 GB during the benchmark.
No end-to-end agent measurement exists: real token use and task success are still unmeasured.

Also fixed: symbol line numbers (patterns starting with `^\s*` reported the blank line before a
declaration); index version bumped to 5 (indexes rebuild once).
