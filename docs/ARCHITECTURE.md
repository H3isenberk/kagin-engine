# Architecture

This file describes what is **built**; differences from the original design are listed at the end.

```
┌──────────────────────────── KIE editor (Godot 4.8 + kie module) ────────────────────────────┐
│  Agent Studio dock ── KieSupervisor ──spawns──> t3 serve (127.0.0.1, ~/.kie/t3)             │
│                         │  health check, restart w/ backoff, SIGTERM→kill, crash watchdog     │
│                         └─ registers mcpServers.kie = `node tools/kie/bin/kie.mjs mcp`        │
│  KieBridge: JSON-RPC over loopback TCP, token auth, risk levels, approvals, audit log         │
│     discovery: <project>/.godot/kie/bridge.json (0600)   audit: .godot/kie/audit.jsonl        │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
          ▲ godot_* tools (TCP)                                   ▲ browser / T3 web UI
          │                                                       │
   kie mcp (stdio MCP server, Node) <── agent CLIs (Claude Code, Codex…) spawned by T3 Code
          │ kie_* tools
          ▼
   tools/kie/src: context compiler · skills · knowledge · constitution rules · Simulation Grid
                  Coder/Reviewer orchestrator (drives `t3 thread` CLI) · Token Observatory · ops
```

## Components

- **KIE editor**: Godot 4.8-stable built from `upstream/godot` with `custom_modules=engine/modules`.
  The `kie` module is editor-only and registers at `MODULE_INITIALIZATION_LEVEL_EDITOR`.
- **KieBridge** (`kie_bridge.cpp`): newline-delimited JSON-RPC 2.0 on `127.0.0.1`, random port,
  random 24-byte (192-bit) token in the discovery file. Every tool has a risk level (`read`, `write`,
  `execute`, `destructive`); the policy (`.kie/policy.json`, or `KIE_BRIDGE_APPROVAL`) maps levels
  to allow/ask/deny. "Ask" shows an editor confirmation dialog; in headless editors "ask" becomes
  deny. Writes go through `EditorUndoRedoManager`. Every call is appended to the audit log.
- **KieSupervisor** (`kie_supervisor.cpp`): runs `t3 serve --host 127.0.0.1 --port P --base-dir
  ~/.kie/t3 --no-browser` through `/bin/sh -c exec` (so the pid is the server's), with
  `T3CODE_HOME=~/.kie/t3`, telemetry off. Output goes through a FIFO and a line-buffered `sed` that
  removes the pairing token, pairing URL token and QR code, into `~/.kie/logs/t3-server.log`
  (0600). A watchdog subshell stops the server if the editor dies. `t3 pair` provides the pairing
  URL for "Open Agent Studio". On start it adds `mcpServers.kie` to `~/.kie/t3/userdata/settings.json`
  (never to `~/.t3`).
- **Agent Studio dock** (`kie_editor_plugin.cpp`): server state, start/stop/restart, open in
  browser, bridge status and approvals count, audit log, server log tail. Refreshes once a second
  only while visible.
- **`kie` CLI / MCP server** (`tools/kie`, Node ≥ 22.13, zero dependencies): see `docs/SDK.md`.
  The MCP server exposes the bridge as `godot_*` tools and KIE intelligence as `kie_*` tools.
- **Blender bridge** (`tools/kie/src/blender`): `blender_*` MCP tools and `kie blender`. The
  person's installed Blender runs as a separate process (background with factory settings and
  autoexec off, or with its UI via `blender_open`) and exchanges JSON with KIE's
  `kie_blender.py`. No Blender code is in KIE. Texture baking (`kie_bake.py`) and the asset
  compiler run in that same separate process; each request carries a deadline after which Blender
  ends itself. Details: `docs/BLENDER.md`.
- **Coder/Reviewer orchestrator**: a resumable state machine (`prepare → code → gates → review →
  fix …→ done|failed|needs_input`) that creates a worktree on `kie/task-<id>` under
  `~/.kie/worktrees`, drives two independent T3 threads through the official `t3 thread start/send
  --wait --json --output-schema` CLI, gates on the project's constitution, tests and simulation
  scenarios, and commits only on the task branch.
- **Simulation Grid**: runs `godot --headless --fixed-fps` with `--kie-seed/--kie-params/--kie-frames`
  user args, parses `KIE_METRIC/STATE/ASSERT/DONE` lines printed by `KieSim`, sweeps seeds ×
  parameters in parallel, checks determinism by re-running a seed and comparing state hashes, and
  compares against saved baselines.

## Data locations

| Where | What |
| --- | --- |
| `~/.kie/t3` | T3 Code data and runtime for KIE (`--base-dir`, `T3CODE_HOME`) |
| `~/.kie/logs` | supervisor log (redacted, 0600) |
| `~/.kie/skills` | studio-wide installed skills + `installed.json` |
| `~/.kie/worktrees` | Coder/Reviewer task worktrees |
| `~/.kie/backups` | `kie backup` output |
| `<project>/.kie/` | constitution, context config, scenarios, baselines, knowledge, skills config (tracked); index, metrics, history, tasks, sim results (ignored caches) |
| `<project>/.godot/kie/` | bridge discovery (0600) and audit log |

## Differences from the original design

| Design | Built | Why |
| --- | --- | --- |
| Agent Studio in an editor dock via system webview | Dock with controls; the T3 web UI opens in the default browser | Webview embedding (milestone 2) not built yet; a browser tab is the working fallback |
| T3 built from `upstream/t3code` with a rebrand patch | Official, unmodified T3 Code v0.1.16 CLI from npm (`tools/build-t3.sh`) | Same pinned version, no fork to maintain; KIE redistributes nothing of T3's branding. The submodule stays for reading and future patches |
| Approvals through MCP elicitation | Approvals in an editor confirmation dialog | Works with every MCP client; the person approves where they see the scene |
| Bridge as MCP server inside the module | TCP JSON-RPC in the module + stdio MCP adapter (`kie mcp`) | Keeps C++ small; MCP framing and all intelligence tools live in one Node process |

## Upstream management

Submodules pinned in `upstream/PINS` (`tools/check-pins.sh`), patch queues in `patches/`
(`tools/patches.sh apply|refresh|status`). No patches are needed today.
