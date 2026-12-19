# Causal Lab

Five tools that answer the questions a designer of a complex simulation really asks. They run the
project's own simulation headless, many times, and use no model calls. They work with the KIE
editor build and with an unmodified Godot (`KIE_GODOT=/path/to/godot`).

| Question | Command | Agent tool |
| --- | --- | --- |
| Why did it go wrong, what would have prevented it, until when? | `kie causes` | `kie_causes` |
| What happens if I choose A, B or nothing? | `kie futures` | `kie_futures` |
| Which rules are no real choice, or unfair? | `kie balance` | `kie_balance` |
| Where do goods come from, get stuck, run out? | `kie xray <trace>` | `kie_xray` |
| Show it to me | `kie story`, `kie report <trace>` | `kie_story` |

Try it on the sample game: `cd tests/fixtures/strategy_sim` and

    node ../../../tools/kie/bin/kie.mjs story --seed 3 --params '{"drought_chance":0.02}'

The page it writes is in `.kie/reports/`. A finished one: [`docs/examples/story-report.html`](examples/story-report.html).

## What a game must provide

`kie connect` sets all of this up; see [CONNECT.md](CONNECT.md). By hand:

A Digital Twin adapter with Chronos (docs/SDK.md): the runner can save and load its complete state,
and is deterministic. Then, in `.kie/twin.json`:

| Field | Meaning |
| --- | --- |
| `params.<name>.default` | the value used when the parameter is not given; needed to find the smallest sufficient change |
| `params.<name>.structural: true` | defines the world (map size): never changed during a run |
| `params.<name>.kind: "world"` | luck (weather), not a player's choice; reported separately and never offered as an option |
| `failure` | the condition that means "it went wrong", e.g. `"crises > 0"` |
| `objectives` | `{ "deaths": "min", "treasury": "max" }` |

The X-ray and the map need a world trace (`addons/kie_sim/kie_world.gd`): `transfer`, `event` with
parents, `series`, `entity`. Give entities numeric `x` and `y` fields to place them on the map.

## How far to trust the answers

- **An experiment, not a correlation.** A lever is reported because the same world was replayed
  with only that change. First the unchanged replay must fail at the same tick; if it does not, the
  result says that nothing can be trusted.
- **A crash is not a rescue.** A change under which the game reports a script error or stops early is listed as
  "breaks the game".
- **One world.** Pass `--verify-seeds` to test others.
- **One lever at a time.** Combinations are not searched.
- **Only declared levers.** A cause without a lever cannot be found.
- **Futures are frequencies** over the repeats that ran, from one state, up to the horizon.
- **Balance flags are questions** for a designer. "Cliff" means at least 70% of an outcome's range,
  and more than twice its spread, in one step.

## Cost

Every probe is a separate Godot process (about 0.2 s of start-up on the 2019 Intel MacBook Pro, plus
the ticks). Limits: 200 replays for causes, 2,000 runs for futures and balance (600 through MCP).
