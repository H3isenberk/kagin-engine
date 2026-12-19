# Game AI: decisions that explain themselves

## Pick the simplest that fits

| Need | Use |
| --- | --- |
| a few clear modes (patrol, chase, flee) | state machine |
| ordered reactions with fallbacks | behaviour tree |
| weighing many options (build, trade, attack) | utility scoring |
| several steps towards a goal | planner over few abstract actions |

Factions in a strategy game: utility for "what matters now", plans or scripts for "how".

## Rules

- The AI sends the same commands as the player, through the same validation. No direct writes.
- The AI knows what its side may know. If it cheats, make it a difficulty setting with a name.
- Score on one scale (0..1) with response curves in data; multiply vetoes, average preferences.
- Stop flickering: keep the current choice unless another is better by a margin, plus a minimum
  time. This fixes more "stupid AI" than smarter scoring.
- Limit thinking per tick and stagger factions; continue next tick from saved state.
- Randomness only from a seeded stream of that AI.

## Make it debuggable

Record each decision: options, scores, chosen, reason. With `decision(...)` from `kie_world.gd`, `kie why`
can trace a war back to the score that started it.

## Test

Let AIs play each other over many seeds (`kie_players`). Watch for a policy that always wins, one
that never acts, and games that never end.
