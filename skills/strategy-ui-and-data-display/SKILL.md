# Interfaces for complex games

## Order of questions a player asks

1. Is something wrong? 2. Where? 3. Why? 4. What can I do? Build screens in that order: alert ->
map or list -> breakdown -> action next to the breakdown.

## Numbers

- Show the trend with the value: `+12 / day, empty in 9 days` beats `108`.
- Every total opens into its parts, with sign and source. The simulation delivers the parts; the
  UI must not recompute rules.
- One name and one icon per concept everywhere.

## Alerts

- Only what needs a decision. Group the same kind, rank by consequence, and let each lead to the
  place. An alert that cannot be acted on is a log entry.

## Map overlays

- One measure at a time, one colour from light to dark, with a legend. Add a pattern or number so
  it works without colour vision.

## In Godot

- Use containers and anchors; fixed positions break with the first translation and resolution.
- One Theme resource; type variations instead of overrides on single nodes.
- Update from events or at a few Hz. Rebuilding lists every frame is the usual UI cost: reuse rows,
  and show only visible ones in long lists.
- Scale with `content_scale_factor`; test 1280x720 and 4K.
- Full keyboard and gamepad path: set focus neighbours and a first focus for each screen.

## Check

Use `godot_screenshot` at two sizes and with the longest language. Ask someone to find why income
fell: more than three clicks means the breakdown is in the wrong place.
