# Godot import of Blender assets (Godot 4.x)

## .blend files

- Godot runs `blender --background --python-expr …` with the configured Blender Path and uses
  Blender's own glTF exporter, then imports the glTF. Blender is never linked into Godot.
- Setting: Editor Settings > FileSystem > Import > Blender > Blender Path (an executable, e.g.
  `/Applications/Blender.app/Contents/MacOS/Blender` on macOS).
- Godot keeps a Blender process alive for faster reimports (RPC on `filesystem/import/blender/rpc_port`).
  If RPC is blocked it falls back to one process per import.
- Per-file import options (in the Import dock, saved in `<file>.blend.import`): which data to
  export (selected only, visible only, modifiers, cameras, lights, animation).

## glTF files (.glb / .gltf)

- Imported as a `PackedScene`; each mesh object becomes a `MeshInstance3D` named after the
  Blender object.
- Reimport happens on the next filesystem scan: when the editor window gets focus, or at once if
  Editor Settings > Interface > Editor > Import Resources When Unfocused is on.

## Name suffix import hints (on Blender object names)

| Suffix | Effect in Godot |
| --- | --- |
| `-noimp` | not imported |
| `-col`, `-convcol` | mesh plus a static collision (trimesh / convex) |
| `-colonly`, `-convcolonly` | collision shape only, mesh discarded |
| `-rigid` | RigidBody3D |
| `-navmesh` | NavigationMesh |
| `-loop`, `-cycle` | looping animation (on action names) |

## After an import, check

- `godot_resource_info res://models/x.glb`: type and dependencies (textures found?).
- `godot_errors` since the last sequence number: missing textures and import errors land here.
