# Failure analysis with the Cause Finder

Use when a run goes wrong and nobody knows why. Do not start by guessing a fix.

## Order of work

1. State the failure as a condition over reported variables: `crises > 0`, `population < 500`.
   A vague failure ("it feels bad") gives a vague answer.
2. `kie_causes` with that condition. Read in this order:
   - `replay.valid`: if false, the simulation does not restore its state. Stop and fix that first.
   - levers with outcome `avoided`, then `delayed`. `kind: world` is luck, not a design choice.
   - `smallest_change` and `last_chance`: how much, and until when.
3. Repeat with `verify_seeds` (at least 4). A lever that works in one world is an anecdote.
4. `kie_futures` to compare the real candidates from the same moment.
5. `kie_xray` on the trace when the failure is a shortage: look for full routes and sinks.
6. `kie_story` when a person has to decide: give them the page, not the JSON.

## Reading the result honestly

- "Avoided" is an experiment in this world, not proof for every world.
- Levers were tried one at a time. Say so when you recommend a combination, and test it.
- No lever helped: the cause has no lever yet. Add one to `.kie/twin.json` (for example a stock
  refill or a disabled system) and run again. Do not invent a cause.
- `inert` usually means the simulation overwrites the setting. That is often the actual bug.

## When you fix it

Keep the failing seed and parameters as a scenario with an assertion, so it cannot return.
