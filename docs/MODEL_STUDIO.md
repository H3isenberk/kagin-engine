# Model Studio

Agents build 3D models from a **recipe** (JSON), not from Python. KIE checks the recipe before
Blender starts, builds it part by part, measures the result, and sends the agent a picture.

| Step | Command | Agent tool |
| --- | --- | --- |
| Build in memory, measure, look | `kie model check art/x.model.json` | `model_check` |
| The same, then export | `kie model build art/x.model.json --out res://models/x.glb` | `model_build` |
| Look at any `.blend`, `.glb`, `.gltf` | `kie model look models/x.glb` | `blender_look` |

The recipe format is in the skill [`blender-model-studio`](../skills/blender-model-studio/SKILL.md).
Example: [`docs/examples/model-studio`](examples/model-studio) (21 parts, 73 copies, 1,926 triangles).

![Watchtower](examples/model-studio/watchtower.jpg)

## Why it works this way

- **Precise errors first.** In 3DCodeBench (arXiv 2606.01057) giving a model its execution errors back
  raised working Blender scripts from 70% to 97%; showing it its own renders changed the similarity
  score by less than 0.01. So every recipe mistake is listed at once, with its place and a suggestion.
- **Connections are measured.** The same study names disconnected and floating parts as the main fault
  that remains. KIE computes which parts touch, and how far and in which direction the others are away.
- **The picture is for what cannot be measured**: a lamp that faces the wrong way, a bad silhouette.
- **No script permission is needed**: a recipe is data. `blender_run_script` stays denied by default.

## What is checked

Errors (they block the export): floating, above or below the ground, wrong size, too many triangles.
Warnings: a separate part that stands on the ground, flickering faces, a cut that misses.
Information: hidden parts, too many materials, materials that are not in the style kit.
Touching means closer than 3 mm. Parts marked `"free": true` may float.

`.kie/style.json` holds the project's shared materials, so that all models look as if they belong together.

## Limits

- Hard-surface models: buildings, machines, props, furniture. Not people, animals, cloth.
- Plain colours and PBR values, no textures. UVs are one unit per metre, ready for tiling textures.
- No rig, no animation. Collision and LODs: save a `.blend` (`--blend-out`) and use the Asset Compiler.
- Only parts as a whole are checked for contact; whether a structure would really stand is not.
- About 5 s per check on the 2019 Intel MacBook Pro, most of it Blender's start and first picture.
- Pictures use EEVEE. On Linux without a display Cycles is used instead; that path has not been run.
