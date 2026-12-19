# strategy_sim: representative grand-strategy fixture

This is a **representative** project, written for KIE's own tests. It is not a
real game and contains no game's code or data. It imitates the shape of a grand-strategy game so KIE's
tools can be exercised on that shape:

- `sim/` deterministic economy and population model in GDScript (seeded RNG, fixed-step ticks)
- `native/` a C++ simulation core in GDExtension style, used to test C++ indexing and the
  import graph (it is not compiled by the fixture)
- `ui/` presentation code that the Engineering Constitution forbids `sim/` from depending on
- `tests/` a headless test script
- `.kie/` constitution rules, a simulation scenario with a parameter sweep, and knowledge entries
