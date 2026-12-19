# Shaders, effects and atmosphere

## Before writing one

Decide what it tells the player (cold, danger, wealth) and how it looks at normal camera distance.
Effects that only work close up are wasted in a strategy game.

## Cost

- Overdraw is the usual problem: large transparent particles in layers. Fewer, better-textured
  ones; cut their number with distance; opaque or alpha-scissor where possible.
- Move work from `fragment()` to `vertex()` or to a texture. Count texture reads.
- `SCREEN_TEXTURE`/`hint_screen_texture` and depth reads force a copy: use them once, not per object.
- Vary instances with `instance uniform` or MultiMesh custom data rather than separate materials.
- Shared time: drive wind, wetness and snow with global shader parameters.

## Patterns

- Snow: mask from world normal `y`, broken by noise, raised by one global `snow_amount`.
- Wet ground: lower roughness, darken albedo slightly, add puddles in low noise areas.
- Water: two scrolling normal maps at different scales, depth fade at the shore.
- Wind: move vertices by world position and height; the root stays still.

## Renderer differences

Forward+, Mobile and Compatibility do not support the same features (volumetric fog, some
screen effects). Give each effect a fallback and test it on the weakest target.

## Accessibility and check

Offer switches for flashes, shake and strong screen effects. Compare `godot_perf_monitors` with the
effect on and off in the worst scene; state GPU and resolution with the numbers.
