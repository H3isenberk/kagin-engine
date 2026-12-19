# Model Studio: build, measure and look

`model_check` builds a recipe in memory, lists every problem with its fix, and shows you a picture.
`model_build` exports it. `blender_look` shows any existing `.blend` or `.glb`.

## Order of work

1. Look first: `blender_look` on one or two finished models of the project, and read
   `.kie/style.json`. Match their materials, proportions and amount of detail.
2. Write down real sizes before the recipe: door 2.0 x 0.9 m, storey 2.8-3.2, table 0.75,
   railing 1.0, step 0.18, person 1.75.
3. Big shapes only (3-6 parts). `model_check`. Judge the silhouette in the front view: would you
   recognise it as a black shape?
4. Add structure (frames, braces, roof overhang), check; then detail where the player looks.
   One group of parts per round, so that a new problem has an obvious cause.
5. Fix every `error`, then every `warning`. The `fix` field tells you the exact move.
6. Now judge the picture yourself. The checks cannot see a lamp that faces the wrong way, a door
   without a way to it, or an ugly proportion. Go through the four views one by one.
7. `model_build` to `res://....glb`. Keep the recipe in the project (`art/<name>.model.json`): it is
   the source, the `.glb` is its product.

## Recipe

```json
{ "name": "hut", "category": "building", "size": [4, 3, 3.4],
  "params": { "w": 4 },
  "materials": { "wood": { "color": "#6b4f36", "roughness": 0.9 } },
  "parts": [
    { "id": "walls", "shape": "box", "size": ["=w", 3, 2.4], "material": "wood",
      "cut": [ { "shape": "box", "size": [0.9, 1, 2.0], "at": [0, -1.5, -0.2] } ] },
    { "id": "roof", "shape": "gable", "size": ["=w+0.4", 3.4, 1], "material": "wood",
      "on": { "part": "walls", "side": "top" } } ] }
```

- Metres and degrees. x right, y back (the front faces -y), z up, ground at z = 0.
- Numbers may be formulas over `params`: `"=w/2-0.1"` (`min max abs floor ceil round sqrt clamp`).
- `category`: prop, vehicle, building, hero: sets the triangle budget. `size` is optional and checked.
- Set `"ground": false` at the top for things that hang on a wall or ceiling.

| Shape | Fields |
| --- | --- |
| box, wedge, gable | `size [x, y, z]` (wedge rises to the back; gable's ridge runs along x) |
| cylinder, cone, tube | `radius`, `height`, `segments`; cone `top_radius`; tube `thickness` |
| sphere, dome | `radius`, `segments` |
| extrude | `points [[x, z], ...]` outline, `depth` along y |
| lathe | `points [[radius, height], ...]` turned around z: bottles, columns, domes |
| beam | `from`, `to`, `width`, `depth` or `round: true`: braces, cables, rails |

Placing a part:

- `"on": { "part": "walls", "side": "top", "offset": [0, 0, 0], "sink": 0.02 }` attaches it; sizes can
  then change without breaking the model. Prefer this to `at`.
- Sides: top, bottom, left, right, front, back, center; edges and corners: `top-front-left`.
- `at: [x, y, z]` is a fixed place. `anchor` says which point of the part goes there (default: bottom,
  or the side that faces the parent).
- `rotate: [x, y, z]`. Beam ends may be `[x, y, z]` or `{ "part": "leg", "side": "top" }`.

Copies: `mirror: ["x", "y"]` around the model's middle; `repeat: { "count": 6, "step": [0.5, 0, 0] }` or
`count: [nx, ny, nz]`; `around: { "count": 8, "center": [0, 0, 0] }`. A child attaches to the first copy:
give it the same mirror.

Also: `bevel` (0.01-0.04 makes edges catch light), `smooth`, `cut` (holes; `at` is measured from the
part's centre, and the cutter must be thicker than the wall), `free: true` (allowed to float).

## Problems and what they mean

| Kind | Do |
| --- | --- |
| floating | attach with `on`, or move by `fix.move`; sink 0.01-0.05 into the parent |
| separate | stands on the ground but is not connected: join it, or leave it if intended |
| flicker | two materials in the same plane: shift or resize one by 0.01 m |
| cut-missed | the cutter does not reach the part |
| hidden | fully inside another part: delete it |
| triangles | fewer `segments` (8-12 for thin round parts), fewer copies, no bevel on tiny parts |
| draw-calls | fewer materials, or bake |

## What makes models look right

- Silhouette first, then overhangs, then depth: recess windows, let roofs overhang 0.2-0.4 m, give
  walls thickness.
- Nothing is perfectly thin or perfectly sharp. Columns stand on feet, beams end on something.
- Repeat structure, vary accents. Three sizes of detail: large, medium, small, with calm areas.
- From a high strategy camera only roofs and tops are seen: spend detail there.
- 3-4 materials from the style kit. Contrast comes from value (light/dark) before colour.
- Use params for variants of one building instead of copying the recipe.

Organic things (people, animals, cloth, rocks with character) are not what recipes are good at: say so.
