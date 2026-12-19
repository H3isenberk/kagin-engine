# Automated QA for Godot games

## Layers, cheapest first

1. **Constitution rules** (`kie_rules_check`): seconds, catch layering, determinism and protected
   path violations before anything runs.
2. **Headless unit tests**: `SceneTree` scripts in `tests/`, run with
   `godot --headless --path . --script res://tests/test_x.gd`; exit code is the verdict.
3. **Simulation scenarios** (`kie_sim_run`): many seeds and parameters, assertions on metrics,
   determinism and baseline checks.
4. **Smoke run**: load every scene headless and check for errors. A minimal runner:

```gdscript
extends SceneTree
func _init():
    var bad := 0
    for path in _scenes("res://"):
        var ps := load(path) as PackedScene
        if ps == null or ps.instantiate() == null:
            printerr("FAIL ", path); bad += 1
    quit(1 if bad else 0)
func _scenes(dir: String) -> Array:
    var out := []
    for f in DirAccess.get_files_at(dir):
        if f.ends_with(".tscn"): out.append(dir.path_join(f))
    for d in DirAccess.get_directories_at(dir):
        if not d.begins_with(".") and d != "addons": out.append_array(_scenes(dir.path_join(d)))
    return out
```

5. **Input bots and replays** (`kie_sim_run`): call `KieSim.drive(get_tree())` in the game and add
   `"inputs": {"bot": {"actions": [...]}}` to a scenario; a seeded bot plays every seed and the
   scenario's assertions catch what breaks. Use `"record": true` to save sessions and
   `"inputs": {"replay": "<recording>"}` to reproduce a bug exactly.
6. **Editor run with error capture**: `godot_project_run`, play, then `godot_errors` since the
   run started. Needs approval in most policies.

## Writing a regression test for a bug

1. Reproduce it in the smallest test or scenario that fails today. Run it and confirm it fails.
2. Fix the bug. Run the test again and confirm it passes.
3. Keep the test; name it after the behavior, not the ticket.

## Crash triage

- Collect: the last 100 log lines, the engine version, the scene, and the seed if it is a
  simulation. Crash data stays on the machine unless the person agrees to send it anywhere.
- A crash in native code: rerun with a debug build to get a symbolized backtrace.
- Record the cause as a knowledge entry of kind `bug`, linked to the file you fixed.

## Reporting

List each layer you ran with its result. Never claim a layer passed if it did not run; say
"not run" and why.
