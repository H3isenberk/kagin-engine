# Tactical combat: cover, sight and fire

## Separate three questions

1. Can A see B? (observation) 2. Can a shot from A reach B? (trajectory) 3. How much of B is
exposed? (cover). Most unfair hits come from answering all three with one ray.

- Test several points of the body (head, chest, legs). Exposure = share of points that are free.
- Terrain counts: a unit behind a crest is hidden although no wall is between them. Sample the
  height along the line, from eye height to target height.
- Make it symmetric or say why not. Test `exposure(A,B)` against `exposure(B,A)` on random maps.

## Resolution

- Work on grid or fixed-step positions in the simulation; physics bodies are presentation.
- Resolve a step in phases: decide, move, observe, fire, apply losses together. Otherwise whoever
  is first in the list wins.
- One seeded random stream per battle. Log each roll with its modifiers.

## Suppression and morale

- Fire that misses still matters: it lowers accuracy and movement, and fades over time. Without
  it, trading shots is the only tactic.
- Losses affect the squad, not only the casualty. Give a way to rally.

## Show the reason

Every hit, miss and loss gets a cause the player may know: `no_cover`, `flanked`, `out_of_ammo`.
Never name something the player has not seen.

## Check with KIE

`kie_futures` from one saved moment with different orders: if charging is always best, cover is too
weak. Keep a replay of every bug report: seed, orders, tick.
