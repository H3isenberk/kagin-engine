# Procedural world generation

## Pipeline

Big shapes -> climate -> water -> regions -> resources -> settlements -> roads -> names. Each layer
reads earlier layers and writes its own arrays. Never go back and change an earlier one.

## Seeds that stay stable

- Give every layer its own stream: `hash([world_seed, "rivers"])`. One shared stream means that an
  extra tree moves every city.
- For chunks, hash the coordinates too, so the order of generation does not matter.
- Store seed and generator version in saves. Changing the generator must not change old worlds:
  save the result, or keep the old version.

## Good results

- Noise alone is mush: combine few octaves with ridges, domain warping and thresholds, then apply
  rules (rivers flow down, cities need water).
- Place things with minimum distances (Poisson disk), not plain random positions.
- Mix authored pieces into generated space: players remember places, not noise.

## Validate, then repair or reject

Check after generation: all starts connected, resources within reach, no region empty, start
positions within a tolerance of each other. Repair small faults; otherwise try the next derived
seed, with a limit on attempts and a clear error.

## Test

Generate 500 seeds headless and collect measures (land share, distance to food, time). Look at the
worst ten, not the average. `kie_proof` shrinks a failing case to the smallest parameters.
