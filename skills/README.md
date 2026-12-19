# KIE skills

Each folder is a `.kieskill` source package (`kieskill.json` + `SKILL.md` + resources).
Agents see only names and one-line descriptions until a skill is loaded, so these cost no
context until they are needed.

| Skill | For |
| --- | --- |
| godot-scene-editing-with-kie | Changing scenes through the running editor with `godot_*` tools |
| gdscript-engineering | Typed GDScript 4.x structure, patterns, performance traps, headless tests |
| gdextension-cpp | GDExtension C++ classes, binding, memory, builds, ABI pins |
| deterministic-simulation-testing | Seeded, fixed-step simulations tested with `kie sim` |
| grand-strategy-sim-architecture | Large tick-based strategy simulations (depends on the one above) |
| performance-engineering | Measuring and fixing frame time, memory and tick cost |
| blender-asset-pipeline | Blender assets: Asset Compiler, budgets, glTF export, links that re-export on save |
| blender-geometry-optimization | Mesh analysis, triangle reduction, LODs with measured error, generated collision |
| blender-pbr-materials | PBR channels, texture color spaces, normal maps, transparency, UVs, baking |
| blender-procedural-assets | Seeded procedural buildings, industry, roads, fences, furniture, containers, vehicles, props |
| gltf-interoperability | glTF validation, Godot import hints and conventions, import status |
| automated-qa | Rules, headless tests, scenarios, smoke runs, crash triage |
| connect-a-game | Connect any Godot game to KIE: one command, proofs, and what to do when one fails |
| blender-model-studio | Build 3D models from a recipe, with checks for floating parts and pictures to judge them |
| failure-analysis-with-kie | Find out why a simulated world collapses and prove what would have prevented it, with kie_causes, kie_futures and kie_story |
| economy-and-production-chains | Design and debug resource economies: production chains, prices, trade, sinks and sources, shortages and inflation |
| crisis-and-policy-design | Design survival pressure, laws and crises where every option costs something: escalation, warnings, trade-offs and recovery |
| city-building-systems | Build city simulation: placement, roads and networks, services, zoning, citizens, traffic and upkeep at scale |
| tactical-combat-systems | Design tactical combat: cover and defilade, line of sight, suppression, accuracy, morale and orders that resolve the same way every time |
| game-ai-decision-making | Choose and build AI for opponents and agents: state machines, behaviour trees, utility scoring and planning, with fair knowledge and debuggable reasons |
| save-load-and-replay | Build reliable saves: complete state, versions and migrations, atomic writes, replays from commands, and tests that catch lost state |
| strategy-ui-and-data-display | Design readable interfaces for strategy and management games: layers of detail, tooltips that explain numbers, alerts, map overlays and responsive layout |
| localization-and-text | Prepare a game for several languages: keys, plurals, formatting, fonts, text growth and checks for missing translations |
| procedural-world-generation | Generate maps, terrain, cities and content from a seed: layered pipelines, validation, stable seeds and fair starts |
| shaders-vfx-and-atmosphere | Write Godot shaders and effects that stay readable and fast: weather, snow, water, fire and smoke, post-processing and their costs |
| audio-and-adaptive-music | Set up buses, ambience, adaptive music and voice limits so that sound carries information without becoming noise |
| release-and-platform-export | Export, sign, test and ship a Godot game: presets, macOS signing, Windows and Linux builds, versioning, crash reports and store checks |
| multiplayer-and-lockstep | Choose and build networking for games with many units: lockstep, server authority, commands, desync detection and reconnecting |
| onboarding-and-accessibility | Teach a complex game step by step and make it playable for more people: first hour, hints, difficulty, remapping, readable text and colour safety |
| game-security-and-mod-safety | Protect players from harmful saves, mods and network input, and keep keys and personal data out of the game |

Install all of them studio-wide: `tools/install-skills.sh` (or `kie skill install skills/<name>`).
Validate: `kie skill test skills/<name>`. Schema: see docs/SDK.md.
