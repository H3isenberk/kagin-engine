# GDScript engineering (Godot 4.x)

## Style that the toolchain and reviewers expect

- Static typing everywhere: `var speed: float = 120.0`, `func damage(amount: int) -> void:`.
  Use `:=` only when the type is obvious from the right side. Typed code is faster and lets
  the parser catch errors before runtime.
- One responsibility per script. `class_name` only for types used across files; inner helpers
  stay unnamed and are loaded with `preload` constants.
- Order: `class_name`/`extends`, doc comment (`##`), signals, enums, constants, `@export`
  vars, public vars, private vars (`_name`), `@onready` vars, lifecycle (`_ready`,
  `_process`...), public methods, private methods.
- Signals use past tense (`health_changed`, `died`); connect in code with
  `button.pressed.connect(_on_pressed)` instead of string names.

## Patterns

- **Data in Resources.** Tunables and definitions (units, items, provinces) belong in custom
  `Resource` scripts saved as `.tres`, editable in the inspector and diffable in Git.
- **Autoloads sparingly.** Only for genuinely global services (save system, event bus). Never
  put simulation state in an autoload that UI scripts mutate directly.
- **Call down, signal up.** Parents call methods on children; children emit signals upward.
- **`await`** for sequences (`await get_tree().create_timer(0.5).timeout`), but never inside
  `_process`; it creates overlapping coroutines.
- Check `is_instance_valid(node)` before using nodes that may have been freed.

## Performance traps

- `get_node()`/`$Path` in `_process`: cache with `@onready var _sprite: Sprite2D = $Sprite2D`.
- Allocating arrays or dictionaries every frame in hot loops; reuse buffers.
- `_process` on thousands of nodes: batch work in one manager node instead.
- String formatting and `print` in hot paths.
- Untyped arrays of numbers: use `PackedFloat32Array`/`PackedInt32Array`.

## Determinism (simulation code)

Never use the global `randf()`/`randi()`/`randomize()` in simulation code. Own a
`RandomNumberGenerator` seeded from the run seed, step on `_physics_process` or an explicit
tick, and never read wall-clock time in state updates. See the `deterministic-simulation-testing`
skill.

## Testing headless

A test is a `SceneTree` script that exits with a status:

```gdscript
extends SceneTree
func _init() -> void:
    var failures := 0
    # ... arrange, act, assert; printerr("FAIL ...") and failures += 1 ...
    quit(1 if failures else 0)
```

Run: `godot --headless --path <project> --script res://tests/test_x.gd`. Exit code 0 means pass.
Keep tests free of rendering and input; test logic objects directly.

## Before you finish

Run `kie_rules_check` (changed files) and the project's tests. Report what you ran.
