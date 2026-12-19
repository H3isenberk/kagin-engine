# Godot scene editing with KIE

Use the running editor as the source of truth for scenes. The `godot_*` MCP tools talk to the
KIE editor's Engine Intelligence Bridge; every change goes through the editor's undo history,
is written to `.godot/kie/audit.jsonl`, and is visible to the person in the editor at once.

## When to use the tools instead of editing files

- Prefer `godot_scene_tree` and `godot_node_get` over reading `.tscn` text. They return resolved
  types, inherited scenes and script paths, and cost far fewer tokens on large scenes.
- Change properties, add nodes and attach scripts with `godot_node_set`, `godot_node_create` and
  `godot_node_attach_script`. Hand-editing `.tscn` while the scene is open in the editor is
  overwritten on the next editor save and loses undo.
- Edit `.tscn` text only when the editor is not running, and say so. Keep `uid=` and `ExtResource`
  ids intact; never renumber them.

## Procedure

1. `godot_info` to confirm the bridge is up and which project is open. If the call fails, the
   editor is not running for this project: tell the person, do not start one yourself.
2. `godot_scene_current`; open the target with `godot_scene_open` if needed.
3. `godot_scene_tree` with a small `depth` first, then drill into the subtree you need.
4. Read before writing: `godot_node_get` the properties you will change, so you can report the
   old value and undo precisely.
5. Make the smallest change. Values: arrays map to `Vector2/3/4`, `Color` and `Rect2`; other
   non-JSON values use Godot text syntax, for example `"Transform2D(1, 0, 0, 1, 10, 20)"`.
6. Verify: `godot_node_get` again and `godot_errors` with `since` set to the last sequence number.
7. `godot_scene_save` only when the change is final. Saving is what makes it reach Git.
8. If something went wrong, `godot_undo` once per action, then re-read.

## Approvals and risk

Each bridge tool has a risk level (`read`, `write`, `execute`, `destructive`). The project policy
(`.kie/policy.json`) decides allow, ask or deny. `godot_node_delete` and `godot_project_run`
usually ask the person in the editor; the call waits until they answer. A denial is an answer:
report it and do not retry the same action through another route (for example by deleting the
node from the `.tscn` file).

## Pitfalls

- Node paths are relative to the edited scene root (`"Player/Sprite2D"`), not `/root/...`.
- Instanced sub-scenes: properties set on an instance override the sub-scene; to change every
  instance, open the sub-scene itself.
- `owner`: nodes created by `godot_node_create` are owned by the scene root so they are saved;
  nodes created by scripts at runtime are not part of the scene.
- Screenshots (`godot_screenshot`) cost many tokens; use them only when layout or visuals matter,
  and never in headless editors (they fail there by design).
