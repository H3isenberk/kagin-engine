# Security for games and mods

## Treat as untrusted

Saves from others, mods, workshop items, chat, replay files, anything from the network, and command
line or URL arguments.

## In Godot

- Loading a `.tres`/`.tscn`/`.res` can run code: it may carry a script. Do not use `load()` or
  `ResourceLoader` on downloaded files. Use JSON or your own format.
- `bytes_to_var_with_objects`, `get_var(true)` and `Expression` on foreign text are code execution.
- `load_resource_pack()` can replace any file of the game. GDScript has no sandbox: a script mod can do
  everything the player's account can. Say so clearly if you allow them.
- Unpacking archives: refuse `..`, absolute paths and links; limit size and number of files.

## Safe mods

Data mods first: a schema, ranges, limits on counts, and an error with file and field. Give scripted
mods a small event language rather than GDScript. Show the list of active mods in crash reports.

## Network and cheating

The server decides. Limit sizes and rates, check every index, and fail closed. A client can always be
modified; never put a secret in it: an API key in the game is a public key.

## Personal data

Collect only what you use, say it before, and ask. No names, paths or IP addresses in crash reports.
Store tokens in the system's key store, never in a log.

## Review

Search for `load(`, `get_var`, `Expression`, `OS.execute`, `shell_open`, `HTTPRequest` and follow where each
input comes from. Add a forbidden-pattern rule to `.kie/constitution.json` for each one you ban.
