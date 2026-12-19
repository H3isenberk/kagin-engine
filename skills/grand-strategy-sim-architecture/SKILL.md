# Grand-strategy simulation architecture

## Shape of the system

```
data (Resources, mod files) ──> simulation core (pure, deterministic) ──> snapshots/events ──> presentation (UI, map)
                                     ^                                                         |
                                     └──────────── commands (player and AI orders) <───────────┘
```

- The simulation core is a plain object graph or a C++ core. It never touches nodes, signals to
  UI or reads input. It accepts **commands** and produces **events** and read-only state.
- Presentation reads snapshots and events; it issues commands. This makes the core testable
  headless, replayable and suitable for lockstep multiplayer.
- Check this split with a `forbid_dependency` rule (`sim/**` must not load `ui/**`).

## Data layout for scale

- Thousands of provinces and pops: structure-of-arrays (`PackedFloat32Array population`, indexed by
  province id) or a C++ core, not one Node per province.
- Stable integer ids for every entity; never use node paths or object ids as keys in state.
- Static definitions (terrain, buildings, cultures) in Resources; dynamic state in compact arrays.

## Tick scheduling

- Fixed daily tick; heavier systems on slower cadences (monthly economy, yearly demographics).
  Stagger them (`tick % 30 == province_id % 30`) to keep frame time flat.
- Within a tick, a fixed system order, documented in a knowledge entry (kind `architecture`).
- Cross-system effects through queued events processed at a known point in the tick, not direct
  calls between systems.

## Saves and compatibility

- Save = version + seed + full state arrays (+ command log for replays).
- Every format change bumps the version and adds a migration; keep old test saves in
  `tests/saves/` and load them in CI.

## Modding

- Definitions loaded from data files with schema validation and clear errors naming file and line.
- Mods change data and register scripted events through a narrow API; they never patch the core.

## Balance work

- Express balance questions as simulation scenarios with parameter sweeps; compare aggregated
  metrics (mean, spread) over many seeds instead of single runs.
- Record decisions (why a constant has its value) as knowledge entries linked to the file, so
  they go STALE when the code changes.

## Before changing a system

1. `kie_knowledge_search` for the system: there may be a decision or rule you must keep.
2. `kie_context` for the task.
3. Change, then run the relevant scenarios (`kie_sim_run`) and the rules check, and report numbers.
