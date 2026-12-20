# Kagin Engine

**A Godot-based game engine that can explain why your simulated world collapsed, and gives AI agents real tools to work with.**

Kagin Engine is Godot 4.8 plus an editor module, a command line and an MCP server. The short name, and the command, is `kie`.
Most of the tools are the command line, and several of them also work with an unmodified Godot.

> **Early version (0.1).** Built and tested on Linux x86_64 and macOS 15 with an Intel processor. Apple Silicon has not been
> tried and Windows is not supported. What was tested and what was not: [docs/STATUS.md](docs/STATUS.md).

![A story report: the world as a map, what happened and when, and how population, food and unrest developed until the crisis](docs/examples/story-report-world.png)

*A page written by `kie story` about the sample game: a realm that runs into a crisis at tick 633.*

## What it does

### Finds out why a simulation fails

City builders, colony games and strategy games fail in ways that are hard to trace. The Causal Lab replays the same world many times,
changing one thing each time.

| Question | Command |
| --- | --- |
| Why did it collapse, what would have prevented it, and until when? | `kie causes` |
| What happens if I choose A, B or nothing? | `kie futures` |
| Which choices are no real choice? | `kie balance` |
| Where do goods come from, get stuck, run out? | `kie xray` |
| Show me, on one page | `kie story` ([an example page](docs/examples/story-report.html); download it to open it) |

![A table of changes: without droughts the crisis does not happen, a conservative council delays it, and the other changes make no difference or bring it earlier](docs/examples/story-report-causes.png)

*The same page: 67 replays of that world, one change at a time. Here only better luck would have prevented the crisis; one policy would
have delayed it.*

More: [docs/CAUSAL_LAB.md](docs/CAUSAL_LAB.md)

### Connects to a game you already have

`kie connect` looks for the class that advances your game, writes a small adapter, and then proves with real runs that the same seed
gives the same world and that a saved world continues the same way. If a proof fails, it names the variable.

It was tried on two independent open-source games. One connected with a single command, after its first attempt had taught
KIE two missing patterns. The other needed a repaired line and a small hand-written player. The whole story, with its limits, is in
[docs/CONNECT.md](docs/CONNECT.md).

### Gives AI agents engine tools

- **Editor bridge:** agents read and change scenes through the editor's undo history. Risky actions ask you first, and every call is logged.
- **Agent Studio:** runs [T3 Code](https://github.com/pingdotgg/t3code) inside the editor (macOS) or in your browser. You sign in to your
  own agent; KIE never sees your credentials.
- **Model Studio:** agents build 3D models in Blender from a JSON recipe. KIE checks for floating parts and returns pictures
  ([docs/MODEL_STUDIO.md](docs/MODEL_STUDIO.md)).
- **30 skills** on topics such as economies, city building, combat, saves, shaders and accessibility ([skills/](skills/README.md)).

![A watchtower built from a JSON recipe, seen from four sides](docs/examples/model-studio/watchtower.jpg)

*A model built by Model Studio from a recipe.*

Nothing is sent anywhere by KIE itself. The agent you choose talks to its own provider.

## Try it without building the editor

You need Node.js 22.13 or newer and a Godot editor, 4.7 or 4.8 (tried with the official 4.7.2).

```sh
git clone https://github.com/H3isenberk/kagin-engine.git
cd kagin-engine/tests/fixtures/strategy_sim
export KIE_GODOT=/path/to/godot
node ../../../tools/kie/bin/kie.mjs story --seed 3 --params '{"drought_chance":0.02}'
```

This takes about half a minute. The page it writes is in `.kie/reports/`.

To try your own game, run `kie connect` in a **copy** of it. It adds files to the project and runs it many times.

## Build the editor

```sh
tools/bootstrap-macos.sh     # checks the toolchain and fetches the pinned Godot source
tools/build-editor.sh --app  # the first build takes about 8 to 16 minutes
tools/build-t3.sh            # T3 Code, for Agent Studio
tools/install-skills.sh      # skills, into ~/.kie/skills
tools/test.sh                # the test suite
tools/kie-editor.sh          # start
```

On Linux, fetch the source with `git submodule update --init --depth 1` and leave out `--app`. Details: [docs/BUILD.md](docs/BUILD.md).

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
