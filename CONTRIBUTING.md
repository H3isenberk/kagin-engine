# Contributing

Reports are as welcome as code. The most useful ones right now:

- `kie connect` on your own game, or an open-source one: what it printed, and what kind of game it is.
- Builds on Apple Silicon or on Linux with a display.

## Changes

1. Open an issue first for anything large.
2. Run `tools/test.sh`. Tests that need the editor or Blender are skipped when they are missing; say in the pull request what was skipped.
3. Say what you tested and on which system. Do not describe something as working if it was not run.
4. Do not edit `upstream/`. Changes to Godot or T3 Code go through `patches/`.
5. The Node tools have no third-party dependencies. Please keep it that way.

Contributions made with AI tools are fine. You are responsible for having read and tested them.

By contributing you agree that your work is published under the [MIT license](LICENSE).
