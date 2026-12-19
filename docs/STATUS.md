# Status

What was tested, where, and what was not. "Linux" is a cloud machine without a display or GPU. "macOS" is macOS 15 on a 2019 Intel
MacBook Pro.

| Part | State |
| --- | --- |
| Editor build | Linux and macOS (OpenGL and Vulkan). Apple Silicon not tried. No Windows support |
| C# editor build (`--mono`) | written, never run |
| Editor bridge: scene tools, token, approval policy, audit log | tested on Linux without a display; approval dialog, scene changes and screenshot used in one real agent run on macOS |
| Agent Studio | works inside the editor on macOS; on Linux it opens in the browser |
| One real agent task through Agent Studio | passed once, on macOS |
| Causal Lab (`causes`, `futures`, `balance`, `xray`, `story`) | tested on the sample games; the "Explain" button in KIE Lab is compiled but was never clicked |
| `kie connect` | tested on ten own test projects and two independent games; physics-heavy games not tried, C# not scanned |
| Model Studio and the Blender pipeline | macOS with Blender 4.5 LTS; on Linux with Blender as a Python module |
| Context compiler | measured on held-out tasks ([CONTEXT.md](CONTEXT.md)); whether agents finish tasks better is not measured |
| Skills | 30; their manifests and activation tests pass. 18 of them have not been tried by an agent |
| Coder/Reviewer workflow (`kie task`) | tested with a stand-in for the agent, not with a real provider |
| Adaptive Simulation Kernel, Forge, Zero-Copy lab | experiments; not connected to games |

## Known gaps

- No ready-made downloads: the editor has to be built.
- The editor app links to this folder for its tools, so the folder must stay where it is.
- Large parts of the interface have not been tested by people other than the authors.
- The causal tools try one change at a time. A cause that has no setting cannot be found.

## Planned

In no fixed order, and not promised: agents that play the running game with eyes and hands, C# in `kie connect`, Apple Silicon, Windows,
ready-made builds.
