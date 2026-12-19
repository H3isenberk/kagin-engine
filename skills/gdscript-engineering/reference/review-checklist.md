# GDScript review checklist

- [ ] Every new function has typed parameters and a return type.
- [ ] No `get_node`/`$` lookups inside `_process`/`_physics_process`.
- [ ] Signals connected with callables, disconnected or owned so they do not leak.
- [ ] No global RNG or wall-clock reads in simulation code.
- [ ] Exported variables have sensible defaults and ranges (`@export_range`).
- [ ] Freed nodes are not used after `queue_free()` without `is_instance_valid`.
- [ ] New behavior has a headless test or a simulation assertion.
- [ ] No debug `print` left in hot paths.
