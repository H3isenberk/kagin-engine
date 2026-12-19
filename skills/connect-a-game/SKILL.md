# Connect a game to KIE

1. Call `kie_connect`. It finds the class that advances the game, writes `kie/adapter.gd` and
   `.kie/twin.json`, runs the game and tries to prove the connection.
2. Is the chosen class right? If not: `kie_connect { "sim": "res://...", "step": "...", "force": true }`.
   Choose the WHOLE (the world, the economy), not a part (one province).
3. Work through `proofs` in order; a later one means nothing while an earlier one fails. After each
   change call `kie_connect { "check": true }`.
4. Then look over `please_check`: ranges and the failure condition are guesses. Ask the person what
   "it went wrong" means in this game; do not decide it alone.
5. `kie_story` shows the person the first result.

## When a proof fails

| Proof | Usual cause | Do |
| --- | --- | --- |
| runs | `start()` needs an argument KIE does not know | read the constructor and one place that calls it; fill in `kie/adapter.gd` |
| same seed | clock, `randomize()`, threads, order of a dictionary filled by them | use `differs` (which variable) and `hazards` (file and line); replace the clock by the tick number |
| other seed (note) | the game never uses the seed | pass `seed_value` on in `start()`, or accept it if the game has no luck |
| restore, right after loading | a value lives outside the objects KIE reaches | add the object in `roots()`, or keep the value in a variable of the simulation |
| restore, some ticks later | `await`, Tween, state in a native object | count ticks instead of waiting; keep the value in a variable |
| keeps going (note) | the game is over, or it waits for an answer | answer the question in `step()`: `sim.apply_choice(choose(sim.pending_event))` |
| something happens (note) | the game waits for a player | let `step()` play a little with the game's own methods and prices; declare `var style := "..."` in the adapter and add it to `params` |
| "the game itself does not start" | a script of the game does not compile in this Godot | tell the person; repair it only if they agree |
| settings | the variable is copied at the start and never read again | let `set_param()` in the adapter change the place that is really read |

Change game code only where a proof demands it, as little as possible, and say what you changed.

## The adapter

Only `start()` and `step()` are needed. Override when the default does not fit:
`vars()` (numbers to watch), `entities()` (things on the map; numeric `x`, `y`), `set_param()`,
`roots()` (objects to save), `reseed()`, or `save_state()` and `load_state()` for a game that has its
own complete save format (for example a C++ core: return its bytes).

- `frames = true`: the game runs by itself in `_physics_process`; one physics frame is one tick.
- A tick should be a meaningful step: a day or a turn. Hundreds of ticks per run, not millions.

## Afterwards, for better answers

Let the game record why things happen: `event()` with parents and `transfer()` from
`addons/kie_sim/kie_world.gd`. Causes and futures work without it; the recorded chain and the economy
X-ray need it. Put `"kind": "world"` on settings that are luck, `"structural": true` on map size.
