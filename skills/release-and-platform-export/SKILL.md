# Release and platform export

## Before the first export

- Export templates must match the engine version exactly.
- Secrets (keystores, passwords, API keys) never go into `export_presets.cfg` in Git; Godot keeps
  credentials in `.godot/export_credentials.cfg`. The person enters them.
- One version number in one place, shown in the menu and written into saves and crash reports.

## Every release

1. Clean checkout, import, run all tests. 2. Export headless:
   `godot --headless --export-release "<preset>" <path>`. 3. Start the exported game, not the editor:
   new game, save, load, quit. 4. Repeat on a machine without development tools.
- Exported projects cannot list `res://` like a folder and file names are case sensitive on Linux:
  both work in the editor and fail here.
- Data files that are not resources (JSON, CSV) must be in the preset's include filter.
- GDExtension: the release library of each platform and architecture must be in the package.

## Platforms

- macOS: universal build, hardened runtime, signing and notarizing with the developer's Apple account;
  without it players see a warning. Test a downloaded copy, not a local one.
- Windows: sign if possible; new unsigned files trigger SmartScreen.
- Linux: build against an old enough glibc; test on Steam Deck if you claim support.

## After release

Keep the symbols of every build. Never replace a published file: publish a new version. Uploading,
pricing and publishing are the developer's actions: prepare them, do not do them unasked.
