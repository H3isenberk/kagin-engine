# Godot performance engineering

Measure first, change one thing, measure again, and report both numbers.

## Where to measure

| Question | Tool |
| --- | --- |
| Editor/game frame time, memory, objects, draw calls | `godot_perf_monitors` while the project runs |
| Simulation cost per tick | a `tick_us` metric in a KIE scenario (`kie_sim_run`), averaged over seeds |
| Which function is hot | Godot's built-in profiler (Debugger > Profiler) run by the person, or timing blocks with `Time.get_ticks_usec()` around suspects |
| Startup / load time | `godot --headless --path . --quit` timed, and `--verbose` load logs |

Headless numbers measure CPU logic only. GPU-bound problems (overdraw, shaders, too many
lights) need a windowed run on the target machine; say so when you cannot measure them.

## Common causes, CPU

- Per-node `_process` on thousands of nodes: move to one manager, or disable processing for
  off-screen and idle nodes (`set_process(false)`).
- Node lookups, allocations or string work inside per-frame code.
- Physics: too many bodies or high-resolution collision shapes; use layers and masks.
- GDScript doing heavy numeric work per frame: move it to packed arrays, a shader, or GDExtension.

## Common causes, GPU and memory

- Draw calls: merge static geometry, use `MultiMeshInstance2D/3D` for many identical objects.
- Overdraw from large transparent sprites and particles.
- Textures: use VRAM compression; Intel Macs with Radeon GPUs handle compressed formats well, but
  uncompressed 4K textures quickly exhaust 4–8 GB VRAM.
- Leaks: watch `Object count` and `Orphan node count` in monitors across a scene reload.

## Budgets

State a budget before optimizing (for example 16.6 ms frame at 60 fps, 2 ms simulation tick on the
target machine) and stop when it is met. Record the budget as a constitution rule or knowledge entry.

## Reporting

Report machine, build type (editor/debug/release), scene, before and after numbers, and how many
samples. Numbers from one machine are not numbers for another.
