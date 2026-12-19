# Connect a game

    kie connect

in the project's folder. It needs no code in the game and usually takes seconds. Agents use `kie_connect`.

1. **Finds the game**: the class whose method advances it (`step`, `tick`, `next_turn`, `next_day`,
   `_physics_process`, ...). `kie connect --list` shows all candidates; `--sim res://x.gd --step name --force` chooses.
2. **Writes** `kie/adapter.gd` (usually under 20 lines), `.kie/twin.json` (settings, results, goals) and
   `addons/kie_sim/`. Existing files are never replaced without `--force`, which keeps a copy.
3. **Runs it** and sees which numbers change by themselves (results) and which do not (settings).
4. **Proves it**, with real runs: same seed, same world; saved and restored, same future; settings have
   an effect. A failed proof names the variable that differs and the line that probably causes it.

`kie connect --check` repeats the proofs, for example after changing the game.

## How it saves a game that has no save code

`kie_state.gd` walks everything the simulation reaches: script variables, objects, inner classes, typed
lists, dictionaries, random generators, nodes with their children, running Timers, and autoloads. It
creates missing objects again and removes extra ones. The global `randf()` gets a new seed each tick, so
restored runs draw the same numbers.

Static variables of the project's classes are saved as well.

**Not saved**, because the engine does not expose it: waiting functions (`await`), Tweens, running animations, contacts inside the physics server, native objects such as AStar. Whether
that matters in your game is exactly what the restore proof shows. It tests one moment of one world: a
pass is strong evidence, not a guarantee.

## Games with their own core

C++, C#, Rust: write `kie/adapter.gd` by hand with `start()` and `step()`, and override `save_state()`,
`load_state()`, `vars()` and `set_param()` with the core's own functions. C# classes are not scanned.

## Tried on

| Game | Kind | Result |
| --- | --- | --- |
| economy (fixture) | nested plain objects, constructor with arguments | all proofs pass, no edits |
| realm (fixture) | packed arrays, settings in a dictionary | all proofs pass; `kie causes` gives the same failure tick, thresholds and last chance as its hand-written 135-line connection |
| node city (test) | nodes created and freed, inner classes, autoload, global `randf()` | all proofs pass, no edits |
| arena (test) | runs by itself, Timer, spawned nodes | all proofs pass, no edits |
| nested city (test) | simulation inside a scene, deep values, text seed, static counter | all proofs pass, no edits |
| two faulty farms (test) | reads the clock; hides state in a native object | refused, with variable and, for the clock, line |
| colony (test) | new-game command with a scenario, events that wait for a decision | all proofs pass, no edits |

These were written by KIE's authors. The first independent game:

**[Driftfolk](https://github.com/euuuuuuan/driftfolk-public)** (Apache-2.0, a colony survival game, 38 scripts; commit
`1568067`, 2026-12-19). The **first attempt failed**: KIE chose the right class but did not know how to start a
game that asks for a scenario. After KIE learned two general patterns (new-game commands, open decisions)
one command connects it with no edits, and all proofs pass in about 6 seconds. Other findings:

- Its own save format served as an independent check: in 9 of 9 worlds (3 scenarios, 3 seeds, 1,500 ticks after a
  restore) KIE's automatic state continued byte for byte like the original.
- Colonies that always take the last option of an event died out in 8 of 18 worlds within 1,000 days; with the
  first option in 0 of 18. `kie story` names that choice and its last chance. The reason, read from the game
  afterwards for one world: that colony had turned away all 16 newcomers.

Its simulation is cleanly separated from its nodes, which many games' is not. So the second one was chosen to be harder:

**[Tides of Industry](https://github.com/Griiimon/Tides-of-Industry)** (GPL-3.0, a city builder in development for Godot 4.3, 114
scripts; commit `63657eb`, 2026-12-19). The simulation is a node inside the main scene, started by the scene and an
autoload, with tile maps built over many frames, values three objects deep, and no save code.

1. First attempt: the right class (`world.gd`, `tick()`), but it cannot live outside its scene. KIE learned scenes,
   waiting until a world is built, nested values, text seeds, static variables and resources written inside a scene.
2. The game does not start in Godot 4.7.2 or 4.8 at all, with or without KIE (`unit_action_move.gd:6`: not all code paths
   return a value). KIE now says so. With that one line repaired in a copy, all proofs passed with no edit to the adapter.
3. An untouched city is an empty world. KIE now says that too. A pretended player of about 45 lines was written by hand,
   using the game's own methods and prices; again all proofs passed. **So this game was not connected without work.**

Playing it also led to faults in the game itself. They were measured again in a fresh copy and reported to its author
with suggested fixes: [Griiimon/Tides-of-Industry#2](https://github.com/Griiimon/Tides-of-Industry/issues/2). Two of them
appeared as script errors while KIE ran the game; the one about building levels was found by reading the code.

Two independent games are two data points.

## A game that waits for a player

If hardly anything changes, KIE says so. Let `step()` in `kie/adapter.gd` play a little before it ticks, with the game's own
methods and prices. Variables you declare there are settings: add `"style": { "type": "enum", "values": ["mixed", "houses"],
"default": "mixed" }` to `params` in `.kie/twin.json`, and `kie futures` compares ways to play.

If the simulation is a node inside a scene, `open_scene(scene, node, seed)` opens the scene, stops everything in it
(interface, timers) and returns that node.

## Settings KIE adds by itself

| Setting | Meaning |
| --- | --- |
| `decisions` | for games that wait for an answer: `first`, `last` or `random` option |
| `add:stocks.food` | one-off help at the moment a change is made. Games often keep their rules in constants, which cannot change while they run; help shows what was missing, and when. Reported as "one-off help" |
