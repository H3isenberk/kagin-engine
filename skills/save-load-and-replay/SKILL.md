# Saving, loading and replays

## What belongs in a save

Version, content version, seed, random stream state, tick, every simulation array, pending
commands and timers. Not: node paths, caches, anything that can be rebuilt. State hiding in a
node, a static variable or a Timer is the classic lost state.

## Writing safely

1. Serialize to memory. 2. Write to `name.tmp`. 3. Flush and close. 4. Rename over the old file,
keeping one backup. A crash then costs the new save, never the old one.

- Do not load untrusted data as objects: keep `allow_objects` off and prefer plain dictionaries or
  a binary format with lengths. A Resource file can contain a script.
- Check sizes and ranges before allocating. A damaged save is an error message, not a crash.
- Build the new state completely, then swap. Never load into a running world half-way.

## Versions

- A number in the header and one function per step: `3 -> 4`, `4 -> 5`. Keep old saves in the
  tests folder and load them in every test run.
- Unknown newer version: refuse politely.

## Autosave without a hitch

Copy the state on the main thread (fast), then compress and write on a worker. Never read live
state from the worker.

## The test that finds everything

Run to tick N, save, load into a fresh process, run both to N+M, compare state hashes. Try several
N, including mid-battle. `kie_chronos` branch + compare does exactly this; `diverge` names the first
different tick.
