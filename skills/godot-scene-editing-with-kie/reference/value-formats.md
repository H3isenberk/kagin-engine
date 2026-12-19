# Value formats for godot_node_set

| Godot type | JSON you send | Notes |
| --- | --- | --- |
| bool, int, float, String | native JSON | |
| Vector2 / Vector2i | `[x, y]` | target type decides int or float |
| Vector3 / Vector3i | `[x, y, z]` | |
| Vector4 / Quaternion | `[x, y, z, w]` | |
| Color | `[r, g, b]` or `[r, g, b, a]` | 0..1 floats; `"#ff8800"` also works as text syntax `Color("#ff8800")` |
| Rect2 | `[x, y, w, h]` | |
| NodePath | `"../Target"` | |
| Resource | `"res://path/to/file.tres"` | loaded by path |
| Anything else | Godot text syntax string | e.g. `"Transform3D(1,0,0,0,1,0,0,0,1,0,2,0)"` |
