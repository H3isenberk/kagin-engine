# Multiplayer for simulation games

## Choose

| Game | Model |
| --- | --- |
| thousands of units, few players, slow pace | deterministic lockstep: send commands only |
| action with few objects | server authority with prediction |
| co-op on one world, modest scale | server authority, send changes of visible state |

Lockstep needs a simulation that is bit-identical on all machines. Floating point across compilers
and CPUs is not; use integers or fixed point, or keep to server authority. Decide this first.

## Lockstep

- Commands are scheduled for tick `now + delay`; a tick runs when all players' commands for it (or
  "none") have arrived. Validate commands again at execution.
- Exchange a state hash every N ticks. On a mismatch stop, save both states and both command logs.
- `kie_chronos` compares two recorded runs and names the first different tick.
- Usual causes: iteration over unordered containers, wall clock, unseeded random numbers, logic in
  `_process`, a UI that changes the simulation, different content versions.

## Server authority

- Clients send intentions, never results. The server checks ownership, cost, range and rate.
- `@rpc("any_peer")` functions are a public door: verify `get_remote_sender_id()` and every argument.

## For both

- Compare game and content version before joining.
- Reconnect: send a snapshot, then the commands since it.
- Test with 150 ms latency, 2% loss and one slow machine, not only on one computer.
