# GDExtension troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "Cannot get class 'X'" | class not registered or wrong init level | `GDREGISTER_CLASS` in the SCENE level initializer |
| "GDExtension dynamic library not found" | path in `.gdextension` does not match the built file name | match `libraries` keys to `platform.arch.target` |
| API version mismatch on load | godot-cpp branch differs from the engine minor version | pin godot-cpp to the engine minor |
| Method missing in GDScript | not bound in `_bind_methods` | add `ClassDB::bind_method` |
| Crash on exit | raw pointer to a freed node, or `delete` on a `RefCounted` | use `ObjectID` / `Ref<T>` |
| Different results on two Macs | floats in simulation state, `-ffast-math` | fixed point, identical flags |
