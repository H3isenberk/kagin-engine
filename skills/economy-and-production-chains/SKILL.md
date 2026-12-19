# Economies and production chains

## Rules that prevent most bugs

- Every unit comes from a named source and ends in a named sink. No code may add to a stock
  without naming where it came from. Keep a ledger and assert `start + in - out == now`.
- Use integers (or fixed point) for goods and money. Round in one place, and give the remainder to
  somebody; otherwise money appears or vanishes.
- Take all inputs or none. Half-paid recipes create goods from nothing.
- Resolve a tick in fixed phases: collect orders, allocate, produce, consume, price. Never let the
  result depend on which building happens to be first in a list: allocate by share or by a
  documented priority.

## Shape of a chain

- Draw it first: raw -> intermediate -> final -> need. Two or three steps are a puzzle, six are
  bookkeeping.
- Every good needs a use at the start AND late in the game, and at least one renewable source. A
  good with only a starting stock is a timer until collapse.
- Give each chain one deliberate bottleneck the player can see and fix.

## Prices

- Move prices by a limited step from the ratio of demand to supply, with a floor and a ceiling.
  Unlimited or instant prices oscillate.
- Buffers (stockpiles, orders over several ticks) dampen swings; delays without buffers cause them.

## Check with KIE

- Record transfers with `transfer(tick, system, resource, amount, from, to)` from `addons/kie_sim/kie_world.gd`.
- `kie_xray`: sinks that only take, full routes, goods in circles, what runs dry first.
- `kie_balance`: a setting that is best at everything is not a decision.
- `kie_proof`: conservation must hold for random parameters, not just the default.
