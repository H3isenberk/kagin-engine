# Building, launching and testing

Run on Linux x86_64 and on macOS 15 with an Intel processor. Apple Silicon has not been tried; please
report what happens. Windows is not supported yet.

## Requirements

| Tool | Why | macOS |
| --- | --- | --- |
| Xcode command line tools | compiler, git | `xcode-select --install` |
| Python **3.10+** + SCons **4.4+** + zstandard | Godot 4.8 build (its SConstruct refuses older Python) | `brew install python@3.12`, then `python3.12 -m pip install --user scons zstandard`; point KIE at it with `KIE_PYTHON=/usr/local/bin/python3.12` if the default `python3` is Apple's 3.9 |
| Vulkan SDK (MoltenVK) | Forward+/Mobile renderers on Intel Macs | lunarg.com; without it the build uses `vulkan=no` (Compatibility renderer only) |
| Node.js ≥ 22.13 + npm | `kie` tools, T3 Code CLI | `brew install node` |
| Blender 4.5 LTS (optional) | `blender_*` tools, Godot `.blend` import | blender.org; then `kie blender status` |
| Disk | ~3 GB for sources and build objects, up to 8 GB more for the SCons cache; doctor warns under 20 GB free | |

`tools/bootstrap-macos.sh` checks all of these and prints how to install what is missing. It
installs nothing itself.

## Steps

```sh
cd kagin-engine
tools/bootstrap-macos.sh       # toolchain check + `git submodule update --init --depth 1` + pin check
tools/build-editor.sh --app    # Godot 4.8 + kie module → upstream/godot/bin/godot.macos.editor.<arch>
                               # and build/out/KIE.app (unsigned, local development)
tools/build-t3.sh              # t3@0.1.16 from npm → build/out/t3
tools/install-skills.sh        # bundled skills → ~/.kie/skills
tools/test.sh                  # engine tests use the build from step 2; without it they are skipped
node tools/kie/bin/kie.mjs doctor
tools/kie-editor.sh            # launch (project manager); or: tools/kie-editor.sh --path ~/games/x --editor
```

The first build took 16 minutes on a 4-core cloud machine and 8 to 14 minutes on a 2019 Intel MacBook Pro
(i9, 16 GB). Later module-only rebuilds take seconds.

`tools/build-editor.sh --dev` builds with debug symbols for backtraces.

Build settings (all optional):

| Variable | Default | Effect |
| --- | --- | --- |
| `KIE_PYTHON` | `python3` | Python used for SCons; must be 3.10+ |
| `KIE_JOBS` | min(hardware threads, 2/3 of RAM in GB): 10 on a 16 GB Mac | parallel compile jobs; lower it if the Mac swaps |
| `KIE_SCONS_CACHE` | `build/scons-cache` | object cache, makes rebuilds after `git pull` fast |
| `KIE_SCONS_CACHE_GB` | 8 | cache size limit |

`--app` links `KIE.app/Contents/Resources/kie` to this repository so the app finds its addons,
skills and tools. `node tools/kie/bin/kie.mjs doctor` checks Python, SCons, zstandard, Xcode command
line tools, clang, Vulkan (optional), parallelism and free disk before you build. If a step fails,
`tools/diagnose.sh` writes `build/out/logs/kie-diagnostic.txt`. It replaces your home path and masks
token-like strings; read it once before you share it.

If pip answers `externally-managed-environment`, use a virtual environment:

```sh
python3.12 -m venv ~/kie-venv
~/kie-venv/bin/python -m pip install 'scons>=4.4' zstandard
export KIE_PYTHON=~/kie-venv/bin/python
```

C# projects need `tools/build-editor.sh --app --mono` and the .NET SDK 10. That path is written but
**has never been run**.

## First run of Agent Studio

1. Open a project in KIE. The editor starts T3 Code on `127.0.0.1` (log: `~/.kie/logs/t3-server.log`).
   The first start downloads T3's official runtime into `~/.kie/t3/runtime` (network needed once).
2. Open the **Agent Studio** dock → **Open Agent Studio**. T3 Code's UI opens in your browser,
   already paired.
3. In T3 Code, add your agent (Claude Code or Codex) and sign in with **your own** account. KIE never
   sees these credentials.
4. Agents automatically get KIE's MCP tools (`godot_*`, `kie_*`).

Turn parts off with `KIE_AGENT_SERVER=0` (no T3) or `KIE_BRIDGE=0` (no bridge). Choose the T3
binary with Editor Settings → KIE → Agent Server → T3 Command, or `KIE_T3_COMMAND`.

## Bridge approval policy

Default: read/write tools allowed, execute/destructive tools **ask** (GUI) or **deny** (headless).
Per project, `.kie/policy.json`:

```json
{ "approval": "ask", "tools": { "project.run": "allow", "node.delete": "ask" } }
```

`KIE_BRIDGE_APPROVAL=allow|ask|deny` overrides the default for one launch.

## Linux (verified)

Same scripts; `tools/build-editor.sh` builds `godot.linuxbsd.editor.x86_64`. Install the usual
Godot Linux build dependencies first (see Godot's "Compiling for Linux" docs).

## Windows

Not supported yet (the supervisor has a `cmd.exe` code path but no build or test has been done).
