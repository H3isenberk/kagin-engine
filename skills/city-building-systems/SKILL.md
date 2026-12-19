# City building systems

## Data first

- The grid (or graph) is the truth; scenes only show it. Store cells in packed arrays by index.
- A building is a definition id, a cell, a rotation and its state. Validate placement with one
  function used by the preview, the command and the AI alike.

## Networks: roads, power, water

- Keep a graph of nodes and edges, and a component id per node. "Is it connected?" is then one
  comparison. Recompute only the components an edit touched.
- Supply per component: sum production and demand, then share shortages by a documented rule.

## Service coverage

- Walk the road graph outwards from the service with a cost limit (one multi-source search), and
  store the result per cell. Do not measure straight-line distance: players notice.
- Recompute when roads or services change, not every tick.

## Citizens and traffic

- Simulate groups (household, age, job) and show a sample as figures. Nobody can check whether
  walker 8,412 is real, but everybody sees a slow game.
- Cache routes per origin-destination pair; add a cost for crowded edges and update it slowly.
  Instant re-routing makes all traffic swing between two roads.
- Spread heavy updates over ticks by id (`id % N == tick % N`).

## Usual failures

- Death waves: everyone moved in on the same day. Vary ages at the start.
- A service that needs the thing it provides (pump needs power, plant needs water): allow a
  costly manual start.
- Measure with 10x the intended size before adding features.
