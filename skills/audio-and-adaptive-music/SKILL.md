# Audio and adaptive music

## Buses

Master <- Music, Ambience, World, UI, Voice. Volume settings act on buses, stored in decibels with a
real mute. Put a limiter on Master. Duck Music under Voice with a sidechain compressor.

## Many sources

- Limit voices per sound (3-5) and drop the least important: distance, then age. 200 workers do not
  need 200 hammers; play one "workshop" bed scaled by activity.
- Vary pitch by a few percent and rotate 3-5 takes (`AudioStreamRandomizer`). Never repeat the same
  one twice in a row.
- From a high camera, replace single sounds with area beds and fade between the two by zoom.

## Adaptive music

- Drive it from one slow value (tension 0..1) computed by the game, not from single events.
- Vertical layers (`AudioStreamSynchronized`) for intensity, `AudioStreamInteractive` for sections.
  Change on bar lines.
- Rise fast, fall slowly, and hold a minimum time. Leave silence: constant music loses meaning.

## Sound as information

Each important alert has its own short, recognisable sound, and always a visual partner. Nothing may
be communicated by sound alone.

## Files

WAV for short effects, Ogg for music and beds. Import loops with loop points. Trim silence at the
start: 50 ms feels like lag. Keep the licence of every file next to it.
