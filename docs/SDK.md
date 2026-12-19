# KIE SDK

Interfaces for people and agents extending KIE. All are local; none needs a network service.

## 1. Engine Intelligence Bridge (JSON-RPC)

- Transport: TCP `127.0.0.1:<port>`, newline-delimited JSON-RPC 2.0.
- Discovery: `<project>/.godot/kie/bridge.json` (0600): `{ "protocol": "kie-bridge/1", "port", "token", "pid", "project" }`.
- First request must be `{"method":"auth","params":{"token":"…"}}`; anything else is refused.
- Errors: JSON-RPC codes -32700 parse, -32600 invalid request, -32601 unknown method, -32602 invalid params, -32000 tool failed, -32001 unauthorized, -32002 denied by policy or person.
- Client: `tools/kie/src/bridge-client.mjs` (`BridgeClient.fromProject(dir).open()`, `.call(method, params)`), or `kie engine <method> '<json>'`.

| Method | Risk | Params |
| --- | --- | --- |
| `bridge.info`, `bridge.tools` | read | – |
| `scene.current` | read | – |
| `scene.tree` | read | `path`, `depth` (3), `limit` (200) |
| `scene.open` | write | `path` |
| `scene.save` | write | – |
| `scene.create` | write | `path`, `root_type`, `root_name`, `open` |
| `node.get` | read | `path`, `properties[]` |
| `node.find` | read | `type`, `name` (wildcards), `group`, `limit` |
| `node.set` | write | `path`, `property`, `value` (JSON) or `godot` (text syntax) |
| `node.create` | write | `parent`, `type`, `name`, `properties{}` |
| `node.delete` | destructive | `path` |
| `node.attach_script` | write | `path`, `script` |
| `resource.list` | read | `dir`, `extensions[]`, `type`, `limit` |
| `resource.info` | read | `path` → `type`, `size_bytes`, `dependencies[{path,type,uid?}]` |
| `project.run` | execute | `scene` |
| `project.stop`, `project.status` | execute / read | – |
| `diag.errors` | read | `since`, `limit`, `types[]` |
| `diag.clear` | write | – |
| `perf.monitors` | read | – |
| `editor.screenshot` | read | `viewport` (`2d`/`3d`); fails in headless editors |
| `editor.undo` | write | – |

Policy: see `docs/BUILD.md`. Audit: `<project>/.godot/kie/audit.jsonl`, one JSON line per call.

## 2. MCP tools (`kie mcp`)

Registered automatically in KIE's T3 settings. `godot_*` tools map 1:1 to the bridge methods above.
Intelligence tools: `kie_context`, `kie_search`, `kie_knowledge_search`, `kie_knowledge_add`,
`kie_rules_check`, `kie_rules_describe`, `kie_skill_search`, `kie_skill_load`, `kie_sim_list`,
`kie_sim_run`, `kie_history`. Blender tools (separate Blender process, see `docs/BLENDER.md`):
`blender_status`, `blender_scene_info`, `blender_asset_lint`, `blender_export_gltf`, `blender_bake`
(texture baking into a cache; the `.blend` is never saved), `asset_prune`, `blender_link`,
`blender_links`, `blender_sync`, `blender_open`, `blender_run_script` (denied unless the person
allowed it). Every call is measured in `.kie/metrics/tool-calls.jsonl`.

To use KIE's tools from another MCP host: command `node`, args `[<kie>/tools/kie/bin/kie.mjs, "mcp"]`,
working directory = the game project.

## 3. Skills (`.kieskill`, schema `kieskill/1`)

A folder with `kieskill.json`, `SKILL.md` and optional resources:

```json
{
  "schema": "kieskill/1", "name": "my-skill", "version": "1.0.0",
  "title": "My skill", "description": "≤200 chars: when an agent should load this.",
  "keywords": ["…"], "engine": { "godot": ">=4.3" },
  "permissions": { "tools": ["godot_node_set"], "filesystem": "read|write|none", "exec": false, "network": false },
  "context": { "instructions": "SKILL.md", "load": "on-demand", "triggers": { "keywords": ["…"], "files": ["**/*.gd"] } },
  "resources": [ { "path": "reference/x.md", "description": "…" } ],
  "dependencies": { "other-skill": "^1.0.0" },
  "tools": [ { "name": "run_it", "command": ["node", "tool.mjs"] } ],
  "tests": [ { "task": "a task that should activate it", "expect_activate": true } ]
}
```

Rules: executable `tools` need `permissions.exec: true` and install only with `--trust`.
`kie skill pack` adds a sha256 `integrity` list; installs verify it and refuse unlisted or changed
files. Studio-wide installs live in `~/.kie/skills`; project skills in `<project>/.kie/skills/<name>/`;
per-project enable/disable in `.kie/skills.json`. Commands: `kie skill new|validate|test|pack|install|remove|list|search|load|enable|disable`.

## 4. Simulation protocol (`KieSim`)

Copy `engine/addons/kie_sim/kie_sim.gd` into the project. The runner passes user args
`--kie-run=1 --kie-seed=N --kie-frames=N --kie-params=<json>`; the game prints one line each:

```
KIE_METRIC {"name": "population", "value": 1.5, "frame": 120}
KIE_STATE  {"frame": 120, "hash": "<sha256 of var_to_str(state)>"}
KIE_ASSERT {"name": "…", "ok": true, "detail": "…"}
KIE_DONE   {"frames": 600}
```

Scenario `.kie/scenarios/<name>.json`: `scene` or `script`, `project` (relative folder, default
`.`), `frames`, `fixed_fps`, `timeout_s`, `seeds[]`, `params{key:[values]}` (cartesian sweep),
`determinism`, `assert[{metric, agg: mean|min|max|stddev, op, value}]`,
`baseline{metrics[], tolerance_pct}`, `continue_on_error`, `error_grace_s`.
Automated playtesting: the game calls `KieSim.drive(get_tree())` once. Scenario field
`inputs: { bot: {actions[], hold_min, hold_max, idle}, events: [{frame, action, pressed}], replay: "<recording path>" }`
drives input actions before the game's physics step each frame (the bot is seeded from the run
seed, so it is deterministic). `record: true` (or `kie sim run <s> --record`) writes each run's
action changes to `.kie/sim/recordings/*.json` (`kie-inputs/1`); a person playing a debug build
started with `--kie-run=1 --kie-record=<file>` is recorded the same way. Replaying a recording
reproduces the run frame by frame (tested).

Results: `.kie/sim/results/`; baselines: `.kie/sim/baselines/` (`kie sim baseline <result>`).

## 5. Engineering Constitution (`.kie/constitution.json`)

`{ "rules": [ { "id", "severity": "error|warn", "description", "check": {…} } ] }`. Check types:
`forbid_pattern {files, pattern, flags?, message?}`, `require_pattern {files, pattern}`,
`max_lines {files, max}`, `forbid_path {files}`, `forbid_dependency {from, to}` (import graph),
`require_test {files, tests}`. Rules without `check` are prose: shown to agents, not enforced.
Globs support `**`, `*`, `?`, `{a,b}`. Run: `kie rules [--changed] [--base REF]`.

## 6. Knowledge (`.kie/knowledge/*.json`)

Kinds: architecture, rule, decision, design, mechanic, lore, asset-convention, bug, test-result,
performance-baseline, history, note. Entries link file hashes; when a linked file changes, search
marks the entry `STALE` until `kie knowledge reconfirm <id>`. `supersedes` retires an older entry.

## 7. Coder/Reviewer (`.kie/task.json`)

```json
{ "max_rounds": 3, "test_command": "godot --headless --path . --script res://tests/run_all.gd",
  "test_timeout_s": 600, "sim_scenarios": ["economy-baseline"], "context_budget": 8000,
  "coder": { "provider": "codex", "model": "<model>" }, "reviewer": { "provider": "claudeAgent", "model": "<model>" } }
```

`kie task run "<task>"` → worktree `~/.kie/worktrees/<repo>-<id>` on branch `kie/task-<id>`, state in
`.kie/tasks/<id>/state.json` (`kie task show|resume|list`). The person reviews and merges the branch.
Provider ids and models are whatever the person's T3 Code offers.

## 8. Context configuration (`.kie/context.json`)

`{ "ignore": ["vendor/**", "**/*.import"] }` on top of `.gitignore`. Files over 512 KB are not indexed.

## v4 adapter additions

- **Enum parameters** in `.kie/twin.json`: `{ "type": "enum", "values": ["a", "b"] }`; validated by
  `kie twin` and generated by Proof.
- **Chronos**: set `"chronos": true` in twin.json and call `KChronos.configure()`, `on_tick(tick, state)`
  and `on_finish(tick, state)` from the runner (`addons/kie_sim/kie_chronos.gd`). `state` must be a
  plain Dictionary (no Objects); it is hashed with SHA-256 over `var_to_bytes`. Optional
  breakpoints are Godot `Expression`s over the state keys.
- **Proof specs** in `.kie/proof/<name>.json`: `params` (twin params, optionally
  narrowed with `min`/`max`), `checks` (names of `KIE_ASSERT`/conservation checks), `cases`, `seed`,
  `ticks` range, `budget` (`max_runs`, `max_seconds`), `jobs`. Example:
  `tests/fixtures/strategy_sim/.kie/proof/realm-conservation.json`. Counterexamples are shrunk and saved as
  `.kie/scenarios/repro-*.json`.
- **Player policies**: a runner may accept a `policy` param and call a `decide(realm)` function;
  `kie players` compares policies over seeds and flags dominant strategies and exploits.
