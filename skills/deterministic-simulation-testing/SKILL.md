# Deterministic simulation testing with KIE

A simulation is deterministic when the same seed, parameters and inputs always produce the same
state. That makes bugs reproducible, balance changes measurable and multiplayer lockstep or
replays possible.

## Rules for simulation code

1. One owned `RandomNumberGenerator` (or C++ RNG) per simulation, seeded from
   `KieSim.run_seed()`. Never `randf()`, `randi()` or `randomize()`.
2. Advance on a fixed step: `_physics_process` with `--fixed-fps`, or an explicit `step()` loop.
   Never multiply state by a variable `delta`.
3. No wall-clock time (`Time.get_ticks_*`, `OS.get_ticks_*`) in state updates. Timing for
   metrics only.
4. Iterate in a stable order: arrays, or dictionaries whose insertion order is fixed. Never
   iterate a set built from hashes of object ids.
5. Keep presentation out of `sim/`; the UI reads state, it never writes it.
6. For cross-machine determinism, avoid floats in state (fixed point in C++); for
   same-machine regression testing, rounding in checkpoints (`snappedf`) is enough.

## Instrumenting with KieSim

Copy `addons/kie_sim/kie_sim.gd` into the project, then in the runner scene:

```gdscript
const KSim := preload("res://addons/kie_sim/kie_sim.gd")
func _ready():
    economy = Economy.new(KSim.run_seed(), int(KSim.param("provinces", 24)), float(KSim.param("tax_rate", 0.15)))
func _physics_process(_d):
    economy.step(); frame += 1
    if frame % 60 == 0: KSim.checkpoint(frame, economy.state())
    if frame >= KSim.frames(360):
        KSim.metric("population", economy.total_population())
        KSim.check("population_positive", economy.total_population() > 0)
        KSim.done(get_tree(), frame)
```

Without `--kie-run` these calls are no-ops, so the scene still runs normally.

## Scenarios

`.kie/scenarios/<name>.json`: `scene`, `frames`, `fixed_fps`, `seeds`, `params` (each key a list:
the runner takes the cartesian product), `determinism: true`, `assert` (metric, agg
`mean|min|max|stddev`, op, value) and `baseline` (`metrics`, `tolerance_pct`).

Run with `kie_sim_run` (MCP) or `kie sim run <name>`. The result is aggregated per parameter
combination: read the summary, not raw runs. Save a known-good result as the baseline with
`kie sim baseline <result-file>`; later runs flag any metric that moves beyond the tolerance in
either direction. A flagged change is not automatically bad: a balance change is supposed to move
numbers. Report it with the numbers and let the person decide.

## When determinism fails

The result names the first diverging checkpoint frame. Then:

1. Lower the checkpoint interval around that frame (e.g. every frame between the last good and
   the first bad checkpoint) and rerun with one seed.
2. Diff `state()` dumps of two runs at the first bad frame; the differing field names the system.
3. Usual causes, in order: global RNG, iteration over unordered containers, wall-clock reads,
   uninitialised variables in C++, floating-point differences across code paths, threads writing
   shared state.

## Reporting

State the scenario, runs, seeds, whether determinism held, failed assertions and baseline changes.
Never describe an unrun scenario as passing.
