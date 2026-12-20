# Kagin Engine

**Godot with AI agents built in. Your agent works inside the editor, with real engine tools, game development skills and your approval.**

Kagin Engine is Godot 4.8 with [T3 Code](https://github.com/pingdotgg/t3code) in the editor, a bridge that lets agents work on your
scenes, about 90 tools and 30 skills. You bring your own agent, such as Claude Code or Codex. The short name, and the command, is `kie`.

> **Early version (0.1).** Built and tested on Linux x86_64 and macOS 15 with an Intel processor. Apple Silicon has not been
> tried and Windows is not supported. What was tested and what was not: [docs/STATUS.md](docs/STATUS.md).

```mermaid
flowchart LR
  you([You]) --> studio
  subgraph editor [Kagin Engine editor: Godot 4.8]
    studio[Agent Studio: T3 Code]
    bridge[Editor bridge: approvals, undo, log]
  end
  studio --> agent[Your agent: Claude Code, Codex]
  agent --> tools[KIE tools and skills]
  tools --> bridge
  tools --> blender[Blender]
  tools --> sim[Simulation tools]
```

## What is in it

| Part | What it gives you |
| --- | --- |
| **Agent Studio** | T3 Code inside the editor on macOS, in your browser on Linux. You sign in to your own agent; KIE never sees your credentials |
| **Editor bridge** | Agents read scenes, create and change nodes, attach scripts, run the project, read errors and take screenshots. Changes to a scene go through the editor's undo history. Running and deleting ask you first, and every call is logged |
| **30 skills** | Short guides an agent loads when it needs them: GDScript, C++, shaders, saves, economies, city building, combat, interface, accessibility, export and more ([list](skills/README.md)) |
| **Project context** | `kie context` picks the code a task needs within a token budget, so the agent does not read the whole project |
| **Blender tools** | Build, check, bake and export models; a linked `.blend` is exported again when you save it |
| **Simulation tools** | Find out why a simulated world collapses, and what would have prevented it |

Nothing is sent anywhere by KIE itself. The agent you choose talks to its own provider.

The tools are an MCP server, so you can also use them from another MCP client. Tools that work on an open scene need the Kagin Engine editor;
many others, such as the simulation tools, work with an unmodified Godot.

## Models from a recipe

With Model Studio, an agent describes a model as a JSON recipe. KIE builds it in Blender, checks it for floating parts and sends the agent a
picture, so that it can see what it made. More: [docs/MODEL_STUDIO.md](docs/MODEL_STUDIO.md) and [docs/BLENDER.md](docs/BLENDER.md)

![A watchtower built from a JSON recipe, seen from four sides](docs/examples/model-studio/watchtower.jpg)

## For simulation and strategy games

City builders, colony games and strategy games fail in ways that are hard to trace. The Causal Lab replays the same world many times,
changing one thing each time.

| Question | Command |
| --- | --- |
| Why did it collapse, what would have prevented it, and until when? | `kie causes` |
| What happens if I choose A, B or nothing? | `kie futures` |
| Which choices are no real choice? | `kie balance` |
| Where do goods come from, get stuck, run out? | `kie xray` |
| Show me, on one page | `kie story` ([an example page](docs/examples/story-report.html); download it to open it) |

![A story report: the world as a map, what happened and when, and how population, food and unrest developed until the crisis](docs/examples/story-report-world.png)

*A page written by `kie story` about the sample game: a realm that runs into a crisis at tick 633.*

<details>
<summary>The same page: what would have prevented the crisis</summary>

![A table of changes: without droughts the crisis does not happen, a conservative council delays it, and the other changes make no difference or bring it earlier](docs/examples/story-report-causes.png)

67 replays of that world, one change at a time. Here only better luck would have prevented the crisis; one policy would have delayed it.

</details>

`kie connect` connects a game you already have: it finds the class that advances the game, writes a small adapter, and proves with real runs
that the same seed gives the same world. It was tried on two independent open-source games. One connected with a single command, after its
first attempt had taught KIE two missing patterns. The other needed a repaired line and a small hand-written player. More:
[docs/CAUSAL_LAB.md](docs/CAUSAL_LAB.md) and [docs/CONNECT.md](docs/CONNECT.md)

## Get started

Agent Studio and the editor bridge need the editor, which you build yourself:

```sh
git clone https://github.com/H3isenberk/kagin-engine.git
cd kagin-engine
tools/bootstrap-macos.sh     # checks the toolchain and fetches the pinned Godot source
tools/build-editor.sh --app  # the first build takes about 8 to 16 minutes
tools/build-t3.sh            # T3 Code, for Agent Studio
tools/install-skills.sh      # skills, into ~/.kie/skills
tools/test.sh                # the test suite
tools/kie-editor.sh          # start
```

On Linux, fetch the source with `git submodule update --init --depth 1` and leave out `--app`. Details: [docs/BUILD.md](docs/BUILD.md).

Then open a project, open **Agent Studio** and sign in to your agent.

## Try the simulation tools without building the editor

You need Node.js 22.13 or newer and a Godot editor, 4.7 or 4.8 (tried with the official 4.7.2).

```sh
git clone https://github.com/H3isenberk/kagin-engine.git
cd kagin-engine/tests/fixtures/strategy_sim
export KIE_GODOT=/path/to/godot    # on macOS, for example /Applications/Godot.app
node ../../../tools/kie/bin/kie.mjs story --seed 3 --params '{"drought_chance":0.02}'
```

This takes about half a minute. The page it writes is in `.kie/reports/`.

To try your own game, run `kie connect` in a **copy** of it. It adds files to the project and runs it many times.

## Documents

[Status](docs/STATUS.md) · [Causal Lab](docs/CAUSAL_LAB.md) · [Connect a game](docs/CONNECT.md) · [Model Studio](docs/MODEL_STUDIO.md) ·
[Blender](docs/BLENDER.md) · [Build](docs/BUILD.md) · [SDK](docs/SDK.md) · [Architecture](docs/ARCHITECTURE.md) ·
[Benchmarks](docs/BENCHMARKS.md) · [Context compiler](docs/CONTEXT.md) · [Engineering rules](docs/ENGINEERING_CONSTITUTION.md) ·
[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE). Godot and T3 Code are also MIT and are included as unmodified submodules; see
[docs/THIRD_PARTY_LICENSES.md](docs/THIRD_PARTY_LICENSES.md). The Kagin Interactive name and logo are not covered by the code's license.

Kagin Engine is unofficial. It is not affiliated with or endorsed by the Godot Foundation or T3 Tools Inc., and it is not related to
Apache KIE. Much of it was written with AI coding agents.
